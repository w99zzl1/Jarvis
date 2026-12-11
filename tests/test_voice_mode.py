#!/usr/bin/env python
"""Checks for the Voice Mode contract.

Run:
    python tests/test_voice_mode.py

Covers three things that used to break hands-free use:
  * a spoken turn gets a two-sentence system-prompt contract;
  * a broken STT settings file cannot kill a streaming session;
  * the UI keeps the live caption, never drops a voice send while a turn is
    still finishing, and can silence TTS when the user starts speaking.
"""

import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_TMP = tempfile.TemporaryDirectory()
os.environ["JARVIS_DATA_DIR"] = _TMP.name

FAILED = []


def check(name: str, ok: bool, detail: str = "") -> None:
    status = "PASS  " if ok else "FAIL  "
    print(f"{status}{name}" + (f"  -> {detail}" if detail and not ok else ""))
    if not ok:
        FAILED.append(name)


def test_voice_prompt_contract():
    from server.routes.chat import _voice_system_prompt

    base = "BASE PROMPT"
    spoken = _voice_system_prompt(base, True)
    check("voice prompt: text turns are untouched", _voice_system_prompt(base, False) == base)
    check("voice prompt: spoken turns get the rule block", "--- VOICE MODE ---" in spoken)
    check("voice prompt: base prompt is preserved", spoken.startswith(base))
    check(
        "voice prompt: answers are limited to two sentences",
        "two short, natural sentences" in spoken,
    )
    check(
        "voice prompt: no markdown or tool narration",
        "Do not use lists" in spoken and "Do not narrate tools" in spoken,
    )
    check(
        "voice prompt: applied once even if called twice",
        _voice_system_prompt(spoken, True).count("--- VOICE MODE ---") == 1,
    )

    from server.routes.chat import _voice_answer

    check(
        "voice answer: a longer reply is cut to two sentences",
        _voice_answer("Первое. Второе. Третье.") == "Первое. Второе.",
    )
    check(
        "voice answer: a two-sentence reply is untouched",
        _voice_answer("Готово. Файл на месте.") == "Готово. Файл на месте.",
    )
    check(
        "voice answer: dots inside paths are not sentence breaks",
        _voice_answer(r"Файл лежит в C:\Users\Samsonov\a.txt на диске.")
        == r"Файл лежит в C:\Users\Samsonov\a.txt на диске.",
    )
    check("voice answer: whitespace is flattened", _voice_answer("Строка\n\nвторая.") == "Строка вторая.")
    check("voice answer: empty stays empty", _voice_answer("") == "")


def test_stt_config_guard():
    import server.routes.stt as stt

    original_loader = stt.get_stt_config
    original_cache = stt._cached_stt_config
    try:
        # A user config can be absent/broken; the loader then legitimately
        # returns None and every session would crash on ``.get``.
        stt.get_stt_config = lambda: None
        stt._cached_stt_config = None
        cfg = stt._get_stt_config()
        check("stt guard: None becomes a dict", isinstance(cfg, dict))
        check("stt guard: empty config is safe", cfg == {})
        check("stt guard: language falls back", stt._language() == "ru")
        check("stt guard: provider falls back", stt._stt_provider() == "groq")
    finally:
        stt.get_stt_config = original_loader
        stt._cached_stt_config = original_cache


def test_source_contract():
    app = ROOT / "src" / "app"
    voice = (app / "components" / "VoiceCore.tsx").read_text(encoding="utf-8")
    hook = (app / "useChat.ts").read_text(encoding="utf-8")
    api = (app / "api.ts").read_text(encoding="utf-8")
    chat = (ROOT / "server" / "routes" / "chat.py").read_text(encoding="utf-8")
    main = (ROOT / "server" / "main.py").read_text(encoding="utf-8")

    check("ui: live caption exists", 'id="voiceCaption"' in voice)
    check("ui: caption shows the spoken request", "setVoiceRequest" in voice)
    check("ui: caption swaps to the short answer", "setVoiceReply" in voice)
    check("ui: answer has its own styling", "is-answer" in voice)
    check("ui: recording shows a live caret", "voice-caret" in voice)
    check("ui: starting the mic silences the assistant", "stopAudioPlayback()" in voice)

    check(
        "hook: voice is not dropped while a turn finishes",
        'if (source !== "voice") return;' in hook,
    )
    check("hook: the old turn is stopped before the voice send", "stopAudioPlayback();" in hook)
    check("api: playback can be stopped and released", "export function stopAudioPlayback" in api)

    check(
        "backend: voice mode rules are appended at every agent entry point",
        chat.count("_voice_system_prompt(") == 4,
    )
    check(
        "backend: caption model is preloaded at startup",
        "_get_partial_model" in main and "Speech caption model ready" in main,
    )
    check(
        "backend: spoken replies are capped when returned",
        chat.count("_voice_answer(") == 4,
    )


def main():
    test_voice_prompt_contract()
    test_stt_config_guard()
    test_source_contract()
    print("\nFAILED:", len(FAILED))
    for name in FAILED:
        print(" -", name)
    return 1 if FAILED else 0


if __name__ == "__main__":
    raise SystemExit(main())
