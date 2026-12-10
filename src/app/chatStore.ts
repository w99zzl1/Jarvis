import React from "react";
import { DEFAULT_TTS_CONFIG } from "./api";
import type { AppConfig, CodeToolInfo, ConversationSummary } from "./api";
import type { Message, ActivityEntry, ToolProgress } from "./useChat";
import type { StreamEvent as TaskStreamEvent } from "./components/TaskList";

/** Module-level store that survives Vite HMR. */
interface ChatState {
  messages: Message[];
  taskEvents: TaskStreamEvent[];
  conversationId: string;
  config: AppConfig;
  configLoaded: boolean;
  history: ConversationSummary[];
  historyLoading: boolean;
  tools: CodeToolInfo[];
  rateLimitState: {
    provider?: string;
    fallback_provider?: string;
    phase: "waiting" | "fallback" | "exhausted" | null;
    wait_seconds: number;
    message: string;
    cancelled: boolean;
  };
  isExecuting: boolean;
  loading: boolean;
}

export type RateLimitState = ChatState["rateLimitState"];

type ValueOrUpdater<T> = T | ((prev: T) => T);

const initialState: ChatState = {
  messages: [],
  taskEvents: [],
  conversationId: "",
  config: {
    api_keys: {},
    selected_model: {},
    selected_primary: null,
    disabled_tools: [],
    tts: DEFAULT_TTS_CONFIG,
  },
  configLoaded: false,
  history: [],
  historyLoading: false,
  tools: [],
  rateLimitState: { phase: null, wait_seconds: 0, message: "", cancelled: false },
  isExecuting: false,
  loading: false,
};

// Separate stores per agent type
const stores = new Map<string, ChatState>();
const listeners = new Map<string, Set<() => void>>();

function getStore(agentType: string): ChatState {
  if (!stores.has(agentType)) {
    stores.set(agentType, { ...initialState });
  }
  return stores.get(agentType)!;
}

function subscribe(agentType: string, listener: () => void) {
  if (!listeners.has(agentType)) {
    listeners.set(agentType, new Set());
  }
  listeners.get(agentType)!.add(listener);
}

function unsubscribe(agentType: string, listener: () => void) {
  listeners.get(agentType)?.delete(listener);
}

function notify(agentType: string) {
  listeners.get(agentType)?.forEach((l) => l());
}

function setState(agentType: string, partial: Partial<ChatState>) {
  const store = getStore(agentType);
  Object.assign(store, partial);
  notify(agentType);
}

function updateState(agentType: string, updater: (state: ChatState) => Partial<ChatState>) {
  const store = getStore(agentType);
  Object.assign(store, updater(store));
  notify(agentType);
}

export function useChatStore(agentType: "main" | "code") {
  const store = getStore(agentType);
  const [, forceUpdate] = React.useState(0);

  React.useEffect(() => {
    const listener = () => forceUpdate((n) => n + 1);
    subscribe(agentType, listener);
    return () => unsubscribe(agentType, listener);
  }, [agentType]);

  return store;
}

export function getChatState(agentType: "main" | "code"): ChatState {
  return getStore(agentType);
}

export function setMessages(agentType: "main" | "code", messages: Message[]) {
  setState(agentType, { messages });
}

export function addMessage(agentType: "main" | "code", message: Message) {
  updateState(agentType, (s) => ({ messages: [...s.messages, message] }));
}

export function updateMessage(
  agentType: "main" | "code",
  id: number,
  patch: ValueOrUpdater<Partial<Message>>,
) {
  updateState(agentType, (s) => ({
    messages: s.messages.map((m) => {
      if (m.id !== id) return m;
      const resolved = typeof patch === "function" ? patch(m) : patch;
      return { ...m, ...resolved };
    }),
  }));
}

export function setTaskEvents(
  agentType: "main" | "code",
  taskEvents: ValueOrUpdater<TaskStreamEvent[]>,
) {
  updateState(agentType, (s) => ({
    taskEvents: typeof taskEvents === "function" ? taskEvents(s.taskEvents) : taskEvents,
  }));
}

export function setConversationId(agentType: "main" | "code", id: string) {
  setState(agentType, { conversationId: id });
}

export function setConfig(agentType: "main" | "code", config: AppConfig) {
  setState(agentType, { config, configLoaded: true });
}

export function setHistory(agentType: "main" | "code", history: ConversationSummary[]) {
  setState(agentType, { history });
}

export function setHistoryLoading(agentType: "main" | "code", loading: boolean) {
  setState(agentType, { historyLoading: loading });
}

export function setTools(agentType: "main" | "code", tools: CodeToolInfo[]) {
  setState(agentType, { tools });
}

export function setRateLimitState(
  agentType: "main" | "code",
  state: ValueOrUpdater<RateLimitState>,
) {
  updateState(agentType, (s) => ({
    rateLimitState: typeof state === "function" ? state(s.rateLimitState) : state,
  }));
}

export function setIsExecuting(agentType: "main" | "code", executing: boolean) {
  setState(agentType, { isExecuting: executing });
}

export function setLoading(agentType: "main" | "code", loading: boolean) {
  setState(agentType, { loading });
}

export function resetChat(agentType: "main" | "code") {
  const store = getStore(agentType);
  store.messages = [];
  store.taskEvents = [];
  store.conversationId = "";
  store.isExecuting = false;
  store.loading = false;
  store.rateLimitState = { phase: null, wait_seconds: 0, message: "", cancelled: false };
  notify(agentType);
}