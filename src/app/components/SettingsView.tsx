import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { normalizeTheme, THEME_OPTIONS, type ThemeId } from "../theme";
import {
  DEFAULT_STT_CONFIG,
  DEFAULT_TTS_CONFIG,
  getConfig,
  getSTTConfig,
  normalizeConfig,
  playAudioFromBase64,
  previewTTS,
  setConfig,
  setSTTConfig,
  STT_LOCAL_MODELS,
  type AppConfig,
  type STTConfig,
  type TTSConfig,
} from "../api";
import {
  currentVoiceKey,
  isKnownVoice,
  parseVoiceKey,
  SAMPLE_RATES,
  TTS_MODELS,
  voiceKey,
  voiceLabel,
} from "../ttsVoices";

/**
 * Settings window in the Linear/Raycast desktop style.
 *
 * Every control here is wired to a real backend: Windows autostart, theme,
 * opacity, speech recognition (Groq cloud or offline faster-whisper) and the
 * local Silero voice. There are no visual placeholders.
 */

export interface SettingsViewProps {
  opacity: number;
  theme: ThemeId;
  onOpacityChange: (value: number) => void;
  onOpacityReset: () => void;
  onThemeChange: (theme: ThemeId) => void;
}

const SETTINGS_CSS = `
.set-root {
  position: fixed;
  inset: 0;
  z-index: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  box-sizing: border-box;
  overflow: hidden;
  user-select: none;
  font-family: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  color: #d4d4d8;
  -webkit-font-smoothing: antialiased;
}
* { box-sizing: border-box; }
.set-root ::-webkit-scrollbar { width: 5px; height: 5px; }
.set-root ::-webkit-scrollbar-track { background: transparent; }
.set-root ::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.1); border-radius: 9999px; }
.set-root ::-webkit-scrollbar-thumb:hover { background: rgba(255,255,255,0.2); }

.set-card {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  max-width: 440px;
  overflow: hidden;
  background: rgba(12, 13, 16, 0.94);
  border: 1px solid rgba(255,255,255,0.08);
  border-radius: 12px;
  box-shadow: 0 24px 64px rgba(0,0,0,0.8), 0 0 0 1px rgba(255,255,255,0.03);
  backdrop-filter: blur(12px);
}

/* Titlebar */
.set-titlebar {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  height: 44px;
  padding: 0 16px;
  border-bottom: 1px solid rgba(255,255,255,0.06);
  background: rgba(13,14,18,0.8);
  backdrop-filter: blur(12px);
}
.set-brand { display: flex; align-items: center; gap: 10px; }
.set-brand-main { display: flex; align-items: center; gap: 8px; }
.set-dot-emerald {
  width: 8px; height: 8px; border-radius: 50%;
  background: #10b981; box-shadow: 0 0 8px rgba(16,185,129,0.7);
}
.set-mono { font-family: 'JetBrains Mono', Menlo, monospace; }
.set-brand-name { font-size: 12px; font-weight: 600; letter-spacing: 0.05em; color: #fff; }
.set-brand-sep { font-size: 11px; color: #52525b; }
.set-brand-settings { font-size: 11px; letter-spacing: -0.01em; color: #a1a1aa; }
.set-titlebar-right { display: flex; align-items: center; gap: 12px; color: #71717a; }
.set-version {
  padding: 2px 6px;
  font-size: 10px;
  letter-spacing: 0.04em;
  color: #a1a1aa;
  background: rgba(255,255,255,0.04);
  border: 1px solid rgba(255,255,255,0.06);
  border-radius: 4px;
}
.set-win-controls { display: flex; align-items: center; gap: 4px; padding-left: 4px; }
.set-win-btn {
  display: flex; align-items: center; justify-content: center;
  width: 24px; height: 24px; padding: 0;
  color: #71717a; background: none; border: 0; border-radius: 4px;
  cursor: pointer; transition: color .15s, background-color .15s;
}
.set-win-btn:hover { color: #e4e4e7; background: rgba(255,255,255,0.06); }
.set-win-btn.close:hover { color: #fb7185; background: rgba(244,63,94,0.1); }

/* Tabs */
.set-tabs {
  flex-shrink: 0;
  padding: 10px 12px 8px;
  border-bottom: 1px solid rgba(255,255,255,0.05);
  background: #0c0d10;
}
.set-tabs-inner {
  display: flex;
  gap: 4px;
  padding: 2px;
  border: 1px solid rgba(255,255,255,0.04);
  border-radius: 8px;
  background: rgba(255,255,255,0.02);
}
.set-tab {
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 10px;
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 500;
  color: #a1a1aa;
  background: transparent;
  border: 0;
  border-radius: 6px;
  cursor: pointer;
  transition: all .15s;
}
.set-tab svg { width: 14px; height: 14px; opacity: .7; }
.set-tab:hover { color: #e4e4e7; background: rgba(255,255,255,0.03); }
.set-tab.active {
  color: #fff;
  background: rgba(255,255,255,0.08);
  box-shadow: 0 1px 2px rgba(0,0,0,0.2);
}
.set-tab.active svg { opacity: .8; }

/* Content */
.set-main {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.set-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}
.set-group-head h3 {
  margin: 0;
  font-family: 'JetBrains Mono', Menlo, monospace;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.09em;
  text-transform: uppercase;
  color: #a1a1aa;
}
.set-group-head span {
  font-family: 'JetBrains Mono', Menlo, monospace;
  font-size: 10px;
  color: #52525b;
}
.set-group-head span.online { color: #34d399; }
.set-group-body {
  border: 1px solid rgba(255,255,255,0.05);
  border-radius: 8px;
  background: rgba(255,255,255,0.02);
  overflow: hidden;
}
.set-group-body > * + * { border-top: 1px solid rgba(255,255,255,0.04); }

.set-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px;
  cursor: default;
  transition: background-color .15s;
}
.set-row:hover { background: rgba(255,255,255,0.015); }
.set-row-copy { display: flex; flex-direction: column; padding-right: 12px; }
.set-row-title { font-size: 12.5px; font-weight: 500; color: #e4e4e7; line-height: 1.3; }
.set-row-hint { margin-top: 3px; font-size: 11px; line-height: 1.35; color: #71717a; }
.set-row-hint-error { color: #fb7185; }
.set-row-button {
  width: 100%;
  font-family: inherit;
  color: inherit;
  text-align: left;
  background: transparent;
  border: 0;
  cursor: pointer;
}
.set-row-button:disabled { opacity: .6; cursor: wait; }
.set-key-wrap { display: flex; flex-direction: column; gap: 8px; padding: 12px; }
.set-key-row { display: flex; align-items: center; gap: 8px; }
.set-key-input {
  flex: 1;
  min-width: 0;
  padding: 7px 10px;
  font-family: 'JetBrains Mono', Menlo, monospace;
  font-size: 11px;
  color: #e4e4e7;
  background: rgba(255,255,255,0.04);
  border: 1px solid rgba(255,255,255,0.1);
  border-radius: 6px;
  outline: none;
}
.set-key-input::placeholder { color: #52525b; }
.set-key-input:focus { border-color: rgba(52,211,153,0.5); }
.set-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-family: 'JetBrains Mono', Menlo, monospace;
  font-size: 11px;
  color: #34d399;
}
.set-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #34d399;
  box-shadow: 0 0 6px rgba(16,185,129,0.6);
}
.set-btn-test {
  flex-shrink: 0;
  padding: 6px 12px;
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 600;
  color: #d4d4d8;
  background: rgba(255,255,255,0.05);
  border: 1px solid rgba(255,255,255,0.1);
  border-radius: 6px;
  cursor: pointer;
  transition: background-color .15s, color .15s;
}
.set-btn-test:hover:not(:disabled) { background: rgba(255,255,255,0.09); color: #fff; }
.set-btn-test:disabled { opacity: .5; cursor: not-allowed; }

/* Seamless toggle */
.set-toggle-track {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  width: 40px;
  height: 22px;
  padding: 2px;
  background: #27272a;
  border: 1px solid rgba(255,255,255,0.1);
  border-radius: 9999px;
  transition: background-color .2s cubic-bezier(0.16,1,0.3,1), border-color .2s ease;
}
.set-toggle-thumb {
  width: 18px;
  height: 18px;
  background: #a1a1aa;
  border-radius: 50%;
  transition: transform .22s cubic-bezier(0.34,1.56,0.64,1);
}
.set-toggle-track.is-on { background: #10b981; border-color: #059669; }
.set-toggle-track.is-on .set-toggle-thumb {
  transform: translateX(18px);
  background: #fff;
  box-shadow: 0 1px 3px rgba(0,0,0,0.35);
}

/* Select-like controls (native <select> layered over a styled shell) */
.set-select {
  display: flex;
  align-items: center;
  gap: 6px;
  max-width: 230px;
  padding: 6px 10px;
  font-family: 'JetBrains Mono', Menlo, monospace;
  font-size: 11px;
  color: #d4d4d8;
  background: rgba(255,255,255,0.04);
  border: 1px solid rgba(255,255,255,0.08);
  border-radius: 6px;
  cursor: pointer;
  transition: background-color .15s;
}
.set-select:hover { background: rgba(255,255,255,0.07); }
.set-select-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.set-select-caret { flex-shrink: 0; width: 12px; height: 12px; color: #71717a; }
.set-select-dot { width: 6px; height: 6px; flex-shrink: 0; border-radius: 50%; }
/* Native select sits invisibly on top of the styled shell, so the picker keeps
   the compact footprint while remaining a real, accessible control. */
.set-select-wrap { position: relative; }
.set-select-native {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}

/* Slider */
.set-slider-wrap { display: flex; flex-direction: column; gap: 6px; padding: 12px; }
.set-slider-head {
  display: flex;
  justify-content: space-between;
  font-family: 'JetBrains Mono', Menlo, monospace;
  font-size: 11px;
  color: #a1a1aa;
}
.set-slider-head em { font-style: normal; color: #34d399; }
.set-slider {
  width: 100%;
  height: 4px;
  margin: 0;
  border-radius: 9999px;
  appearance: none;
  background: rgba(255,255,255,0.1);
  cursor: pointer;
  accent-color: #10b981;
}
.set-slider::-webkit-slider-thumb {
  width: 12px;
  height: 12px;
  border: 0;
  border-radius: 50%;
  appearance: none;
  background: #10b981;
  box-shadow: 0 0 0 3px rgba(16,185,129,0.15);
  cursor: pointer;
}
.set-slider::-moz-range-thumb {
  width: 12px;
  height: 12px;
  border: 0;
  border-radius: 50%;
  background: #10b981;
  box-shadow: 0 0 0 3px rgba(16,185,129,0.15);
  cursor: pointer;
}

/* Footer */
.set-footer {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  padding: 12px;
  border-top: 1px solid rgba(255,255,255,0.06);
  background: #0c0d10;
}
.set-daemon {
  display: flex;
  align-items: center;
  gap: 8px;
  font-family: 'JetBrains Mono', Menlo, monospace;
  font-size: 11px;
  color: #71717a;
}
.set-footer-actions { display: flex; align-items: center; gap: 8px; }
.set-btn-reset {
  padding: 6px 12px;
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  color: #a1a1aa;
  background: transparent;
  border: 0;
  border-radius: 6px;
  cursor: pointer;
  transition: color .15s, background-color .15s;
}
.set-btn-reset:hover { color: #e4e4e7; background: rgba(255,255,255,0.04); }
.set-btn-save {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 14px;
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  color: #000;
  background: #34d399;
  border: 0;
  border-radius: 6px;
  box-shadow: 0 0 12px rgba(16,185,129,0.3);
  cursor: pointer;
  transition: background-color .15s;
}
.set-btn-save:hover { background: #6ee7b7; }
.set-btn-save kbd { font-family: 'JetBrains Mono', Menlo, monospace; font-size: 10px; opacity: .6; }
`;

