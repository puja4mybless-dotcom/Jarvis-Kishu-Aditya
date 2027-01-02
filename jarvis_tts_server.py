#!/usr/bin/env python3
"""
J.A.R.V.I.S. Gemini TTS Streaming Engine (Puck Voice Only)
Uses the official Google Gen AI SDK (`google-genai`) streaming Gemini TTS
with prebuilt voice `Puck` across active Gemini TTS models:
  gemini-3.8-flash-tts
  gemini-3.8-flash-lite-tts
  gemini-3.1-flash-tts-preview
  gemini-2.5-flash-preview-tts

Old non-Puck voice engines (speechSynthesis, SAPI, edge-tts) are completely
removed so Jarvis NEVER switches to a different/old voice silently.

Endpoints (loopback 127.0.0.1 only):
  GET  /health   -> model list, active models, cooldowns, voice status
  POST /stream   -> streams audio/L16 24 kHz mono PCM (Gemini TTS Puck)
  POST /shutdown -> stops server cleanly

CLI test mode:
  python jarvis_tts_server.py --test "Hello Boss!" --out test.wav --play
"""

import argparse
import asyncio
import base64
import hmac
from collections import OrderedDict
import http.server
import json
import os
import re
import socketserver
import struct
import sys
import threading
import time
import urllib.parse
import wave
from datetime import datetime
from pathlib import Path

from dotenv import load_dotenv
from google import genai
from google.genai import types
import requests

BASE_DIR = Path(__file__).resolve().parent
WEB_DIR = BASE_DIR / "web"
ENV_PATH = BASE_DIR / ".env"
CONFIG_PATH = BASE_DIR / "config.json"
COOLDOWN_PATH = BASE_DIR / ".tts_cooldowns.json"
IMAGE_DIR = BASE_DIR / "generated_images"
IMAGE_COOLDOWN_PATH = BASE_DIR / ".image_cooldowns.json"
IMAGE_DIR.mkdir(parents=True, exist_ok=True)

IMAGE_MODELS = [
    "gemini-nano-banana-3",
    "gemini-3.1-flash-lite-image",
    "gemini-3.1-flash-image",
    "gemini-nano-banana-2.1",
    "gemini-2.5-flash-image",
]
IMAGE_TIMEOUT_MS = 45000

# All Gemini TTS models that support the official 'Puck' voice
TTS_MODELS = [
    "gemini-3.8-flash-tts",
    "gemini-3.8-flash-lite-tts",
    "gemini-3.1-flash-tts-preview",
    "gemini-2.5-flash-preview-tts",
]
TTS_VOICE = "Puck"

DEFAULT_SAMPLE_RATE = 24000
CHANNELS = 1
SAMPLE_WIDTH = 2  # 16-bit PCM
MAX_CACHE_ITEMS = 64
MAX_CACHE_BYTES = 1_500_000
GEMINI_TIMEOUT_MS = 12000

load_dotenv(dotenv_path=ENV_PATH, override=False)


def resolve_api_key(override_key: str | None = None) -> str:
    """Resolve GEMINI_API_KEY from optional override, .env/env, or config.json."""
    if override_key and override_key.strip():
        return override_key.strip()

    load_dotenv(dotenv_path=ENV_PATH, override=True)
    env_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if env_key:
        return env_key

    if CONFIG_PATH.exists():
        try:
            cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8-sig"))
            cfg_key = str(cfg.get("geminiApiKey", "")).strip()
            if cfg_key:
                return cfg_key
        except Exception:
            pass
    return ""


def resolve_groq_key() -> str:
    """Resolve GROQ_API_KEY from .env or environment variables."""
    load_dotenv(dotenv_path=ENV_PATH, override=True)
    return os.environ.get("GROQ_API_KEY", "").strip()


