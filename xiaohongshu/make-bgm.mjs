// 为「印记」30 秒上手视频合成轻快 lo-fi 背景音乐（44.1kHz / 16bit / 立体声 WAV）
// 纯本地波形合成，无外部素材与版权风险；步骤切换点带轻微提示音。
import fs from 'node:fs';
import path from 'node:path';

const OUT = path.join('E:/workspace/Project/blocknotes/xiaohongshu/video', 'bgm.wav');
const SR = 44100;
const DUR = 27.6;
const N = Math.round(SR * DUR);
const BPM = 100;
const BEAT = 60 / BPM;          // 0.6s
const BAR = BEAT * 4;           // 2.4s
const LEFT = new Float32Array(N);
const RIGHT = new Float32Array(N);

const midiHz = (m) => 440 * Math.pow(2, (m - 69) / 12);
const rnd = (() => { let s = 20261229; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1; })();

function addTone(startS, freq, durS, amp, pan = 0, harmonics = [1, 0.18, 0.06], attack = 0.008, decay = 2.6) {
  const i0 = Math.floor(startS * SR);
  const len = Math.floor(durS * SR);
  const gL = Math.sqrt((1 - pan) / 2);
  const gR = Math.sqrt((1 + pan) / 2);
  for (let i = 0; i < len; i++) {
    const idx = i0 + i;
    if (idx < 0 || idx >= N) continue;
    const t = i / SR;
    const env = (1 - Math.exp(-t / attack)) * Math.exp(-t * decay);
    let v = 0;
    for (let h = 0; h < harmonics.length; h++) {
      v += harmonics[h] * Math.sin(2 * Math.PI * freq * (h + 1) * t);
    }
    const s = v * env * amp;
    LEFT[idx] += s * gL;
    RIGHT[idx] += s * gR;
  }
}

function addBass(startS, freq, durS, amp = 0.16) {
  const i0 = Math.floor(startS * SR);
  const len = Math.floor(durS * SR);
  for (let i = 0; i < len; i++) {
    const idx = i0 + i;
    if (idx < 0 || idx >= N) continue;
    const t = i / SR;
    const env = (1 - Math.exp(-t / 0.012)) * Math.exp(-t * 2.2);
    const s = (Math.sin(2 * Math.PI * freq * t) + 0.12 * Math.sin(4 * Math.PI * freq * t)) * env * amp;
    LEFT[idx] += s;
    RIGHT[idx] += s;
  }
}

function addHat(startS, amp = 0.022) {
  const i0 = Math.floor(startS * SR);
  const len = Math.floor(0.045 * SR);
  let prev = 0;
  for (let i = 0; i < len; i++) {
    const idx = i0 + i;
    if (idx < 0 || idx >= N) continue;
    const t = i / SR;
    const n = rnd();
    const hp = n - prev * 0.85;
    prev = n;
    const s = hp * Math.exp(-t * 85) * amp;
    LEFT[idx] += s * 0.9;
    RIGHT[idx] += s * 1.1;
  }
}

function addKick(startS, amp = 0.16) {
  const i0 = Math.floor(startS * SR);
  const len = Math.floor(0.22 * SR);
  let phase = 0;
  for (let i = 0; i < len; i++) {
    const idx = i0 + i;
    if (idx < 0 || idx >= N) continue;
    const t = i / SR;
    const f = 48 + 95 * Math.exp(-t * 28);
    phase += 2 * Math.PI * f / SR;
    const s = Math.sin(phase) * Math.exp(-t * 16) * amp;
    LEFT[idx] += s;
    RIGHT[idx] += s;
  }
}

function addClap(startS, amp = 0.045) {
  const i0 = Math.floor(startS * SR);
  const len = Math.floor(0.12 * SR);
  for (let i = 0; i < len; i++) {
    const idx = i0 + i;
    if (idx < 0 || idx >= N) continue;
    const t = i / SR;
    const env = Math.exp(-t * 38) * (0.6 + 0.4 * Math.sin(t * 420));
    const s = rnd() * env * amp;
    LEFT[idx] += s * 1.05;
    RIGHT[idx] += s * 0.95;
  }
}

