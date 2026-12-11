import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  playAudioFromBase64,
  stopAudioPlayback,
  sendCodeChatStreaming,
  sendMainChatStreaming,
  setConfig,
  getConfig,
  DEFAULT_TTS_CONFIG,
  fetchCodeTools,
  fetchConversations,
  fetchConversation,
  deleteConversation,
  stopAgent,
  type AppConfig,
  type CodeToolInfo,
  type ConversationSummary,
  type ConversationEvent,
  type StreamEvent,
  type FileAttachment,
  uploadFiles,
} from "./api";
import type { ProviderId } from "./models";
import type { StreamEvent as TaskStreamEvent } from "./components/TaskList";
export type { FileAttachment } from "./api";

import {
  useChatStore,
  getChatState,
  setMessages,
  addMessage,
  updateMessage,
  setTaskEvents,
  setConversationId,
  setConfig as setConfigStore,
  setHistory,
  setHistoryLoading,
  setTools,
  setRateLimitState,
  setIsExecuting,
  setLoading,
  resetChat,
} from "./chatStore";

export interface ActivityEntry {
  id: number;
  kind: "say" | "tool";
  text: string;
  status: "running" | "done" | "failed";
  /** ms — filled in when a tool call finishes */
  duration?: number;
  /** Live progress of a long-running tool, e.g. the disk scanner. */
  progress?: ToolProgress;
  /** Backend id of the tool call, when it sent one. */
  callId?: string;
  /** The exact command that was run (shell tools). */
  command?: string;
  /** Tool output / stdout (shell tools). */
  output?: string;
  /** Tool name for re-running / debugging. */
  tool?: string;
  /** Iteration index for multi-turn tool calls. */
  iteration?: number;
}

export interface ToolProgress {
  /** Simple mode: current/total for determinate progress. */
  current?: number;
  total?: number;
  label?: string;
  /** Streamed mode: the richer payload of `tool_progress` events. */
  percent?: number;
  nodes?: number;
  bytes?: number;
  queued?: number;
  elapsed?: number;
}

export interface Message {
  id: number;
  role: "user" | "assistant";
  text: string;
  parts?: string[];
  activity?: ActivityEntry[];
  /** How a user message was entered, so the log can label VOICE vs TEXT. */
  source?: "voice" | "text";
  createdAt: number;
  /** total round-trip in ms, filled when the reply lands */
  latencyMs?: number;
  /** Attachments (images/files) attached to this message */
  attachments?: FileAttachment[];
  /** Backend/network failure, rendered separately (red) from the reply text. */
  error?: string;
}

const TOOL_LABELS: Record<string, string> = {
  read_file: "чтение файла",
  write_file: "запись файла",
  edit_file: "правка файла",
  update_plan: "обновление плана",
  shell: "команда",
  web_search: "веб-поиск",
  list_dir: "список файлов",
  glob: "поиск файлов",
  grep: "поиск в файлах",
  run_powershell: "PowerShell",
  run_cmd: "CMD",
  apply_patch: "применение патча",
  task_tool: "подзадача",
  fetch: "загрузка",
  list_files: "список файлов",
  read_tool: "чтение",
  write_tool: "запись",
  edit_tool: "правка",
  glob_tool: "поиск файлов",
  grep_tool: "поиск в файлах",
  shell_tool: "команда",
  task_tool_tool: "подзадача",
};

