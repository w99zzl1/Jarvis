"""Tool execution logic for the agent."""

import inspect
import json
import logging
import time
from typing import Any

from .tools.registry import ToolResult
from shared.cancellation import AgentCancelled
from shared.llm_client import LLMClient

logger = logging.getLogger("agent.tool_executor")


# Tool names that mutate disk/system state. After any of these runs, read-file
# caches are invalidated so the model never replays a stale file listing or
# content after an edit/write/shell.
_MUTATING_TOOLS = frozenset({
    "write_file", "write", "edit_file", "edit",
    "shell_tool", "shell", "run_powershell",
    "git_commit", "git_push", "git_add",
    "delete_file", "delete", "remove", "move", "rename", "copy",
    "append_file", "append",
})
# Read tool name prefixes whose sig_cache entries are invalidated after a
# mutating tool runs.
_READ_TOOL_PREFIXES = ("read_file:", "read:", "grep:", "disk_tree:", "find_file:")

# ONLY idempotent reads may be served from the per-attempt result cache.
# It used to cache every tool, including `run_powershell` / `shell`: a repeated
# `git status` returned the answer from several minutes ago, and repeated
# writes/clipboard/memory calls silently did nothing. A cached shell result is
# not just stale — it is a lie the model acts on. Everything outside this
# allowlist is executed every single time.
_CACHEABLE_TOOLS = frozenset({
    "read", "read_file", "grep", "find_file", "disk_tree",
})


def _is_cacheable(name: str) -> bool:
    return name in _CACHEABLE_TOOLS