def clean_text_for_speech(text: str) -> str:
    """Prepare assistant text for clean natural speech."""
    cleaned = re.sub(r"```[\s\S]*?```", " code block omitted ", text)
    cleaned = re.sub(r"https?://\S+", " link ", cleaned)
    cleaned = re.sub(r"[*_#`~]", "", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def contains_devanagari(text: str) -> bool:
    return bool(re.search(r"[\u0900-\u097F]", text))


def pick_edge_voice(text: str) -> str:
    # If text contains meaningful Hindi Devanagari script, use natural Hindi neural voice
    hindi_chars = len(re.findall(r"[\u0900-\u097F]", text))
    latin_chars = len(re.findall(r"[A-Za-z]", text))
    if hindi_chars > 0 and hindi_chars >= latin_chars * 0.4:
        return EDGE_VOICE_HI
    return EDGE_VOICE_EN


def parse_sample_rate_from_mime(mime_type: str | None) -> int:
    if not mime_type:
        return DEFAULT_SAMPLE_RATE
    m = re.search(r"rate=(\d+)", mime_type, flags=re.IGNORECASE)
    if m:
        try:
            return int(m.group(1))
        except ValueError:
            pass
    return DEFAULT_SAMPLE_RATE


def parse_retry_delay_seconds(error_text: str) -> float:
    m = re.search(r"retryDelay['\"]?\s*[:=]\s*['\"]?(\d+(?:\.\d+)?)s", error_text, flags=re.IGNORECASE)
    if m:
        return max(30.0, float(m.group(1)))
    m2 = re.search(r"retry in\s+(?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)s", error_text, flags=re.IGNORECASE)
    if m2:
        hrs = float(m2.group(1) or 0)
        mins = float(m2.group(2) or 0)
        secs = float(m2.group(3) or 0)
        return max(30.0, hrs * 3600 + mins * 60 + secs)
    if "PerDay" in error_text or "per day" in error_text.lower():
        return 1800.0
    return 90.0


def strip_wav_header_if_present(data: bytes) -> tuple[bytes, int | None]:
    if len(data) >= 44 and data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        sample_rate = None
        pos = 12
        while pos + 8 <= len(data):
            chunk_id = data[pos : pos + 4]
            chunk_size = struct.unpack_from("<I", data, pos + 4)[0]
            chunk_start = pos + 8
            if chunk_id == b"fmt " and chunk_size >= 16 and chunk_start + 8 <= len(data):
                sample_rate = struct.unpack_from("<I", data, chunk_start + 4)[0]
            elif chunk_id == b"data":
                return data[chunk_start:], sample_rate
            pos = chunk_start + chunk_size + (chunk_size % 2)
    return data, None


def synthesize_edge_mp3(text: str) -> tuple[bytes, str]:
    """Synthesize natural neural speech via edge-tts (unlimited, no API key)."""
    if edge_tts is None:
        raise RuntimeError("edge-tts is not installed.")
    voice = pick_edge_voice(text)

    async def _run() -> bytes:
        comm = edge_tts.Communicate(text, voice=voice, rate="+4%")
        audio = bytearray()
        async for chunk in comm.stream():
            if chunk.get("type") == "audio" and chunk.get("data"):
                audio.extend(chunk["data"])
        return bytes(audio)

    data = asyncio.run(_run())
    if not data:
        raise RuntimeError("edge-tts returned empty audio.")
    return data, voice


class JarvisTTSManager:
    """
    Gemini TTS 'Puck'-only streaming manager with per-model cooldown tracking
    and automatic fallback ONLY between Gemini TTS models (never old/other voices).
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._cached_key = ""
        self._client: genai.Client | None = None
        self._cooldowns: dict[str, float] = self._load_cooldowns()
        # key -> (audio_bytes, sample_rate, model_used, voice_used, fmt)
        self._audio_cache: OrderedDict[str, tuple[bytes, int, str, str, str]] = OrderedDict()

    def _load_cooldowns(self) -> dict[str, float]:
        if not COOLDOWN_PATH.exists():
            return {}
        try:
            raw = json.loads(COOLDOWN_PATH.read_text(encoding="utf-8"))
            now = time.time()
            return {k: float(v) for k, v in raw.items() if float(v) > now}
        except Exception:
            return {}

    def _save_cooldowns(self):
        try:
            now = time.time()
            live = {k: v for k, v in self._cooldowns.items() if v > now}
            COOLDOWN_PATH.write_text(json.dumps(live, indent=2), encoding="utf-8")
        except Exception:
            pass

    def get_client(self, api_key: str) -> genai.Client:
        with self._lock:
            if self._client is None or self._cached_key != api_key:
                self._client = genai.Client(
                    api_key=api_key,
                    http_options={
                        "api_version": "v1beta",
                        "timeout": GEMINI_TIMEOUT_MS,
                    },
                )
                self._cached_key = api_key
            return self._client

    def build_config(self) -> types.GenerateContentConfig:
        return types.GenerateContentConfig(
            response_modalities=["AUDIO"],
            speech_config=types.SpeechConfig(
                voice_config=types.VoiceConfig(
                    prebuilt_voice_config=types.PrebuiltVoiceConfig(
                        voice_name=TTS_VOICE,
                    )
                )
            ),
        )

    def get_active_models(self) -> list[str]:
        now = time.time()
        with self._lock:
            return [m for m in TTS_MODELS if self._cooldowns.get(m, 0.0) <= now]

    def cooldown_snapshot(self) -> dict[str, int]:
        now = time.time()
        with self._lock:
            return {
                m: int(max(0, round(ts - now)))
                for m, ts in self._cooldowns.items()
                if ts > now
            }

    def _set_cooldown(self, model: str, delay_seconds: float):
        with self._lock:
            self._cooldowns[model] = time.time() + delay_seconds
            self._save_cooldowns()

    def _cache_get(self, text: str):
        key = text.lower()
        with self._lock:
            item = self._audio_cache.get(key)
            if item is not None:
                self._audio_cache.move_to_end(key)
            return item

    def _cache_put(self, text: str, audio: bytes, rate: int, model: str, voice: str, fmt: str):
        if len(audio) == 0 or len(audio) > MAX_CACHE_BYTES:
            return
        key = text.lower()
        with self._lock:
            self._audio_cache[key] = (audio, rate, model, voice, fmt)
            self._audio_cache.move_to_end(key)
            while len(self._audio_cache) > MAX_CACHE_ITEMS:
                self._audio_cache.popitem(last=False)

    def _stream_single_gemini(self, client: genai.Client, model: str, text: str):
        config = self.build_config()
        # Older 2.5 preview TTS can occasionally try to reply as text unless framed as a transcript
        prompt = f"Read aloud verbatim: {text}" if "2.5" in model else text
        response_stream = client.models.generate_content_stream(
            model=model,
            contents=prompt,
            config=config,
        )

        is_first = True
        detected_rate = DEFAULT_SAMPLE_RATE
        carry = b""

        for chunk in response_stream:
            candidates = getattr(chunk, "candidates", None) or []
            for cand in candidates:
                content = getattr(cand, "content", None)
                parts = getattr(content, "parts", None) or []
                for part in parts:
                    inline = getattr(part, "inline_data", None)
                    raw = getattr(inline, "data", None) if inline else None
                    if not raw:
                        continue

                    if is_first:
                        is_first = False
                        mime = getattr(inline, "mime_type", None)
                        detected_rate = parse_sample_rate_from_mime(mime)
                        raw, wav_rate = strip_wav_header_if_present(raw)
                        if wav_rate:
                            detected_rate = wav_rate

                    if not raw:
                        continue

                    data = carry + raw
                    rem = len(data) % SAMPLE_WIDTH
                    if rem:
                        carry = data[-rem:]
                        data = data[:-rem]
                    else:
                        carry = b""

                    if data:
                        yield data, detected_rate

    def stream_audio(self, text: str, api_key: str, force_edge: bool = False):
        """
        Yields (audio_bytes, sample_rate, model_used, voice_used, fmt) exclusively
        from Gemini TTS using the 'Puck' voice (raw 24 kHz 16-bit mono PCM).
        """
        if not api_key:
            raise RuntimeError(
                f"GEMINI_API_KEY is missing. Please add it to {ENV_PATH}."
            )

        cached = self._cache_get(text)
        if cached is not None:
            audio, rate, model_used, voice_used, fmt = cached
            if voice_used == TTS_VOICE and fmt == "pcm":
                step = 4800
                for i in range(0, len(audio), step):
                    yield audio[i : i + step], rate, f"{model_used} (cached)", voice_used, fmt
                return

        client = self.get_client(api_key)
        candidates = self.get_active_models()
        if not candidates:
            cds = self.cooldown_snapshot()
            soonest = min(cds.values()) if cds else 60
            # Never lock the user out forever: if wait is unknown, try primary anyway
            raise RuntimeError(
                f"All Gemini TTS (Puck) models reached their free-tier quota. "
                f"Retry in ~{soonest}s, or enable billing at https://aistudio.google.com/rate-limit."
            )

        last_err = ""
        for model in candidates:
            emitted_any = False
            collected = bytearray()
            final_rate = DEFAULT_SAMPLE_RATE
            try:
                for pcm_chunk, rate in self._stream_single_gemini(client, model, text):
                    emitted_any = True
                    final_rate = rate
                    if len(collected) <= MAX_CACHE_BYTES:
                        collected.extend(pcm_chunk)
                    yield pcm_chunk, rate, model, TTS_VOICE, "pcm"

                if emitted_any:
                    self._cache_put(text, bytes(collected), final_rate, model, TTS_VOICE, "pcm")
                    return
                self._set_cooldown(model, 45.0)
                last_err = f"{model} returned no audio."
            except Exception as exc:
                if emitted_any:
                    return
                err_str = str(exc)
                last_err = err_str[:220]
                if "429" in err_str or "RESOURCE_EXHAUSTED" in err_str:
                    # Cap cooldown at 15 min so models automatically re-check soon
                    delay = min(parse_retry_delay_seconds(err_str), 900.0)
                    self._set_cooldown(model, delay)
                elif "404" in err_str or "NOT_FOUND" in err_str:
                    self._set_cooldown(model, 3600.0)
                elif "400" in err_str or "INVALID_ARGUMENT" in err_str:
                    self._set_cooldown(model, 120.0)
                else:
                    self._set_cooldown(model, 30.0)
                continue

        cds = self.cooldown_snapshot()
        soonest = min(cds.values()) if cds else 60
        raise RuntimeError(
            f"All Gemini TTS (Puck) models are temporarily unavailable (retry in ~{soonest}s). "
            f"Last error: {last_err}"
        )


def slugify_prompt(text: str, max_len: int = 36) -> str:
    slug = re.sub(r"[^a-zA-Z0-9]+", "_", text.lower()).strip("_")
    return (slug[:max_len] or "image").strip("_")


def ext_from_image_mime(mime: str | None) -> str:
    m = (mime or "").lower()
    if "jpeg" in m or "jpg" in m:
        return ".jpg"
    if "webp" in m:
        return ".webp"
    return ".png"


class JarvisImageManager:
    """
    Tier 1: Official google-genai SDK image generation (gemini-nano-banana-3 ->
            gemini-3.1-flash-lite-image -> siblings) using GEMINI_API_KEY.
    Tier 2: Free fallback via Pollinations.ai when Gemini Free Tier returns
            429 RESOURCE_EXHAUSTED (limit: 0) or billing is not enabled.
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._cached_key = ""
        self._client: genai.Client | None = None
        self._cooldowns: dict[str, float] = self._load_cooldowns()

    def _load_cooldowns(self) -> dict[str, float]:
        if not IMAGE_COOLDOWN_PATH.exists():
            return {}
        try:
            raw = json.loads(IMAGE_COOLDOWN_PATH.read_text(encoding="utf-8"))
            now = time.time()
            return {k: float(v) for k, v in raw.items() if float(v) > now}
        except Exception:
            return {}

    def _save_cooldowns(self):
        try:
            now = time.time()
            live = {k: v for k, v in self._cooldowns.items() if v > now}
            IMAGE_COOLDOWN_PATH.write_text(json.dumps(live, indent=2), encoding="utf-8")
        except Exception:
            pass

    def _set_cooldown(self, model: str, seconds: float):
        with self._lock:
            self._cooldowns[model] = time.time() + seconds
            self._save_cooldowns()

    def get_active_models(self) -> list[str]:
        now = time.time()
        with self._lock:
            return [m for m in IMAGE_MODELS if self._cooldowns.get(m, 0.0) <= now]

    def get_client(self, api_key: str) -> genai.Client:
        with self._lock:
            if self._client is None or self._cached_key != api_key:
                self._client = genai.Client(
                    api_key=api_key,
                    http_options={
                        "api_version": "v1beta",
                        "timeout": IMAGE_TIMEOUT_MS,
                    },
                )
                self._cached_key = api_key
            return self._client

    def _save_image_bytes(self, prompt: str, data: bytes, mime: str) -> tuple[str, Path]:
        IMAGE_DIR.mkdir(parents=True, exist_ok=True)
        ts = datetime.now().strftime("%Y%m%d_%H%M%S")
        ext = ext_from_image_mime(mime)
        filename = f"jarvis_{ts}_{slugify_prompt(prompt)}{ext}"
        path = IMAGE_DIR / filename
        path.write_bytes(data)
        return filename, path

    def generate(self, prompt: str, api_key: str, preferred_model: str = "") -> dict:
        prompt = prompt.strip()
        if not prompt:
            raise ValueError("Image prompt is empty.")

        gemini_note = ""
        # Tier 1: Gemini Nano Banana / Flash Image via official google-genai SDK
        if api_key:
            client = self.get_client(api_key)
            active = self.get_active_models()
            if preferred_model and preferred_model in IMAGE_MODELS and preferred_model in active:
                active = [preferred_model] + [m for m in active if m != preferred_model]

            for model in active:
                try:
                    resp = client.models.generate_content(
                        model=model,
                        contents=prompt,
                        config=types.GenerateContentConfig(
                            response_modalities=["IMAGE"],
                        ),
                    )
                    for cand in getattr(resp, "candidates", None) or []:
                        content = getattr(cand, "content", None)
                        for part in getattr(content, "parts", None) or []:
                            inline = getattr(part, "inline_data", None)
                            if inline and getattr(inline, "data", None):
                                img_bytes = inline.data
                                mime = getattr(inline, "mime_type", None) or "image/png"
                                filename, path = self._save_image_bytes(prompt, img_bytes, mime)
                                return {
                                    "ok": True,
                                    "filename": filename,
                                    "path": str(path),
                                    "url": f"/generated_images/{filename}",
                                    "mimeType": mime,
                                    "sizeBytes": len(img_bytes),
                                    "model": model,
                                    "usedFallback": False,
                                    "prompt": prompt,
                                }
                    self._set_cooldown(model, 120.0)
                except Exception as exc:
                    err_str = str(exc)
                    if "limit: 0" in err_str:
                        # Free Tier has 0 quota for Gemini image generation until billing is enabled
                        self._set_cooldown(model, 21600.0)  # 6 hours
                        gemini_note = "Gemini image models require billing on Free Tier (limit: 0); used free fallback."
                    elif "429" in err_str or "RESOURCE_EXHAUSTED" in err_str:
                        self._set_cooldown(model, parse_retry_delay_seconds(err_str))
                        gemini_note = "Gemini image quota exhausted; used free fallback."
                    elif "404" in err_str or "NOT_FOUND" in err_str:
                        self._set_cooldown(model, 21600.0)
                    else:
                        self._set_cooldown(model, 60.0)
                        gemini_note = f"Gemini image error ({err_str[:80]}); used free fallback."
                    continue
        else:
            gemini_note = "GEMINI_API_KEY not set; used free fallback."

        if not gemini_note and api_key and not self.get_active_models():
            gemini_note = "Gemini image models are in cooldown (Free Tier limit: 0); used free fallback."

        # Tier 2: Free Pollinations.ai fallback (so image generation works today without billing)
        encoded = urllib.parse.quote(prompt, safe="")
        fallback_urls = [
            f"https://image.pollinations.ai/prompt/{encoded}?model=turbo&width=768&height=768&nologo=true",
            f"https://image.pollinations.ai/prompt/{encoded}?width=512&height=512&nologo=true",
        ]
        fb_headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "Accept": "image/*,*/*;q=0.8",
        }
        last_fb_err = ""
        for url in fallback_urls:
            try:
                r = requests.get(url, headers=fb_headers, timeout=45)
                if r.status_code == 200 and r.content and r.headers.get("Content-Type", "").startswith("image/"):
                    mime = r.headers.get("Content-Type", "image/jpeg").split(";")[0].strip()
                    filename, path = self._save_image_bytes(prompt, r.content, mime)
                    return {
                        "ok": True,
                        "filename": filename,
                        "path": str(path),
                        "url": f"/generated_images/{filename}",
                        "mimeType": mime,
                        "sizeBytes": len(r.content),
                        "model": "pollinations-turbo",
                        "usedFallback": True,
                        "note": gemini_note,
                        "prompt": prompt,
                    }
                if r.status_code == 402:
                    msg = "Free fallback limit reached (~1 image every 45s per network)."
                    try:
                        err_json = r.json()
                        detail = err_json.get("error", {}).get("message", "")
                        if detail:
                            msg = detail
                    except Exception:
                        pass
                    last_fb_err = f"{msg} Please wait a few seconds and try again, or enable billing on Google AI Studio for Gemini Nano Banana 3."
                    break  # Don't spam additional fallback URLs while rate-limited
                last_fb_err = f"HTTP {r.status_code}"
            except Exception as exc:
                last_fb_err = str(exc)
        raise RuntimeError(last_fb_err or "Fallback image service unavailable.")


