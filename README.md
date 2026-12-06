# SubTranslate

Real-time **English → Turkish** live subtitle translation app for **Xbox Remote Play (xHome WebRTC)** on **macOS** and **standalone iPadOS** (on-device Apple Vision OCR + embedded local SQLite cache, zero Mac required in standalone mode). Tailored for fast-paced dialogue and stacked two-speaker subtitles (e.g. GTA 6).

## Features

- **Xbox Remote Play (xHome WebRTC):** Direct LAN 720p/4 Mbps ultra-stable profile (configurable up to 1080p), unified A/V stream, Input v8 frame acks, idle-kick protection, and gamepad forwarding.
- **Native On-Device OCR:** Uses Apple `Vision` (`VNRecognizeTextRequest`) on both macOS and iPadOS with CPU CoreImage preprocessing to avoid GPU/VideoToolbox contention.
- **Stacked Two-Speaker & Anti-Flicker Pipeline:** Preserves row breaks across stacked speakers (`Lucia:` / `Jason:`), deduplicates by full-screen state + recent turn ring buffer + speaker-stripped body, prevents speaker-drop re-translation, and holds subtitles across brief glare/fade misses.
- **Extra ROI Boxes:** Draggable regions for `subtitle`, `objective`, and `phone` / HUD text with separate non-blocking HTTP lanes and transient billboard debouncing.
- **100% Local SQLite Subtitle Cache:** Automatically grows as lines are translated, with instant exact + token-indexed fuzzy matching and starter pack import/export.
- **Multiple Translation Engines:** Supports **Groq**, **Gemini**, **DeepL**, **Ollama**, and a smart **free fallback** cascade with strict per-line timeout budgets.
- **Companion / Overlay / Audio-Only Views:** Includes `/overlay`, `/companion`, and `/audio` routes for second screens and OLED audio-only streaming.

## Quick Start (macOS)

Requirements: macOS with Xcode Command Line Tools (`swiftc`) and Node.js 22+ (`node:sqlite`).

```bash
npm install
npm run build
npm start
```

Open `http://localhost:3456` in your browser and configure your preferred translation engine (Groq / Gemini / DeepL / Ollama / Free) in the **Ayarlar** tab (or via `GROQ_API_KEY`, `GEMINI_API_KEY`, `DEEPL_API_KEY` environment variables).

## Standalone iPadOS Build

1. Build and copy the web bundle into the iPad app resources:
   ```bash
   npm run build
   rm -rf ios/SubTranslateiPad/Resources/web
   mkdir -p ios/SubTranslateiPad/Resources/web
   cp -R dist/client/* ios/SubTranslateiPad/Resources/web/
   ```
2. Configure your Apple Developer signing (kept out of Git):
   ```bash
   cp ios/SubTranslateiPad/LocalSigning.xcconfig.example ios/SubTranslateiPad/LocalSigning.xcconfig
   # Edit DEVELOPMENT_TEAM and PRODUCT_BUNDLE_IDENTIFIER in LocalSigning.xcconfig
   ```
3. Open `ios/SubTranslateiPad/SubTranslateiPad.xcodeproj` in Xcode (or build with `xcodebuild`) and install on your iPad.

## Privacy & Local Storage

Runtime files are stored strictly locally and ignored by Git:
- `data/subtranslate.db` (local SQLite translation cache)
- `data/settings.json` (API keys & preferences)
- `data/.xbox.tokens.json` (Xbox auth tokens)
- `data/xbox-debug.log` (stream diagnostics)
- `ios/SubTranslateiPad/LocalSigning.xcconfig` (personal Apple Team ID & Bundle ID)
