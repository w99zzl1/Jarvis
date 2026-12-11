import asyncio
import base64
import io
import logging
import os
import re
import threading
import time
import uuid
import soundfile as sf
from fastapi.responses import StreamingResponse

from server.event_bus import DONE, EventBus, sse_stream

from shared.llm_client import LLMClient
from shared.llm_client.api_key_manager import APIKeyManager
from agents.main.factory import create_agent, create_agent_with_planning
from agents.main.agent import AgentResult
from shared.execution_plan import ExecutionEvent, EventType
from server.conversations import store as conv_store
from shared.config_loader import get_tts_config

import config.main as config_main

log = logging.getLogger("server")

# Spoken replies are read aloud, so they must be short enough to listen to.
# This is appended to whatever system prompt the turn already uses; it applies
# only when the reply will be turned into speech (Voice Mode).
_VOICE_MODE_RULES = (
    "\n\n--- VOICE MODE ---\n"
    "This is a spoken conversation and your answer will be read aloud. Reply with "
    "one or two very short, natural sentences, and give the answer itself "
    "immediately. Do not use lists, markdown, headings, code blocks or tables, and "
    "do not narrate tools, searches or plans. If asked to find a file or a path, "
    "name the file and its folder in plain words instead of dumping a long "
    "technical report. If the request is ambiguous, answer the most useful "
    "interpretation instead of asking a question.\n"
    "---_END_VOICE_MODE---"
)


def _voice_system_prompt(system_prompt: str, voice_mode: bool) -> str:
    """Add the two-sentence spoken-answer contract for Voice Mode turns."""
    base = system_prompt or ""
    if not voice_mode or "--- VOICE MODE ---" in base:
        return base
    return base + _VOICE_MODE_RULES


# Split after real sentence punctuation followed by a new sentence. Decimal
# points, version numbers and abbreviations ("т. е.") stay intact because the
# next character is not a capital letter or digit.
_SENTENCE_BREAK = re.compile(r"(?<=[.!?…])\s+(?=[A-ZА-ЯЁ0-9«\"(])")

# A path or a filename extension means the reply is technical: cutting it by
# sentence could remove a directory or a file name, so it is never clamped.
_FILE_OR_PATH = re.compile(
    r"(?:[A-Za-z]:[\\/]|\\\\[^ \n]+|\.(?:mp4|mp3|wav|exe|msi|txt|pdf|docx?|"
    r"xlsx?|pptx?|png|jpe?g|gif|webp|zip|rar|7z|tar|gz|py|js|ts|tsx|json|md|"
    r"html?|css|pyd|dll|iso|mkv|avi|mov|flac|ogg)\b)",
    re.IGNORECASE,
)


def _voice_answer(text: str) -> str:
    """Hard cap a spoken answer at two sentences, but never cut a path.

    The prompt is not a guarantee. Prose is clamped to the first two sentences;
    if the reply contains a drive path or a filename extension it is returned
    whole, because a sentence split there could truncate a file name or folder.
    History keeps the full agent output either way.
    """
    clean = " ".join((text or "").split())
    if not clean:
        return ""
    if _FILE_OR_PATH.search(clean):
        return clean
    parts = _SENTENCE_BREAK.split(clean)
    return " ".join(parts[:2])



# Silero is the only TTS engine. The model is loaded lazily and only when a
# request explicitly asks for spoken output (main-agent voice mode).
_tts_model = None
_tts_model_signature: tuple | None = None
_tts_failed_signature: tuple | None = None


def _get_tts_config() -> dict:
    """Read TTS config from the shared app config on every synthesis.

    The frontend/Rust side can rewrite api_keys.json without going through the
    Python settings endpoint, so caching this dict here would silently keep an
    old voice after the user changed it.
    """
    return get_tts_config()


def _tts_signature(config: dict) -> tuple:
    return (
        config.get("provider"),
        config.get("model_id"),
        config.get("language"),
        config.get("speaker"),
        config.get("sample_rate"),
        config.get("device"),
    )