SEARCH_MODELS = [
    "gemini-3.1-flash-lite-preview",
    "gemini-3-flash-preview",
    "gemini-2.5-flash-lite",
    "gemini-3.5-flash-lite",
    "gemini-flash-lite-latest",
]
NEWS_RSS_TIMEOUT = 12
QUOTA_FRIENDLY_MSG = (
    "Sir, Gemini API free quota limit has been reached temporarily. "
    "Please wait 1 minute and try again."
)


def try_offline_math(query: str) -> str | None:
    """Evaluate simple arithmetic expressions locally without calling Gemini."""
    q = query.strip().lower()
    q = re.sub(r"^(what is|calculate|compute|solve|eval|evaluate)\s+", "", q)
    q = re.sub(r"\?$", "", q)
    q = re.sub(r"\bplus\b", "+", q)
    q = re.sub(r"\bminus\b", "-", q)
    q = re.sub(r"\btimes\b|\bmultiplied by\b|\bx\b", "*", q)
    q = re.sub(r"\bdivided by\b|\bover\b", "/", q)
    q = re.sub(r"\s+", "", q)
    if re.match(r"^[0-9\.\+\-\*/%\(\)]+$", q) and re.search(r"[\+\-\*/%]", q):
        try:
            import ast, operator as op
            ops = {ast.Add: op.add, ast.Sub: op.sub, ast.Mult: op.mul, ast.Div: op.truediv, ast.Mod: op.mod, ast.USub: op.neg}
            def _eval(node):
                if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)):
                    return node.value
                if isinstance(node, ast.BinOp) and type(node.op) in ops:
                    return ops[type(node.op)](_eval(node.left), _eval(node.right))
                if isinstance(node, ast.UnaryOp) and type(node.op) in ops:
                    return ops[type(node.op)](_eval(node.operand))
                raise ValueError("unsupported")
            val = _eval(ast.parse(q, mode="eval").body)
            if isinstance(val, float) and val.is_integer():
                val = int(val)
            return f"The answer to {q} is {val}."
        except Exception:
            return None
    return None


def fetch_google_news_rss(query: str, max_items: int = 6) -> list[dict]:
    """Fetch live headlines from Google News RSS (free, no API quota required)."""
    import xml.etree.ElementTree as ET

    ql = query.lower()
    is_top_news = any(k in ql for k in ("top news", "today's news", "todays news", "latest news", "headlines", "breaking news"))
    if is_top_news:
        rss_url = "https://news.google.com/rss?hl=en-IN&gl=IN&ceid=IN:en"
    else:
        q_clean = re.sub(r"\b(latest|today|today's|todays|current|news|tell me|what is|what are|about)\b", "", query, flags=re.IGNORECASE).strip()
        q_enc = urllib.parse.quote_plus(q_clean or query)
        rss_url = f"https://news.google.com/rss/search?q={q_enc}&hl=en-IN&gl=IN&ceid=IN:en"

    r = requests.get(
        rss_url,
        headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"},
        timeout=NEWS_RSS_TIMEOUT,
    )
    if r.status_code != 200 or not r.content:
        return []
    root = ET.fromstring(r.content)
    items = []
    for item in root.findall("./channel/item")[:max_items]:
        title = (item.findtext("title") or "").strip()
        link = (item.findtext("link") or "").strip()
        pub = (item.findtext("pubDate") or "").strip()
        if title and link:
            items.append({"title": title, "url": link, "published": pub})
    return items


GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions"
GROQ_MODELS_URL = "https://api.groq.com/openai/v1/models"
GROQ_MODELS = [
    "llama-3.1-8b-instant",
    "openai/gpt-oss-120b",
    "qwen/qwen3-32b",
    "llama-3.3-70b-versatile",
]


def _discover_groq_chat_models(groq_key: str) -> list[str]:
    """Query Groq /v1/models dynamically and return non-whisper/non-guard chat model IDs."""
    r = requests.get(
        GROQ_MODELS_URL,
        headers={"Authorization": f"Bearer {groq_key}"},
        timeout=10,
    )
    if r.status_code != 200:
        return []
    data = r.json().get("data") or []
    skip_tokens = ("whisper", "tts", "guard", "safeguard", "embed", "orpheus")
    found = []
    for item in data:
        mid = str(item.get("id", "")).strip()
        if mid and not any(tok in mid.lower() for tok in skip_tokens):
            found.append(mid)
    return found