type TabId = "general" | "voice";

function TabIcon({ name }: { name: TabId }) {
  if (name === "voice") {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
        <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
        <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
        <line x1="12" y1="19" x2="12" y2="23" />
        <line x1="8" y1="23" x2="16" y2="23" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1.08-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1.08-1.51V3a2 2 0 0 1 4 0v.09A1.65 1.65 0 0 0 15.17 4.6a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

function Toggle({ on = false }: { on?: boolean }) {
  return (
    <span className={`set-toggle-track${on ? " is-on" : ""}`} aria-hidden="true">
      <span className="set-toggle-thumb" />
    </span>
  );
}

function SettingRow({
  title,
  hint,
  on,
  disabled = false,
  onChange,
}: {
  title: string;
  hint?: string;
  on: boolean;
  disabled?: boolean;
  onChange?: (value: boolean) => void;
}) {
  const copy = (
    <span className="set-row-copy">
      <span className="set-row-title">{title}</span>
      {hint && <span className="set-row-hint">{hint}</span>}
    </span>
  );

  if (!onChange) {
    return (
      <div className="set-row">
        {copy}
        <Toggle on={on} />
      </div>
    );
  }

  return (
    <button
      type="button"
      className="set-row set-row-button"
      onClick={() => onChange(!on)}
      aria-pressed={on}
      disabled={disabled}
    >
      {copy}
      <Toggle on={on} />
    </button>
  );
}

function Group({ title, right, children }: { title: string; right?: string; children: ReactNode }) {
  return (
    <div className="set-group">
      <div className="set-group-head">
        <h3>{title}</h3>
        {right && (
          <span className={right === "ONLINE" || right === "GROQ" ? "online" : ""}>{right}</span>
        )}
      </div>
      <div className="set-group-body">{children}</div>
    </div>
  );
}

/** Compact select with the same footprint as the rest of the settings rows. */
function OptionSelect({
  value,
  options,
  onChange,
  disabled,
  dot,
  title,
}: {
  value: string;
  options: readonly { value: string; label: string }[];
  onChange: (value: string) => void;
  disabled?: boolean;
  dot?: string;
  title?: string;
}) {
  const current = options.find((option) => option.value === value);
  return (
    <div className="set-select set-select-wrap" title={title}>
      {dot && <span className="set-select-dot" style={{ background: dot }} />}
      <span className="set-select-text">{current?.label ?? value}</span>
      <svg className="set-select-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M19 9l-7 7-7-7" />
      </svg>
      <select
        className="set-select-native"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        aria-label={title ?? undefined}
      >
        {!current && <option value={value}>{value}</option>}
        {options.map((option) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
    </div>
  );
}

const STT_PROVIDER_OPTIONS = [
  { value: "groq", label: "Groq (облако)" },
  { value: "local", label: "Локально (офлайн)" },
] as const;

const STT_MODEL_OPTIONS = STT_LOCAL_MODELS.map((model) => ({
  value: model,
  label: model,
}));

const STT_LANGUAGE_OPTIONS = [
  { value: "ru", label: "Русский" },
  { value: "en", label: "English" },
] as const;

const STT_DEVICE_OPTIONS = [
  { value: "cpu", label: "CPU" },
  { value: "cuda", label: "CUDA (GPU)" },
] as const;

function ThemeSelect({ value, onChange }: { value: ThemeId; onChange: (theme: ThemeId) => void }) {
  const current = THEME_OPTIONS.find((option) => option.id === value) ?? THEME_OPTIONS[0];
  return (
    <div className="set-select set-select-wrap" title="Тема оформления">
      <span
        className="set-select-dot"
        style={{ background: value === "onyx" ? "var(--jarvis-settings-soft)" : "#34d399" }}
      />
      <span className="set-select-text">{current.label}</span>
      <svg className="set-select-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M19 9l-7 7-7-7" />
      </svg>
      <select
        className="set-select-native"
        value={value}
        onChange={(e) => onChange(normalizeTheme(e.target.value))}
        aria-label="Тема оформления"
      >
        {THEME_OPTIONS.map((option) => (
          <option key={option.id} value={option.id}>{option.label}</option>
        ))}
      </select>
    </div>
  );
}

function VoiceSelect({
  value,
  disabled,
  onChange,
}: {
  value: TTSConfig;
  disabled?: boolean;
  onChange: (choice: { model_id: string; language: string; speaker: string }) => void;
}) {
  const current = currentVoiceKey(value);
  const known = isKnownVoice(value);
  return (
    <div className="set-select set-select-wrap" title="Голос Silero">
      <span className="set-select-dot" style={{ background: "#34d399" }} />
      <span className="set-select-text">{voiceLabel(value)}</span>
      <svg className="set-select-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M19 9l-7 7-7-7" />
      </svg>
      <select
        className="set-select-native"
        value={current}
        disabled={disabled}
        onChange={(e) => {
          const choice = parseVoiceKey(e.target.value);
          if (choice) onChange(choice);
        }}
        aria-label="Голос озвучивания"
      >
        {!known && <option value={current}>{`${value.model_id} · ${value.speaker}`}</option>}
        {TTS_MODELS.map((model) => (
          <optgroup key={model.id} label={model.label}>
            {model.voices.map((voice) => (
              <option
                key={`${model.id}-${voice.speaker}`}
                value={voiceKey(model.id, model.language, voice.speaker)}
              >
                {voice.label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </div>
  );
}

function RateSelect({
  value,
  disabled,
  onChange,
}: {
  value: number;
  disabled?: boolean;
  onChange: (rate: number) => void;
}) {
  const known = SAMPLE_RATES.includes(value);
  return (
    <div className="set-select set-select-wrap" title="Частота дискретизации">
      <span className="set-select-text">{value / 1000} кГц</span>
      <svg className="set-select-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M19 9l-7 7-7-7" />
      </svg>
      <select
        className="set-select-native"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
        aria-label="Частота дискретизации"
      >
        {!known && <option value={value}>{value / 1000} кГц</option>}
        {SAMPLE_RATES.map((rate) => (
          <option key={rate} value={rate}>{rate / 1000} кГц</option>
        ))}
      </select>
    </div>
  );
}

export default function SettingsView({
  opacity,
  theme,
  onOpacityChange,
  onOpacityReset,
  onThemeChange,
}: SettingsViewProps) {
  const [tab, setTab] = useState<TabId>("general");

  const [tts, setTts] = useState<TTSConfig>(DEFAULT_TTS_CONFIG);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [stt, setStt] = useState<STTConfig>(DEFAULT_STT_CONFIG);
  const [sttSaving, setSttSaving] = useState(false);
  const [sttError, setSttError] = useState<string | null>(null);

  const [configReady, setConfigReady] = useState(false);
  const [groqKey, setGroqKey] = useState("");
  const [keyDraft, setKeyDraft] = useState("");
  const [editingKey, setEditingKey] = useState(false);
  const [keySaving, setKeySaving] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);

  const [autostart, setAutostart] = useState(false);
  const [autostartSaving, setAutostartSaving] = useState(false);
  const [autostartError, setAutostartError] = useState<string | null>(null);

  const ttsRef = useRef<TTSConfig>(DEFAULT_TTS_CONFIG);
  const sttRef = useRef<STTConfig>(DEFAULT_STT_CONFIG);
  const sttRequestRef = useRef(0);
  const configRef = useRef<AppConfig>(normalizeConfig({}));
  const configReadyRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    getConfig()
      .then((cfg) => {
        if (cancelled) return;
        configRef.current = cfg;
        ttsRef.current = cfg.tts;
        setTts(cfg.tts);
        setGroqKey(cfg.api_keys.groq ?? "");
      })
      .catch(() => {
        // Plain browser dev: keep the defaults, let the controls render.
        if (!cancelled) configRef.current = normalizeConfig({});
      })
      .finally(() => {
        if (!cancelled) {
          configReadyRef.current = true;
          setConfigReady(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    getSTTConfig()
      .then((cfg) => {
        if (cancelled) return;
        sttRef.current = cfg;
        setStt(cfg);
      })
      .catch(() => {
        // Keep the defaults when the backend is not reachable (browser dev).
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    invoke<boolean>("get_autostart")
      .then((enabled) => {
        if (!cancelled) setAutostart(enabled);
      })
      .catch(() => {
        // Not running under Tauri.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const updateSTT = useCallback((patch: Partial<STTConfig>) => {
    const next: STTConfig = { ...sttRef.current, ...patch };
    sttRef.current = next;
    setStt(next);
    setSttError(null);
    setSttSaving(true);

    const requestId = ++sttRequestRef.current;
    void setSTTConfig(next)
      .then((saved) => {
        // Ignore an older response that lost the race with a newer choice.
        if (requestId !== sttRequestRef.current) return;
        sttRef.current = saved;
        setStt(saved);
      })
      .catch((err) => {
        console.error("Failed to save STT settings", err);
        if (requestId === sttRequestRef.current) {
          setSttError("Не удалось сохранить настройки распознавания");
        }
      })
      .finally(() => {
        if (requestId === sttRequestRef.current) setSttSaving(false);
      });
  }, []);

  const saveGroqKey = useCallback(async () => {
    const key = keyDraft.trim();
    if (!key) {
      setKeyError("Введите API-ключ Groq");
      return;
    }
    setKeySaving(true);
    setKeyError(null);
    try {
      const next: AppConfig = {
        ...configRef.current,
        api_keys: { ...configRef.current.api_keys, groq: key },
      };
      await setConfig(next);
      configRef.current = next;
      setGroqKey(key);
      setKeyDraft("");
      setEditingKey(false);
    } catch (err) {
      console.error("Failed to save Groq key", err);
      setKeyError("Не удалось сохранить ключ");
    } finally {
      setKeySaving(false);
    }
  }, [keyDraft]);

  const toggleAutostart = useCallback(async (enabled: boolean) => {
    setAutostartSaving(true);
    setAutostartError(null);
    try {
      const next = await invoke<boolean>("set_autostart", { enabled });
      setAutostart(next);
    } catch (err) {
      console.error("Failed to change autostart", err);
      setAutostartError(
        typeof err === "string" ? err : "Не удалось изменить автозапуск",
      );
    } finally {
      setAutostartSaving(false);
    }
  }, []);

  const updateTTS = useCallback((patch: Partial<TTSConfig>) => {
    if (!configReadyRef.current) return;
    const next: TTSConfig = { ...ttsRef.current, ...patch };
    ttsRef.current = next;
    setTts(next);
    // Persist the whole AppConfig so api_keys / selected models are untouched.
    const payload: AppConfig = { ...configRef.current, tts: next };
    configRef.current = payload;
    void setConfig(payload).catch((err) => {
      console.error("Failed to save TTS settings", err);
    });
  }, []);

  const onVoiceChange = useCallback(
    (choice: { model_id: string; language: string; speaker: string }) => {
      setPreviewError(null);
      updateTTS(choice);
    },
    [updateTTS],
  );

  const onPreview = useCallback(async () => {
    if (previewing) return;
    setPreviewing(true);
    setPreviewError(null);
    try {
      const audio = await previewTTS(ttsRef.current);
      if (!audio) {
        setPreviewError("TTS недоступен: не установлен silero-tts или бэкенд не запущен");
        return;
      }
      await playAudioFromBase64(audio);
    } catch (err) {
      console.error("TTS preview failed", err);
      setPreviewError("Не удалось воспроизвести образец");
    } finally {
      setPreviewing(false);
    }
  }, [previewing]);

  const closeWindow = useCallback(() => {
    void invoke("hide_settings").catch(() => {});
  }, []);

  const minimizeWindow = useCallback(() => {
    try {
      void getCurrentWindow().minimize();
    } catch {
      /* not running under Tauri */
    }
  }, []);

  const hasGroqKey = groqKey.trim().length > 0;
  const showKeyInput =
    configReady && stt.provider === "groq" && (!hasGroqKey || editingKey);

  const tabs: { id: TabId; label: string }[] = [
    { id: "general", label: "Основные" },
    { id: "voice", label: "Голос" },
  ];

  return (
    <>
      <style>{SETTINGS_CSS}</style>
      <div
        className="set-root"
        data-panel-bg
        style={{ background: `rgba(var(--jarvis-panel-rgb), ${opacity})` }}
      >
        <div className="set-card">
          <header className="set-titlebar">
            <div className="set-brand">
              <div className="set-brand-main">
                <span className="set-dot-emerald" />
                <span className="set-mono set-brand-name">AETHER</span>
              </div>
              <span className="set-mono set-brand-sep">//</span>
              <span className="set-mono set-brand-settings">SETTINGS</span>
            </div>
            <div className="set-titlebar-right">
              <span className="set-mono set-version">v2.4.1</span>
              <div className="set-win-controls">
                <button type="button" className="set-win-btn" title="Свернуть" onClick={minimizeWindow}>
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><path d="M3 8h10v1.2H3z" /></svg>
                </button>
                <button type="button" className="set-win-btn close" title="Закрыть" onClick={closeWindow}>
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
                    <path fillRule="evenodd" d="M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.75.75 0 1 1 1.06 1.06L9.06 8l3.22 3.22a.75.75 0 1 1-1.06 1.06L8 9.06l-3.22 3.22a.75.75 0 0 1-1.06-1.06L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06z" />
                  </svg>
                </button>
              </div>
            </div>
          </header>

          <nav className="set-tabs">
            <div className="set-tabs-inner">
              {tabs.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className={`set-tab${tab === t.id ? " active" : ""}`}
                  onClick={() => setTab(t.id)}
                >
                  <TabIcon name={t.id} />
                  <span>{t.label}</span>
                </button>
              ))}
            </div>
          </nav>

          <main className="set-main">
            {tab === "general" && (
              <>
                <Group title="СИСТЕМА" right="WINDOWS">
                  <SettingRow
                    title="Автозапуск с Windows"
                    hint={autostartError ?? "Запускать Jarvis в трее при входе в систему"}
                    on={autostart}
                    disabled={autostartSaving}
                    onChange={toggleAutostart}
                  />
                </Group>

                <Group title="ГРАФИКА И СТИЛЬ">
                  <div className="set-row">
                    <span className="set-row-copy">
                      <span className="set-row-title">Тема оформления</span>
                      <span className="set-row-hint">Палитра всех окон</span>
                    </span>
                    <ThemeSelect value={theme} onChange={onThemeChange} />
                  </div>
                  <div className="set-slider-wrap">
                    <div className="set-slider-head">
                      <span>Прозрачность окна</span>
                      <em style={{ color: "var(--jarvis-settings-accent)" }}>{Math.round(opacity * 100)}%</em>
                    </div>
                    <input
                      className="set-slider"
                      type="range"
                      min={0}
                      max={100}
                      value={Math.round(opacity * 100)}
                      onChange={(e) => onOpacityChange(Number(e.target.value) / 100)}
                    />
                  </div>
                </Group>
              </>
            )}

            {tab === "voice" && (
              <>
                <Group
                  title="РАСПОЗНАВАНИЕ РЕЧИ (STT)"
                  right={
                    stt.provider === "groq"
                      ? hasGroqKey
                        ? "GROQ"
                        : "НУЖЕН КЛЮЧ"
                      : "ОФЛАЙН"
                  }
                >
                  <div className="set-row">
                    <span className="set-row-copy">
                      <span className="set-row-title">Движок распознавания</span>
                      <span className={`set-row-hint${sttError ? " set-row-hint-error" : ""}`}>
                        {sttError
                          ? sttError
                          : stt.provider === "groq"
                            ? "Облако Groq; локальная модель подстрахует при сбое сети или ключа"
                            : "Полностью офлайн на этом компьютере, без интернета"}
                      </span>
                    </span>
                    <OptionSelect
                      value={stt.provider}
                      options={STT_PROVIDER_OPTIONS}
                      title="Движок распознавания речи"
                      disabled={sttSaving}
                      dot={
                        stt.provider === "groq" && !hasGroqKey ? "#f59e0b" : "#34d399"
                      }
                      onChange={(value) =>
                        updateSTT({ provider: value === "local" ? "local" : "groq" })
                      }
                    />
                  </div>

                  {stt.provider === "groq" &&
                    configReady &&
                    (showKeyInput ? (
                      <div className="set-key-wrap">
                        <span className="set-row-copy">
                          <span className="set-row-title">API-ключ Groq</span>
                          <span className={`set-row-hint${keyError ? " set-row-hint-error" : ""}`}>
                            {keyError ??
                              "Один ключ для моделей чата и распознавания — вводить дважды не нужно"}
                          </span>
                        </span>
                        <div className="set-key-row">
                          <input
                            className="set-key-input"
                            type="password"
                            value={keyDraft}
                            placeholder="gsk_…"
                            autoComplete="off"
                            spellCheck={false}
                            aria-label="API-ключ Groq"
                            onChange={(e) => setKeyDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") void saveGroqKey();
                            }}
                          />
                          <button
                            type="button"
                            className="set-btn-test"
                            onClick={() => void saveGroqKey()}
                            disabled={keySaving || !keyDraft.trim()}
                          >
                            {keySaving ? "Сохранение…" : "Сохранить"}
                          </button>
                        </div>
                        {hasGroqKey && (
                          <button
                            type="button"
                            className="set-btn-reset"
                            style={{ alignSelf: "flex-start", padding: "2px 0" }}
                            onClick={() => {
                              setEditingKey(false);
                              setKeyDraft("");
                              setKeyError(null);
                            }}
                          >
                            Отмена
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="set-row">
                        <span className="set-row-copy">
                          <span className="set-row-title">API-ключ Groq</span>
                          <span className="set-row-hint">
                            Сохранён и общий для моделей чата и распознавания
                          </span>
                        </span>
                        <div className="set-key-row" style={{ flexShrink: 0 }}>
                          <span className="set-status">
                            <span className="set-status-dot" />
                            Подключён
                          </span>
                          <button
                            type="button"
                            className="set-btn-test"
                            onClick={() => {
                              setEditingKey(true);
                              setKeyDraft("");
                              setKeyError(null);
                            }}
                          >
                            Изменить
                          </button>
                        </div>
                      </div>
                    ))}

                  <div className="set-row">
                    <span className="set-row-copy">
                      <span className="set-row-title">Локальная модель</span>
                      <span className="set-row-hint">
                        {stt.provider === "groq"
                          ? "Резервная расшифровка, если ключ или сеть недоступны"
                          : "Используется для офлайн-распознавания"}
                      </span>
                    </span>
                    <OptionSelect
                      value={stt.model}
                      options={STT_MODEL_OPTIONS}
                      title="Локальная модель распознавания"
                      disabled={sttSaving}
                      onChange={(model) => updateSTT({ model })}
                    />
                  </div>

                  <div className="set-row">
                    <span className="set-row-copy">
                      <span className="set-row-title">Устройство</span>
                      <span className="set-row-hint">
                        CPU работает везде; CUDA требует видеокарту NVIDIA
                      </span>
                    </span>
                    <OptionSelect
                      value={stt.device}
                      options={STT_DEVICE_OPTIONS}
                      title="Устройство для локальной модели"
                      disabled={sttSaving}
                      onChange={(device) =>
                        updateSTT({
                          device,
                          compute_type: device === "cuda" ? "float16" : "int8",
                        })
                      }
                    />
                  </div>

                  <div className="set-row">
                    <span className="set-row-copy">
                      <span className="set-row-title">Язык</span>
                      <span className="set-row-hint">Язык речи, которую нужно распознавать</span>
                    </span>
                    <OptionSelect
                      value={stt.language}
                      options={STT_LANGUAGE_OPTIONS}
                      title="Язык распознавания"
                      disabled={sttSaving}
                      onChange={(language) => updateSTT({ language })}
                    />
                  </div>
                </Group>

                <Group title="ОЗВУЧИВАНИЕ (TTS)" right={tts.enabled ? "ONLINE" : "OFF"}>
                  <SettingRow
                    title="Озвучивать ответы голосом"
                    hint="Локальный Silero TTS — синтез на этом компьютере, без интернета"
                    on={tts.enabled}
                    onChange={(value) => updateTTS({ enabled: value })}
                  />
                  <div className="set-row">
                    <span className="set-row-copy">
                      <span className="set-row-title">Голос</span>
                      <span className="set-row-hint">Язык, модель и тембр; применяется со следующей реплики</span>
                    </span>
                    <VoiceSelect value={tts} onChange={onVoiceChange} />
                  </div>
                  <div className="set-row">
                    <span className="set-row-copy">
                      <span className="set-row-title">Частота дискретизации</span>
                      <span className="set-row-hint">48 кГц — лучшее качество, 8 кГц — самый лёгкий поток</span>
                    </span>
                    <RateSelect
                      value={tts.sample_rate}
                      onChange={(sample_rate) => updateTTS({ sample_rate })}
                    />
                  </div>
                  <div className="set-row">
                    <span className="set-row-copy">
                      <span className="set-row-title">Проверка голоса</span>
                      <span className={`set-row-hint${previewError ? " set-row-hint-error" : ""}`}>
                        {previewError ?? "Короткая фраза текущим голосом"}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="set-btn-test"
                      onClick={onPreview}
                      disabled={previewing || !tts.enabled}
                    >
                      {previewing ? "Синтез…" : "Прослушать"}
                    </button>
                  </div>
                </Group>
              </>
            )}
          </main>

          <footer className="set-footer">
            <div className="set-daemon">
              <span className="set-dot-emerald" style={{ width: 6, height: 6 }} />
              <span>AETHER DAEMON READY</span>
            </div>
            <div className="set-footer-actions">
              <button type="button" className="set-btn-reset" onClick={onOpacityReset}>Сброс</button>
              <button type="button" className="set-btn-save" onClick={closeWindow}>
                <span>Готово</span>
                <kbd>↵</kbd>
              </button>
            </div>
          </footer>
        </div>
      </div>
    </>
  );
}