def _tts_is_available(config: dict) -> bool:
    if config.get("provider", "silero") != "silero":
        log.warning("[TTS] provider %r is not supported; audio will be silent",
                    config.get("provider"))
        return False
    if config.get("enabled", True) is False:
        log.info("[TTS] disabled in config; audio will be silent")
        return False
    return True


def _get_tts_model(config: dict | None = None):
    """Load (and cache per config) the local Silero model."""
    global _tts_model, _tts_model_signature, _tts_failed_signature
    config = config or _get_tts_config()
    if not _tts_is_available(config):
        return None

    signature = _tts_signature(config)
    if _tts_model is not None and _tts_model_signature == signature:
        return _tts_model
    if _tts_failed_signature == signature:
        return None

    try:
        from silero_tts.silero_tts import SileroTTS
        model = SileroTTS(
            model_id=config.get("model_id", "v4_ru"),
            language=config.get("language", "ru"),
            speaker=config.get("speaker", "aidar"),
            sample_rate=config.get("sample_rate", 48000),
            device=config.get("device", "cpu"),
        )
    except Exception as e:
        log.warning(f"[TTS] silero-tts unavailable, audio will be silent: {e}")
        _tts_failed_signature = signature
        return None

    _tts_model = model
    _tts_model_signature = signature
    _tts_failed_signature = None
    log.info(f"[TTS] Silero {config.get('model_id')} loaded (speaker={config.get('speaker')}, lang={config.get('language')})")
    return model


def _invalidate_tts_model():
    """Force reload of the TTS model (called after settings changes)."""
    global _tts_model, _tts_model_signature, _tts_failed_signature
    _tts_model = None
    _tts_model_signature = None
    _tts_failed_signature = None


def _tts_text(text: str) -> str:
    """Flatten model markdown before speech synthesis.

    The prompt asks for plain text, but smaller/NIM models still emit headings,
    bold and code fences. The chat keeps markdown for display, so the reliable
    place to enforce the TTS contract is here, at the synthesis boundary.
    """
    if not text:
        return text
    plain = re.sub(r"```.*?```", " ", text, flags=re.DOTALL)
    plain = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", plain)
    plain = re.sub(r"(?m)^\s{0,3}#{1,6}\s*", "", plain)
    plain = re.sub(r"(?m)^\s*[-*+]\s+", "", plain)
    plain = re.sub(r"(?m)^\s*\d+\.\s+", "", plain)
    plain = plain.replace("**", "").replace("__", "").replace("`", "")
    plain = re.sub(r"(?m)^\s+$", "", plain)
    plain = re.sub(r"\n\s*\n\s*\n+", "\n\n", plain)
    return plain.strip()


def _synthesize_tts(
    text: str,
    voice_mode: bool = False,
    config: dict | None = None,
) -> str | None:
    """Generate speech in memory and return base64-encoded WAV audio.

    Called only for main-agent turns that explicitly requested spoken output.
    Silero writes audio directly into RAM — no temporary files on disk.

    ``config`` overrides the saved TTS config; the settings window uses it to
    audition a voice before persisting the change.
    """
    if not voice_mode:
        return None
    config = config or _get_tts_config()
    if not _tts_is_available(config):
        return None

    text = _tts_text(text)
    if not text:
        log.warning("[TTS] empty text, skipping synthesis")
        return None
    model = _get_tts_model(config)
    if model is None:
        log.warning("[TTS] model unavailable, audio will be silent")
        return None
    try:
        import numpy as np

        # Generate audio directly in memory - no temporary file on disk
        audio_tensor = model.tts_model.apply_tts(
            text=text,
            speaker=model.speaker,
            sample_rate=model.sample_rate,
            put_accent=model.put_accent,
            put_yo=model.put_yo,
        )
        audio_np = (
            audio_tensor.numpy()
            if hasattr(audio_tensor, "numpy")
            else np.asarray(audio_tensor)
        )

        buffer = io.BytesIO()
        sf.write(buffer, audio_np, model.sample_rate, format="WAV")
        data = buffer.getvalue()
        if data:
            b64 = base64.b64encode(data).decode("ascii")
            log.info(f"[TTS] synthesized {len(data)} bytes ({len(text)} chars)")
            return b64
        log.warning("[TTS] empty audio output")
    except Exception as e:
        log.warning(f"[TTS] synthesis failed: {e}")
    return None