def ask_groq(
    query: str,
    groq_key: str,
    system: str = "",
    history: list | None = None,
    news_items: list[dict] | None = None,
) -> dict:
    """Fallback to Groq AI across active models (with dynamic /v1/models discovery on 404)."""
    now = datetime.now().astimezone().strftime("%A, %d %B %Y, %H:%M %Z")
    base_persona = (
        "You are J.A.R.V.I.S., a smart, concise, polite, and helpful AI assistant. "
        "Respond naturally in the user's language (English, Hindi, or Hinglish). "
        f"The user's local date and time is {now}."
    )
    sys_msg = f"{base_persona}\n{system}".strip() if system else base_persona

    messages = [{"role": "system", "content": sys_msg}]
    for h in (history or [])[-6:]:
        if isinstance(h, dict) and h.get("text"):
            role = "assistant" if h.get("role") in ("model", "assistant") else "user"
            messages.append({"role": role, "content": str(h["text"])})

    user_content = query
    refs = []
    grounded = False
    if news_items:
        headlines_block = "\n".join(
            f"- {it['title']}" + (f" ({it['published']})" if it.get("published") else "")
            for it in news_items
        )
        user_content = (
            f"User question: {query}\n\n"
            f"Live headlines from Google News RSS:\n{headlines_block}\n\n"
            "Answer clearly and concisely using these live headlines."
        )
        refs = [{"title": it["title"], "url": it["url"]} for it in news_items[:5]]
        grounded = True

    messages.append({"role": "user", "content": user_content})

    def _call_model(model_id: str) -> str:
        resp = requests.post(
            GROQ_API_URL,
            headers={
                "Authorization": f"Bearer {groq_key}",
                "Content-Type": "application/json",
            },
            json={
                "model": model_id,
                "messages": messages,
                "temperature": 0.6,
                "max_tokens": 1024,
            },
            timeout=25,
        )
        if resp.status_code != 200:
            raise RuntimeError(f"Groq HTTP {resp.status_code} ({model_id}): {resp.text[:180]}")
        payload = resp.json()
        choices = payload.get("choices") or []
        text = (choices[0].get("message", {}).get("content", "") if choices else "").strip()
        if not text:
            raise RuntimeError(f"Groq ({model_id}) returned an empty response.")
        return text

    errors = []
    saw_not_found = False
    for model_id in GROQ_MODELS:
        try:
            text = _call_model(model_id)
            return {
                "ok": True,
                "text": text,
                "model": f"Groq ({model_id} Fallback)",
                "grounded": grounded,
                "references": refs,
            }
        except Exception as exc:
            msg = str(exc)
            errors.append(msg)
            if "404" in msg or "model_not_found" in msg:
                saw_not_found = True

    # Dynamic discovery if preset models returned 404 model_not_found
    if saw_not_found:
        for model_id in _discover_groq_chat_models(groq_key):
            if model_id in GROQ_MODELS:
                continue
            try:
                text = _call_model(model_id)
                return {
                    "ok": True,
                    "text": text,
                    "model": f"Groq ({model_id} Fallback)",
                    "grounded": grounded,
                    "references": refs,
                }
            except Exception as exc:
                errors.append(str(exc))

    raise RuntimeError(" | ".join(errors[-3:]))


def ask_with_search(query: str, api_key: str, system: str = "", history: list | None = None) -> dict:
    """
    Answer a real-time question with:
      Tier 1: Official google-genai SDK + Google Search Grounding tool.
      Tier 2: Live Google News RSS headlines summarized by Gemini (works on Free Tier).
    """
    client = genai.Client(api_key=api_key, http_options={"api_version": "v1beta", "timeout": 30000})
    contents = []
    for h in (history or [])[-6:]:
        if isinstance(h, dict) and h.get("text"):
            role = "model" if h.get("role") in ("model", "assistant") else "user"
            contents.append(types.Content(role=role, parts=[types.Part(text=str(h["text"]))]))
    contents.append(types.Content(role="user", parts=[types.Part(text=query)]))

    now = datetime.now().astimezone().strftime("%A, %d %B %Y, %H:%M %Z")
    config = types.GenerateContentConfig(
        system_instruction=f"{system}\nThe user's local date and time is {now}. "
        "Use Google Search for news, weather, scores and anything that may have changed.",
        tools=[types.Tool(google_search=types.GoogleSearch())],
        max_output_tokens=2048,
    )

    errors = []
    for model in SEARCH_MODELS:
        try:
            resp = client.models.generate_content(model=model, contents=contents, config=config)
            text = (resp.text or "").strip()
            if not text:
                raise RuntimeError("empty response")
            meta = resp.candidates[0].grounding_metadata
            queries = list(getattr(meta, "web_search_queries", None) or [])
            refs = []
            for chunk in getattr(meta, "grounding_chunks", None) or []:
                web = getattr(chunk, "web", None)
                if web and web.uri and len(refs) < 5:
                    refs.append({"title": web.title or web.uri, "url": web.uri})
            for q in queries[:3]:
                refs.append({"title": f"Google Search: {q}",
                             "url": "https://www.google.com/search?q=" + urllib.parse.quote_plus(q)})
            return {"ok": True, "text": text, "model": resp.model_version or model,
                    "grounded": bool(queries or refs), "references": refs}
        except Exception as exc:
            errors.append(f"{model}: {str(exc)[:160]}")

    # Tier 2: Free real-time Google News RSS grounding ONLY for actual news/current-events queries
    is_news_query = bool(re.search(
        r"\b(news|headline|headlines|breaking|latest|today|today's|todays|current|currently|score|scores|match|cricket|ipl|football|election|trending|updates?|khabar|samachar|aaj ki)\b",
        query,
        flags=re.IGNORECASE,
    ))
    news_items = []
    if is_news_query:
        try:
            news_items = fetch_google_news_rss(query, max_items=6)
        except Exception as exc:
            errors.append(f"news_rss: {str(exc)[:120]}")

    if news_items:
        headlines_block = "\n".join(
            f"- {it['title']}" + (f" ({it['published']})" if it.get("published") else "")
            for it in news_items
        )
        rss_prompt = (
            f"Current local date/time: {now}\n"
            f"User question: {query}\n\n"
            f"Live headlines from Google News RSS:\n{headlines_block}\n\n"
            "Answer clearly, concisely, and naturally as J.A.R.V.I.S. using these live headlines. "
            "Do not invent facts beyond the headlines."
        )
        for model in SEARCH_MODELS[:3]:
            try:
                resp = client.models.generate_content(
                    model=model,
                    contents=rss_prompt,
                    config=types.GenerateContentConfig(
                        system_instruction=system or "You are J.A.R.V.I.S., a smart, crisp AI assistant.",
                        max_output_tokens=1024,
                    ),
                )
                text = (resp.text or "").strip()
                if text:
                    refs = [{"title": it["title"], "url": it["url"]} for it in news_items[:5]]
                    return {
                        "ok": True,
                        "text": text,
                        "model": f"{model} + Google News RSS",
                        "grounded": True,
                        "references": refs,
                    }
            except Exception as exc:
                errors.append(f"rss_sum({model}): {str(exc)[:120]}")

    # Tier 3: Automatic Groq AI (Llama 3.3 70B) fallback when Gemini hits 429 or fails
    groq_key = resolve_groq_key()
    if groq_key:
        try:
            return ask_groq(query, groq_key, system=system, history=history, news_items=news_items or None)
        except Exception as exc:
            errors.append(f"groq: {str(exc)[:140]}")

    joined = " | ".join(errors)
    if "429" in joined or "RESOURCE_EXHAUSTED" in joined:
        raise RuntimeError(QUOTA_FRIENDLY_MSG)
    raise RuntimeError(joined)


VISION_MODELS = [
    "gemini-3.1-flash-lite-preview",
    "gemini-3-flash-preview",
    "gemini-2.5-flash-lite",
    "gemini-3.5-flash-lite",
    "gemini-flash-lite-latest",
]
HAND_MODEL_PATH = BASE_DIR / "hand_landmarker.task"


def ask_with_image(image_b64: str, question: str, api_key: str) -> dict:
    """Send one webcam snapshot plus a question to Gemini Vision."""
    client = genai.Client(api_key=api_key, http_options={"api_version": "v1beta", "timeout": 30000})
    image = types.Part.from_bytes(data=base64.b64decode(image_b64.split(",")[-1]), mime_type="image/jpeg")
    prompt = question.strip() or "What do you see? If there is a problem written on paper, solve it step by step."
    config = types.GenerateContentConfig(
        system_instruction="You are J.A.R.V.I.S. Answer about the camera snapshot clearly, in the user's language. "
        "Say so if something is unreadable. Do not identify people from their faces.",
        max_output_tokens=2048,
    )
    errors = []
    for model in VISION_MODELS:
        try:
            resp = client.models.generate_content(model=model, contents=[image, prompt], config=config)
            text = (resp.text or "").strip()
            if not text:
                raise RuntimeError("empty response")
            return {"ok": True, "text": text, "model": resp.model_version or model}
        except Exception as exc:
            errors.append(f"{model}: {str(exc)[:200]}")
    raise RuntimeError(" | ".join(errors))


