#!/usr/bin/env python
"""Checks for the speech-to-text settings contract.

Run:
    python tests/test_stt_settings.py

No models are downloaded and no network is used: this validates the persisted
config defaults, the provider guard and the source-level contract between the
settings UI, the Python endpoint and the Rust shell.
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

from shared.config_loader import (  # noqa: E402
    DEFAULT_STT_CONFIG,
    get_stt_config,
    save_app_config,
    save_stt_config,
)

FAILED = []


def check(name: str, ok: bool, detail: str = "") -> None:
    status = "PASS  " if ok else "FAIL  "
    print(f"{status}{name}" + (f"  -> {detail}" if detail and not ok else ""))
    if not ok:
        FAILED.append(name)


def reset_stt() -> None:
    save_app_config({"stt": {}})


def test_default_config():
    reset_stt()
    cfg = get_stt_config()
    check("stt config: cloud provider by default", cfg["provider"] == "groq")
    check("stt config: local fallback model", cfg["model"] == DEFAULT_STT_CONFIG["model"])
    check("stt config: russian language by default", cfg["language"] == "ru")
    check("stt config: all defaults present", all(k in cfg for k in DEFAULT_STT_CONFIG))


def test_partial_legacy_config_gets_defaults():
    save_app_config({"stt": {"provider": "local"}})
    cfg = get_stt_config()
    check("stt config: partial save is completed", cfg["provider"] == "local")
    check("stt config: partial save keeps default model", cfg["model"] == "small")
    check("stt config: partial save keeps default language", cfg["language"] == "ru")


def test_provider_and_model_are_persisted():
    reset_stt()
    cfg = save_stt_config(
        {
            "provider": "local",
            "model": "medium",
            "device": "cuda",
            "compute_type": "float16",
            "language": "en",
            "groq_model": "whisper-large-v3",
        }
    )
    check("stt save: local provider persisted", cfg["provider"] == "local")
    check("stt save: local model persisted", cfg["model"] == "medium")
    check("stt save: device persisted", cfg["device"] == "cuda")
    check("stt save: language persisted", cfg["language"] == "en")
    check("stt save: groq model persisted", cfg["groq_model"] == "whisper-large-v3")

    again = get_stt_config()
    check("stt save: survives a reload", again["provider"] == "local" and again["model"] == "medium")


def test_unknown_provider_is_rejected():
    reset_stt()
    try:
        save_stt_config({"provider": "remote"})
    except ValueError:
        check("stt save: unknown provider rejected", True)
    else:
        check("stt save: unknown provider rejected", False, "ValueError was not raised")

    cfg = get_stt_config()
    check("stt save: rejected update did not change config", cfg["provider"] == "groq")


def test_source_contract():
    settings = (ROOT / "src" / "app" / "components" / "SettingsView.tsx").read_text(encoding="utf-8")
    api = (ROOT / "src" / "app" / "api.ts").read_text(encoding="utf-8")
    hook = (ROOT / "src" / "app" / "useChat.ts").read_text(encoding="utf-8")
    backend = (ROOT / "server" / "main.py").read_text(encoding="utf-8")
    rust = (ROOT / "src-tauri" / "src" / "main.rs").read_text(encoding="utf-8")

    check("contract: frontend exposes STT types", "interface STTConfig" in api)
    check("contract: frontend reads STT settings", "getSTTConfig" in api)
    check("contract: frontend writes STT settings", "setSTTConfig" in api)
    check("contract: settings shows the STT provider picker", "STT_PROVIDER_OPTIONS" in settings)
    check("contract: settings asks for the shared Groq key", "API-ключ Groq" in settings)
    check("contract: settings shares one key with chat", "моделей чата" in settings)
    check("contract: no visual stubs remain", "заглушка" not in settings and "StubBadge" not in settings)
    check("contract: backend accepts provider", "provider: str | None" in backend)
    check("contract: backend accepts groq model", "groq_model: str | None" in backend)
    check("contract: rust exposes autostart", "fn set_autostart" in rust and "fn get_autostart" in rust)
    check(
        "contract: autostart uses the Windows Run key",
        r"Software\Microsoft\Windows\CurrentVersion\Run" in rust,
    )
    check("contract: config saves notify other windows", '"config-changed"' in rust)
    check("contract: chat reloads on config changes", '"config-changed"' in hook)


def main():
    test_default_config()
    test_partial_legacy_config_gets_defaults()
    test_provider_and_model_are_persisted()
    test_unknown_provider_is_rejected()
    test_source_contract()
    print("\nFAILED:", len(FAILED))
    for name in FAILED:
        print(" -", name)
    return 1 if FAILED else 0


if __name__ == "__main__":
    raise SystemExit(main())