function addChime(startS, amp = 0.075) {
  addTone(startS, 987.77, 0.55, amp, -0.15, [1, 0.22, 0.05], 0.004, 7.5);
  addTone(startS + 0.035, 1318.51, 0.5, amp * 0.55, 0.2, [1, 0.15], 0.004, 8.5);
}

// 和弦进行：Cmaj7 → Am7 → Fmaj7 → G6
const CHORDS = [
  { notes: [60, 64, 67, 71], bass: 48 },
  { notes: [57, 60, 64, 67], bass: 45 },
  { notes: [53, 57, 60, 64], bass: 41 },
  { notes: [55, 59, 62, 64], bass: 43 },
];
const ARP = [0, 1, 2, 3, 2, 1, 3, 2];

for (let bar = 0; bar < Math.ceil(DUR / BAR); bar++) {
  const t0 = bar * BAR;
  const ch = CHORDS[bar % CHORDS.length];
  addBass(t0, midiHz(ch.bass), 1.5, 0.15);
  addBass(t0 + 2 * BEAT, midiHz(ch.bass + 7), 1.0, 0.09);

  // 柔和铺底和弦
  for (let k = 0; k < 3; k++) {
    addTone(t0, midiHz(ch.notes[k]), 2.2, 0.028, (k - 1) * 0.35, [1, 0.12], 0.06, 1.1);
  }

  // 八分音符琶音
  for (let step = 0; step < 8; step++) {
    const t = t0 + step * BEAT / 2;
    if (t >= DUR) break;
    const note = ch.notes[ARP[step]] + 12;
    const amp = step % 2 === 0 ? 0.055 : 0.038;
    const pan = (ARP[step] - 1.5) * 0.18;
    addTone(t, midiHz(note), 0.62, amp, pan, [1, 0.14, 0.04], 0.006, 4.2);
    addHat(t, step % 2 === 0 ? 0.018 : 0.011);
  }

  addKick(t0, 0.15);
  addKick(t0 + 2 * BEAT, 0.12);
  addClap(t0 + BEAT, 0.04);
  addClap(t0 + 3 * BEAT, 0.04);

  // 每两小节加一句轻旋律
  if (bar % 2 === 1) {
    addTone(t0 + 2.5 * BEAT, midiHz(ch.notes[2] + 12), 1.0, 0.05, 0.22, [1, 0.16], 0.015, 2.4);
    addTone(t0 + 3.5 * BEAT, midiHz(ch.notes[3] + 12), 0.9, 0.042, -0.22, [1, 0.16], 0.015, 2.4);
  }
}

// 步骤切换提示音：对应字幕切换时间点
for (const t of [3.2, 9.8, 16.2, 21.4, 24.1]) addChime(t, 0.055);

// 淡入淡出 + 归一化
const fadeIn = Math.floor(0.7 * SR);
const fadeOut = Math.floor(1.4 * SR);
let peak = 0;
for (let i = 0; i < N; i++) {
  let g = 1;
  if (i < fadeIn) g = i / fadeIn;
  if (i > N - fadeOut) g = Math.min(g, (N - i) / fadeOut);
  LEFT[i] *= g;
  RIGHT[i] *= g;
  peak = Math.max(peak, Math.abs(LEFT[i]), Math.abs(RIGHT[i]));
}
const norm = peak > 0 ? 0.72 / peak : 1;

const buf = Buffer.alloc(44 + N * 4);
buf.write('RIFF', 0);
buf.writeUInt32LE(36 + N * 4, 4);
buf.write('WAVEfmt ', 8);
buf.writeUInt32LE(16, 16);
buf.writeUInt16LE(1, 20);
buf.writeUInt16LE(2, 22);
buf.writeUInt32LE(SR, 24);
buf.writeUInt32LE(SR * 4, 28);
buf.writeUInt16LE(4, 32);
buf.writeUInt16LE(16, 34);
buf.write('data', 36);
buf.writeUInt32LE(N * 4, 40);
for (let i = 0; i < N; i++) {
  buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(LEFT[i] * norm * 32767))), 44 + i * 4);
  buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(RIGHT[i] * norm * 32767))), 46 + i * 4);
}
fs.writeFileSync(OUT, buf);
console.log('wrote', OUT, buf.length, 'peak=', peak.toFixed(3));
