"""Spoken output: Gemini text-to-speech, streamed, with a disk cache for fixed lines.

A direct client rather than LiveKit's `google.beta.TTS`: that class builds on
the google-genai SDK, which cannot be pointed at the Agent Platform endpoint
with an `x-goog-api-key` header. Output is 16-bit mono PCM at 24 kHz.

A 429 raises VoiceRefused and is never retried: this project may make only
about 11 requests a minute, so a retry would spend the next turn's budget.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
from pathlib import Path
from typing import AsyncIterator

import httpx

from . import config
from .audio import LeadTrimmer, trim_silence
from .spoken import for_speech, tts_language


class VoiceError(Exception):
    pass


class VoiceRefused(VoiceError):
    """HTTP 429: the speech service refused for rate limiting."""


class VoiceFailed(VoiceError):
    """Any other failure to get audio."""


class Voice:
    def __init__(
        self,
        preset: str,
        *,
        api_key: str | None = None,
        url: str | None = None,
        cache_dir: Path | None = None,
    ):
        self.preset = preset
        self._key = api_key
        self._url = url or config.TTS_URL
        self._cache_dir = Path(cache_dir) if cache_dir else config.CACHE_DIR
        self._memory: dict[str, bytes] = {}
        self._locks: dict[str, asyncio.Lock] = {}
        self._client: httpx.AsyncClient | None = None

    def __repr__(self) -> str:  # never show the key
        return f"Voice({self.preset!r})"

    def _http(self) -> httpx.AsyncClient:
        """One client per Voice, so a call's requests reuse the TLS connection."""
        if self._client is None:
            self._client = httpx.AsyncClient(
                timeout=httpx.Timeout(config.TTS_TIMEOUT_S, connect=5.0),
                limits=httpx.Limits(keepalive_expiry=config.HTTP_KEEPALIVE_S),
            )
        return self._client

    async def aclose(self) -> None:
        client, self._client = self._client, None
        if client is not None:
            await client.aclose()

    def _api_key(self) -> str:
        return self._key or config.env("GOOGLE_CLOUD_API_KEY")

    async def speak(self, text: str, lang: str | None = None) -> AsyncIterator[bytes]:
        """One voice request. Yields PCM chunks, each a whole number of samples.

        `lang` is the call language (fillers.LANGUAGES). Malay and Manglish get
        the ms-MY language code and ringgit amounts as words (see `spoken`).
        """
        speech: dict = {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": self.preset}}}
        code = tts_language(lang)
        if code:
            speech["languageCode"] = code
        body = {
            "contents": [{"role": "user", "parts": [{"text": for_speech(text, lang)}]}],
            "generationConfig": {
                "responseModalities": ["AUDIO"],
                "speechConfig": speech,
                "response_format": {"audio": {"mime_type": "AUDIO_L16"}},
            },
        }
        headers = {"x-goog-api-key": self._api_key(), "content-type": "application/json"}
        carry = b""
        trimmer = LeadTrimmer()
        got_audio = False
        try:
            async with self._http().stream("POST", self._url, json=body, headers=headers) as r:
                if r.status_code == 429:
                    raise VoiceRefused("429")
                if r.status_code != 200:
                    raise VoiceFailed(str(r.status_code))
                async for line in r.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    pcm = carry + _audio_of(line[5:].strip())
                    cut = len(pcm) - (len(pcm) % 2)
                    carry = pcm[cut:]
                    if cut:
                        got_audio = True
                        ready = trimmer.feed(pcm[:cut])
                        if ready:
                            yield ready
                tail = trimmer.flush()
                if tail:
                    yield tail
        except httpx.HTTPError as error:
            raise VoiceFailed(type(error).__name__) from None
        if not got_audio:
            raise VoiceFailed("no_audio")

    def _path(self, text: str, lang: str | None = None) -> Path:
        # The language code changes the audio, so it is part of the key; lines
        # without one keep the key they had before language codes existed.
        code = tts_language(lang)
        key = f"{config.TTS_MODEL}\n{self.preset}\n{text}" + (f"\n{code}" if code else "")
        digest = hashlib.sha256(key.encode()).hexdigest()[:40]
        return self._cache_dir / self.preset / f"{digest}.pcm"

    def lookup(self, text: str, lang: str | None = None) -> bytes | None:
        """Cache-only: audio for a fixed line if already synthesized, else None.

        Never makes a request, so it is safe to call in the middle of a turn.
        """
        path = self._path(text, lang)
        key = str(path)
        if key in self._memory:
            return self._memory[key]
        if path.is_file():
            # Clips cached before trimming existed are trimmed here, in memory.
            self._memory[key] = trim_silence(path.read_bytes())
            return self._memory[key]
        return None

    def _store(self, text: str, audio: bytes, lang: str | None = None) -> bytes:
        audio = trim_silence(audio)
        path = self._path(text, lang)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(f".{os.getpid()}.tmp")
        tmp.write_bytes(audio)
        tmp.replace(path)
        self._memory[str(path)] = audio
        return audio

    async def cached(self, text: str, lang: str | None = None) -> bytes:
        """Audio for a fixed line, synthesizing it if missing (prewarm and opening)."""
        hit = self.lookup(text, lang)
        if hit is not None:
            return hit
        key = str(self._path(text, lang))
        async with self._locks.setdefault(key, asyncio.Lock()):
            hit = self.lookup(text, lang)
            if hit is not None:
                return hit
            audio = b"".join([chunk async for chunk in self.speak(text, lang)])
            return self._store(text, audio, lang)

    async def opening(self, text: str, lang: str | None = None) -> AsyncIterator[bytes]:
        """Streams the call opening; remembers it so the same text costs one request."""
        hit = self.lookup(text, lang)
        if hit is not None:
            yield hit
            return
        parts: list[bytes] = []
        async for chunk in self.speak(text, lang):
            parts.append(chunk)
            yield chunk
        self._store(text, b"".join(parts), lang)  # only a complete opening is kept


def _audio_of(data: str) -> bytes:
    if not data or data == "[DONE]":
        return b""
    try:
        event = json.loads(data)
        parts = event["candidates"][0]["content"]["parts"]
    except (ValueError, KeyError, IndexError, TypeError):
        return b""
    out = b""
    for part in parts:
        inline = part.get("inlineData") or part.get("inline_data") or {}
        mime = inline.get("mimeType") or inline.get("mime_type") or ""
        if inline.get("data") and mime.startswith("audio/"):
            out += base64.b64decode(inline["data"])
    return out
