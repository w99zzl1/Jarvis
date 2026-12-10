import type { TTSConfig } from "./api";

/**
 * Voices exposed by the local Silero TTS package (`silero-tts==0.0.5`).
 *
 * The backend accepts `model_id`, `language` and `speaker` independently, but
 * in practice they are coupled: v4_ru only speaks Russian and v3_en only
 * English. The settings window therefore picks all three at once from one
 * grouped list instead of letting the user build an invalid combination.
 */

export interface TTSVoiceOption {
  speaker: string;
  label: string;
}

export interface TTSModelOption {
  id: string;
  language: string;
  label: string;
  voices: TTSVoiceOption[];
}

const RU_VOICES: TTSVoiceOption[] = [
  { speaker: "aidar", label: "Айдар · мужской" },
  { speaker: "baya", label: "Бая · женский" },
  { speaker: "kseniya", label: "Ксения · женский" },
  { speaker: "xenia", label: "Ксения · женский (вариант 2)" },
  { speaker: "eugene", label: "Евгений · мужской" },
  { speaker: "random", label: "Случайный голос" },
];

// v3_en ships 118 voices (en_0 … en_117). Listing them all keeps the picker
// truthful; a voice saved by an older config stays selectable below even if it
// is missing from this list.
const EN_VOICES: TTSVoiceOption[] = Array.from({ length: 118 }, (_, i) => ({
  speaker: `en_${i}`,
  label: `English · en_${i}`,
})).concat({ speaker: "random", label: "English · случайный" });

export const TTS_MODELS: TTSModelOption[] = [
  {
    id: "v4_ru",
    language: "ru",
    label: "Русский · Silero v4",
    voices: RU_VOICES,
  },
  {
    id: "v3_en",
    language: "en",
    label: "English · Silero v3",
    voices: EN_VOICES,
  },
];

/** Sample rates Silero actually renders (anything else makes apply_tts throw). */
export const SAMPLE_RATES = [48000, 24000, 8000];

export interface VoiceChoice {
  model_id: string;
  language: string;
  speaker: string;
}

export function voiceKey(modelId: string, language: string, speaker: string): string {
  return `${modelId}|${language}|${speaker}`;
}

export function currentVoiceKey(tts: TTSConfig): string {
  return voiceKey(tts.model_id, tts.language, tts.speaker);
}

export function parseVoiceKey(value: string): VoiceChoice | null {
  const [model_id, language, speaker] = value.split("|");
  if (!model_id || !language || !speaker) return null;
  return { model_id, language, speaker };
}

const ALL_VOICES = TTS_MODELS.flatMap((model) =>
  model.voices.map((voice) => ({
    model_id: model.id,
    language: model.language,
    speaker: voice.speaker,
    label: voice.label,
  })),
);

export function isKnownVoice(tts: TTSConfig): boolean {
  return ALL_VOICES.some(
    (voice) =>
      voice.model_id === tts.model_id &&
      voice.language === tts.language &&
      voice.speaker === tts.speaker,
  );
}

/** Human label for the current config; falls back to the raw ids. */
export function voiceLabel(tts: TTSConfig): string {
  const match = ALL_VOICES.find(
    (voice) =>
      voice.model_id === tts.model_id &&
      voice.language === tts.language &&
      voice.speaker === tts.speaker,
  );
  return match ? match.label : `${tts.model_id} · ${tts.speaker}`;
}