function describeTool(name: string, args: Record<string, unknown>): string {
  const base = TOOL_LABELS[name] || name;
  if (name === "read_file" || name === "read_tool") {
    const p = args.path as string | undefined;
    return p ? `${base}: ${p}` : base;
  }
  if (name === "write_file" || name === "write_tool") {
    const p = args.path as string | undefined;
    return p ? `${base}: ${p}` : base;
  }
  if (name === "edit_file" || name === "edit_tool") {
    const p = args.path as string | undefined;
    return p ? `${base}: ${p}` : base;
  }
  if (name === "shell" || name === "shell_tool" || name === "run_powershell" || name === "run_cmd") {
    const cmd = args.command as string | undefined;
    return cmd ? `${base}: ${cmd.slice(0, 80)}` : base;
  }
  if (name === "glob" || name === "glob_tool") {
    const pattern = args.pattern as string | undefined;
    return pattern ? `${base}: ${pattern}` : base;
  }
  if (name === "grep" || name === "grep_tool") {
    const pattern = args.pattern as string | undefined;
    return pattern ? `${base}: ${pattern}` : base;
  }
  if (name === "list_dir" || name === "list_files") {
    const p = args.path as string | undefined;
    return p ? `${base}: ${p}` : base;
  }
  if (name === "web_search") {
    const q = args.query as string | undefined;
    return q ? `${base}: ${q.slice(0, 60)}` : base;
  }
  if (name === "task_tool" || name === "task_tool_tool") {
    const desc = args.description as string | undefined;
    return desc ? `${base}: ${desc.slice(0, 60)}` : base;
  }
  if (name === "apply_patch") {
    const p = args.path as string | undefined;
    return p ? `${base}: ${p}` : base;
  }
  return base;
}

export function cleanText(text: string): string {
  return text
    .replace(/^```\w*\n?/, "")
    .replace(/\n?```$/, "")
    .trim();
}

function fmtAgo(ts: number): string {
  const secs = Math.floor((Date.now() - ts) / 1000);
  if (secs < 60) return "только что";
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins} м назад`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} ч назад`;
  const days = Math.floor(hours / 24);
  return `${days} д назад`;
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
}

function pendingProgress(toolName: string): ToolProgress | undefined {
  if (toolName === "list_dir" || toolName === "glob" || toolName === "grep" || toolName === "shell" || toolName === "run_powershell" || toolName === "run_cmd") {
    return { current: 0, total: 100, label: "working…" };
  }
  return undefined;
}

type QueuedVoiceSend = {
  text: string;
  attachments: FileAttachment[];
  synthesizeSpeech: boolean;
  voiceMode: boolean;
};

type HandleSendFn = (
  raw?: string,
  attachmentsOverride?: FileAttachment[],
  source?: "voice" | "text",
  synthesizeSpeech?: boolean,
  voiceMode?: boolean,
  force?: boolean,
) => Promise<void>;

