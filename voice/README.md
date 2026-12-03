# JomCall voice worker

A LiveKit Agents worker registered as `jomcall-voice`. It joins a browser-call room,
listens (Deepgram), asks the voice turn endpoint in the TypeScript agent process
what to say (the "brain"), and speaks the answer (Gemini text-to-speech). The worker
owns timing only; every product rule lives in the brain.

Run: `npm run dev:voice` from the repo root (loads `.env.local`, then `.env.hosted`
if it exists). Tests: `cd voice && uv run pytest` (no network, no keys, no LiveKit).

## Environment

`DEEPGRAM_API_KEY`, `GOOGLE_CLOUD_API_KEY`, `LIVEKIT_URL`, `LIVEKIT_API_KEY`,
`LIVEKIT_API_SECRET`, optional `JOMCALL_VOICE_TURN_URL` (default `http://127.0.0.1:54633`).
Keys come from the environment only. The worker never prints or writes a key or the
voice token, and never logs transcripts or answers.

## Listeners

The worker opens exactly one listening socket: livekit-agents' health HTTP server, bound to
`127.0.0.1:54634` (`WORKER_HOST` / `WORKER_PORT` in `config.py`, passed as `host` / `port`
in `worker.build_options()`). The library default is all interfaces on a random port, which
`lsof` showed as two wildcard sockets (IPv4 and IPv6). Its Prometheus server only starts if
`prometheus_port` is set, and it is not. Port 54634 is listed in `infra/local/services.json`
like the agent's 54633, so stop the worker before `npm run local:start` (preflight).

## Files

| File | Job | LiveKit import |
|---|---|---|
| `config.py` | All timing constants and endpoints, in one place | no |
| `fillers.py` | Fixed lines in ms/en/manglish/zh, filler-language guess | no |
| `spoken.py` | Text handed to speech: ms-MY language code, ringgit amounts as words | no |
| `brain_client.py` | NDJSON client for `POST /voice/turns` | no |
| `voice_out.py` | Gemini TTS client, disk cache, `VoiceRefused` | no |
| `call.py` | Per-call state machine (protocols for ears, brain, voice, clock, sink) | no |
| `ears.py` | Deepgram through `livekit-plugins-deepgram` | yes |
| `worker.py`, `__main__.py` | Room join, audio track, wiring | yes |

## Choices to know about

- **Ears** use LiveKit's Deepgram plugin as is. It expresses `nova-3`, `language="multi"`,
  `endpointing_ms=300` and `interim_results=True`, so no custom adapter was written.
  LiveKit's turn-detector model is not used (separate proprietary licence).
- **Voice is a direct streaming client** (httpx, server-sent events, 16-bit mono PCM at
  24 kHz), not LiveKit's `google.beta.TTS`. That class accepts the model name but builds
  on the google-genai SDK, which cannot target the Agent Platform endpoint with an
  `x-goog-api-key` header. The request body mirrors what that class sends.
  Unverified against the live service until the end-to-end leg runs.
- **Speech budget**: that endpoint allows about 11 requests a minute on this project. A
  turn makes at most 2 voice requests (first sentence alone, the rest joined); the cap is
  enforced in code from `MAX_VOICE_REQUESTS_PER_TURN`. A 429 raises `VoiceRefused`, is never
  retried, and the turn is marked `voiceRefused`.
- **Fixed lines are never synthesized during a call.** Fillers, trouble line, repeat request
  and goodbye come from the cache only (`Voice.lookup`, no request). An uncached line is
  skipped silently and counted as the call's `fixedLinesSkipped`. Fill the cache first with
  `npm run voice:prewarm -- --preset Gacrux` (or `python -m jomcall_voice.prewarm --preset Gacrux
  [--languages ms,en,manglish,zh]` inside `voice/`): at most 8 requests a minute, resumable,
  stops on a 429 and says how many lines remain. Cache: `voice/.cache/<preset>/`, gitignored.
  The call opening (greeting + disclosure) is the one line synthesized at call time; it is
  cached by model + preset + text (+ language code for Malay and Manglish), so a repeat call with the same text costs no request.
- **Voice picker samples.** `npm run voice:samples -- --paid` records the Agent builder's
  sample clips: one per preset (`PRESETS` in `worker.py`, kept equal to `VOICE_PRESETS` in
  `packages/contracts/src/voices.ts` by `tests/local/voice-picker.test.mjs`) per language
  (English and Bahasa Melayu), ten requests in all, spaced like prewarm. It sends only two
  fixed greetings with no business or caller text and costs a few cents; without `--paid`, or
  without `GOOGLE_CLOUD_API_KEY` (read from `.env.hosted`), it refuses and calls nothing.
  Output: `web/public/voice-samples/<voice>-<lang>.m4a` (AAC through macOS `afconvert`; without
  that tool it refuses before any request) and `web/lib/voice-samples.json`, the list the picker
  reads. Resumable: existing clips are kept unless `--force`; the list always starts from the
  clips on disk, so a run that stops early still lists every clip that exists. A voice with no
  clip shows no Play button. `.gitignore` ignores audio, with one exception for these synthetic
  clips (`!web/public/voice-samples/*.m4a`), so they can be committed.
- **Barge-in** needs words: only a non-empty interim transcript while the agent is speaking
  interrupts it. Raw voice-activity detection alone does nothing, so noise or echo cannot
  abort a turn or spend one of the session's turns.
