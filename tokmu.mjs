#!/usr/bin/env node
/**
 * TokMu v2 — Generalized Token-Native Music & Instrument Engine
 * Zero dependencies. Every instrument is defined inline via `@def` recipes.
 *
 * Usage:
 *   node tokmu.mjs track.tmu                 # renders track.wav
 *   node tokmu.mjs track.tmu -o out.wav      # renders out.wav
 *   cat track.tmu | node tokmu.mjs --stream  # streams raw S16LE 44100Hz stereo PCM to stdout
 */

import fs from 'node:fs';
import readline from 'node:readline';

const SR = 44100;

// ── Music Theory: Notes & Chords ────────────────────────────────────────────

const NOTE_SEMI = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

const CHORD_INTERVALS = {
  '': [0, 4, 7],
  maj: [0, 4, 7],
  m: [0, 3, 7],
  min: [0, 3, 7],
  5: [0, 7],
  sus2: [0, 2, 7],
  sus4: [0, 5, 7],
  dim: [0, 3, 6],
  aug: [0, 4, 8],
  6: [0, 4, 7, 9],
  m6: [0, 3, 7, 9],
  7: [0, 4, 7, 10],
  maj7: [0, 4, 7, 11],
  m7: [0, 3, 7, 10],
  min7: [0, 3, 7, 10],
  dim7: [0, 3, 6, 9],
  m7b5: [0, 3, 6, 10],
  9: [0, 4, 7, 10, 14],
  maj9: [0, 4, 7, 11, 14],
  m9: [0, 3, 7, 10, 14],
  min9: [0, 3, 7, 10, 14],
  add9: [0, 4, 7, 14],
  m11: [0, 3, 7, 10, 14, 17],
  13: [0, 4, 7, 10, 14, 21],
};

function midiToFreq(m) {
  return 440 * Math.pow(2, (m - 69) / 12);
}

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function softClip(x) {
  return Math.tanh(x);
}