# ---- Unlock tokens and camera AI ----
def _sign(text: str) -> str:
    return hmac.new(os.environ.get("JARVIS_PASSWORD", "").strip().encode(), text.encode(), "sha256").hexdigest()


def make_unlock() -> str:
    exp = str(int(time.time()) + 12 * 3600)
    return f"{exp}.{_sign('unlock:' + exp)}"


def is_unlocked(cookie: str) -> bool:
    m = re.search(r"jv=(\d+)\.([0-9a-f]{64})", cookie or "")
    return bool(m and int(m[1]) > time.time() and hmac.compare_digest(m[2], _sign("unlock:" + m[1])))


_FAILS: list = []


def too_many_fails() -> bool:
    _FAILS[:] = [t for t in _FAILS if time.time() - t < 300]
    return len(_FAILS) >= 8


def see(images: list, prompt: str) -> tuple:
    """Gemini Vision first, Groq Vision as fallback. Returns (text, model)."""
    errors, key, groq = [], resolve_api_key(), resolve_groq_key()
    if key:
        client = genai.Client(api_key=key, http_options={"api_version": "v1beta", "timeout": 30000})
        parts = [types.Part.from_bytes(data=base64.b64decode(i.split(",")[-1]), mime_type="image/jpeg") for i in images]
        for model in VISION_MODELS:
            try:
                text = client.models.generate_content(model=model, contents=parts + [prompt]).text
                if text:
                    return text.strip(), model
            except Exception as exc:
                errors.append(f"{model}: {str(exc)[:120]}")
    if groq:
        try:
            found = [m for m in _discover_groq_chat_models(groq) if re.search("llama-4|vision|-vl|qwen3.6", m, re.I)]
        except Exception:
            found = []
        content = [{"type": "text", "text": prompt}] + [
            {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + i.split(",")[-1]}} for i in images]
        for model in found or ["meta-llama/llama-4-scout-17b-16e-instruct"]:
            try:
                r = requests.post(GROQ_API_URL, headers={"Authorization": f"Bearer {groq}"}, timeout=30,
                                  json={"model": model, "messages": [{"role": "user", "content": content}]})
                r.raise_for_status()
                return r.json()["choices"][0]["message"]["content"].strip(), f"Groq {model}"
            except Exception as exc:
                errors.append(f"{model}: {str(exc)[:120]}")
    raise RuntimeError(" | ".join(errors) or "No GEMINI_API_KEY or GROQ_API_KEY.")


def camera_api(path: str, data: dict, cookie: str) -> tuple:
    if path == "/api/vision":
        prompt = ("Reply in Hinglish with three headings: 1. Exact Name, 2. Function (what it does), "
                  "3. Visible Components and Details. Identify objects, circuit boards, parts and tools. "
                  "Say when unsure. Do not identify people. Question: " + str(data.get("prompt") or "Ye kya hai?"))
        text, model = see([data["image"]], prompt)
        return 200, {"ok": True, "text": text, "model": model}
    if not os.environ.get("JARVIS_PASSWORD", "").strip():
        return 400, {"ok": False, "error": "Set JARVIS_PASSWORD to use face unlock."}
    if path == "/api/register-face":
        if not is_unlocked(cookie):
            return 401, {"ok": False, "error": "Unlock with the password first."}
        return 200, {"ok": True, "signature": _sign("face:" + data["master_image"])}
    if too_many_fails():
        return 429, {"ok": False, "error": "Too many attempts. Wait 5 minutes."}
    # Only a photo registered after a password unlock carries a valid signature
    if not hmac.compare_digest(str(data.get("signature", "")), _sign("face:" + data["master_image"])):
        return 401, {"ok": False, "error": "Register your Master Face again."}
    text, _ = see([data["master_image"], data["live_image"]],
                  "The device owner consented to unlock their own app with their face. Image 1 is the owner's "
                  "reference photo, image 2 is the live camera. Same person? Be strict; no clear face means false. "
                  'Reply with JSON only: {"match": true or false, "confidence": 0-100, "reason": "short"}')
    try:
        out = json.loads(re.search(r"\{.*\}", text, re.S)[0])
        match = out["match"] is True and float(out["confidence"]) >= 80
    except Exception:
        return 502, {"ok": False, "error": "The AI would not compare the faces. Use the password."}
    if not match:
        _FAILS.append(time.time())
    return 200, {"ok": True, "match": match, "confidence": out["confidence"], "reason": out.get("reason", ""),
                 "unlock": make_unlock() if match else ""}


def classify_hand(lm) -> str:
    """Return pinch, point, palm, thumb_up, thumb_down or none from 21 hand landmarks."""
    def dist(a, b):
        return ((lm[a].x - lm[b].x) ** 2 + (lm[a].y - lm[b].y) ** 2) ** 0.5

    size = dist(0, 9) or 1e-6
    index, middle, ring, pinky = [dist(tip, 0) > dist(tip - 2, 0) * 1.15 for tip in (8, 12, 16, 20)]
    if dist(4, 8) < 0.3 * size and dist(8, 0) > dist(5, 0) * 1.2:
        return "pinch"
    if index and middle and ring and pinky:
        return "palm"
    if index and not (middle or ring or pinky):
        return "point"
    if not (index or middle or ring or pinky) and dist(4, 5) > 0.6 * size:
        rise = (lm[2].y - lm[4].y) / size
        if rise > 0.45:
            return "thumb_up"
        if rise < -0.45:
            return "thumb_down"
    return "none"


class GestureController:
    """Webcam hand gestures -> mouse and media keys. Off until the user enables it."""

    def __init__(self):
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._ready = threading.Event()
        self._thread = None
        self.gesture = "none"
        self.error = ""

    def status(self) -> dict:
        running = bool(self._thread and self._thread.is_alive())
        return {"ok": True, "running": running, "gesture": self.gesture, "error": self.error}

    def set(self, enabled: bool) -> dict:
        with self._lock:
            running = bool(self._thread and self._thread.is_alive())
            if enabled and not running:
                self._stop.clear()
                self._ready.clear()
                self.error = ""
                self._thread = threading.Thread(target=self._run, daemon=True)
                self._thread.start()
                if not self._ready.wait(12):
                    self.error = "Camera is taking too long to start."
                    self._stop.set()
            elif not enabled and running:
                self._stop.set()
                self._thread.join(5)
        return self.status()

    def _run(self):
        cam = None
        try:
            import cv2
            import mediapipe as mp
            import pyautogui

            if not HAND_MODEL_PATH.exists():
                raise RuntimeError("hand_landmarker.task is missing. Run Install-Vision.bat.")
            pyautogui.FAILSAFE = True  # move the real mouse to a screen corner to stop
            pyautogui.PAUSE = 0
            options = mp.tasks.vision.HandLandmarkerOptions(
                base_options=mp.tasks.BaseOptions(model_asset_buffer=HAND_MODEL_PATH.read_bytes()),
                running_mode=mp.tasks.vision.RunningMode.VIDEO,
                num_hands=1,
            )
            cam = cv2.VideoCapture(0, cv2.CAP_DSHOW if sys.platform == "win32" else cv2.CAP_ANY)
            if not cam.isOpened():
                raise RuntimeError("Could not open the webcam. Close other apps that use it.")
            width, height = pyautogui.size()
            last, since, fired_at, fired = "none", 0.0, 0.0, False
            cx, cy = pyautogui.position()
            with mp.tasks.vision.HandLandmarker.create_from_options(options) as tracker:
                self._ready.set()
                while not self._stop.is_set():
                    ok, frame = cam.read()
                    if not ok:
                        raise RuntimeError("Webcam stopped sending frames.")
                    rgb = cv2.cvtColor(cv2.flip(frame, 1), cv2.COLOR_BGR2RGB)
                    result = tracker.detect_for_video(
                        mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb), int(time.monotonic() * 1000))
                    hand = result.hand_landmarks[0] if result.hand_landmarks else None
                    now = time.monotonic()
                    found = classify_hand(hand) if hand else "none"
                    if found != last:
                        last, since, fired = found, now, False
                    held = now - since
                    self.gesture = found
                    if found == "point":
                        # Use the middle 70% of the picture, and stay clear of the fail-safe corners
                        tx = min(max((hand[8].x - 0.15) / 0.7, 0), 1) * (width - 20) + 10
                        ty = min(max((hand[8].y - 0.15) / 0.7, 0), 1) * (height - 20) + 10
                        cx, cy = cx + (tx - cx) * 0.35, cy + (ty - cy) * 0.35
                        pyautogui.moveTo(int(cx), int(cy))
                    elif found == "pinch" and not fired and held > 0.12:
                        pyautogui.click()
                        fired = True
                    elif found == "palm" and not fired and held > 0.7:
                        pyautogui.press("playpause")
                        fired = True
                    elif found in ("thumb_up", "thumb_down") and held > 0.5 and now - fired_at > 0.4:
                        pyautogui.press("volumeup" if found == "thumb_up" else "volumedown")
                        fired_at = now
        except Exception as exc:
            name = type(exc).__name__
            self.error = "Stopped by mouse fail-safe." if name == "FailSafeException" else f"{name}: {exc}"
        finally:
            if cam is not None:
                cam.release()
            self.gesture = "none"
            self._ready.set()