# Shown by the "Прослушать" button in the settings window. Keep them short:
# the first call also loads the Silero model, which takes a few seconds.
PREVIEW_TEXT = {
    "ru": "Привет! Я Джарвис. Так звучит мой голос.",
    "en": "Hello, I am Jarvis. This is how my voice sounds.",
}


def synthesize_preview(text: str | None = None, config: dict | None = None) -> str | None:
    """Synthesize a short sample with an explicit config (or the saved one)."""
    cfg = config if isinstance(config, dict) else _get_tts_config()
    language = str(cfg.get("language") or "ru").lower()
    sample = (text or "").strip() or PREVIEW_TEXT.get(language, PREVIEW_TEXT["ru"])
    return _synthesize_tts(sample, voice_mode=True, config=cfg)


def _map_to_sse_event(internal_event: dict) -> dict | None:
    etype = internal_event.get("type")
    
    # Internal events (retry instructions, etc.) are needed for LLM context
    # but must never reach the UI as visible messages.
    if internal_event.get("internal"):
        return None
    
    # New Execution Plan Events
    if etype == "plan_created":
        return {
            "type": "plan_created",
            "plan": internal_event.get("plan"),
        }
    if etype == "plan_updated":
        return {
            "type": "plan_updated",
            "plan": internal_event.get("plan"),
        }
    if etype == "task_started":
        return {
            "type": "task_started",
            "task": internal_event.get("task"),
            "plan": internal_event.get("plan"),
        }
    if etype == "task_completed":
        return {
            "type": "task_completed",
            "task": internal_event.get("task"),
            "plan": internal_event.get("plan"),
        }
    if etype == "task_failed":
        return {
            "type": "task_failed",
            "task": internal_event.get("task"),
            "plan": internal_event.get("plan"),
            "error": internal_event.get("error"),
        }
    if etype == "tool_progress":
        # Streamed from a long-running tool's own threads (the native disk
        # scanner), so the UI keeps moving while the tool is still working.
        return {
            "type": "tool_progress",
            "tool": internal_event.get("tool_name") or internal_event.get("tool"),
            "call_id": internal_event.get("call_id"),
            "percent": internal_event.get("percent"),
            "nodes": internal_event.get("nodes"),
            "bytes": internal_event.get("bytes"),
            "queued": internal_event.get("queued"),
            "elapsed": internal_event.get("elapsed"),
            "done": internal_event.get("done"),
        }
    if etype == "tool_started":
        return {
            "type": "tool_started",
            "tool": internal_event.get("tool") or internal_event.get("tool_name"),
            "args": internal_event.get("args") or internal_event.get("tool_args"),
            "task_id": internal_event.get("task_id"),
            "call_id": internal_event.get("call_id"),
        }
    if etype == "tool_finished":
        # The agent emits `tool_finished`; the UI keys off `tool_completed`.
        # Without this translation the activity row stayed "running"
        # forever, because nothing ever closed it.
        return {
            "type": "tool_completed",
            "tool": internal_event.get("tool") or internal_event.get("tool_name"),
            "status": internal_event.get("status"),
            "duration": internal_event.get("duration"),
            "result": internal_event.get("result") or internal_event.get("tool_result"),
            "task_id": internal_event.get("task_id"),
            "call_id": internal_event.get("call_id"),
        }
    if etype == "tool_output":
        return {
            "type": "tool_output",
            "tool": internal_event.get("tool") or internal_event.get("tool_name"),
            "call_id": internal_event.get("call_id"),
            "output": internal_event.get("output"),
            "done": internal_event.get("done", False),
        }
    if etype == "execution_error":
        return {
            "type": "execution_error",
            "error": internal_event.get("error"),
            "task_id": internal_event.get("task_id"),
        }
    if etype == "execution_completed":
        return {
            "type": "execution_completed",
            "message": internal_event.get("message"),
            "plan": internal_event.get("plan"),
        }
    if etype == "agent_message":
        return {
            "type": "agent_message",
            "message": internal_event.get("message"),
        }
    if etype == "stream":
        return {
            "type": "stream",
            "text": internal_event.get("text", ""),
            "iteration": internal_event.get("iteration", 0),
        }
    
    # Legacy events from Agent
    if etype == "llm_responded":
        preview = internal_event.get("thought_preview", "")
        if preview:
            return {"type": "thought", "preview": preview}
        return None
    if etype == "attempt_started":
        return {
            "type": "progress",
            "phase": "attempt",
            "detail": f"Attempt {internal_event.get('attempt')}",
        }
    return None


