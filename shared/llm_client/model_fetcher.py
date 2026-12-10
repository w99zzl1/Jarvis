import logging
import re

import httpx

logger = logging.getLogger("model_fetcher")

NIM_BASE_URL = "https://integrate.api.nvidia.com/v1"

# GET /v1/models is public — it succeeds with no key (and with a garbage key),
# so it is a catalog, NOT the list of models this account may actually call.
# A key without the NGC "Public API Endpoints" service passes /models and then
# gets 403 on every chat/completions call. Probe inference before advertising a
# model, otherwise the picker offers choices that are guaranteed to fail.
NIM_AUTH_HINT = (
    "Ключ NIM проходит /models, но не может запустить inference (HTTP 403 "
    "Authorization failed). Нужна NVIDIA Public API Endpoints: создайте "
    "персональный ключ с этой службой на org.ngc.nvidia.com/setup/api-keys "
    "(или «Get API Key» на build.nvidia.com) и замените сохранённый ключ. "
    "Публичный список моделей не подтверждает доступ аккаунта."
)

# The agent talks to exactly one endpoint: chat.completions (OpenAI-compatible)
# or generate_content (Google). Image, speech, transcription, embedding,
# rerank and moderation models cannot be called that way - they answer HTTP 400
# and the agent dies with a bare "fatal". They are noise in a chat selector.
#
# Google and Groq advertise the capability, so those branches filter on the
# provider's own metadata. OpenAI/NIM do not, so they fall back to this list.
_NON_CHAT_PATTERNS = re.compile(
    r"("
    r"dall-e|imagen|stable-diffusion|flux|cogview|nano-banana|-image|"
    r"tts|whisper|alloy|shimmer|bark|playht|orpheus|transcribe|lyria|"
    r"text-embedding|embedding|embed-|bge|embedqa|embedde|"
    r"rerank|rerankqa|"
    r"omni-moderation|moderation|"
    r"babbage|davinci|cda-|text-curious|turbo-instruct|"
    r"audio-|realtime|visionqa|nv-embed|"
    r"guard|safeguard|deep-research|robotics|computer-use"
    r")",
    re.IGNORECASE,
)

# Google exposes niche models that do generate text but are not general
# assistants; they only add noise to the list.
_GOOGLE_DENY = re.compile(r"^(medlm-|embeddinggemma-|aqa-)", re.IGNORECASE)


def _is_chat_model(provider: str, model_id: str, item: dict) -> bool:
    """Keep a model only if the agent can actually call it as a chat model."""
    mid = model_id.lower()

    if provider == "google":
        # Authoritative part: the API states which methods the model supports.
        methods = item.get("supportedGenerationMethods") or []
        if methods and "generateContent" not in methods:
            return False
        # generateContent is not the same as "a chat assistant": image, tts,
        # music, guard and research models expose it too, so the name filter
        # still has to run.
        if _NON_CHAT_PATTERNS.search(mid):
            return False
        return not _GOOGLE_DENY.match(mid)

    if provider == "groq":
        # Groq tags non-chat entries: "openai/whisper", "openai/guard", ...
        if (item.get("type") or "model") != "model":
            return False
        # Some safety models are still tagged type=model, so check the name too.
        return not _NON_CHAT_PATTERNS.search(mid)

    return not _NON_CHAT_PATTERNS.search(mid)


def _is_preview(model_id: str) -> bool:
    """Preview/experimental builds still work as chat models but are unstable,
    so the UI groups them separately instead of hiding them."""
    return bool(re.search(r"(^|-)preview|exp|experimental|latest", model_id, re.IGNORECASE))