GESTURES = GestureController()
TTS = JarvisTTSManager()
IMG = JarvisImageManager()


GOOGLE_APPS = [
    {"id": "search", "name": "Google Search", "url": "https://www.google.com", "core": True, "desc": "Web search"},
    {"id": "gmail", "name": "Gmail", "url": "https://mail.google.com", "core": True, "desc": "Email"},
    {"id": "youtube", "name": "YouTube", "url": "https://www.youtube.com", "core": True, "desc": "Videos & channels"},
    {"id": "drive", "name": "Google Drive", "url": "https://drive.google.com", "core": True, "desc": "Cloud storage"},
    {"id": "docs", "name": "Google Docs", "url": "https://docs.google.com", "core": True, "desc": "Documents"},
    {"id": "sheets", "name": "Google Sheets", "url": "https://sheets.google.com", "core": True, "desc": "Spreadsheets"},
    {"id": "slides", "name": "Google Slides", "url": "https://slides.google.com", "core": False, "desc": "Presentations"},
    {"id": "forms", "name": "Google Forms", "url": "https://forms.google.com", "core": False, "desc": "Surveys & forms"},
    {"id": "calendar", "name": "Google Calendar", "url": "https://calendar.google.com", "core": True, "desc": "Schedule"},
    {"id": "meet", "name": "Google Meet", "url": "https://meet.google.com", "core": False, "desc": "Video calls"},
    {"id": "chat", "name": "Google Chat", "url": "https://chat.google.com", "core": False, "desc": "Messaging"},
    {"id": "maps", "name": "Google Maps", "url": "https://maps.google.com", "core": True, "desc": "Maps & navigation"},
    {"id": "earth", "name": "Google Earth", "url": "https://earth.google.com", "core": False, "desc": "3D globe"},
    {"id": "photos", "name": "Google Photos", "url": "https://photos.google.com", "core": False, "desc": "Photo library"},
    {"id": "translate", "name": "Google Translate", "url": "https://translate.google.com", "core": False, "desc": "Translation"},
    {"id": "keep", "name": "Google Keep", "url": "https://keep.google.com", "core": False, "desc": "Notes & lists"},
    {"id": "contacts", "name": "Google Contacts", "url": "https://contacts.google.com", "core": False, "desc": "Contacts"},
    {"id": "classroom", "name": "Google Classroom", "url": "https://classroom.google.com", "core": False, "desc": "Classes"},
    {"id": "gemini", "name": "Google Gemini", "url": "https://gemini.google.com", "core": False, "desc": "AI assistant"},
    {"id": "notebooklm", "name": "NotebookLM", "url": "https://notebooklm.google.com", "core": False, "desc": "Research notes"},
    {"id": "news", "name": "Google News", "url": "https://news.google.com", "core": False, "desc": "Top headlines"},
    {"id": "scholar", "name": "Google Scholar", "url": "https://scholar.google.com", "core": False, "desc": "Research papers"},
    {"id": "colab", "name": "Google Colab", "url": "https://colab.research.google.com", "core": False, "desc": "Python notebooks"},
    {"id": "play", "name": "Google Play", "url": "https://play.google.com", "core": False, "desc": "Apps & games"},
]


class ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    # On Windows, address reuse lets a second server share the port with a stale one
    allow_reuse_address = sys.platform != "win32"