async def chat_stream(user_input: str, api_keys=None,
                          api_key: str | None = None, system_prompt: str = "",
                          primary_model: str = "openai/gpt-oss-120b",
                          primary_provider: str = "groq",
                          vision_model: str | None = None,
                          config=None,
                           use_planning: bool = False,
                          primary_spec=None,
                         conversation_id=None,
                         attachments=None,
                         synthesize_speech: bool = False,
                         voice_mode: bool = False):
    """POST /chat/stream — streaming SSE endpoint for Main Jarvis (WITH EXPLICIT PROVIDERS)."""
    if primary_spec:
        from server.main import resolve_stream_models
        primary_model, primary_provider = resolve_stream_models(
            primary_spec=primary_spec,
            primary_model=primary_model,
            primary_provider=primary_provider,
            api_keys=api_keys,
        )
    from shared.cancellation import registry as cancel_registry

    # The turn's cancellation flag, shared with /agent/stop and with the bus:
    # a client disconnect (aborted fetch, closed tab) closes the bus, which
    # cancels the turn even if the explicit stop request never arrived.
    cid = conversation_id or str(uuid.uuid4())
    cancel_token = cancel_registry.register(cid)
    # Bounded and lossy for progress ticks: the native scanner's threads push
    # through here while holding the GIL, so this must never block or grow.
    bus = EventBus(on_close=cancel_token.cancel)

    def run_agent():
        try:
            history = conv_store.load(cid)

            # Build user message with attachment context
            # Images are embedded as base64 data URLs so Gemini Vision can see them natively.
            user_content: list[dict] = [{"type": "text", "text": user_input}]
            if attachments:
                att_lines = []
                for a in attachments:
                    path = a.get("path", "")
                    name = a.get("name", "file")
                    mime = a.get("mime", "application/octet-stream")
                    size = a.get("size", 0)
                    is_image = mime.startswith("image/")
                    if is_image and path and os.path.exists(path):
                        try:
                            import base64
                            with open(path, "rb") as f:
                                b64 = base64.b64encode(f.read()).decode("ascii")
                            data_url = f"data:{mime};base64,{b64}"
                            user_content.append(
                                {"type": "image_url", "image_url": {"url": data_url}}
                            )
                            att_lines.append(
                                f"- {name} (изображение, {size} байт) — прикреплено как изображение"
                            )
                        except Exception as e:
                            log.warning(f"[CHAT] Failed to embed image {path}: {e}")
                            att_lines.append(
                                f"- {name} ({mime}, {size} байт) — не удалось встроить: {e}"
                            )
                    else:
                        att_lines.append(
                            f"- {name} ({mime}, {size} байт) по пути {path}"
                        )
                if att_lines:
                    att_context = "\n".join(att_lines)
                    user_content[0]["text"] = (
                        f"{user_input}\n\n--- Прикреплённые файлы ---\n{att_context}\n"
                        "---_END_ATTACHMENTS---\n"
                    )

            # Persist the user turn immediately so it survives a crash
            conv_store.save(cid, history + [{"role": "user", "content": user_content}])

            last_save = [0.0]
            _HIGH_FREQ = {"stream", "tool_progress"}

            def saving_sink(event):
                etype = event.get("type")
                now = time.time()
                if etype in _HIGH_FREQ and (now - last_save[0]) < 0.5:
                    bus.push(event)
                    return
                try:
                    conv_store.save(cid, agent.log.events)
                except Exception:
                    pass
                last_save[0] = now
                bus.push(event)

            if use_planning:
                agent, execution_manager = create_agent_with_planning(
                    api_keys=api_keys,
                    api_key=api_key,
                    system_prompt=_voice_system_prompt(
                        system_prompt or config_main.SYSTEM_PROMPT, voice_mode
                    ),
                    primary_model=primary_model,
                    primary_provider=primary_provider,
                    vision_model=vision_model,
                    config=config,
                    event_sink=bus.push,
                    base_url=None,
                )
                agent.set_event_sink(saving_sink)
                agent.set_cancel_token(cancel_token)
                result: AgentResult = agent.run(user_content)
                conv_store.save(cid, agent.log.events)
                reply_text = (
                    _voice_answer(result.output or "")
                    if voice_mode
                    else (result.output or "")
                )
                _tts_audio = _synthesize_tts(reply_text, synthesize_speech)
                log.info(f"[CHAT] final audio={'present' if _tts_audio else 'silent'} for reply len={len(reply_text)}")
                bus.push({
                    "type": "final",
                    "reply": reply_text,
                    "audio": _tts_audio,
                    "success": result.success,
                    "state": result.state,
                    "iterations": result.iterations,
                    "tool_calls": result.tool_calls_total,
                    "trace_id": result.trace_id,
                    "model_used": result.model_used,
                    "attempts": result.attempts,
                    "verification_status": result.verification_status,
                    "verification_reason": result.verification_reason,
                    "error": result.error,
                    "conversation_id": cid,
                })
            else:
                agent = create_agent(
                    api_keys=api_keys,
                    api_key=api_key,
                    system_prompt=_voice_system_prompt(
                        system_prompt or config_main.SYSTEM_PROMPT, voice_mode
                    ),
                    primary_model=primary_model,
                    primary_provider=primary_provider,
                    vision_model=vision_model,
                    config=config,
                    event_sink=bus.push,
                )
                agent.set_event_sink(saving_sink)
                agent.set_cancel_token(cancel_token)
                agent.load_history(history)
                result: AgentResult = agent.run(user_content)
                conv_store.save(cid, agent.log.events)
                reply_text = (
                    _voice_answer(result.output or "")
                    if voice_mode
                    else (result.output or "")
                )
                _tts_audio = _synthesize_tts(reply_text, synthesize_speech)
                log.info(f"[CHAT] final audio={'present' if _tts_audio else 'silent'} for reply len={len(reply_text)}")
                bus.push({
                    "type": "final",
                    "reply": reply_text,
                    "audio": _tts_audio,
                    "success": result.success,
                    "state": result.state,
                    "iterations": result.iterations,
                    "tool_calls": result.tool_calls_total,
                    "trace_id": result.trace_id,
                    "model_used": result.model_used,
                    "attempts": result.attempts,
                    "verification_status": result.verification_status,
                    "verification_reason": result.verification_reason,
                    "error": result.error,
                    "conversation_id": cid,
                })
        except Exception as e:
            log.exception("[STREAM] Chat error")
            bus.push({"type": "final", "error": str(e), "reply": None,
                      "success": False, "state": "failed", "iterations": 0,
                      "tool_calls": 0, "trace_id": None, "model_used": "unknown",
                      "verification_status": None, "verification_reason": None,
                      "conversation_id": cid})
        finally:
            cancel_registry.unregister(cid, cancel_token)
            from shared import agent_job

            agent_job.cleanup_job(cid)
            bus.push({"type": DONE})

    # Send handshake event first with schema version
    from server.event_bus import make_handshake_event
    bus.push(make_handshake_event())

    thread = threading.Thread(target=run_agent, daemon=True)
    thread.start()

    return StreamingResponse(sse_stream(bus, _map_to_sse_event),
                             media_type="text/event-stream")


