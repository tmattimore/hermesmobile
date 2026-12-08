# Hermes — native iOS/iPadOS shell

A thin Expo (React Native) app that wraps the Hermes Mobile PWA. It adds the features Safari can't provide:

- **Voice mode that keeps running with the screen locked** (`UIBackgroundModes: audio`, `playAndRecord` + `voiceChat` for echo cancellation and AirPods).
- Push notifications (planned; `expo-notifications` is already installed).

The chat UI is the same `public/` web app, loaded from the Studio over Tailscale. **Web changes ship instantly** with no app update.

## How updates ship

| What changed | How it reaches the phone |
|---|---|
| `public/*` (chat UI, drawer, search…) | Restart the server; the app picks it up on reload |
| `App.tsx`, `src/*` (voice engine, bridge) | `npm run update`: an over-the-air EAS Update, applied on next launch |
| New native module, permission, or `app.json` native config | New build → TestFlight (`eas build -p ios --profile production`, then `eas submit`) |

## Layout

- `App.tsx`: the WebView shell plus the native voice screen (orb, live transcript, End).
- `src/voiceEngine.ts`: the voice loop:
  - mic (16 kHz)
  - energy VAD (stops after 900 ms of silence)
  - `/api/audio/transcribe` (local faster-whisper on the Studio)
  - `prompt.submit`
  - streamed `message.delta`
  - sentence chunks sent to `/api/audio/speak`
  - gapless playback
  - barge-in: talking over the reply interrupts it
- `src/hermesClient.ts`: a pure-TS JSON-RPC client for the `/api/ws` proxy, plus `SentenceChunker`. It has no React Native imports, so it also runs in Node.
- `src/wav.ts`: PCM → WAV → base64.
- `scripts/test-pipeline.mts`: runs the non-audio half of voice mode against the live server:
  `npm run test:pipeline -- <file.wav> [model] [provider]`

## PWA bridge

- The shell injects `window.HERMES_NATIVE = { voice: true }` before the page loads. The PWA then shows the waveform **Voice mode** button in the top bar; it stays hidden in Safari.
- Tapping it posts `{type:'voice.start', storedSessionId, cwd, model, provider}`. Voice mode continues the open chat, or starts a new one in the current project.
- When voice mode ends, the shell calls `window.hermesNativeVoiceEnded(storedId)`, and the spoken turns show up as normal chat history.

## First run

1. Install **Xcode** (Mac App Store), then run `sudo xcode-select -s /Applications/Xcode.app` once.
2. Enroll in the **Apple Developer Program** ($99/yr) with your own Apple Account.
3. `npm install` (already done), then:
   - Simulator: `npm run ios`. The Simulator has no real mic; use it for the UI and bridge.
   - Your iPhone (USB or same Wi-Fi, Developer Mode on): `npm run ios:device`
4. Optional, for TestFlight/OTA:
   - `npx eas-cli login`
   - `npx eas-cli init` (writes `extra.eas.projectId` into `app.json`)
   - `eas build -p ios --profile production`

The phone needs Tailscale connected, same as the PWA.
