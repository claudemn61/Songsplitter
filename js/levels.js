// Pegelverlauf berechnen (für Wellenform und Stille-Erkennung).
// Dekodiert die MP3 in Häppchen, damit auch lange Dateien auf dem iPhone in den Speicher passen.

import { frameBytes } from './mp3.js';

export const WINDOW = 0.05; // Sekunden pro Pegelwert

/**
 * @returns {Promise<Float32Array>} Pegel in dBFS je WINDOW
 */
export async function computeLevels(mp3, onProgress) {
  const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new Ctx(1, 1, mp3.sampleRate);
  const n = Math.ceil(mp3.duration / WINDOW);
  const levels = new Float32Array(n).fill(-100);
  const chunkFrames = Math.max(1, Math.round(20 / mp3.frameDuration)); // ~20 s je Häppchen
  const overlap = 12; // Frames Vorlauf, damit der Decoder eingeschwungen ist

  for (let a = 0; a < mp3.frameCount; a += chunkFrames) {
    const b = Math.min(mp3.frameCount, a + chunkFrames);
    const from = Math.max(0, a - overlap);
    const bytes = frameBytes(mp3, from, b).slice(); // decodeAudioData übernimmt den Puffer
    let buf;
    try {
      buf = await new Promise((res, rej) => {
        const p = ctx.decodeAudioData(bytes.buffer, res, rej);
        if (p && p.catch) p.catch(rej);
      });
    } catch {
      continue; // Häppchen nicht dekodierbar – als Stille behandeln
    }
    const chans = [];
    for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
    const sr = buf.sampleRate;
    const t0 = from * mp3.frameDuration;
    const tStart = a * mp3.frameDuration;
    const tEnd = b * mp3.frameDuration;
    const w0 = Math.floor(tStart / WINDOW);
    const w1 = Math.min(n, Math.ceil(tEnd / WINDOW));
    for (let w = w0; w < w1; w++) {
      const s0 = Math.max(0, Math.floor((w * WINDOW - t0) * sr));
      const s1 = Math.min(buf.length, Math.floor(((w + 1) * WINDOW - t0) * sr));
      if (s1 <= s0) continue;
      let sum = 0;
      for (const ch of chans) for (let s = s0; s < s1; s++) sum += ch[s] * ch[s];
      const rms = Math.sqrt(sum / ((s1 - s0) * chans.length));
      levels[w] = rms > 1e-5 ? 20 * Math.log10(rms) : -100;
    }
    onProgress && onProgress(b / mp3.frameCount);
    await new Promise((r) => setTimeout(r, 0)); // UI atmen lassen
  }
  return levels;
}

/**
 * Findet Stille-Bereiche und liefert Schnittpunkte (jeweils in der Mitte der Pause).
 * @param {Float32Array} levels
 * @param {{threshold:number, minSilence:number, minTrack:number}} o
 */
export function findSilenceCuts(levels, duration, o) {
  const minWin = Math.max(1, Math.round(o.minSilence / WINDOW));
  const regions = [];
  let runStart = -1;
  for (let i = 0; i <= levels.length; i++) {
    const quiet = i < levels.length && levels[i] < o.threshold;
    if (quiet && runStart < 0) runStart = i;
    if (!quiet && runStart >= 0) {
      if (i - runStart >= minWin) regions.push([runStart * WINDOW, i * WINDOW]);
      runStart = -1;
    }
  }
  const cuts = [];
  let last = 0;
  for (const [s, e] of regions) {
    if (s <= 0.5 || e >= duration - 0.5) continue; // Stille am Anfang/Ende ist kein Schnitt
    const cut = (s + e) / 2;
    if (cut - last < o.minTrack || duration - cut < o.minTrack) continue;
    cuts.push(cut);
    last = cut;
  }
  return cuts;
}