- **Malaysian, not Indonesian, Malay (2026-12-02).** Gemini TTS reads Bahasa Melayu with an Indonesian accent unless told the language, and reads "RM25" as rupiah. For a call whose language is `ms` or `manglish`, every request sends `speechConfig.languageCode = "ms-MY"` (Malay (Malaysia), Preview in Google's Gemini-TTS list) and ringgit amounts ("RM25", "RM 1,200.50", "25 ringgit") are sent as words: Malay words for `ms`, English words for `en` and `manglish`; Mandarin is unchanged (`spoken.py`). Transcripts and cache keys keep the original text. The language code is part of the cache key, so Malay and Manglish fixed lines need a fresh `voice:prewarm`; English and Mandarin keep their old keys. The default voice is now Gacrux, the only voice that sounded Malaysian on every line in the owner's listening rounds; a business that saved another voice keeps it. A style or accent instruction in the text is read aloud by this model, so none is sent.
- **Conversation language is sticky.** Each call has one language (`ms|en|manglish|zh`). It starts from the opening text (Malay if that shows no evidence) and changes only on a *confident* guess: CJK characters; two or more distinct marker words of one language; or one marker word and none of another in an utterance of four words or fewer. The brain's own sentences are guessed the same way, which is the strongest signal because it answers in the caller's language. Missing Malay markers never mean English, and a lone particle ("ok lah") or "okay"/"hello" is no evidence, so the language does not flip on it. Fillers, trouble line, repeat request and goodbye all use the call language at the moment they are chosen. The word lists are small and live in `fillers.py`; the per-turn stage row gains an extra `language` key (the replay tool ignores unknown keys).
- **Disclosure** is spoken before listening starts, every call. If it cannot be
  synthesized the call ends (`opening_failed`).

## Direct dependencies (exact pins in `pyproject.toml`, locked in `uv.lock`)

| Package | Version | Licence |
|---|---|---|
| livekit-agents | 1.6.0 | Apache-2.0 |
| livekit-plugins-deepgram | 1.6.0 | Apache-2.0 |
| httpx | 0.28.1 | BSD-3-Clause |
| pytest (dev) | 9.2.0 | MIT |
| pytest-asyncio (dev) | 1.5.0 | Apache-2.0 |

## Transitive licences

Gathered from the installed packages' metadata (`License-Expression`, `License`, then
`License ::` classifiers) in `voice/.venv` after `uv sync` against `uv.lock`. Every locked package's own metadata is MIT, Apache-2.0, BSD, ISC, PSF or MPL-2.0 class, with one exception in its bundled binaries: the `av` 19.0.2 wheel (BSD-3-Clause, required by livekit-agents and loaded at runtime) bundles FFmpeg built with libx264 and libx265, which are GPL-2.0-or-later. JomCall does not redistribute these binaries. The owner's decision on this is open (see AGENTS.md). Those that are not a plain single
permissive licence:

| Package | Licence | Note |
|---|---|---|
| certifi | MPL-2.0 | Weak copyleft, file-level; used unmodified |
| numpy | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 | Bundled components, all permissive |
| aiohttp | Apache-2.0 AND MIT | |
| prometheus_client | Apache-2.0 AND BSD-2-Clause | |
| packaging | Apache-2.0 OR BSD-2-Clause | |
| cffi | MIT-0 | |
| protobuf | BSD-3-Clause | Reported as "3-Clause BSD License" |

**`livekit-local-inference` is not installed.** `livekit-agents` 1.6.1 through 1.8.11 declare
it as a hard requirement (`livekit-local-inference>=0.2.7`, no extra). It is licensed
`Apache-2.0 AND LicenseRef-LiveKit-Model`, ships a roughly 95 MB native library, and its
model licence is the same proprietary LiveKit Model License as the optional turn detector.
This worker pins `livekit-agents` and `livekit-plugins-deepgram` to 1.6.0, the newest 1.x
release whose metadata does not require it, so the package is neither locked nor installed
and JomCall neither loads nor redistributes it. Before upgrading past 1.6.0, re-check
`Requires-Dist` for it and the licence note above.

## Speed behaviour (speed batch)

- **Stage times**: one JSON line per finished turn in `<JOMCALL_VOICE_STAGES_DIR or output/voice>/stages-<room>.jsonl` (git-ignored). Timestamps and flags only, never text.
- **Deadlines** (neutral filler 2,500 ms, trouble line 6,000 ms; were 800 and 4,000 until the owner's test call on 2026-12-03) count from the estimated end of speech: arrival of the final transcript minus `EARS_LAG_MS` (600, an estimate from one run). `heardAtMs` sent to the brain uses the same estimate.
- **Silence trimming**: fixed clips are trimmed at both ends on store and on load (old cache files are trimmed in memory); streamed answers lose leading silence (at most 400 ms).
- **An answer waits for a filler at most about a second**: an action filler and the trouble line are cut when the first answer audio arrives; a neutral one with under 1,000 ms left finishes (the remaining neutral lines are short, so in practice it always finishes rather than being cut mid-word). The opening is never cut. Neutral fillers are "one moment" lines only (one per language), so they never repeat the answer's own "Baik" or "Okay".
- **Written formatting is never spoken**: `spoken.plain` drops list markers, headings and emphasis marks from the brain's text before text-to-speech, in every language.
- **Connections**: one HTTP client per `Voice` and per `BrainClient`, closed when the call ends (HTTP/1.1 keep-alive; `h2` is not installed and not added).
- **Utterance safety** (`ears.assemble`): words pending with no end-of-speech for 1,000 ms are delivered anyway; a transcript within 700 ms of the previous one, before any answer audio, is joined to it and the first turn is cancelled.