def _verify_nim_access(api_key: str, base_url: str | None, candidates: list[str]) -> tuple[bool, str | None]:
    """Check that the key can actually run inference, not just read the catalog.

    Permission is account/key-wide, so one successful completion is enough.
    A few candidates are tried because some catalog entries are gated or are
    non-chat endpoints that answer 404; those do not say anything about the key.
    """
    url = (base_url or NIM_BASE_URL).rstrip("/") + "/chat/completions"
    headers = {"Authorization": f"Bearer {api_key}"}
    # Prefer small, general chat models; embeddings/guards are filtered above
    # but a few still slip through the name-based catalog filter.
    # Prefer NVIDIA-hosted / well-known chat models first (more likely allowed).
    def _probe_rank(m: str) -> tuple:
        ml = m.lower()
        is_bad = bool(re.search(r"embed|guard|safety|rerank|moderation|clip|detect|retriever|image|visionqa", ml))
        is_nvidia = ml.startswith("nvidia/") or "nemotron" in ml
        is_small = bool(re.search(r"nano|mini|lite|small|8b|4b", ml))
        return (is_bad, 0 if is_nvidia else 1, not is_small, ml)

    probe_ids = sorted(candidates, key=_probe_rank)[:5]

    last_reason: str | None = None
    had_404 = False
    for mid in probe_ids:
        try:
            resp = httpx.post(
                url,
                headers=headers,
                json={
                    "model": mid,
                    "messages": [{"role": "user", "content": "hi"}],
                    "max_tokens": 1,
                },
                timeout=15.0,
            )
        except Exception as e:
            last_reason = f"NIM access probe failed ({type(e).__name__}); cannot confirm model access."
            continue

        if 200 <= resp.status_code < 300:
            return True, None
        if resp.status_code == 401:
            return False, "NIM API key is invalid or expired (HTTP 401)."
        if resp.status_code == 403:
            return False, NIM_AUTH_HINT
        if resp.status_code == 404:
            had_404 = True
        last_reason = f"NIM rejected the probe model '{mid}' (HTTP {resp.status_code})."

    # If every probe was 404, catalog may still be usable; don't block the whole list.
    if had_404 and (last_reason or "").find("404") != -1:
        logger.warning(f"[ModelFetcher] NIM probe got only 404s; allowing catalog anyway. Last: {last_reason}")
        return True, None
    return False, last_reason or "NIM access could not be confirmed."


def fetch_provider_models_detailed(
    provider: str, api_key: str, base_url: str | None = None
) -> tuple[list[str], str | None]:
    """Returns (chat models, reason-when-empty) from the provider's own API."""
    if not api_key:
        return [], None

    provider = provider.lower().strip()
    models: list[str] = []

    try:
        if provider == "groq":
            url = "https://api.groq.com/openai/v1/models"
            headers = {"Authorization": f"Bearer {api_key}"}
            resp = httpx.get(url, headers=headers, timeout=10.0)
            if resp.status_code == 200:
                data = resp.json()
                for item in data.get("data", []):
                    mid = item.get("id")
                    if mid and _is_chat_model(provider, mid, item):
                        models.append(mid)
            else:
                logger.warning(f"[ModelFetcher] Groq returned status {resp.status_code}: {resp.text}")

        elif provider == "openai":
            url = "https://api.openai.com/v1/models"
            headers = {"Authorization": f"Bearer {api_key}"}
            resp = httpx.get(url, headers=headers, timeout=10.0)
            if resp.status_code == 200:
                data = resp.json()
                for item in data.get("data", []):
                    mid = item.get("id")
                    if mid and _is_chat_model(provider, mid, item):
                        models.append(mid)
            else:
                logger.warning(f"[ModelFetcher] OpenAI returned status {resp.status_code}: {resp.text}")

        elif provider == "nim":
            url = base_url or NIM_BASE_URL
            if not url.endswith("/models"):
                url = url.rstrip("/") + "/models"
            headers = {"Authorization": f"Bearer {api_key}"}
            resp = httpx.get(url, headers=headers, timeout=10.0)
            if resp.status_code == 200:
                data = resp.json()
                for item in data.get("data", []):
                    mid = item.get("id")
                    if mid and _is_chat_model(provider, mid, item):
                        models.append(mid)
            else:
                logger.warning(f"[ModelFetcher] NIM returned status {resp.status_code}: {resp.text}")

        elif provider == "openrouter":
            url = "https://openrouter.ai/api/v1/models"
            headers = {"Authorization": f"Bearer {api_key}"}
            resp = httpx.get(url, headers=headers, timeout=10.0)
            if resp.status_code == 200:
                data = resp.json()
                for item in data.get("data", []):
                    mid = item.get("id")
                    if mid and _is_chat_model(provider, mid, item):
                        models.append(mid)
            else:
                logger.warning(f"[ModelFetcher] OpenRouter returned status {resp.status_code}: {resp.text}")

        elif provider == "openai_compat":
            if base_url:
                url = base_url.rstrip("/") + "/models"
                headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
                resp = httpx.get(url, headers=headers, timeout=10.0)
                if resp.status_code == 200:
                    data = resp.json()
                    for item in data.get("data", []):
                        mid = item.get("id")
                        if mid and _is_chat_model(provider, mid, item):
                            models.append(mid)

        elif provider == "google":
            url = f"https://generativelanguage.googleapis.com/v1beta/models?key={api_key}"
            resp = httpx.get(url, timeout=10.0)
            if resp.status_code == 200:
                data = resp.json()
                for m in data.get("models", []):
                    name = m.get("name", "")
                    mid = name.replace("models/", "") if name else ""
                    if mid and _is_chat_model(provider, mid, m):
                        models.append(mid)
            else:
                logger.warning(f"[ModelFetcher] Google returned status {resp.status_code}: {resp.text}")

    except Exception as e:
        logger.warning(f"[ModelFetcher] Error fetching models for {provider}: {e}")

    # Deduplicate while preserving provider order.
    seen: set[str] = set()
    unique: list[str] = []
    for m in models:
        if m not in seen:
            seen.add(m)
            unique.append(m)

    # NIM's catalog endpoint is public. Only advertise models after confirming
    # this key can actually call inference; otherwise every selection 403s.
    if provider == "nim" and unique:
        ok, reason = _verify_nim_access(api_key, base_url, unique)
        if not ok:
            logger.warning(f"[ModelFetcher] NIM access check failed: {reason}")
            return [], reason

    return unique, None


