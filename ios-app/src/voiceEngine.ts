// Native voice loop: mic (keeps running with screen locked via UIBackgroundModes=audio)
// → energy VAD → /api/audio/transcribe (local faster-whisper on the Studio)
// → prompt.submit on the current Hermes session → streamed reply cut into sentences
// → /api/audio/speak per sentence → gapless playback. Talking over it interrupts (barge-in).

import { AudioContext, AudioManager, AudioRecorder } from 'react-native-audio-api';
import type { AudioBufferSourceNode } from 'react-native-audio-api';
import { HermesClient, SentenceChunker, GatewayEvent } from './hermesClient';
import { base64ToArrayBuffer, pcmToWavDataUrl, rms } from './wav';

export type VoicePhase = 'idle' | 'listening' | 'hearing' | 'transcribing' | 'thinking' | 'speaking' | 'error';
export type VoiceUpdate = {
  phase: VoicePhase;
  level?: number;
  userText?: string;
  replyText?: string;
  error?: string;
};

const SAMPLE_RATE = 16000;
const FRAME = 1600;                 // 100 ms frames
const START_RMS = 0.025;            // speech onset
const BARGE_RMS = 0.06;             // louder bar while TTS plays (echo-cancelled, but be safe)
const END_SILENCE_MS = 900;         // pause that ends an utterance
const MIN_SPEECH_MS = 350;
const MAX_UTTERANCE_MS = 30000;
const PREROLL_FRAMES = 3;

export class VoiceEngine {
  private recorder: AudioRecorder | null = null;
  private ctx: AudioContext | null = null;
  private running = false;
  private phase: VoicePhase = 'idle';

  // VAD state
  private preroll: Float32Array[] = [];
  private speech: Float32Array[] = [];
  private inSpeech = false;
  private speechMs = 0;
  private silenceMs = 0;
  private bargeFrames = 0;

  // Turn / playback state
  private sessionId: string | null = null;
  private turnSeq = 0;
  private chunker = new SentenceChunker();
  private ttsQueue: Promise<void> = Promise.resolve();
  private playing = new Set<AudioBufferSourceNode>();
  private playheadTime = 0;
  private replyText = '';
  private unsubscribe: (() => void) | null = null;
  private unsubReconnect: (() => void) | null = null;
  private unsubDisconnect: (() => void) | null = null;
  private interruptionSub: { remove?: () => void } | null = null;
  private interrupted = false;

  private client: HermesClient;
  private getSessionId: () => Promise<string>;
  private onUpdate: (u: VoiceUpdate) => void;

  constructor(client: HermesClient, getSessionId: () => Promise<string>, onUpdate: (u: VoiceUpdate) => void) {
    this.client = client;
    this.getSessionId = getSessionId;
    this.onUpdate = onUpdate;
  }

  get active() { return this.running; }

  async start() {
    if (this.running) return;
    const perm = await AudioManager.requestRecordingPermissions();
    if (perm !== 'Granted') throw new Error('Microphone permission denied');

    // playAndRecord + voiceChat = hardware echo cancellation, AirPods (HFP), keeps going when locked.
    AudioManager.setSystemOptions({
      ios: {
        category: 'playAndRecord',
        mode: 'voiceChat',
        options: ['defaultToSpeaker', 'allowBluetoothHFP', 'allowBluetoothA2DP', 'duckOthers'],
      },
      android: { mode: 'inCommunication', communicationDevice: 'speaker' },
    });
    await AudioManager.setAudioSessionActivity(true);
    AudioManager.observeAudioInterruptions(true);
    this.interruptionSub = AudioManager.addSystemEventListener('interruption', (ev) => {
      if (!this.running) return;
      if (ev.type === 'began') {
        this.interrupted = true;
        this.stopPlayback();
        this.resetVad();
        try { this.recorder?.stop(); } catch {}
      } else if (ev.type === 'ended') {
        this.interrupted = false;
        this.recoverAudioAfterInterruption().catch(() => {});
      }
    }) || null;

    this.sessionId = await this.getSessionId();
    this.unsubscribe = this.client.onEvent((ev) => this.onGatewayEvent(ev));
    this.unsubDisconnect = this.client.onDisconnect(() => {
      if (!this.running) return;
      this.sessionId = null;
      this.onUpdate({ phase: this.phase, error: 'Connection lost — reconnecting…' });
    });
    this.unsubReconnect = this.client.onReconnect(() => {
      if (!this.running) return;
      this.reattachSession().catch(() => {});
    });

    this.ctx = new AudioContext({ sampleRate: 24000 });
    this.recorder = new AudioRecorder();
    const r = this.recorder.onAudioReady(
      { sampleRate: SAMPLE_RATE, bufferLength: FRAME, channelCount: 1 },
      (e) => this.onFrame(e.buffer.getChannelData(0)),
    );
    if (r.status === 'error') throw new Error('Recorder setup failed');
    const s = await this.recorder.start();
    if (s.status === 'error') throw new Error('Recorder failed to start');

    this.running = true;
    this.setPhase('listening');
  }