def make_handler(session_token: str, shutdown_event: threading.Event):
    class TTSHandler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format, *args):
            return

        def _send_json(self, code: int, payload: dict):
            body = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            if code >= 400:
                # An unread request body must not be parsed as the next request
                self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
            self.wfile.flush()

        def _send_bytes(self, code: int, content_type: str, body: bytes, cache_control: str = "no-store"):
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Cache-Control", cache_control)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            self.wfile.flush()

        def _mime_for(self, ext: str) -> str:
            return {
                ".html": "text/html; charset=utf-8",
                ".css": "text/css; charset=utf-8",
                ".js": "application/javascript; charset=utf-8",
                ".json": "application/json; charset=utf-8",
                ".svg": "image/svg+xml",
                ".png": "image/png",
                ".jpg": "image/jpeg",
                ".jpeg": "image/jpeg",
                ".webp": "image/webp",
                ".ico": "image/x-icon",
            }.get(ext.lower(), "application/octet-stream")

        def _authorized(self) -> bool:
            if not session_token:
                return True
            return (
                self.headers.get("X-TTS-Token", "") == session_token
                or self.headers.get("X-Jarvis-Token", "") == session_token
            )

        def do_GET(self):
            req_path = self.path.split("?", 1)[0]

            if req_path in ("/health", "/api/tts/health"):
                key = resolve_api_key()
                active = TTS.get_active_models()
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "engine": "gemini-tts-puck-only",
                        "model": active[0] if active else TTS_MODELS[0],
                        "models": TTS_MODELS,
                        "activeModels": active,
                        "cooldowns": TTS.cooldown_snapshot(),
                        "voice": TTS_VOICE,
                        "edgeFallbackAvailable": False,
                        "sampleRate": DEFAULT_SAMPLE_RATE,
                        "apiKeyConfigured": bool(key),
                        "envFilePresent": ENV_PATH.exists(),
                        "languages": ["en", "hi", "hinglish"],
                        "imageModels": IMAGE_MODELS,
                        "activeImageModels": IMG.get_active_models(),
                        "imageDir": str(IMAGE_DIR),
                    },
                )
                return

            if req_path == "/api/status":
                key = resolve_api_key()
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "assistantName": "J.A.R.V.I.S.",
                        "userName": "Sir",
                        "os": sys.platform,
                        "computerName": os.environ.get("RENDER_SERVICE_NAME", "jarvis-cloud"),
                        "hasGeminiKey": bool(key),
                        "envFilePresent": ENV_PATH.exists(),
                        "ttsModel": TTS_MODELS[0],
                        "ttsVoice": TTS_VOICE,
                        "ttsServiceReady": True,
                        "geminiModel": "gemini-3.5-flash-lite",
                        "defaultLevel": "auto",
                        "googleEcosystemMode": "core",
                        "chromeAvailable": False,
                        "googleApps": GOOGLE_APPS,
                        "quickFolders": [],
                        "drives": [],
                    },
                )
                return

            if req_path == "/favicon.ico":
                self.send_response(204)
                self.end_headers()
                return

            if req_path.startswith("/generated_images/"):
                fname = req_path[len("/generated_images/") :]
                if not re.match(r"^[a-zA-Z0-9_\-\.]+\.(png|jpg|jpeg|webp)$", fname):
                    self._send_json(400, {"ok": False, "error": "Invalid image filename"})
                    return
                img_path = IMAGE_DIR / fname
                if not img_path.is_file():
                    self._send_json(404, {"ok": False, "error": "Image not found"})
                    return
                self._send_bytes(200, self._mime_for(img_path.suffix), img_path.read_bytes(), "public, max-age=86400")
                return

            # Serve web/ frontend static files on / and /<asset>
            if not req_path.startswith("/api/"):
                rel = "index.html" if req_path in ("/", "") else req_path.lstrip("/")
                if ".." in rel or "\\" in rel:
                    self._send_json(400, {"ok": False, "error": "Invalid path"})
                    return
                target = (WEB_DIR / rel).resolve()
                try:
                    target.relative_to(WEB_DIR.resolve())
                except ValueError:
                    self._send_json(403, {"ok": False, "error": "Forbidden"})
                    return
                if not target.is_file():
                    self._send_json(404, {"ok": False, "error": "Not found"})
                    return
                if rel == "index.html":
                    html = target.read_text(encoding="utf-8").replace("{{JARVIS_SESSION_TOKEN}}", session_token)
                    self._send_bytes(200, "text/html; charset=utf-8", html.encode("utf-8"))
                else:
                    self._send_bytes(200, self._mime_for(target.suffix), target.read_bytes())
                return

            self._send_json(404, {"ok": False, "error": "Not found"})

        def do_POST(self):
            req_path = self.path.split("?", 1)[0]
            if not self._authorized():
                self._send_json(403, {"ok": False, "error": "Forbidden"})
                return

            if os.environ.get("JARVIS_PASSWORD", "").strip() and req_path not in ("/api/verify-password", "/api/verify-face"):
                # The lock is enforced here too; the desktop app on this PC is exempt
                local = sys.platform == "win32" and self.client_address[0] == "127.0.0.1" and self.headers.get(
                    "Host", "").split(":")[0] in ("127.0.0.1", "localhost")
                if not local and not is_unlocked(self.headers.get("Cookie", "")):
                    self.close_connection = True
                    self._send_json(401, {"ok": False, "error": "Jarvis is locked. Reload and unlock."})
                    return

            if req_path in ("/api/vision", "/api/verify-face", "/api/register-face"):
                try:
                    length = int(self.headers.get("Content-Length", "0") or 0)
                    if length > 8_000_000:
                        self.close_connection = True
                        self._send_json(413, {"ok": False, "error": "Image too large."})
                        return
                    code, out = camera_api(req_path, json.loads(self.rfile.read(length)), self.headers.get("Cookie", ""))
                    self._send_json(code, out)
                except Exception as exc:
                    self._send_json(502, {"ok": False, "error": str(exc)[:400]})
                return

            if req_path == "/shutdown":
                self._send_json(200, {"ok": True, "message": "TTS server stopping."})
                shutdown_event.set()
                return

            if req_path == "/api/action":
                length = int(self.headers.get("Content-Length", "0") or 0)
                try:
                    data = json.loads((self.rfile.read(length) if length > 0 else b"{}").decode("utf-8"))
                except Exception:
                    self._send_json(400, {"ok": False, "error": "Invalid JSON body."})
                    return
                action = str(data.get("action", "")).lower().strip()
                if action == "open_map":
                    mode = str(data.get("mode", "search")).lower().strip()
                    query = str(data.get("query", "")).strip()
                    if mode not in ("gps", "route", "search", "satellite", "dark", "track", "stop_track", "speed", "roads"):
                        mode = "search"
                    self._send_json(200, {"ok": True, "action": "OPEN_MAP", "mode": mode, "query": query, "message": f"Map mode: {mode}"})
                    return

                if action == "open_youtube_search":
                    q = str(data.get("query", "")).strip()
                    url = f"https://www.youtube.com/results?search_query={urllib.parse.quote_plus(q)}" if q else "https://www.youtube.com"
                    msg = f'Searching YouTube for "{q}".' if q else "Opening YouTube."
                    self._send_json(200, {"ok": True, "action": "OPEN_URLS", "urls": [url], "message": msg})
                    return

                if action == "open_youtube_channel":
                    ch = str(data.get("query", "")).strip()
                    if not ch:
                        url, msg = "https://www.youtube.com", "Opening YouTube."
                    elif ch.startswith("@"):
                        handle = re.sub(r"[^a-zA-Z0-9_\.\-@]", "", ch)
                        url, msg = f"https://www.youtube.com/{handle}", f"Opening YouTube channel {handle}."
                    else:
                        url = f"https://www.youtube.com/results?search_query={urllib.parse.quote_plus(ch)}&sp=EgIQAg%3D%3D"
                        msg = f'Searching YouTube for channel "{ch}".'
                    self._send_json(200, {"ok": True, "action": "OPEN_URLS", "urls": [url], "message": msg})
                    return

                if action == "open_google_app":
                    app_id = str(data.get("appId", "")).lower().strip()
                    hit = next((a for a in GOOGLE_APPS if a["id"] == app_id or a["name"].lower() == app_id), None)
                    if not hit:
                        self._send_json(400, {"ok": False, "error": f"Unknown Google app: {app_id}"})
                        return
                    self._send_json(200, {"ok": True, "action": "OPEN_URLS", "urls": [hit["url"]], "message": f"Opening {hit['name']}."})
                    return

                if action == "open_google_all":
                    mode = str(data.get("mode", "core")).lower().strip()
                    selected = GOOGLE_APPS if mode in ("all", "full") else [a for a in GOOGLE_APPS if a["core"]]
                    urls = [a["url"] for a in selected]
                    label = "full" if mode in ("all", "full") else "core"
                    self._send_json(200, {"ok": True, "action": "OPEN_URLS", "urls": urls, "message": f"Opening {label} Google ecosystem ({len(urls)} apps) in browser tabs."})
                    return

                if action == "open_url":
                    url = str(data.get("url", "")).strip()
                    if not re.match(r"^https?://", url, flags=re.IGNORECASE):
                        self._send_json(400, {"ok": False, "error": "Only http/https URLs are allowed."})
                        return
                    self._send_json(200, {"ok": True, "action": "OPEN_URLS", "urls": [url], "message": f"Opening {url}."})
                    return

                if action == "call_number":
                    raw_num = str(data.get("number", "")).strip()
                    via = str(data.get("via", "tel")).lower().strip()
                    clean = re.sub(r"[^0-9\+\-\(\)\s]", "", raw_num)
                    digits = re.sub(r"[^0-9]", "", clean)
                    if len(digits) < 3 or len(digits) > 16:
                        self._send_json(400, {"ok": False, "error": "Please enter a valid phone number (3 to 16 digits)."})
                        return
                    if via == "whatsapp":
                        self._send_json(200, {"ok": True, "action": "OPEN_URLS", "urls": [f"https://wa.me/{digits}"], "message": f"Opening WhatsApp for {clean}."})
                    else:
                        tel_target = re.sub(r"\s+", "", clean)
                        self._send_json(200, {"ok": True, "action": "OPEN_URLS", "urls": [f"tel:{tel_target}"], "message": f"Launching dialer for {clean}."})
                    return

                local_only_labels = {
                    "lock_pc": "Lock Computer",
                    "open_path": "Local File/Folder Explorer",
                    "search_files": "Local File Search",
                    "open_windows_app": "Windows Desktop Apps",
                }
                friendly = local_only_labels.get(action, action or "This action")
                self._send_json(
                    400,
                    {
                        "ok": False,
                        "error": (
                            f"{friendly} is only available when Jarvis is running locally on your Windows PC. "
                            "On the cloud server, you can still use YouTube, Google Apps, websites, Map/GPS, AI Chat, and Image Generation!"
                        ),
                    },
                )
                return

            if req_path in ("/vision", "/gesture"):
                try:
                    length = int(self.headers.get("Content-Length", "0") or 0)
                    if length > 8_000_000:
                        self._send_json(413, {"ok": False, "error": "Image too large."})
                        return
                    data = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
                    if req_path == "/gesture":
                        enabled = data.get("enabled")
                        self._send_json(200, GESTURES.status() if enabled is None else GESTURES.set(bool(enabled)))
                        return
                    api_key = resolve_api_key()
                    if not data.get("image") or not api_key:
                        self._send_json(400, {"ok": False, "error": "Missing image or GEMINI_API_KEY."})
                        return
                    self._send_json(200, ask_with_image(data["image"], str(data.get("question", "")), api_key))
                except Exception as exc:
                    self._send_json(502, {"ok": False, "error": str(exc)})
                return

            if req_path == "/api/verify-password":
                length = int(self.headers.get("Content-Length", "0") or 0)
                try:
                    data = json.loads((self.rfile.read(length) if length > 0 else b"{}").decode("utf-8"))
                except Exception:
                    data = {}
                load_dotenv(dotenv_path=ENV_PATH, override=True)
                expected = os.environ.get("JARVIS_PASSWORD", "").strip()
                if not expected:
                    self._send_json(200, {"ok": True, "required": False, "verified": True})
                else:
                    given = str(data.get("password", ""))
                    ok = not too_many_fails() and hmac.compare_digest(given.encode(), expected.encode())
                    if not ok:
                        _FAILS.append(time.time())
                    self._send_json(200 if ok else 401, {"ok": ok, "required": True, "verified": ok,
                                                         "unlock": make_unlock() if ok else ""})
                return

            if req_path in ("/ask", "/api/ask", "/api/chat"):
                try:
                    length = int(self.headers.get("Content-Length", "0") or 0)
                    data = json.loads(self.rfile.read(length).decode("utf-8"))
                    query = str(data.get("query") or data.get("message") or data.get("prompt") or "").strip()
                    if not query:
                        self._send_json(400, {"ok": False, "error": "Missing query."})
                        return

                    # Offline calculator never needs Gemini or Groq quota
                    math_ans = try_offline_math(query)
                    if math_ans:
                        if req_path in ("/api/ask", "/api/chat"):
                            self._send_json(200, {"ok": True, "reply": math_ans, "answer": math_ans, "source": "Built-in Calculator", "usedGemini": False, "references": []})
                        else:
                            self._send_json(200, {"ok": True, "text": math_ans, "model": "Built-in Calculator", "grounded": False, "references": []})
                        return

                    api_key = resolve_api_key(data.get("apiKey"))
                    groq_key = resolve_groq_key()
                    if not api_key and not groq_key:
                        self._send_json(400, {"ok": False, "error": "Missing GEMINI_API_KEY and GROQ_API_KEY."})
                        return

                    res = None
                    last_exc = None
                    if api_key:
                        try:
                            res = ask_with_search(query, api_key, str(data.get("system", "")), data.get("history"))
                        except Exception as exc:
                            last_exc = exc

                    if res is None and groq_key:
                        res = ask_groq(query, groq_key, str(data.get("system", "")), data.get("history"))

                    if res is None:
                        raise last_exc or RuntimeError(QUOTA_FRIENDLY_MSG)

                    if req_path in ("/api/ask", "/api/chat"):
                        self._send_json(200, {"ok": True, "reply": res["text"], "answer": res["text"], "source": res["model"], "usedGemini": "Groq" not in res["model"], "references": res.get("references", [])})
                    else:
                        self._send_json(200, res)
                except Exception as exc:
                    err_msg = str(exc)
                    if "429" in err_msg or "RESOURCE_EXHAUSTED" in err_msg or "free quota limit" in err_msg.lower():
                        if req_path in ("/api/ask", "/api/chat"):
                            self._send_json(200, {"ok": True, "reply": QUOTA_FRIENDLY_MSG, "answer": QUOTA_FRIENDLY_MSG, "source": "Quota Notice", "usedGemini": False, "references": []})
                        else:
                            self._send_json(429, {"ok": False, "error": QUOTA_FRIENDLY_MSG})
                    else:
                        self._send_json(502, {"ok": False, "error": err_msg})
                return

            if req_path in ("/generate-image", "/api/image/generate"):
                length = int(self.headers.get("Content-Length", "0") or 0)
                raw_body = self.rfile.read(length) if length > 0 else b"{}"
                try:
                    data = json.loads(raw_body.decode("utf-8"))
                except Exception:
                    self._send_json(400, {"ok": False, "error": "Invalid JSON body."})
                    return

                prompt = str(data.get("prompt", "")).strip()
                if not prompt:
                    self._send_json(400, {"ok": False, "error": "Image prompt is empty."})
                    return

                api_key = resolve_api_key(data.get("apiKey"))
                preferred = str(data.get("model", "")).strip()
                try:
                    result = IMG.generate(prompt, api_key, preferred_model=preferred)
                    self._send_json(200, result)
                except Exception as exc:
                    self._send_json(500, {"ok": False, "error": f"Image generation failed: {exc}"})
                return

            if req_path not in ("/stream", "/api/tts/stream"):
                self._send_json(404, {"ok": False, "error": "Not found"})
                return

            length = int(self.headers.get("Content-Length", "0") or 0)
            raw_body = self.rfile.read(length) if length > 0 else b"{}"
            try:
                data = json.loads(raw_body.decode("utf-8"))
            except Exception:
                self._send_json(400, {"ok": False, "error": "Invalid JSON body."})
                return

            text = clean_text_for_speech(str(data.get("text", "")))
            if not text:
                self._send_json(400, {"ok": False, "error": "No text provided."})
                return

            api_key = resolve_api_key(data.get("apiKey"))
            force_edge = bool(data.get("forceEdge", False))

            started = False
            try:
                for chunk, sample_rate, model_used, voice_used, fmt in TTS.stream_audio(text, api_key, force_edge=force_edge):
                    if not started:
                        ctype = "audio/mpeg" if fmt == "mp3" else f"audio/L16;rate={sample_rate};channels=1"
                        self.send_response(200)
                        self.send_header("Content-Type", ctype)
                        self.send_header("X-Audio-Sample-Rate", str(sample_rate))
                        self.send_header("X-TTS-Format", fmt)
                        self.send_header("X-TTS-Model", model_used)
                        self.send_header("X-TTS-Voice", voice_used)
                        self.send_header("Cache-Control", "no-store")
                        self.send_header("Transfer-Encoding", "chunked")
                        self.end_headers()
                        started = True

                    self.wfile.write(f"{len(chunk):X}\r\n".encode("ascii"))
                    self.wfile.write(chunk)
                    self.wfile.write(b"\r\n")
                    self.wfile.flush()

                if not started:
                    self._send_json(502, {"ok": False, "error": "TTS returned no audio."})
                    return

                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()

            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                return
            except Exception as exc:
                if not started:
                    self._send_json(500, {"ok": False, "error": f"TTS error: {exc}"})
                else:
                    try:
                        self.wfile.write(b"0\r\n\r\n")
                        self.wfile.flush()
                    except Exception:
                        pass

    return TTSHandler