def fetch_provider_models(provider: str, api_key: str, base_url: str | None = None) -> list[str]:
    """Backward-compatible wrapper for callers that only need the model list."""
    models, _reason = fetch_provider_models_detailed(provider, api_key, base_url)
    return models


def check_connected_providers_and_fetch_models_detailed(
    api_keys_dict: dict | None = None,
) -> tuple[dict[str, list[str]], dict[str, str]]:
    """
    Проверяет список подключенных провайдеров и по каждому запрашивает
    список предоставляемых им моделей через официальный API.
    """
    import os
    import config.main as config_main
    
    # Сбор ключей из разных источников
    keys = {}
    base_urls = {}
    if isinstance(api_keys_dict, dict):
        for p, entry in api_keys_dict.items():
            if isinstance(entry, dict) and entry.get("key"):
                keys[p] = entry.get("key")
                if entry.get("base_url"):
                    base_urls[p] = entry["base_url"]
            elif isinstance(entry, str) and entry:
                keys[p] = entry

    # Добавляем дефолтные/env ключи
    if "groq" not in keys:
        g_key = config_main.GROQ_API_KEY or os.environ.get("GROQ_API_KEY")
        if g_key:
            keys["groq"] = g_key
    if "google" not in keys:
        go_key = config_main.GOOGLE_API_KEY or os.environ.get("GOOGLE_API_KEY")
        if go_key:
            keys["google"] = go_key
    if "openai" not in keys:
        o_key = os.environ.get("OPENAI_API_KEY")
        if o_key:
            keys["openai"] = o_key
    if "nim" not in keys:
        n_key = getattr(config_main, "NIM_API_KEY", None) or os.environ.get("NIM_API_KEY")
        if n_key:
            keys["nim"] = n_key
    if "openrouter" not in keys:
        or_key = getattr(config_main, "OPENROUTER_API_KEY", None) or os.environ.get("OPENROUTER_API_KEY")
        if or_key:
            keys["openrouter"] = or_key

    logger.info(f"[ModelFetcher] Checking connected providers: {list(keys.keys())}")

    result: dict[str, list[str]] = {}
    errors: dict[str, str] = {}
    for provider, key in keys.items():
        if key:
            models, reason = fetch_provider_models_detailed(
                provider, key, base_url=base_urls.get(provider)
            )
            if models:
                # Stable first, preview last: the model list is a picker, and the
                # reliable choices should not be buried under experimental builds.
                models.sort(key=lambda m: (_is_preview(m), m.lower()))
                result[provider] = models
                logger.info(f"[ModelFetcher] Provider '{provider}' connected, fetched {len(models)} chat models.")
            else:
                if reason:
                    errors[provider] = reason
                logger.warning(
                    f"[ModelFetcher] Provider '{provider}' has key but returned 0 models."
                    + (f" Reason: {reason}" if reason else "")
                )
        else:
            logger.info(f"[ModelFetcher] Provider '{provider}' has no API key.")

    return result, errors


def check_connected_providers_and_fetch_models(api_keys_dict: dict | None = None) -> dict[str, list[str]]:
    """Backward-compatible wrapper used by startup warm-up and the agent factory."""
    models, _errors = check_connected_providers_and_fetch_models_detailed(api_keys_dict)
    return models