  private async recoverAudioAfterInterruption() {
    if (!this.running || this.interrupted) return;
    try { await AudioManager.setAudioSessionActivity(true); } catch {}
    try { await (this.ctx as any)?.resume?.(); } catch {}
    try { await this.recorder?.start(); } catch {}
    if (this.running && !this.interrupted) this.setPhase('listening');
  }

  private async reattachSession() {
    if (!this.running) return;
    try {
      this.sessionId = await this.getSessionId();
      this.onUpdate({ phase: this.phase, error: '' });
      if (this.phase === 'thinking' || this.phase === 'speaking') {
        this.stopPlayback();
        this.setPhase('listening');
      }
    } catch (e: any) {
      this.onUpdate({ phase: 'error', error: 'Reconnect failed: ' + String(e?.message || e) });
    }
  }

  async stop() {
    this.running = false;
    this.interrupted = false;
    this.turnSeq++;
    this.stopPlayback();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.unsubReconnect?.();
    this.unsubReconnect = null;
    this.unsubDisconnect?.();
    this.unsubDisconnect = null;
    try { this.interruptionSub?.remove?.(); } catch {}
    this.interruptionSub = null;
    try { AudioManager.observeAudioInterruptions(false); } catch {}
    try { this.recorder?.clearOnAudioReady(); await this.recorder?.stop(); } catch {}
    this.recorder = null;
    try { await this.ctx?.close(); } catch {}
    this.ctx = null;
    this.resetVad();
    try { await AudioManager.setAudioSessionActivity(false); } catch {}
    this.setPhase('idle');
  }

  /** Tap-to-interrupt from the UI. */
  async interrupt() {
    this.turnSeq++;
    this.stopPlayback();
    if (this.sessionId && (this.phase === 'thinking' || this.phase === 'speaking')) {
      // Hermes 1.x fences interrupt on execution_generation (else `stale_generation`).
      const sid = this.sessionId;
      this.client.rpc('session.resume', { session_id: sid, lazy: true, omit_messages: true })
        .then((snap: any) => (snap?.running && Number.isSafeInteger(snap?.execution_generation)
          ? this.client.rpc('session.interrupt', { session_id: sid, execution_generation: snap.execution_generation })
          : null))
        .catch(() => {});
    }
    if (this.running) this.setPhase('listening');
  }

  // ── VAD ──────────────────────────────────────────────────────────────
  private onFrame(raw: Float32Array) {
    if (!this.running || this.interrupted) return;
    const frame = new Float32Array(raw); // copy: native buffer is reused
    const level = rms(frame);
    const frameMs = (frame.length / SAMPLE_RATE) * 1000;
    const speaking = this.phase === 'speaking' || this.playing.size > 0;

    // Barge-in: you talk over the reply → stop TTS + interrupt the turn, start capturing.
    if (speaking) {
      this.bargeFrames = level > BARGE_RMS ? this.bargeFrames + 1 : 0;
      if (this.bargeFrames >= 3) {
        this.bargeFrames = 0;
        this.interrupt();
        this.inSpeech = true;
        this.speech = [...this.preroll, frame];
        this.speechMs = frameMs * this.speech.length;
        this.silenceMs = 0;
        this.setPhase('hearing', level);
      } else {
        this.pushPreroll(frame);
      }
      return;
    }
    // Ignore ambient mic noise while transcribing or waiting for the model to start replying
    // (otherwise noise > START_RMS flips phase to 'hearing' and drops all reply deltas).
    if (this.phase === 'transcribing' || this.phase === 'thinking') {
      this.pushPreroll(frame);
      return;
    }

    if (!this.inSpeech) {
      if (level > START_RMS) {
        this.inSpeech = true;
        this.speech = [...this.preroll, frame];
        this.speechMs = frameMs;
        this.silenceMs = 0;
        this.setPhase('hearing', level);
      } else {
        this.pushPreroll(frame);
        if (this.phase === 'listening') this.onUpdate({ phase: 'listening', level });
      }
      return;
    }

    this.speech.push(frame);
    this.speechMs += frameMs;
    this.silenceMs = level > START_RMS * 0.7 ? 0 : this.silenceMs + frameMs;
    this.onUpdate({ phase: 'hearing', level });

    if (this.silenceMs >= END_SILENCE_MS || this.speechMs >= MAX_UTTERANCE_MS) {
      const chunks = this.speech;
      const voicedMs = this.speechMs - this.silenceMs;
      this.resetVad();
      if (voicedMs >= MIN_SPEECH_MS) this.finishUtterance(chunks);
      else this.setPhase('listening');
    }
  }

  private pushPreroll(frame: Float32Array) {
    this.preroll.push(frame);
    if (this.preroll.length > PREROLL_FRAMES) this.preroll.shift();
  }

