// End-to-end check of the native voice pipeline's non-audio half, run in Node against the live proxy:
// WAV → /api/audio/transcribe → session.create + prompt.submit → streamed deltas → SentenceChunker
// → /api/audio/speak per sentence. Mirrors src/voiceEngine.ts without the mic/speaker.
//
//   node --experimental-strip-types ios-app/scripts/test-pipeline.mts <file.wav> [model] [provider]

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { HermesClient, SentenceChunker } from '../src/hermesClient.ts';

const require = createRequire(import.meta.url);
const WS = require('../../node_modules/ws');

const BASE = process.env.HERMES_URL || 'http://127.0.0.1:8444';
const [wavPath, model, provider] = process.argv.slice(2);
const t0 = Date.now();
const ms = () => `${String(Date.now() - t0).padStart(5)}ms`;

const client = new HermesClient(BASE, (url, origin) => new WS(url, { headers: { Origin: origin } }));
await client.connect();
console.log(ms(), 'connected');

const wav = readFileSync(wavPath);
const { transcript } = await client.transcribe('data:audio/wav;base64,' + wav.toString('base64'));
console.log(ms(), 'STT:', JSON.stringify(transcript));

const params: Record<string, any> = { source: 'local' };
if (model) params.model = model;
if (provider) params.provider = provider;
const created = await client.rpc('session.create', params);
console.log(ms(), 'session', created.stored_session_id);

const chunker = new SentenceChunker();
let firstDelta = 0, firstAudio = 0, sentences = 0, audioBytes = 0;
const ttsJobs: Promise<void>[] = [];
const speak = (s: string) => {
  sentences++;
  const n = sentences;
  ttsJobs.push(client.speak(s).then((r) => {
    const bytes = r.data_url ? Math.round((r.data_url.length * 3) / 4) : 0;
    audioBytes += bytes;
    if (!firstAudio) { firstAudio = Date.now() - t0; console.log(ms(), `first audio ready (sentence ${n})`); }
    console.log(ms(), `  TTS #${n} ${bytes}B  "${s.slice(0, 60)}"`);
  }));
};

const done = new Promise<void>((resolve, reject) => {
  client.onEvent((ev) => {
    if (ev.session_id !== created.session_id) return;
    if (ev.type === 'message.delta') {
      if (!firstDelta) { firstDelta = Date.now() - t0; console.log(ms(), 'first token'); }
      for (const s of chunker.push(ev.payload?.text || '')) speak(s);
    } else if (ev.type === 'message.complete') {
      for (const s of chunker.flush()) speak(s);
      resolve();
    } else if (ev.type === 'error') reject(new Error(ev.payload?.message || 'error'));
  });
});
const submitted = Date.now() - t0;
await client.rpc('prompt.submit', { session_id: created.session_id, text: transcript }, 60000);
await done;
await Promise.all(ttsJobs);
console.log(ms(), `done: ${sentences} sentences, ${audioBytes}B audio; submit→first token ${firstDelta - submitted}ms, submit→first audio ${firstAudio - submitted}ms`);
client.close();
process.exit(0);