function parseNote(tok) {
  const m = tok.match(/^([A-Ga-g])([#b]?)(-?\d)$/);
  if (!m) return null;
  let semi = NOTE_SEMI[m[1].toUpperCase()];
  if (m[2] === '#') semi += 1;
  if (m[2] === 'b') semi -= 1;
  return (parseInt(m[3], 10) + 1) * 12 + semi;
}

function parseChord(tok) {
  const [main, bassPart] = tok.split('/');
  const m = main.match(/^([A-Ga-g])([#b]?)([a-zA-Z0-9]*)$/);
  if (!m) return null;
  let semi = NOTE_SEMI[m[1].toUpperCase()];
  if (m[2] === '#') semi += 1;
  if (m[2] === 'b') semi -= 1;
  const intervals = CHORD_INTERVALS[m[3] || ''];
  if (!intervals) return null;
  const rootMidi = 48 + semi;
  const notes = intervals.map((iv) => rootMidi + iv);
  if (bassPart) {
    const bm = bassPart.match(/^([A-Ga-g])([#b]?)$/);
    if (bm) {
      let bs = NOTE_SEMI[bm[1].toUpperCase()];
      if (bm[2] === '#') bs += 1;
      if (bm[2] === 'b') bs -= 1;
      notes.unshift(36 + bs);
    }
  }
  return notes;
}

// ── Deterministic RNG & DSP Primitives ──────────────────────────────────────

let rngState = 0x12345678;
function rand() {
  rngState = (Math.imul(rngState, 1664525) + 1013904223) >>> 0;
  return (rngState / 0xffffffff) * 2 - 1;
}

// Logarithmic cutoff mapping: 0.0 -> 45Hz, 0.5 -> ~850Hz, 1.0 -> 16kHz
function cutNormToHz(norm) {
  const n = clamp(norm, 0, 1);
  return 45 * Math.pow(355, n);
}

// Multi-mode State-Variable Filter (LP / HP / BP)
class SVFilter {
  constructor() {
    this.ic1 = 0;
    this.ic2 = 0;
  }
  process(x, cutoffHz, q = 0.8, mode = 'lp') {
    const fc = clamp(cutoffHz, 30, SR * 0.42);
    const g = Math.tan((Math.PI * fc) / SR);
    const k = 1 / clamp(q, 0.5, 11.0);
    const a1 = 1 / (1 + g * (g + k));
    const a2 = g * a1;
    const a3 = g * a2;
    const v3 = x - this.ic2;
    const v1 = a1 * this.ic1 + a2 * v3;
    const v2 = this.ic2 + a2 * this.ic1 + a3 * v3;
    this.ic1 = 2 * v1 - this.ic1;
    this.ic2 = 2 * v2 - this.ic2;
    if (mode === 'bp') return v1;
    if (mode === 'hp') return x - k * v1 - v2;
    return v2;
  }
}

// 3-band parallel Vocal Formant Filter (a, e, i, o, u)
const VOWEL_FORMANTS = {
  a: [
    [730, 6.5, 1.0],
    [1090, 8.0, 0.65],
    [2440, 10.0, 0.35],
  ],
  e: [
    [530, 6.5, 1.0],
    [1840, 8.5, 0.6],
    [2480, 10.0, 0.35],
  ],
  i: [
    [270, 6.5, 1.0],
    [2290, 9.0, 0.55],
    [3010, 10.0, 0.3],
  ],
  o: [
    [570, 6.5, 1.0],
    [840, 8.0, 0.65],
    [2410, 10.0, 0.3],
  ],
  u: [
    [300, 6.5, 1.0],
    [870, 8.0, 0.55],
    [2240, 10.0, 0.25],
  ],
};

class FormantFilter {
  constructor() {
    this.f1 = new SVFilter();
    this.f2 = new SVFilter();
    this.f3 = new SVFilter();
  }
  process(x, vowel, shift = 1.0) {
    const bands = VOWEL_FORMANTS[vowel] || VOWEL_FORMANTS.a;
    const s = clamp(shift, 0.5, 2.2);
    return (
      this.f1.process(x, bands[0][0] * s, bands[0][1], 'bp') * bands[0][2] +
      this.f2.process(x, bands[1][0] * s, bands[1][1], 'bp') * bands[1][2] +
      this.f3.process(x, bands[2][0] * s, bands[2][1], 'bp') * bands[2][2]
    );
  }
}

// ── Patch / Instrument Definition Parser ────────────────────────────────────

function defaultPatch() {
  return {
    oscs: [{ type: 'saw' }],
    pitch: 48, // C3 default for drum-grid triggers
    penvSemi: 0,
    penvMs: 40,
    mode: 'poly', // 'poly' | 'mono'
    glideMs: 45,
    detune: 0, // cents
    strumMs: 0,
    atk: 0.008,
    dec: 0.2,
    sus: 0.7,
    rel: 0.14,
    burstN: 1,
    burstMs: 11,
    filtMode: 'lp', // lp | hp | bp | formant
    vowel: 'a',
    cutStart: 0.65,
    cutEnd: 0.65,
    resStart: 1.0,
    resEnd: 1.0,
    fenvAmt: 0, // 0..1 (or negative)
    fenvMs: 120,
    drive: 1.0,
    crush: 0, // 0 = off, else bit depth (e.g. 4..12)
    rumble: 0,
    lfoRate: 0,
    lfoDepth: 0,
    lfoTarget: 'cut', // cut | pitch | pan | amp
    pan: 0, // -1..1
    vol: 0.42,
    rev: 0.25,
    del: 0.0,
    duck: 0.0,
    trig: false,
  };
}

function parseOscSpec(spec) {
  return spec.split('+').map((part) => {
    const segs = part.split(':');
    const type = segs[0].toLowerCase();
    if (type === 'fm') {
      return {
        type: 'fm',
        ratio: parseFloat(segs[1]) || 2.0,
        index: parseFloat(segs[2]) || 2.2,
      };
    }
    if (type === 'pluck') {
      return { type: 'pluck', damp: clamp(parseFloat(segs[1]) || 0.992, 0.9, 0.999) };
    }
    if (type === 'pulse') {
      return { type: 'pulse', pw: clamp(parseFloat(segs[1]) || 0.25, 0.05, 0.95) };
    }
    if (type === 'supersaw') {
      return { type: 'supersaw', voices: clamp(parseInt(segs[1], 10) || 5, 3, 7) };
    }
    return { type };
  });
}

function parseRange(v) {
  if (v.includes('->')) {
    const [a, b] = v.split('->').map(Number);
    return [a, b];
  }
  const n = Number(v);
  return [n, n];
}

function applyPatchTokens(patch, tokenStr) {
  const tokens = tokenStr.trim().split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    if (tok === 'mono') {
      patch.mode = 'mono';
      continue;
    }
    if (tok === 'poly') {
      patch.mode = 'poly';
      continue;
    }
    if (tok === 'trig') {
      patch.trig = true;
      continue;
    }
    const colonIdx = tok.indexOf(':');
    if (colonIdx < 0) continue;
    const k = tok.slice(0, colonIdx).toLowerCase();
    const v = tok.slice(colonIdx + 1);

    if (k === 'osc') patch.oscs = parseOscSpec(v);
    else if (k === 'pitch') {
      const m = parseNote(v);
      if (m !== null) patch.pitch = m;
    } else if (k === 'penv') {
      const [s, ms] = v.split('/').map(Number);
      if (Number.isFinite(s)) patch.penvSemi = s;
      if (Number.isFinite(ms)) patch.penvMs = Math.max(5, ms);
    } else if (k === 'glide') patch.glideMs = clamp(Number(v), 5, 500);
    else if (k === 'detune') patch.detune = clamp(Number(v), 0, 80);
    else if (k === 'strum') patch.strumMs = clamp(Number(v), 0, 120);
    else if (k === 'env') {
      const parts = v.split('/').map(Number);
      if (Number.isFinite(parts[0])) patch.atk = clamp(parts[0], 0.0005, 4);
      if (Number.isFinite(parts[1])) patch.dec = clamp(parts[1], 0.005, 4);
      if (Number.isFinite(parts[2])) patch.sus = clamp(parts[2], 0, 1);
      if (Number.isFinite(parts[3])) patch.rel = clamp(parts[3], 0.005, 4);
    } else if (k === 'burst') {
      const [n, ms] = v.split('/').map(Number);
      if (Number.isFinite(n)) patch.burstN = clamp(Math.round(n), 1, 6);
      if (Number.isFinite(ms)) patch.burstMs = clamp(ms, 3, 50);
    } else if (k === 'filt') {
      const [mode, sub] = v.split(':');
      if (['lp', 'hp', 'bp', 'formant'].includes(mode)) patch.filtMode = mode;
      if (sub && VOWEL_FORMANTS[sub]) patch.vowel = sub;
    } else if (k === 'cut') {
      const [a, b] = parseRange(v);
      patch.cutStart = clamp(a, 0, 1);
      patch.cutEnd = clamp(b, 0, 1);
    } else if (k === 'res') {
      const [a, b] = parseRange(v);
      patch.resStart = clamp(a, 0.5, 10.5);
      patch.resEnd = clamp(b, 0.5, 10.5);
    } else if (k === 'fenv') {
      const [amt, ms] = v.split('/').map(Number);
      if (Number.isFinite(amt)) patch.fenvAmt = clamp(amt, -1, 1);
      if (Number.isFinite(ms)) patch.fenvMs = clamp(ms, 10, 2000);
    } else if (k === 'drive') patch.drive = clamp(Number(v), 0.5, 8);
    else if (k === 'crush') patch.crush = clamp(Number(v), 0, 16);
    else if (k === 'rumble') patch.rumble = clamp(Number(v), 0, 1);
    else if (k === 'lfo') {
      const [rate, depth, target] = v.split('/');
      if (Number.isFinite(Number(rate))) patch.lfoRate = clamp(Number(rate), 0, 30);
      if (Number.isFinite(Number(depth))) patch.lfoDepth = clamp(Number(depth), 0, 1);
      if (target && ['cut', 'pitch', 'pan', 'amp'].includes(target)) patch.lfoTarget = target;
    } else if (k === 'pan') patch.pan = clamp(Number(v), -1, 1);
    else if (k === 'vol') patch.vol = clamp(Number(v), 0, 2.5);
    else if (k === 'rev') patch.rev = clamp(Number(v), 0, 1.5);
    else if (k === 'del') patch.del = clamp(Number(v), 0, 1.5);
    else if (k === 'duck') patch.duck = clamp(Number(v), 0, 0.95);
  }
  return patch;
}

// ── Universal Oscillator Bank ───────────────────────────────────────────────

const METAL_RATIOS = [1.0, 1.342, 1.618, 2.09, 2.71, 3.17];

class OscBank {
  constructor(oscs, baseFreq, detuneCents) {
    this.oscs = oscs;
    this.phases = oscs.map((o) => {
      if (o.type === 'supersaw') {
        const arr = new Float64Array(o.voices);
        for (let i = 0; i < o.voices; i++) arr[i] = i / o.voices;
        return arr;
      }
      if (o.type === 'pluck') {
        const len = Math.max(8, Math.min(4096, Math.round(SR / Math.max(30, baseFreq))));
        const buf = new Float32Array(len);
        // Warm noise excitation (mildly smoothed)
        let prev = 0;
        for (let i = 0; i < len; i++) {
          const r = rand();
          buf[i] = (r + prev) * 0.5;
          prev = r;
        }
        return { buf, idx: 0, prev: 0 };
      }
      if (o.type === 'fm') return { car: 0, mod: 0 };
      if (o.type === 'metal') return new Float64Array(METAL_RATIOS.length);
      return 0;
    });
    this.detuneMul = Math.pow(2, detuneCents / 1200);
  }

  next(freq, noteT) {
    const f = clamp(freq * this.detuneMul, 18, SR * 0.45);
    let sum = 0;
    const count = this.oscs.length;

    for (let k = 0; k < count; k++) {
      const o = this.oscs[k];
      if (o.type === 'sine') {
        this.phases[k] = (this.phases[k] + f / SR) % 1;
        sum += Math.sin(2 * Math.PI * this.phases[k]);
      } else if (o.type === 'sub') {
        this.phases[k] = (this.phases[k] + (f * 0.5) / SR) % 1;
        sum += Math.sin(2 * Math.PI * this.phases[k]);
      } else if (o.type === 'tri') {
        this.phases[k] = (this.phases[k] + f / SR) % 1;
        const p = this.phases[k];
        sum += p < 0.5 ? 4 * p - 1 : 3 - 4 * p;
      } else if (o.type === 'saw') {
        this.phases[k] = (this.phases[k] + f / SR) % 1;
        sum += 2 * this.phases[k] - 1;
      } else if (o.type === 'sqr') {
        this.phases[k] = (this.phases[k] + f / SR) % 1;
        sum += this.phases[k] < 0.5 ? 1 : -1;
      } else if (o.type === 'pulse') {
        this.phases[k] = (this.phases[k] + f / SR) % 1;
        sum += this.phases[k] < o.pw ? 1 : -1;
      } else if (o.type === 'noise') {
        sum += rand();
      } else if (o.type === 'metal') {
        const ph = this.phases[k];
        let m = 0;
        const baseM = Math.max(800, f * 6);
        for (let r = 0; r < METAL_RATIOS.length; r++) {
          ph[r] = (ph[r] + (baseM * METAL_RATIOS[r]) / SR) % 1;
          m += ph[r] < 0.5 ? 1 : -1;
        }
        sum += m / METAL_RATIOS.length;
      } else if (o.type === 'supersaw') {
        const ph = this.phases[k];
        const nv = ph.length;
        let s = 0;
        for (let v = 0; v < nv; v++) {
          const spread = ((v / (nv - 1)) - 0.5) * 0.022;
          ph[v] = (ph[v] + (f * (1 + spread)) / SR) % 1;
          s += 2 * ph[v] - 1;
        }
        sum += s / Math.sqrt(nv);
      } else if (o.type === 'fm') {
        const st = this.phases[k];
        st.mod += (2 * Math.PI * f * o.ratio) / SR;
        const idx = o.index * Math.exp(-noteT * 7.5) + o.index * 0.14;
        st.car += (2 * Math.PI * f) / SR;
        sum += Math.sin(st.car + idx * Math.sin(st.mod));
      } else if (o.type === 'pluck') {
        const ks = this.phases[k];
        const out = ks.buf[ks.idx];
        const nextIdx = (ks.idx + 1) % ks.buf.length;
        const filtered = (out + ks.buf[nextIdx]) * 0.5 * o.damp;
        ks.buf[ks.idx] = filtered;
        ks.idx = nextIdx;
        sum += out * 1.4;
      }
    }
    return sum / Math.sqrt(count);
  }
}

// ── Universal Voice Renderers (Poly & Mono) ─────────────────────────────────

function adsrEnv(t, durSec, atk, dec, sus, rel) {
  if (t < atk) return t / Math.max(0.0005, atk);
  if (t < durSec) {
    const dt = t - atk;
    return sus + (1 - sus) * Math.exp(-dt / Math.max(0.004, dec * 0.35));
  }
  const rt = t - durSec;
  if (rt >= rel) return 0;
  const endLevel = sus + (1 - sus) * Math.exp(-Math.max(0, durSec - atk) / Math.max(0.004, dec * 0.35));
  return endLevel * (1 - rt / rel);
}

function applyCrush(x, bits) {
  if (bits <= 0) return x;
  const levels = Math.pow(2, bits);
  return Math.round(x * levels) / levels;
}

function renderPolyEvent(destL, destR, revL, revR, delL, delR, sidechain, start, durSamples, midis, vel, accent, patch, barSamples) {
  const nNotes = midis.length;
  const normGain = 1 / Math.sqrt(nNotes);
  const strumSamples = Math.floor((patch.strumMs / 1000) * SR);
  const burstStep = Math.floor((patch.burstMs / 1000) * SR);

  for (let b = 0; b < patch.burstN; b++) {
    const burstOffset = b * burstStep;
    const burstGain = b === patch.burstN - 1 ? 1.0 : 0.72;

    for (let v = 0; v < nNotes; v++) {
      const noteStart = start + burstOffset + v * strumSamples;
      const baseFreq = midiToFreq(midis[v]);
      const durSec = durSamples / SR;
      const totalSec = durSec + patch.rel + (patch.rumble > 0 ? 0.25 : 0);
      const totalSamples = Math.floor(totalSec * SR);

      const oscL = new OscBank(patch.oscs, baseFreq, -patch.detune * 0.5);
      const oscR = patch.detune > 0 ? new OscBank(patch.oscs, baseFreq, patch.detune * 0.5) : null;
      const filtL = new SVFilter();
      const filtR = new SVFilter();
      const filtL2 = new SVFilter();
      const filtR2 = new SVFilter();
      const formL = patch.filtMode === 'formant' ? new FormantFilter() : null;
      const formR = patch.filtMode === 'formant' ? new FormantFilter() : null;
      const rumbleLP = patch.rumble > 0 ? new SVFilter() : null;

      // Spread chord voices gently across stereo field
      const voiceSpread = nNotes > 1 ? ((v / (nNotes - 1)) - 0.5) * 0.45 : 0;
      const basePan = clamp(patch.pan + voiceSpread, -1, 1);

      for (let i = 0; i < totalSamples; i++) {
        const idx = noteStart + i;
        if (idx >= destL.length) break;
        const t = i / SR;
        const barFrac = clamp(idx / Math.max(1, barSamples), 0, 1);

        const env = adsrEnv(t, durSec, patch.atk, patch.dec, patch.sus, patch.rel);
        if (env <= 0.0001 && patch.rumble <= 0) continue;

        // LFO
        const lfo = patch.lfoRate > 0 ? Math.sin(2 * Math.PI * patch.lfoRate * (idx / SR)) * patch.lfoDepth : 0;

        // Pitch envelope + pitch LFO
        let freq = baseFreq;
        if (patch.penvSemi !== 0) {
          const semi = patch.penvSemi * Math.exp(-t / (patch.penvMs / 1000));
          freq *= Math.pow(2, semi / 12);
        }
        if (patch.lfoTarget === 'pitch') freq *= Math.pow(2, (lfo * 1.5) / 12);

        let sL = oscL.next(freq, t);
        let sR = oscR ? oscR.next(freq, t) : sL;

        // Filter cutoff + filter envelope + LFO
        let cutNorm = patch.cutStart + (patch.cutEnd - patch.cutStart) * barFrac;
        if (patch.fenvAmt !== 0 || accent) {
          const fAmt = patch.fenvAmt + (accent ? 0.28 : 0);
          cutNorm += fAmt * Math.exp(-t / (patch.fenvMs / 1000));
        }
        if (patch.lfoTarget === 'cut') cutNorm += lfo * 0.35;
        const cutHz = cutNormToHz(cutNorm);
        const q = clamp(patch.resStart + (patch.resEnd - patch.resStart) * barFrac + (accent ? 1.5 : 0), 0.5, 10.5);
        const drv = patch.drive * (accent ? 1.35 : 1.0);

        if (patch.filtMode === 'formant') {
          const shift = 0.65 + clamp(cutNorm, 0, 1) * 0.85;
          sL = formL.process(sL, patch.vowel, shift) * 1.35;
          sR = formR.process(sR, patch.vowel, shift) * 1.35;
        } else {
          sL = filtL.process(sL, cutHz, q, patch.filtMode);
          sR = filtR.process(sR, cutHz, q, patch.filtMode);
          if (q > 2.8) {
            sL = filtL2.process(softClip(sL * drv), cutHz * 1.2, q * 0.5, patch.filtMode);
            sR = filtR2.process(softClip(sR * drv), cutHz * 1.2, q * 0.5, patch.filtMode);
          }
        }

        if (drv > 1.01) {
          sL = softClip(sL * drv);
          sR = softClip(sR * drv);
        }
        if (patch.crush > 0) {
          sL = applyCrush(sL, patch.crush);
          sR = applyCrush(sR, patch.crush);
        }

        const ampMod = patch.lfoTarget === 'amp' ? 1 - Math.abs(lfo) * 0.65 : 1;
        let outL = sL * env * ampMod * patch.vol * vel * normGain * burstGain;
        let outR = sR * env * ampMod * patch.vol * vel * normGain * burstGain;

        // Optional warehouse sub-rumble tail
        if (patch.rumble > 0) {
          const rEnv = Math.min(1, t / 0.055) * Math.exp(-Math.max(0, t - 0.05) * 6.2);
          const rSig = rumbleLP.process(softClip((rand() * 0.55 + Math.sin(2 * Math.PI * (baseFreq * 0.5) * t)) * 2.4), 115, 1.3, 'lp');
          const rVal = rSig * rEnv * patch.rumble * 0.35 * vel * patch.vol;
          outL += rVal;
          outR += rVal;
        }

        // Stereo pan
        const pan = clamp(basePan + (patch.lfoTarget === 'pan' ? lfo * 0.8 : 0), -1, 1);
        const angle = (pan + 1) * 0.25 * Math.PI;
        const pL = outL * Math.cos(angle) * 1.414;
        const pR = outR * Math.sin(angle) * 1.414;

        destL[idx] += pL;
        destR[idx] += pR;
        if (patch.rev > 0) {
          revL[idx] += pL * patch.rev;
          revR[idx] += pR * patch.rev;
        }
        if (patch.del > 0) {
          delL[idx] += pL * patch.del;
          delR[idx] += pR * patch.del;
        }
        if (patch.trig && v === 0 && b === 0) {
          const sc = Math.exp(-t * 13) * vel;
          if (sc > sidechain[idx]) sidechain[idx] = sc;
        }
      }
    }
  }
}

function renderMonoTrack(destL, destR, revL, revR, delL, delR, events, barSamples, patch) {
  if (events.length === 0) return;
  const initFreq = midiToFreq(events[0].midis[0]);
  const oscL = new OscBank(patch.oscs, initFreq, -patch.detune * 0.5);
  const oscR = patch.detune > 0 ? new OscBank(patch.oscs, initFreq, patch.detune * 0.5) : null;
  const filtL = new SVFilter();
  const filtR = new SVFilter();
  const filtL2 = new SVFilter();
  const filtR2 = new SVFilter();
  const formL = patch.filtMode === 'formant' ? new FormantFilter() : null;
  const formR = patch.filtMode === 'formant' ? new FormantFilter() : null;

  let curFreq = initFreq;
  let targetFreq = initFreq;
  let glideCoeff = 0.02;
  let noteStart = -1;
  let noteEnd = -1;
  let accent = false;
  let curVel = 1.0;
  let evIdx = 0;
  let ampEnv = 0;

  const atkRate = clamp(1 / Math.max(8, patch.atk * SR), 0.001, 0.2);
  const relRate = clamp(1 / Math.max(40, patch.rel * SR), 0.0003, 0.05);
  const glideRateBase = clamp(1 / Math.max(20, (patch.glideMs / 1000) * SR), 0.00015, 0.05);
  const totalLen = Math.min(destL.length, barSamples + Math.floor(Math.min(0.5, patch.rel + 0.1) * SR));

  for (let i = 0; i < totalLen; i++) {
    while (evIdx < events.length && i >= events[evIdx].pos) {
      const ev = events[evIdx];
      targetFreq = midiToFreq(ev.midis[0]);
      if (!ev.slide) curFreq = targetFreq;
      glideCoeff = ev.slide ? glideRateBase : 0.04;
      noteStart = ev.pos;
      noteEnd = ev.end;
      accent = ev.accent;
      curVel = ev.vel;
      evIdx++;
    }

    const active = i >= noteStart && i < noteEnd;
    ampEnv += ((active ? 1.0 : 0.0) - ampEnv) * (active ? atkRate : relRate);
    if (ampEnv < 0.0004 && !active) continue;

    curFreq += (targetFreq - curFreq) * glideCoeff;
    const noteT = Math.max(0, (i - noteStart) / SR);
    const barFrac = clamp(i / Math.max(1, barSamples), 0, 1);
    const lfo = patch.lfoRate > 0 ? Math.sin(2 * Math.PI * patch.lfoRate * (i / SR)) * patch.lfoDepth : 0;

    let freq = curFreq;
    if (patch.penvSemi !== 0) freq *= Math.pow(2, (patch.penvSemi * Math.exp(-noteT / (patch.penvMs / 1000))) / 12);
    if (patch.lfoTarget === 'pitch') freq *= Math.pow(2, (lfo * 1.5) / 12);

    let sL = oscL.next(freq, noteT);
    let sR = oscR ? oscR.next(freq, noteT) : sL;

    let cutNorm = patch.cutStart + (patch.cutEnd - patch.cutStart) * barFrac;
    const fAmt = patch.fenvAmt + (accent ? 0.35 : 0);
    if (fAmt !== 0) cutNorm += fAmt * Math.exp(-noteT / (patch.fenvMs / 1000));
    if (patch.lfoTarget === 'cut') cutNorm += lfo * 0.3;
    const cutHz = cutNormToHz(cutNorm);
    const q = clamp(patch.resStart + (patch.resEnd - patch.resStart) * barFrac + (accent ? 2.0 : 0), 0.5, 10.5);
    const drv = patch.drive * (accent ? 1.35 : 1.0);

    if (patch.filtMode === 'formant') {
      const shift = 0.65 + clamp(cutNorm, 0, 1) * 0.85;
      sL = formL.process(sL, patch.vowel, shift) * 1.35;
      sR = formR.process(sR, patch.vowel, shift) * 1.35;
    } else {
      sL = filtL.process(sL, cutHz, q, patch.filtMode);
      sR = filtR.process(sR, cutHz, q, patch.filtMode);
      if (q > 2.5) {
        sL = filtL2.process(softClip(sL * drv), cutHz * 1.2, q * 0.55, patch.filtMode);
        sR = filtR2.process(softClip(sR * drv), cutHz * 1.2, q * 0.55, patch.filtMode);
      }
    }

    if (drv > 1.01) {
      sL = softClip(sL * drv);
      sR = softClip(sR * drv);
    }
    if (patch.crush > 0) {
      sL = applyCrush(sL, patch.crush);
      sR = applyCrush(sR, patch.crush);
    }

    const ampMod = patch.lfoTarget === 'amp' ? 1 - Math.abs(lfo) * 0.65 : 1;
    const outL = sL * ampEnv * ampMod * patch.vol * curVel;
    const outR = sR * ampEnv * ampMod * patch.vol * curVel;

    const pan = clamp(patch.pan + (patch.lfoTarget === 'pan' ? lfo * 0.8 : 0), -1, 1);
    const angle = (pan + 1) * 0.25 * Math.PI;
    const pL = outL * Math.cos(angle) * 1.414;
    const pR = outR * Math.sin(angle) * 1.414;

    destL[i] += pL;
    destR[i] += pR;
    if (patch.rev > 0) {
      revL[i] += pL * patch.rev;
      revR[i] += pR * patch.rev;
    }
    if (patch.del > 0) {
      delL[i] += pL * patch.del;
      delR[i] += pR * patch.del;
    }
  }
}

// ── Master Stereo FX (Ping-Pong Delay + Schroeder Reverb) ───────────────────

class StereoFX {
  constructor(bpm) {
    this.setBpm(bpm);
    this.delBufL = new Float32Array(SR * 2);
    this.delBufR = new Float32Array(SR * 2);
    this.delIdx = 0;

    const combLensL = [1557, 1617, 1491, 1422];
    const combLensR = [1580, 1640, 1514, 1445];
    this.combsL = combLensL.map((n) => ({ buf: new Float32Array(n), i: 0, lp: 0 }));
    this.combsR = combLensR.map((n) => ({ buf: new Float32Array(n), i: 0, lp: 0 }));
    this.apL = [225, 556].map((n) => ({ buf: new Float32Array(n), i: 0 }));
    this.apR = [248, 579].map((n) => ({ buf: new Float32Array(n), i: 0 }));
  }

  setBpm(bpm) {
    this.delaySamples = Math.min(SR * 2 - 1, Math.floor((60 / bpm) * 0.75 * SR));
  }

  process(dryL, dryR, revSendL, revSendR, delSendL, delSendR) {
    const len = dryL.length;
    const dLen = this.delBufL.length;
    for (let i = 0; i < len; i++) {
      const readIdx = (this.delIdx - this.delaySamples + dLen) % dLen;
      const dL = this.delBufL[readIdx];
      const dR = this.delBufR[readIdx];
      this.delBufL[this.delIdx] = delSendL[i] + dR * 0.44;
      this.delBufR[this.delIdx] = delSendR[i] + dL * 0.44;
      this.delIdx = (this.delIdx + 1) % dLen;

      const rInL = revSendL[i] + dL * 0.25;
      const rInR = revSendR[i] + dR * 0.25;
      let rL = 0;
      let rR = 0;
      for (let c = 0; c < 4; c++) {
        const cl = this.combsL[c];
        const outL = cl.buf[cl.i];
        cl.lp = outL * 0.72 + cl.lp * 0.28;
        cl.buf[cl.i] = rInL + cl.lp * 0.82;
        cl.i = (cl.i + 1) % cl.buf.length;
        rL += outL;

        const cr = this.combsR[c];
        const outR = cr.buf[cr.i];
        cr.lp = outR * 0.72 + cr.lp * 0.28;
        cr.buf[cr.i] = rInR + cr.lp * 0.82;
        cr.i = (cr.i + 1) % cr.buf.length;
        rR += outR;
      }
      rL *= 0.25;
      rR *= 0.25;
      for (let a = 0; a < 2; a++) {
        const al = this.apL[a];
        const bL = al.buf[al.i];
        al.buf[al.i] = rL + bL * 0.5;
        rL = bL - rL * 0.5;
        al.i = (al.i + 1) % al.buf.length;

        const ar = this.apR[a];
        const bR = ar.buf[ar.i];
        ar.buf[ar.i] = rR + bR * 0.5;
        rR = bR - rR * 0.5;
        ar.i = (ar.i + 1) % ar.buf.length;
      }

      const l = softClip((dryL[i] + dL * 0.45 + rL * 0.55) * 0.92);
      const r = softClip((dryR[i] + dR * 0.45 + rR * 0.55) * 0.92);
      dryL[i] = Number.isFinite(l) ? l : 0;
      dryR[i] = Number.isFinite(r) ? r : 0;
    }
  }
}

// ── Default Built-in @def Aliases (Backwards-Compatible with v1) ────────────

const BUILTIN_DEFS = {
  K: 'osc:sine pitch:F1 penv:+24/38 env:0.002/0.26/0/0.05 filt:lp cut:0.95 drive:1.5 vol:0.65 rev:0 trig',
  S: 'osc:sine+noise pitch:F#3 penv:+10/28 env:0.001/0.16/0/0.05 filt:bp cut:0.62 res:0.8 drive:1.2 vol:0.55 rev:0.18',
  H: 'osc:noise+metal pitch:C5 env:0.001/0.055/0/0.02 filt:hp cut:0.82 res:0.9 vol:0.32 pan:0.18 rev:0.08',
  B: 'osc:saw+sub detune:6 env:0.006/0.22/0.72/0.06 filt:lp cut:0.55 res:1.6 fenv:0.25/90 drive:1.3 vol:0.45 rev:0 duck:0.45',
  C: 'poly osc:supersaw detune:12 env:0.035/0.35/0.75/0.28 filt:lp cut:0.55 res:0.9 vol:0.28 rev:0.55 duck:0.42',
  L: 'poly osc:fm:2:2.2 env:0.006/0.32/0.2/0.18 filt:lp cut:0.72 res:1.0 vol:0.32 del:0.5 rev:0.15',
  A: 'mono glide:40 osc:saw+sqr env:0.004/0.2/0.8/0.06 filt:lp cut:0.45 res:6.0 fenv:0.45/110 drive:2.5 lfo:0.4/0.4/pan vol:0.38 del:0.55 rev:0.25 duck:0.4',
};

// ── TokMu v2 Engine ─────────────────────────────────────────────────────────

function splitTrackLine(str) {
  const m = str.match(/\[([^\]]+)\]/);
  if (!m) return { body: str.trim(), modStr: '' };
  return { body: str.slice(0, m.index).trim(), modStr: m[1].trim() };
}

function isCompactDrumGrid(body) {
  const noPipe = body.replace(/[\s|]+/g, '');
  return noPipe.length >= 4 && /^[xogOc.-]+$/.test(noPipe) && !body.includes(' ');
}

class TokMuEngine {
  constructor() {
    this.bpm = 120;
    this.swing = 0.08;
    this.patches = new Map();
    for (const [name, recipe] of Object.entries(BUILTIN_DEFS)) {
      this.patches.set(name, applyPatchTokens(defaultPatch(), recipe));
    }
    this.fx = new StereoFX(this.bpm);
    this.tailLen = Math.floor(0.8 * SR);
    this.tailL = new Float32Array(this.tailLen);
    this.tailR = new Float32Array(this.tailLen);
    this.tailRevL = new Float32Array(this.tailLen);
    this.tailRevR = new Float32Array(this.tailLen);
    this.tailDelL = new Float32Array(this.tailLen);
    this.tailDelR = new Float32Array(this.tailLen);
  }

  definePatch(name, recipe) {
    const existing = this.patches.get(name);
    const p = existing ? { ...existing, oscs: existing.oscs.map((o) => ({ ...o })) } : defaultPatch();
    applyPatchTokens(p, recipe);
    this.patches.set(name, p);
  }

  renderBar(barLines) {
    const tracks = [];
    for (const raw of barLines) {
      const line = raw.replace(/#.*$/, '').trim();
      if (!line) continue;
      if (line.startsWith('@def ')) {
        const rest = line.slice(5).trim();
        const sp = rest.search(/\s+/);
        if (sp > 0) this.definePatch(rest.slice(0, sp), rest.slice(sp + 1));
        continue;
      }
      if (line.startsWith('@')) {
        const b = parseFloat(line.slice(1));
        if (Number.isFinite(b) && b > 30 && b < 300) {
          this.bpm = b;
          this.fx.setBpm(this.bpm);
        }
        continue;
      }
      if (line.startsWith('swing ')) {
        this.swing = clamp(parseFloat(line.slice(6)) || 0, 0, 0.45);
        continue;
      }
      const m = line.match(/^([A-Za-z][A-Za-z0-9_-]*):(.*)$/);
      if (m) {
        const { body, modStr } = splitTrackLine(m[2]);
        tracks.push({ name: m[1], body, modStr });
      }
    }
    if (tracks.length === 0) return null;

    const beatSec = 60 / this.bpm;
    const barSamples = Math.floor(beatSec * 4 * SR);
    const totalLen = barSamples + this.tailLen;

    const mixL = new Float32Array(totalLen);
    const mixR = new Float32Array(totalLen);
    const sidechain = new Float32Array(totalLen);
    const revL = new Float32Array(totalLen);
    const revR = new Float32Array(totalLen);
    const delL = new Float32Array(totalLen);
    const delR = new Float32Array(totalLen);

    for (let i = 0; i < this.tailLen; i++) {
      mixL[i] += this.tailL[i];
      mixR[i] += this.tailR[i];
      revL[i] += this.tailRevL[i];
      revR[i] += this.tailRevR[i];
      delL[i] += this.tailDelL[i];
      delR[i] += this.tailDelR[i];
    }

    const stepPos = (step, nSteps) => {
      const base = (step / nSteps) * barSamples;
      const swingOffset = step % 2 === 1 ? (this.swing * barSamples) / nSteps : 0;
      return Math.floor(base + swingOffset);
    };

    // Pass 1: Render trigger tracks first so sidechain envelope is populated
    const resolved = tracks.map((tr) => {
      const base = this.patches.get(tr.name) || defaultPatch();
      const patch = { ...base, oscs: base.oscs.map((o) => ({ ...o })) };
      if (tr.modStr) applyPatchTokens(patch, tr.modStr);
      // Convenience: if K gets high drive, auto-enable rumble if not set
      if (tr.name === 'K' && patch.drive > 1.8 && patch.rumble === 0) patch.rumble = 0.65;
      return { ...tr, patch };
    });

    resolved.sort((a, b) => (b.patch.trig ? 1 : 0) - (a.patch.trig ? 1 : 0));

    for (const tr of resolved) {
      const { body, patch } = tr;
      const trackL = patch.duck > 0 ? new Float32Array(totalLen) : mixL;
      const trackR = patch.duck > 0 ? new Float32Array(totalLen) : mixR;

      const tokens = isCompactDrumGrid(body)
        ? body.replace(/[\s|]+/g, '').split('')
        : body.replace(/\|/g, ' ').trim().split(/\s+/).filter(Boolean);
      const n = tokens.length || 16;

      const events = [];
      let prevSlide = false;
      for (let s = 0; s < n; s++) {
        const rawTok = tokens[s];
        if (rawTok === '.' || rawTok === '-') continue;

        let span = 1;
        while (s + span < n && tokens[s + span] === '-') span++;

        const accent = rawTok.includes('!');
        const slideNext = rawTok.includes('~');
        const clean = rawTok.replace(/[!~]/g, '');

        let midis = null;
        let vel = 1.0;
        let customPatch = patch;

        if (clean === 'x' || clean === 'o' || clean === 'g' || clean === 'O' || clean === 'c') {
          midis = [patch.pitch];
          vel = clean === 'x' || clean === 'O' || clean === 'c' ? 1.0 : clean === 'g' ? 0.42 : 0.78;
          if (clean === 'O') customPatch = { ...patch, dec: Math.max(patch.dec, 0.3), rel: Math.max(patch.rel, 0.12) };
          if (clean === 'c') customPatch = { ...patch, burstN: 3, burstMs: 11, oscs: [{ type: 'noise' }], filtMode: 'bp', cutStart: 0.58, cutEnd: 0.58 };
        } else {
          const note = parseNote(clean);
          if (note !== null) midis = [note];
          else midis = parseChord(clean);
        }

        if (!midis) continue;
        const pos = stepPos(s, n);
        const endPos = stepPos(s + span, n);
        const dur = Math.max(Math.floor(0.04 * SR), endPos - pos);

        events.push({
          pos,
          end: endPos + (slideNext ? Math.floor(0.035 * SR) : -Math.floor(0.012 * SR)),
          dur,
          midis,
          vel: accent ? Math.min(1.25, vel * 1.15) : vel,
          accent,
          slide: prevSlide,
          patch: customPatch,
        });
        prevSlide = slideNext;
      }

      if (patch.mode === 'mono') {
        renderMonoTrack(trackL, trackR, revL, revR, delL, delR, events, barSamples, patch);
      } else {
        for (const ev of events) {
          renderPolyEvent(
            trackL,
            trackR,
            revL,
            revR,
            delL,
            delR,
            sidechain,
            ev.pos,
            ev.dur,
            ev.midis,
            ev.vel,
            ev.accent,
            ev.patch,
            barSamples
          );
        }
      }

      if (patch.duck > 0) {
        for (let i = 0; i < totalLen; i++) {
          const g = 1 - sidechain[i] * patch.duck;
          mixL[i] += trackL[i] * g;
          mixR[i] += trackR[i] * g;
        }
      }
    }

    const outL = new Float32Array(barSamples);
    const outR = new Float32Array(barSamples);
    for (let i = 0; i < totalLen; i++) {
      if (i < barSamples) {
        outL[i] = mixL[i];
        outR[i] = mixR[i];
      } else {
        const ti = i - barSamples;
        this.tailL[ti] = mixL[i];
        this.tailR[ti] = mixR[i];
        this.tailRevL[ti] = revL[i];
        this.tailRevR[ti] = revR[i];
        this.tailDelL[ti] = delL[i];
        this.tailDelR[ti] = delR[i];
      }
    }

    this.fx.process(
      outL,
      outR,
      revL.subarray(0, barSamples),
      revR.subarray(0, barSamples),
      delL.subarray(0, barSamples),
      delR.subarray(0, barSamples)
    );
    return { outL, outR };
  }

  renderTail(seconds = 1.8) {
    const n = Math.floor(seconds * SR);
    const outL = new Float32Array(n);
    const outR = new Float32Array(n);
    const rL = new Float32Array(n);
    const rR = new Float32Array(n);
    const dL = new Float32Array(n);
    const dR = new Float32Array(n);
    const copy = Math.min(n, this.tailLen);
    for (let i = 0; i < copy; i++) {
      outL[i] = this.tailL[i];
      outR[i] = this.tailR[i];
      rL[i] = this.tailRevL[i];
      rR[i] = this.tailRevR[i];
      dL[i] = this.tailDelL[i];
      dR[i] = this.tailDelR[i];
    }
    this.fx.process(outL, outR, rL, rR, dL, dR);
    return { outL, outR };
  }
}

function toPCM16(outL, outR) {
  const buf = Buffer.allocUnsafe(outL.length * 4);
  for (let i = 0; i < outL.length; i++) {
    const l = clamp(outL[i], -1, 1);
    const r = clamp(outR[i], -1, 1);
    buf.writeInt16LE(Math.round(l * 32767), i * 4);
    buf.writeInt16LE(Math.round(r * 32767), i * 4 + 2);
  }
  return buf;
}

function writeWav(path, chunks) {
  const pcm = Buffer.concat(chunks);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(SR, 24);
  header.writeUInt32LE(SR * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  fs.writeFileSync(path, Buffer.concat([header, pcm]));
}

// ── CLI ─────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const streamMode = args.includes('--stream');

if (streamMode) {
  const engine = new TokMuEngine();
  const rl = readline.createInterface({ input: process.stdin });
  let curBar = [];

  const flushBar = () => {
    if (curBar.length === 0) return;
    const res = engine.renderBar(curBar);
    curBar = [];
    if (res) process.stdout.write(toPCM16(res.outL, res.outR));
  };

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed === '---') flushBar();
    else curBar.push(line);
  });
  rl.on('close', () => {
    flushBar();
    const tail = engine.renderTail(1.8);
    process.stdout.write(toPCM16(tail.outL, tail.outR));
  });
} else {
  const inFile = args.find((a) => !a.startsWith('-'));
  if (!inFile) {
    console.error('Usage: node tokmu.mjs <file.tmu> [-o out.wav] | --stream');
    process.exit(1);
  }
  const oIdx = args.indexOf('-o');
  const outFile = oIdx >= 0 ? args[oIdx + 1] : inFile.replace(/\.tmu$/, '') + '.wav';

  const text = fs.readFileSync(inFile, 'utf8');
  const engine = new TokMuEngine();
  const blocks = text.split(/\n\s*(?:---\s*)?\n/);
  const chunks = [];
  const t0 = performance.now();

  for (const block of blocks) {
    const res = engine.renderBar(block.split('\n'));
    if (res) chunks.push(toPCM16(res.outL, res.outR));
  }
  const tail = engine.renderTail(2.0);
  chunks.push(toPCM16(tail.outL, tail.outR));
  writeWav(outFile, chunks);

  const ms = (performance.now() - t0).toFixed(0);
  const secs = (Buffer.concat(chunks).length / (SR * 4)).toFixed(1);
  console.log(`Rendered ${outFile} (${secs}s stereo @ ${SR}Hz) in ${ms}ms`);
}
