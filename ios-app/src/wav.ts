// Minimal PCM → 16-bit mono WAV → base64 data URL, for /api/audio/transcribe.

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LUT = new Int16Array(128).fill(-1);
for (let i = 0; i < B64.length; i++) B64_LUT[B64.charCodeAt(i)] = i;

export function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return '';
  // Build chunks of base64 characters to avoid ~320k string concatenations on the JS thread.
  const CHUNK_TRIPLETS = 1024; // 3072 input bytes → 4096 output chars per chunk
  const chunks: string[] = [];
  const charCodes = new Array<number>(CHUNK_TRIPLETS * 4);
  let i = 0;
  while (i + 2 < len) {
    let outIdx = 0;
    const end = Math.min(len - 2, i + CHUNK_TRIPLETS * 3);
    for (; i < end; i += 3) {
      const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      charCodes[outIdx++] = B64.charCodeAt((n >> 18) & 63);
      charCodes[outIdx++] = B64.charCodeAt((n >> 12) & 63);
      charCodes[outIdx++] = B64.charCodeAt((n >> 6) & 63);
      charCodes[outIdx++] = B64.charCodeAt(n & 63);
    }
    chunks.push(String.fromCharCode(...(outIdx === charCodes.length ? charCodes : charCodes.slice(0, outIdx))));
  }
  const rest = len - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    chunks.push(B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + '==');
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    chunks.push(B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + '=');
  }
  return chunks.join('');
}

export function base64ToArrayBuffer(b64: string): ArrayBuffer {
  // Single pass using 128-entry lookup table (skips whitespace / padding / non-base64 chars).
  let validCount = 0;
  for (let i = 0; i < b64.length; i++) {
    const code = b64.charCodeAt(i);
    if (code < 128 && B64_LUT[code] >= 0) validCount++;
  }
  const len = (validCount * 3) >> 2;
  const bytes = new Uint8Array(len);
  let p = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < b64.length && p < len; i++) {
    const code = b64.charCodeAt(i);
    const val = code < 128 ? B64_LUT[code] : -1;
    if (val < 0) continue;
    acc = (acc << 6) | val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[p++] = (acc >> bits) & 255;
    }
  }
  return bytes.buffer;
}

export function pcmToWavDataUrl(chunks: Float32Array[], sampleRate: number): string {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const buf = new ArrayBuffer(44 + total * 2);
  const v = new DataView(buf);
  const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF');
  v.setUint32(4, 36 + total * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, total * 2, true);
  let o = 44;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++, o += 2) {
      const s = Math.max(-1, Math.min(1, c[i]));
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
  }
  return 'data:audio/wav;base64,' + bytesToBase64(new Uint8Array(buf));
}

export function rms(frame: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
  return Math.sqrt(sum / Math.max(1, frame.length));
}