def chat_route(user_input: str, api_keys=None,
                api_key: str = None, system_prompt: str = "",
                primary_model: str = "openai/gpt-oss-120b",
                primary_provider: str = "groq",
                vision_model: str | None = None,
                config=None,
                conversation_id=None,
                attachments=None,
                synthesize_speech: bool = False,
                voice_mode: bool = False) -> dict:
    """Handle /chat request (WITH EXPLICIT PROVIDERS)."""
    cid = conversation_id or str(uuid.uuid4())
    history = conv_store.load(cid)

    # Build user message with attachment context
    # Images are embedded as base64 data URLs so Gemini Vision can see them natively.
    user_content: list[dict] = [{"type": "text", "text": user_input}]
    if attachments:
        att_lines = []
        for a in attachments:
            path = a.get("path", "")
            name = a.get("name", "file")
            mime = a.get("mime", "application/octet-stream")
            size = a.get("size", 0)
            is_image = mime.startswith("image/")
            if is_image and path and os.path.exists(path):
                try:
                    import base64
                    with open(path, "rb") as f:
                        b64 = base64.b64encode(f.read()).decode("ascii")
                    data_url = f"data:{mime};base64,{b64}"
                    user_content.append(
                        {"type": "image_url", "image_url": {"url": data_url}}
                    )
                    att_lines.append(
                        f"- {name} (изображение, {size} байт) — прикреплено как изображение"
                    )
                except Exception as e:
                    log.warning(f"[CHAT ROUTE] Failed to embed image {path}: {e}")
                    att_lines.append(
                        f"- {name} ({mime}, {size} байт) — не удалось встроить: {e}"
                    )
            else:
                att_lines.append(
                    f"- {name} ({mime}, {size} байт) по пути {path}"
                )
        if att_lines:
            att_context = "\n".join(att_lines)
            user_content[0]["text"] = (
                f"{user_input}\n\n--- Прикреплённые файлы ---\n{att_context}\n"
                "---_END_ATTACHMENTS---\n"
            )

    # Persist the user turn immediately so it survives a crash.
    conv_store.save(cid, history + [{"role": "user", "content": user_content}])

    agent = create_agent(
        api_keys=api_keys,
        api_key=api_key,
        system_prompt=_voice_system_prompt(
            system_prompt or config_main.SYSTEM_PROMPT, voice_mode
        ),
        primary_model=primary_model,
        primary_provider=primary_provider,
        vision_model=vision_model,
        config=config,
    )

    result: AgentResult = agent.run(user_content)
    conv_store.save(cid, agent.log.events)
    reply_text = (
        _voice_answer(result.output or "")
        if voice_mode
        else (result.output or "")
    )

    return {
        "success": result.success,
        "output": reply_text,
        "reply": reply_text,
        "audio": _synthesize_tts(reply_text, synthesize_speech),
        "tool_calls": None,
        "state": result.state,
        "trace_id": result.trace_id,
        "error": result.error,
        "model_used": result.model_used,
        "attempts": result.attempts,
        "verification_status": result.verification_status,
        "verification_reason": result.verification_reason,
        "attempt_status": result.attempt_status,
        "conversation_id": cid,
    }