export function useChat(onSpeaking?: (v: boolean) => void, agentType: "main" | "code" = "main") {
  const store = useChatStore(agentType);

  // Local refs for async operations
  const abortRef = useRef<AbortController | null>(null);
  const liveIdRef = useRef<number | null>(null);
  const rateLimitIntervalRef = useRef<number | null>(null);
  // A spoken phrase that arrived while a turn was still running. Exactly one is
  // kept: the newest utterance wins, and the running turn's finally block
  // starts it after clearing `loading` (no polling, no lost sends).
  const queuedVoiceRef = useRef<QueuedVoiceSend | null>(null);
  const handleSendRef = useRef<HandleSendFn | null>(null);
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<FileAttachment[]>([]);

  // Load config on mount
  useEffect(() => {
    let mounted = true;
    getConfig().then((cfg) => {
      if (mounted) {
        setConfigStore(agentType, cfg);
      }
    });
    return () => { mounted = false; };
  }, [agentType]);

  // The settings window is a separate webview and saves the shared provider key
  // through Rust. Reload our config copy so a newly added Groq key is visible
  // in the chat model picker without restarting.
  useEffect(() => {
    const unlisten = listen("config-changed", () => {
      getConfig()
        .then((cfg) => setConfigStore(agentType, cfg))
        .catch(() => {});
    });
    return () => {
      unlisten.then((stop) => stop());
    };
  }, [agentType]);

  // Load tools for code agent
  useEffect(() => {
    if (agentType !== "code") return;
    let mounted = true;
    fetchCodeTools().then((tools) => {
      if (mounted) setTools(agentType, tools);
    });
    return () => { mounted = false; };
  }, [agentType]);

  const loadConfig = useCallback(async () => {
    const cfg = await getConfig();
    setConfigStore(agentType, cfg);
  }, [agentType]);

  const refreshHistory = useCallback(async () => {
    setHistoryLoading(agentType, true);
    try {
      const hist = await fetchConversations();
      setHistory(agentType, hist);
    } finally {
      setHistoryLoading(agentType, false);
    }
  }, [agentType]);

  const loadConversation = useCallback(async (id: string) => {
    const events = await fetchConversation(id);
    const replayed = events
      .filter((e) => !e.internal && (e.type === "user_message" || e.type === "agent_message" || e.type === "tool_started" || e.type === "tool_output"))
      .map((e, idx) => {
        if (e.type === "user_message") {
          return {
            id: idx + 1,
            role: "user" as const,
            text: e.message || "",
            createdAt: e.timestamp || Date.now(),
            source: e.source as "voice" | "text" | undefined,
          } as Message;
        }
        if (e.type === "agent_message") {
          return {
            id: idx + 1,
            role: "assistant" as const,
            text: e.message || "",
            createdAt: e.timestamp || Date.now(),
          } as Message;
        }
        return null;
      })
      .filter((m): m is Message => m !== null);

    setMessages(agentType, replayed);
    setConversationId(agentType, id);
  }, [agentType]);

  const removeConversation = useCallback(async (id: string) => {
    await deleteConversation(id);
    await refreshHistory();
    if (store.conversationId === id) {
      resetChat(agentType);
    }
  }, [agentType, refreshHistory, store.conversationId]);

  const handleSend = useCallback(
    async (
      raw?: string,
      attachmentsOverride?: FileAttachment[],
      source: "voice" | "text" = "text",
      synthesizeSpeech: boolean = source === "voice",
      voiceMode: boolean = source === "voice",
      force = false,
    ) => {
      const text = (raw ?? input).trim();
      // Callers either pass already-uploaded attachments explicitly (they own
      // the upload) or rely on the hook's own attachment state.
      const sendAttachments = attachmentsOverride ?? attachments;
      if (!text && sendAttachments.length === 0) return;
      // Read the live store: a queued send is started from the previous turn's
      // finally block, when this render's closure can be one turn behind.
      const live = getChatState(agentType);
      if (live.loading && !force) {
        // Spoken input must never be silently dropped just because the previous
        // answer is still finishing (often its TTS playback). Remember the
        // newest phrase, interrupt that turn and silence it; its finally block
        // starts the queued send as soon as `loading` is cleared.
        if (source !== "voice") return;
        queuedVoiceRef.current = {
          text,
          attachments: sendAttachments,
          synthesizeSpeech,
          voiceMode,
        };
        abortRef.current?.abort();
        abortRef.current = null;
        stopAudioPlayback();
        stopAgent(live.conversationId).catch(() => {});
        return;
      }

      const startedAt = performance.now();
      const toolStartTimes = new Map<number, number>();

      let pendingTick: number | null = null;
      let currentIter = 0;

      const appendActivity = (
        msgId: number,
        update: (prev: ActivityEntry[]) => ActivityEntry[],
      ) => {
        updateMessage(agentType, msgId, (m) => ({
          ...m,
          activity: update(m.activity || []),
        }));
      };

      const controller = new AbortController();
      abortRef.current = controller;
      liveIdRef.current = live.messages.length + 1;
      const liveId = liveIdRef.current;

      setLoading(agentType, true);
      setIsExecuting(agentType, true);
      setRateLimitState(agentType, { phase: null, wait_seconds: 0, message: "", cancelled: false });

      const userMsg: Message = {
        id: liveId,
        role: "user",
        text,
        createdAt: Date.now(),
        source,
        attachments: sendAttachments.length > 0 ? [...sendAttachments] : undefined,
      };
      addMessage(agentType, userMsg);
      setInput("");
      // Only clear the hook-owned state; an override belongs to the caller.
      if (!attachmentsOverride) setAttachments([]);

      const assistantId = liveId + 1;
      const assistantMsg: Message = {
        id: assistantId,
        role: "assistant",
        text: "",
        createdAt: Date.now(),
        activity: [],
      };
      addMessage(agentType, assistantMsg);

      const closeTool = (
        callId: string | undefined,
        patch: Partial<ActivityEntry>,
      ) => {
        appendActivity(assistantId, (activity) => {
          let idx = -1;
          for (let i = activity.length - 1; i >= 0; i--) {
            const entry = activity[i];
            if (entry.kind !== "tool" || entry.status !== "running") continue;
            if (callId && entry.callId !== callId) continue;
            idx = i;
            break;
          }
          if (idx === -1) return activity;
          const next = [...activity];
          const entry = next[idx];
          const started = toolStartTimes.get(entry.id);
          next[idx] = {
            ...entry,
            ...patch,
            duration:
              patch.status === "running"
                ? entry.duration
                : patch.duration ??
                  (started ? Math.round(performance.now() - started) : undefined),
            progress: patch.status === "running" ? patch.progress : undefined,
          };
          return next;
        });
      };

      try {
        const primary = live.config.selected_primary ?? undefined;

        const onEvent = (ev: StreamEvent) => {
          const raw = ev as any;
          const type = raw.type as string;
          if (raw.internal) return;

          if (type === "plan_updated" || type === "plan_created") {
            setTaskEvents(agentType, (prev) => [
              ...prev,
              ev as unknown as TaskStreamEvent,
            ]);
            return;
          }

          if (type === "agent_message" && typeof raw.message === "string") {
            const msg = (raw.message as string).trim();
            if (msg) {
              appendActivity(assistantId, (a) => [
                ...a,
                {
                  id: a.length ? a[a.length - 1].id + 1 : 1,
                  kind: "say",
                  text: msg,
                  status: "done",
                },
              ]);
            }
            return;
          }

          if (type === "tool_started") {
            const toolName = (raw.tool || raw.tool_name || "") as string;
            const args = (raw.args || {}) as Record<string, unknown>;
            const callId = raw.call_id as string | undefined;
            const label = describeTool(toolName, args);
            appendActivity(assistantId, (a) => {
              const id = a.length ? a[a.length - 1].id + 1 : 1;
              toolStartTimes.set(id, performance.now());
              return [
                ...a,
                {
                  id,
                  kind: "tool",
                  text: label,
                  status: "running",
                  progress: pendingProgress(toolName),
                  callId,
                  tool: toolName,
                  iteration: currentIter,
                  command:
                    toolName === "run_powershell" ||
                    toolName === "run_cmd" ||
                    toolName === "shell"
                      ? (args.command as string | undefined)
                      : undefined,
                },
              ];
            });
            return;
          }

          if (type === "tool_progress") {
            const percent = Number(raw.percent ?? 0);
            closeTool(raw.call_id, {
              status: "running",
              progress: { current: percent, total: 100, label: "working…" },
            });
            return;
          }

          // The backend translates `tool_finished` to `tool_completed`; the
          // row must be closed here or it stays "running" forever.
          if (type === "tool_completed") {
            const result = (raw.result || {}) as Record<string, any>;
            const ok = (raw.status || result.status) === "success";
            const detail =
              result.error ||
              result.text ||
              result.summary ||
              (result.data ? JSON.stringify(result.data) : "");
            closeTool(raw.call_id, {
              status: ok ? "done" : "failed",
              output: String(detail ?? "").slice(0, 4000),
              duration:
                typeof raw.duration === "number"
                  ? Math.round(raw.duration * 1000)
                  : undefined,
            });
            return;
          }

          // Legacy producers: streamed partial output / explicit failure.
          if (type === "tool_output") {
            closeTool(raw.call_id, {
              status: "running",
              output: String(raw.output ?? "").slice(-4000),
            });
            return;
          }
          if (type === "tool_failed") {
            closeTool(raw.call_id, {
              status: "failed",
              output: String(raw.error ?? "Tool failed"),
            });
            return;
          }

          if (type === "rate_limit") {
            setRateLimitState(agentType, {
              provider: raw.provider || "unknown",
              fallback_provider: raw.fallback_provider,
              phase: raw.phase,
              wait_seconds: raw.wait_seconds || 0,
              message: raw.message || "Rate limited...",
              cancelled: false,
            });

            if (raw.phase === "waiting" && raw.wait_seconds) {
              let remaining = raw.wait_seconds;
              if (rateLimitIntervalRef.current) clearInterval(rateLimitIntervalRef.current);
              rateLimitIntervalRef.current = window.setInterval(() => {
                remaining -= 1;
                setRateLimitState(agentType, (prev) => {
                  if (prev.cancelled || remaining <= 0) {
                    if (rateLimitIntervalRef.current) {
                      clearInterval(rateLimitIntervalRef.current);
                      rateLimitIntervalRef.current = null;
                    }
                    return { ...prev, phase: null, wait_seconds: 0 };
                  }
                  return { ...prev, wait_seconds: remaining };
                });
              }, 1000);
            }
          }
        };

        const send = agentType === "code" ? sendCodeChatStreaming : sendMainChatStreaming;
        const finalEvent = await send(
          text,
          primary,
          live.config.api_keys,
          onEvent,
          {
            conversation_id: live.conversationId || undefined,
            synthesize_speech: synthesizeSpeech,
            voice_mode: voiceMode,
            attachments: sendAttachments.length > 0 ? [...sendAttachments] : undefined,
          },
          controller.signal,
        );

        const fullText = finalEvent.reply || "";
        const latencyMs = Math.round(performance.now() - startedAt);

        updateMessage(agentType, assistantId, {
          text: fullText,
          latencyMs,
          error: finalEvent.error && !fullText ? finalEvent.error : undefined,
          activity: getChatState(agentType).messages.find((m) => m.id === assistantId)
            ?.activity,
        });

        if (finalEvent.conversation_id) {
          setConversationId(agentType, finalEvent.conversation_id);
        }

        if (finalEvent.audio && agentType === "main" && synthesizeSpeech) {
          onSpeaking?.(true);
          try {
            await playAudioFromBase64(finalEvent.audio);
          } catch {}
          onSpeaking?.(false);
        }
      } catch (e: any) {
        if (e?.name !== "AbortError") {
          updateMessage(agentType, assistantId, {
            error: String(e?.message || e),
          });
        }
      } finally {
        if (pendingTick !== null) clearInterval(pendingTick);
        if (rateLimitIntervalRef.current) {
          clearInterval(rateLimitIntervalRef.current);
          rateLimitIntervalRef.current = null;
        }
        if (abortRef.current === controller) abortRef.current = null;
        let endedOwnTurn = false;
        if (liveIdRef.current === liveId) {
          liveIdRef.current = null;
          setLoading(agentType, false);
          setIsExecuting(agentType, false);
          endedOwnTurn = true;
        }
        refreshHistory();
        // A spoken phrase that arrived mid-turn aborted this one and queued
        // itself. Start it only after `loading` is cleared; `force` skips the
        // loading guard because that flag was just reset here.
        if (endedOwnTurn) {
          const queued = queuedVoiceRef.current;
          if (queued) {
            queuedVoiceRef.current = null;
            handleSendRef.current?.(
              queued.text,
              queued.attachments,
              "voice",
              queued.synthesizeSpeech,
              queued.voiceMode,
              true,
            );
          }
        }
      }
    },
    [input, attachments, agentType, onSpeaking, refreshHistory],
  );

  // Keep the latest send function reachable from the previous turn's finally
  // block, which may run with a closure from an older render.
  useEffect(() => {
    handleSendRef.current = handleSend;
  }, [handleSend]);

  /** Send the current input, optionally with an explicit attachment list. */
  const send = useCallback(
    (
      raw?: string,
      attachmentsOverride?: FileAttachment[],
      source: "voice" | "text" = "text",
      synthesizeSpeech: boolean = source === "voice",
      voiceMode: boolean = source === "voice",
    ) => handleSend(raw, attachmentsOverride, source, synthesizeSpeech, voiceMode),
    [handleSend],
  );

  /** Send the current input together with already-uploaded attachments. */
  const sendWithAttachments = useCallback(
    (
      files: FileAttachment[],
      source: "voice" | "text" = "text",
      synthesizeSpeech: boolean = source === "voice",
      voiceMode: boolean = source === "voice",
    ) => handleSend(undefined, files, source, synthesizeSpeech, voiceMode),
    [handleSend],
  );

  const stop = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    // Silencing playback must also release the awaited TTS promise, otherwise
    // the finished turn would stay "loading" for the duration of the audio.
    stopAudioPlayback();
    if (rateLimitIntervalRef.current) {
      clearInterval(rateLimitIntervalRef.current);
      rateLimitIntervalRef.current = null;
    }
    stopAgent(store.conversationId).catch(() => {});
    setIsExecuting(agentType, false);
    setLoading(agentType, false);
    setRateLimitState(agentType, { phase: null, wait_seconds: 0, message: "", cancelled: true });
  }, [store.conversationId, agentType]);

  const reset = useCallback(() => {
    stop();
    resetChat(agentType);
    setInput("");
    setAttachments([]);
  }, [agentType, stop]);

  const handlePrimaryChange = useCallback(async (spec: { provider: ProviderId; model: string }) => {
    const next: AppConfig = {
      ...store.config,
      selected_primary: { provider: spec.provider, model: spec.model },
      // Keep the legacy map in sync so older call sites and the backend's
      // legacy config reader see the same choice.
      selected_model: { ...store.config.selected_model, [spec.provider]: spec.model },
    };
    await setConfig(next);
    setConfigStore(agentType, next);
  }, [store.config, agentType]);

  const updateApiKey = useCallback(async (provider: string, key: string) => {
    const next = { ...store.config, api_keys: { ...store.config.api_keys, [provider]: key } };
    await setConfig(next);
    setConfigStore(agentType, next);
  }, [store.config, agentType]);

  const toggleTool = useCallback(async (toolName: string) => {
    const disabled = store.config.disabled_tools || [];
    const nextDisabled = disabled.includes(toolName)
      ? disabled.filter((t) => t !== toolName)
      : [...disabled, toolName];
    const next = { ...store.config, disabled_tools: nextDisabled };
    await setConfig(next);
    setConfigStore(agentType, next);
  }, [store.config, agentType]);

  const restoreAllTools = useCallback(async () => {
    const next = { ...store.config, disabled_tools: [] };
    await setConfig(next);
    setConfigStore(agentType, next);
  }, [store.config, agentType]);

  const addAttachment = useCallback((file: FileAttachment) => {
    setAttachments((prev) => [...prev, file]);
  }, []);

  const removeAttachment = useCallback((index: number) => {
    setAttachments((prev) => {
      const removed = prev[index];
      if (removed.previewUrl) URL.revokeObjectURL(removed.previewUrl);
      return prev.filter((_, i) => i !== index);
    });
  }, []);

  const clearAttachments = useCallback(() => {
    attachments.forEach((a) => {
      if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
    });
    setAttachments([]);
  }, [attachments]);

  return {
    messages: store.messages,
    setMessages,
    input,
    setInput,
    loading: store.loading,
    taskEvents: store.taskEvents,
    isExecuting: store.isExecuting,
    config: store.config,
    configLoaded: store.configLoaded,
    history: store.history,
    historyLoading: store.historyLoading,
    tools: store.tools,
    rateLimitState: store.rateLimitState,
    attachments,
    setAttachments,
    handleSend,
    send,
    sendWithAttachments,
    rateLimitIntervalRef,
    stop,
    reset,
    loadConfig,
    refreshHistory,
    loadConversation,
    removeConversation,
    handlePrimaryChange,
    updateApiKey,
    toggleTool,
    restoreAllTools,
    addAttachment,
    removeAttachment,
    clearAttachments,
    conversationId: store.conversationId,
    fmtAgo,
    cleanText,
    formatBytes,
  };
}

export type { AppConfig, CodeToolInfo, ConversationSummary, ConversationEvent, StreamEvent };