  private resetVad() {
    this.inSpeech = false;
    this.speech = [];
    this.speechMs = 0;
    this.silenceMs = 0;
    this.bargeFrames = 0;
  }

  // ── Turn: STT → prompt.submit ────────────────────────────────────────
  private async finishUtterance(chunks: Float32Array[]) {
    const seq = ++this.turnSeq;
    this.setPhase('transcribing');
    try {
      const { transcript } = await this.client.transcribe(pcmToWavDataUrl(chunks, SAMPLE_RATE));
      if (seq !== this.turnSeq || !this.running) return;
      const text = (transcript || '').trim();
      if (!text || /^(thank you\.?|you|\.)$/i.test(text)) { this.setPhase('listening'); return; } // Whisper silence hallucinations
      if (/^(stop|goodbye|end voice( mode)?)\.?$/i.test(text)) { await this.stop(); return; }
      this.onUpdate({ phase: 'thinking', userText: text });
      this.phase = 'thinking';
      this.replyText = '';
      this.chunker = new SentenceChunker();
      if (!this.sessionId) this.sessionId = await this.getSessionId();
      await this.client.rpc('prompt.submit', { session_id: this.sessionId, text }, 60000);
    } catch (e: any) {
      if (seq !== this.turnSeq) return;
      this.onUpdate({ phase: 'error', error: String(e?.message || e) });
      this.phase = 'listening';
      setTimeout(() => this.running && this.setPhase('listening'), 1500);
    }
  }

  // ── Streamed reply → sentence TTS ────────────────────────────────────
  private onGatewayEvent(ev: GatewayEvent) {
    if (!this.running || !this.sessionId || ev.session_id !== this.sessionId) return;
    const seq = this.turnSeq;
    if (ev.type === 'message.delta' && (this.phase === 'thinking' || this.phase === 'speaking')) {
      const delta = ev.payload?.text || '';
      this.replyText += delta;
      this.onUpdate({ phase: this.phase, replyText: this.replyText });
      for (const s of this.chunker.push(delta)) this.enqueueSpeech(s, seq);
    } else if (ev.type === 'message.complete' && (this.phase === 'thinking' || this.phase === 'speaking')) {
      if (!this.replyText && ev.payload?.text) {
        this.replyText = ev.payload.text;
        for (const s of this.chunker.push(ev.payload.text)) this.enqueueSpeech(s, seq);
      }
      for (const s of this.chunker.flush()) this.enqueueSpeech(s, seq);
      this.onUpdate({ phase: this.phase, replyText: this.replyText });
      // Back to listening once the last sentence finishes playing.
      this.ttsQueue = this.ttsQueue
        .catch(() => {})
        .then(() => this.waitForPlaybackEnd(seq))
        .catch(() => {})
        .then(() => {
          if (seq === this.turnSeq && this.running) this.setPhase('listening');
        });
    } else if (ev.type === 'error') {
      this.onUpdate({ phase: 'error', error: ev.payload?.message || 'Hermes error' });
      if (this.running) this.setPhase('listening');
    }
  }

  private enqueueSpeech(sentence: string, seq: number) {
    // Fetch TTS in parallel, play strictly in order; isolate per-sentence failures so the queue never poisons.
    const audio = this.client.speak(sentence).catch(() => ({ data_url: undefined }));
    this.ttsQueue = this.ttsQueue.then(async () => {
      try {
        const { data_url } = await audio;
        if (seq !== this.turnSeq || !this.running || !data_url || !this.ctx) return;
        const comma = data_url.indexOf(',');
        const b64 = comma >= 0 ? data_url.slice(comma + 1) : data_url;
        const buf = await this.ctx.decodeAudioData(base64ToArrayBuffer(b64));
        if (seq !== this.turnSeq || !this.running || !this.ctx) return;
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        src.connect(this.ctx.destination);
        const startAt = Math.max(this.ctx.currentTime + 0.02, this.playheadTime);
        this.playheadTime = startAt + buf.duration;
        this.playing.add(src);
        src.onended = () => { this.playing.delete(src); };
        src.start(startAt);
        if (this.phase !== 'speaking') this.setPhase('speaking');
      } catch {
        // Keep the TTS queue alive for subsequent sentences and playback completion.
      }
    });
  }

  private waitForPlaybackEnd(seq: number): Promise<void> {
    return new Promise((resolve) => {
      const tick = () => {
        if (seq !== this.turnSeq || !this.ctx) return resolve();
        if (this.playing.size === 0 && this.ctx.currentTime >= this.playheadTime) return resolve();
        setTimeout(tick, 120);
      };
      tick();
    });
  }

  private stopPlayback() {
    for (const s of this.playing) { try { s.stop(); } catch {} }
    this.playing.clear();
    this.playheadTime = 0;
    this.ttsQueue = Promise.resolve();
  }

  private setPhase(phase: VoicePhase, level?: number) {
    this.phase = phase;
    this.onUpdate({ phase, level });
  }
}
