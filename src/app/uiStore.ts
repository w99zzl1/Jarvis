import React from "react";

/** Module-level UI store that survives Vite HMR. */
interface UIState {
  // AetherAgent UI state
  historyOpen: boolean;
  activeConversationId: string | null;
  deleteConfirm: { id: string; title: string } | null;
  voiceActive: boolean;
  voiceError: string;
  workdir: string;
  modelOpen: boolean;
  inspectorOpen: boolean;
  tab: "activity" | "terminal" | "plan";
  stickToBottom: boolean;
  dragOver: boolean;
  // ChatPanel UI state
  chatHistoryOpen: boolean;
  chatActiveConversationId: string | null;
  chatDeleteConfirm: { id: string; title: string } | null;
}

const initialState: UIState = {
  historyOpen: false,
  activeConversationId: null,
  deleteConfirm: null,
  voiceActive: false,
  voiceError: "",
  workdir: "",
  modelOpen: false,
  inspectorOpen: true,
  tab: "activity",
  stickToBottom: true,
  dragOver: false,
  chatHistoryOpen: false,
  chatActiveConversationId: null,
  chatDeleteConfirm: null,
};

let state = { ...initialState };
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach((l) => l());
}

export function getUIState(): UIState {
  return state;
}

export function setUIState<K extends keyof UIState>(key: K, value: UIState[K]) {
  state = { ...state, [key]: value };
  notify();
}

export function setUIStateMultiple(partial: Partial<UIState>) {
  state = { ...state, ...partial };
  notify();
}

export function resetUIState() {
  state = { ...initialState };
  notify();
}

export function useUIStore<K extends keyof UIState>(key: K): [UIState[K], (v: UIState[K]) => void] {
  const [, forceUpdate] = React.useReducer((x) => x + 1, 0);
  const value = state[key];

  React.useEffect(() => {
    listeners.add(forceUpdate);
    return () => {
      listeners.delete(forceUpdate);
    };
  }, []);

  const setter = React.useCallback((v: UIState[K]) => {
    setUIState(key, v);
  }, [key]);

  return [value, setter];
}

export function useUIStoreMultiple(keys: (keyof UIState)[]): [Partial<UIState>, (partial: Partial<UIState>) => void] {
  const [, forceUpdate] = React.useReducer((x) => x + 1, 0);
  const value = keys.reduce((acc, k) => ({ ...acc, [k]: state[k] }), {} as Partial<UIState>);

  React.useEffect(() => {
    listeners.add(forceUpdate);
    return () => {
      listeners.delete(forceUpdate);
    };
  }, []);

  const setter = React.useCallback((partial: Partial<UIState>) => {
    setUIStateMultiple(partial);
  }, []);

  return [value, setter];
}