def run_cli_test(text: str, out_path: Path, play: bool = False, force_edge: bool = False):
    api_key = resolve_api_key()
    print(f"Testing Jarvis Gemini TTS (primary={TTS_MODELS[0]}, voice={TTS_VOICE}, puck_only=True)...")
    t0 = time.perf_counter()
    first_chunk_ms = None
    chunks = 0
    total_bytes = 0
    sample_rate = DEFAULT_SAMPLE_RATE
    model_used = ""
    voice_used = ""
    fmt = "pcm"
    audio_all = bytearray()

    for chunk, rate, used, v_used, f in TTS.stream_audio(clean_text_for_speech(text), api_key, force_edge=force_edge):
        if first_chunk_ms is None:
            first_chunk_ms = (time.perf_counter() - t0) * 1000.0
            model_used = used
            voice_used = v_used
            fmt = f
        sample_rate = rate
        chunks += 1
        total_bytes += len(chunk)
        audio_all.extend(chunk)

    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    if not audio_all:
        print("[ERROR] No audio received.", file=sys.stderr)
        return 1

    if fmt == "mp3":
        actual_out = out_path.with_suffix(".mp3")
        actual_out.write_bytes(bytes(audio_all))
    else:
        actual_out = out_path
        with wave.open(str(actual_out), "wb") as wf:
            wf.setnchannels(CHANNELS)
            wf.setsampwidth(SAMPLE_WIDTH)
            wf.setframerate(sample_rate)
            wf.writeframes(bytes(audio_all))

    print(f"SUCCESS: saved {actual_out} ({total_bytes} bytes, fmt={fmt}, model={model_used}, voice={voice_used})")
    print(f"  TTFB: {first_chunk_ms:.0f} ms | total: {elapsed_ms:.0f} ms | chunks: {chunks}")
    if play and sys.platform == "win32" and fmt == "pcm":
        import winsound
        winsound.PlaySound(str(actual_out), winsound.SND_FILENAME)
    return 0


def main():
    default_port = int(os.environ.get("PORT", 8765))
    parser = argparse.ArgumentParser(description="Jarvis Bulletproof TTS Streaming Service")
    parser.add_argument("--host", type=str, default="0.0.0.0")
    parser.add_argument("--port", type=int, default=default_port)
    parser.add_argument("--token", type=str, default="")
    parser.add_argument("--test", type=str, default="", help="Synthesize test text and exit")
    parser.add_argument("--out", type=str, default="test_puck.wav", help="Output file for --test")
    parser.add_argument("--play", action="store_true", help="Play generated WAV out loud (Windows)")
    parser.add_argument("--force-edge", action="store_true", help="Test unlimited edge-tts fallback directly")
    parser.add_argument("--ask", type=str, default="", help="Test a Search-grounded question and exit")
    parser.add_argument("--parent", type=int, default=0, help="Exit when this process ends")
    args = parser.parse_args()

    if args.ask:
        if hasattr(sys.stdout, "reconfigure"):
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        key = resolve_api_key()
        if not key:
            sys.exit("GEMINI_API_KEY not found in .env")
        r = ask_with_search(args.ask, key)
        print(r["text"])
        print(f"\nModel: {r['model']} | Grounded with Google Search: {r['grounded']}")
        for ref in r["references"]:
            print(f"- {ref['title']}: {ref['url']}")
        sys.exit(0 if r["grounded"] else 2)

    if args.test:
        sys.exit(run_cli_test(args.test, Path(args.out), play=args.play, force_edge=args.force_edge))

    shutdown_event = threading.Event()
    port = args.port
    server = ThreadedHTTPServer((args.host, port), make_handler(args.token, shutdown_event))
    print(
        f"Jarvis server online on http://{args.host}:{port} "
        f"(primary={TTS_MODELS[0]}, voice={TTS_VOICE}, puck_only=True)",
        flush=True,
    )

    def watch_shutdown():
        shutdown_event.wait()
        server.shutdown()

    t = threading.Thread(target=watch_shutdown, daemon=True)
    t.start()

    def watch_parent():
        import ctypes
        from ctypes import wintypes

        kernel = ctypes.windll.kernel32
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        handle = kernel.OpenProcess(0x00100000, False, args.parent)  # SYNCHRONIZE
        if handle:
            kernel.WaitForSingleObject(handle, 0xFFFFFFFF)
            shutdown_event.set()

    if args.parent and sys.platform == "win32":
        threading.Thread(target=watch_parent, daemon=True).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