class ToolExecutor:
    """Handles tool execution, caching, and progress reporting."""

    def __init__(self, registry, event_sink=None, llm_provider: str | None = None,
                 event_log=None):
        self.registry = registry
        self._event_sink = event_sink
        self.llm_provider = llm_provider
        # Shared transcript: tool output must land in the same EventLog the
        # model replays on its next iteration. Without it the model only sees
        # its own narration and can never read a finished scan.
        self.log = event_log

    def _emit(self, event: dict):
        if self._event_sink:
            try:
                self._event_sink(event)
            except Exception:
                pass

    def execute_tool(self, name: str, args: dict, call_id: str, attempt_index: int = 0,
                     cancel=None) -> ToolResult:
        """Run a tool, wiring the progress hook when the registry takes one."""
        execute = self.registry.execute
        try:
            params = inspect.signature(execute).parameters
        except (TypeError, ValueError):
            params = {}
        extra = {"emit": self._emit, "call_id": call_id}
        if "on_progress" in params:
            extra["on_progress"] = self._progress_reporter(name, call_id, attempt_index)
        # Only long-running tools (the shell) declare `cancel`; the registry
        # forwards it on to them so they can kill their child process on Stop.
        if "cancel" in params and cancel is not None:
            extra["cancel"] = cancel
        return execute(name, args, **extra)

    def _progress_reporter(self, tool_name: str, call_id: str, attempt_index: int):
        """Build the `on_progress` hook a long-running tool can call."""
        def report(sample: dict) -> None:
            self._emit({
                "type": "tool_progress",
                "tool": tool_name,
                "call_id": call_id,
                "percent": round(float(sample.get("percent") or 0.0), 1),
                "nodes": int(sample.get("nodes") or 0),
                "bytes": int(sample.get("bytes") or 0),
                "queued": int(sample.get("queued") or 0),
                "elapsed": round(float(sample.get("elapsed") or 0.0), 2),
                "done": bool(sample.get("done")),
                "attempt": attempt_index,
            })
        return report

    def execute_all(
        self,
        tool_calls,
        tc_list: list,
        history: list[str],
        attempt_index: int = 0,
        sig_cache: dict[str, ToolResult] | None = None,
        loaded_tool_names: set[str] | None = None,
        cancel=None,
    ) -> list[dict]:
        """Execute all tool calls and return execution entries."""
        from concurrent.futures import ThreadPoolExecutor, as_completed

        entries: list[dict] = []
        calls = list(zip(tool_calls, tc_list))
        i = 0
        while i < len(calls):
            if cancel is not None and getattr(cancel, "cancelled", False):
                for pending, _ in calls[i:]:
                    if self.log is not None:
                        self.log.add_tool_result(
                            pending.id, pending.function.name,
                            "[cancelled by user]",
                            result_status="error", duration=0.0,
                        )
                raise AgentCancelled()

            tc, tc_info = calls[i]
            name = tc.function.name
            if name in _MUTATING_TOOLS:
                entry = self._execute_one(
                    tc, tc_info, history, attempt_index, sig_cache, loaded_tool_names, cancel
                )
                entries.append(entry)
                i += 1
                continue

            # batch of consecutive non-mutating
            batch = []
            j = i
            while j < len(calls):
                tc2, tc_info2 = calls[j]
                if tc2.function.name in _MUTATING_TOOLS:
                    break
                batch.append((j, tc2, tc_info2))
                j += 1

            if len(batch) <= 1:
                entry = self._execute_one(
                    calls[i][0], calls[i][1], history, attempt_index, sig_cache, loaded_tool_names, cancel
                )
                entries.append(entry)
                i += 1
                continue

            # parallel batch
            parsed_batch = []
            for idxb, tc_b, tc_info_b in batch:
                call_id_b = tc_info_b["id"]
                name_b = tc_b.function.name
                try:
                    args_b = json.loads(tc_b.function.arguments)
                except json.JSONDecodeError:
                    args_b = {}
                narrate_b = args_b.pop("narrate", None) if isinstance(args_b, dict) else None
                if isinstance(narrate_b, str) and narrate_b.strip():
                    self._emit({"type": "agent_message", "message": narrate_b.strip()})
                sig_b = f"{name_b}:{json.dumps(args_b, sort_keys=True, ensure_ascii=False, default=str)}"
                history.append(sig_b)
                self._emit({
                    "type": "tool_started",
                    "tool": name_b,
                    "args": args_b,
                    "attempt": attempt_index,
                    "call_id": call_id_b,
                })
                parsed_batch.append({
                    "idx": idxb,
                    "call_id": call_id_b,
                    "name": name_b,
                    "args": args_b,
                    "sig": sig_b,
                })

            def run_one(pb):
                name_b = pb["name"]
                args_b = pb["args"]
                call_id_b = pb["call_id"]
                sig_b = pb["sig"]
                cacheable_b = _is_cacheable(name_b)
                cached_b = sig_cache.get(sig_b) if (sig_cache is not None and cacheable_b) else None
                if cached_b is not None:
                    if name_b in ("read", "read_file") and cached_b.success:
                        try:
                            content = ""
                            if isinstance(cached_b.data, dict):
                                content = str(cached_b.data.get("content", "") or "")
                            if len(content) > 500:
                                cached_b = ToolResult(
                                    status="success",
                                    data={"note": "duplicate_suppressed"},
                                    summary="[System: Duplicate read suppressed — same read already in context above. Do not repeat identical read calls.]",
                                )
                        except Exception:
                            pass
                    return (pb, cached_b, 0.0, True)
                exec_start_b = time.time()
                try:
                    tool_result_b: ToolResult = self.execute_tool(
                        name_b, args_b, call_id_b, attempt_index, cancel=cancel,
                    )
                except Exception as e:
                    logger.warning(f"[TOOL_EXECUTOR] Tool '{name_b}' raised {type(e).__name__}: {e}")
                    available_b = ", ".join(sorted(getattr(self.registry, "_tools", {})))
                    tool_result_b = ToolResult(
                        status="error",
                        error=f"{type(e).__name__}: {e}. Available tools: {available_b}",
                    )
                dur_b = time.time() - exec_start_b
                tool_result_b.execution_time = dur_b
                return (pb, tool_result_b, dur_b, False)

            results_map = {}
            with ThreadPoolExecutor(max_workers=min(len(parsed_batch), 6)) as ex:
                futures = {ex.submit(run_one, pb): pb for pb in parsed_batch}
                for fut in as_completed(futures):
                    pb, tr, dur, was_cached = fut.result()
                    results_map[pb["idx"]] = (pb, tr, dur, was_cached)

            for idxb, tc_b, tc_info_b in batch:
                pb = results_map[idxb][0]
                tool_result_b = results_map[idxb][1]
                was_cached = results_map[idxb][3]
                self._finalize_tool_result(
                    pb["name"], pb["args"], pb["call_id"], pb["sig"],
                    tool_result_b, was_cached, attempt_index, sig_cache, loaded_tool_names
                )
                entries.append({
                    "call_id": pb["call_id"],
                    "tool": pb["name"],
                    "args": pb["args"],
                    "result": tool_result_b,
                })
            i = j

        return entries

    def _finalize_tool_result(self, name, args, call_id, sig, tool_result, was_cached, attempt_index, sig_cache, loaded_tool_names):
        cacheable = _is_cacheable(name)
        if (not was_cached) and sig_cache is not None and cacheable:
            sig_cache[sig] = tool_result
        if (not was_cached) and name in _MUTATING_TOOLS and sig_cache is not None:
            for key in list(sig_cache.keys()):
                if key.startswith(_READ_TOOL_PREFIXES):
                    sig_cache.pop(key, None)
        if name == "update_plan" and tool_result.success:
            self._emit({
                "type": "plan_updated",
                "plan": (tool_result.data or {}).get("steps"),
            })
        if name == "get_tools" and tool_result.success and loaded_tool_names is not None:
            try:
                data = tool_result.data or {}
                schemas = data.get("schemas")
                if isinstance(schemas, dict):
                    names = list(schemas.keys())
                else:
                    raw = data.get("tool_name", args.get("tool_name", ""))
                    names = [raw] if isinstance(raw, str) else list(raw or [])
                for loaded_name in names:
                    if loaded_name and loaded_name in self.registry._tools:
                        loaded_tool_names.add(loaded_name)
            except Exception:
                pass
        duration = 0.0 if was_cached else round(float(getattr(tool_result, "execution_time", 0.0) or 0.0), 3)
        self._emit({
            "type": "tool_finished",
            "tool": name,
            "status": tool_result.status,
            "duration": duration,
            "attempt": attempt_index,
            "call_id": call_id,
            "result": tool_result.to_dict(),
            **({"cached": True} if was_cached else {}),
        })
        if self.log is not None:
            result_text = self.format_result(tool_result)
            self.log.add_tool_result(
                call_id, name, result_text,
                tool_result.status, duration,
                summary=getattr(tool_result, "summary", None),
            )

    def _execute_one(self, tc, tc_info, history, attempt_index, sig_cache, loaded_tool_names, cancel):
        """Execute a single tool call (sequential path)."""
        call_id = tc_info["id"]
        name = tc.function.name
        try:
            args = json.loads(tc.function.arguments)
        except json.JSONDecodeError:
            logger.warning(
                f"[TOOL_EXECUTOR] Tool '{name}' had unparseable arguments, treating as empty: "
                f"{tc.function.arguments[:120]}"
            )
            args = {}
        narrate = args.pop("narrate", None)
        if isinstance(narrate, str) and narrate.strip():
            self._emit({"type": "agent_message", "message": narrate.strip()})
        sig = f"{name}:{json.dumps(args, sort_keys=True, ensure_ascii=False, default=str)}"
        history.append(sig)
        cacheable = _is_cacheable(name)
        cached = sig_cache.get(sig) if (sig_cache is not None and cacheable) else None
        if cached is not None:
            tool_result = cached
            if name in ("read", "read_file") and tool_result.success:
                try:
                    content = ""
                    if isinstance(tool_result.data, dict):
                        content = str(tool_result.data.get("content", "") or "")
                    if len(content) > 500:
                        tool_result = ToolResult(
                            status="success",
                            data={"note": "duplicate_suppressed"},
                            summary="[System: Duplicate read suppressed — same read already in context above. Do not repeat identical read calls.]",
                        )
                except Exception:
                    pass
            self._emit({
                "type": "tool_started",
                "tool": name,
                "args": args,
                "attempt": attempt_index,
                "call_id": call_id,
            })
            self._finalize_tool_result(name, args, call_id, sig, tool_result, True, attempt_index, sig_cache, loaded_tool_names)
            return {"call_id": call_id, "tool": name, "args": args, "result": tool_result}
        self._emit({
            "type": "tool_started",
            "tool": name,
            "args": args,
            "attempt": attempt_index,
            "call_id": call_id,
        })
        exec_start = time.time()
        try:
            tool_result: ToolResult = self.execute_tool(
                name, args, call_id, attempt_index, cancel=cancel,
            )
        except Exception as e:
            logger.warning(f"[TOOL_EXECUTOR] Tool '{name}' raised {type(e).__name__}: {e}")
            available = ", ".join(sorted(getattr(self.registry, "_tools", {})))
            tool_result = ToolResult(
                status="error",
                error=f"{type(e).__name__}: {e}. Available tools: {available}",
            )
        tool_result.execution_time = time.time() - exec_start
        self._finalize_tool_result(name, args, call_id, sig, tool_result, False, attempt_index, sig_cache, loaded_tool_names)
        return {"call_id": call_id, "tool": name, "args": args, "result": tool_result}

    def format_result(self, result: ToolResult) -> str:
        """Format tool result for the transcript (single cap lives in to_text)."""
        return result.to_text()