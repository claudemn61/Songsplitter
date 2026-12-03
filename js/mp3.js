// MP3-Analyse und verlustfreies Schneiden an Frame-Grenzen (ohne Neukodierung).

const BITRATES = {
  // [version][layer] -> kbps-Tabelle; version: 1 = MPEG1, 2 = MPEG2/2.5
  1: {
    1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
    2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
    3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  },
  2: {
    1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
    2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
    3: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  },
};

const SAMPLE_RATES = {
  3: [44100, 48000, 32000], // MPEG1
  2: [22050, 24000, 16000], // MPEG2
  0: [11025, 12000, 8000], // MPEG2.5
};

/** Liest einen Frame-Header an Position i oder gibt null zurück. */
export function parseHeader(b, i) {
  if (i + 4 > b.length) return null;
  if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return null;
  const verBits = (b[i + 1] >> 3) & 3;
  const layerBits = (b[i + 1] >> 1) & 3;
  if (verBits === 1 || layerBits === 0) return null;
  const layer = 4 - layerBits; // 1, 2, 3
  const brIdx = b[i + 2] >> 4;
  const srIdx = (b[i + 2] >> 2) & 3;
  if (brIdx === 0 || brIdx === 15 || srIdx === 3) return null; // free format nicht unterstützt
  const padding = (b[i + 2] >> 1) & 1;
  const channelMode = b[i + 3] >> 6;
  const protection = (b[i + 1] & 1) === 0;
  const version = verBits === 3 ? 1 : 2;
  const bitrate = BITRATES[version][layer][brIdx] * 1000;
  const sampleRate = SAMPLE_RATES[verBits][srIdx];
  let samples;
  let size;
  if (layer === 1) {
    samples = 384;
    size = (Math.floor((12 * bitrate) / sampleRate) + padding) * 4;
  } else {
    samples = layer === 3 && version === 2 ? 576 : 1152;
    size = Math.floor(((samples / 8) * bitrate) / sampleRate) + padding;
  }
  return { verBits, version, layer, bitrate, sampleRate, samples, size, channelMode, protection };
}

function id3v2Size(b, i) {
  if (i + 10 > b.length) return 0;
  if (b[i] !== 0x49 || b[i + 1] !== 0x44 || b[i + 2] !== 0x33) return 0; // "ID3"
  const size = ((b[i + 6] & 0x7f) << 21) | ((b[i + 7] & 0x7f) << 14) | ((b[i + 8] & 0x7f) << 7) | (b[i + 9] & 0x7f);
  const footer = b[i + 5] & 0x10 ? 10 : 0;
  return 10 + size + footer;
}

function sideInfoSize(h) {
  if (h.layer !== 3) return 0;
  const mono = h.channelMode === 3;
  if (h.version === 1) return mono ? 17 : 32;
  return mono ? 9 : 17;
}

function ascii(b, i, n) {
  let s = '';
  for (let k = 0; k < n && i + k < b.length; k++) s += String.fromCharCode(b[i + k]);
  return s;
}

/** Sucht in einem Frame nach einem Xing-/Info-/VBRI-Header. */
function infoTagIn(b, offset, h) {
  const xingPos = offset + 4 + (h.protection ? 2 : 0) + sideInfoSize(h);
  const tag = ascii(b, xingPos, 4);
  if (tag === 'Xing' || tag === 'Info') return { tag, pos: xingPos - offset };
  if (ascii(b, offset + 36, 4) === 'VBRI') return { tag: 'VBRI', pos: 36 };
  return null;
}

/**
 * Analysiert eine MP3-Datei.
 * @param {Uint8Array} b
 */
export function analyzeMp3(b) {
  let start = 0;
  // Ein oder mehrere ID3v2-Tags am Anfang überspringen
  for (let s; (s = id3v2Size(b, start)); ) start += s;

  let end = b.length;
  if (end - 128 >= start && ascii(b, end - 128, 3) === 'TAG') end -= 128; // ID3v1
  if (end - 32 >= start && ascii(b, end - 32, 8) === 'APETAGEX') {
    const v = new DataView(b.buffer, b.byteOffset + end - 32, 32);
    const size = v.getUint32(12, true);
    const hasHeader = (v.getUint32(20, true) & 0x80000000) !== 0;
    end = Math.max(start, end - size - (hasHeader ? 32 : 0));
  }

  // Ersten gültigen Frame finden: zwei aufeinanderfolgende passende Header verlangen
  let first = null;
  let pos = start;
  for (; pos < end - 4; pos++) {
    const h = parseHeader(b, pos);
    if (!h) continue;
    const n = parseHeader(b, pos + h.size);
    if (n && n.verBits === h.verBits && n.layer === h.layer && n.sampleRate === h.sampleRate) {
      first = h;
      break;
    }
    if (pos + h.size >= end) {
      first = h;
      break;
    }
  }
  if (!first) throw new Error('Keine MP3-Frames gefunden. Ist das wirklich eine MP3-Datei?');

  let offsets = new Uint32Array(1 << 14);
  let count = 0;
  let infoFrame = null;
  let skipped = 0;

  while (pos < end - 4) {
    const h = parseHeader(b, pos);
    if (h && h.verBits === first.verBits && h.layer === first.layer && h.sampleRate === first.sampleRate && pos + h.size <= end) {
      if (count === 0 && infoFrame === null) {
        const tag = infoTagIn(b, pos, h);
        if (tag) {
          infoFrame = { offset: pos, size: h.size, header: h, ...tag };
          pos += h.size;
          continue;
        }
      }
      if (count === offsets.length) {
        const bigger = new Uint32Array(offsets.length * 2);
        bigger.set(offsets);
        offsets = bigger;
      }
      offsets[count++] = pos;
      pos += h.size;
    } else {
      pos++; // Störung – weitersuchen
      skipped++;
    }
  }
  // Offset nach dem letzten Frame als Endmarke
  const frameOffsets = new Uint32Array(count + 1);
  frameOffsets.set(offsets.subarray(0, count));
  frameOffsets[count] = count ? frameOffsets[count - 1] + parseHeader(b, frameOffsets[count - 1]).size : start;

  const frameDuration = first.samples / first.sampleRate;
  return {
    bytes: b,
    tagEnd: start,
    frameOffsets,
    frameCount: count,
    frameDuration,
    duration: count * frameDuration,
    sampleRate: first.sampleRate,
    channels: first.channelMode === 3 ? 1 : 2,
    layer: first.layer,
    infoFrame,
    skippedBytes: skipped,
  };
}

/** Zeit (Sekunden) -> Frame-Index */
export function timeToFrame(mp3, t) {
  return Math.max(0, Math.min(mp3.frameCount, Math.round(t / mp3.frameDuration)));
}

/** Rohdaten der Frames [a, b) als Uint8Array (ohne Kopie). */
export function frameBytes(mp3, a, b) {
  return mp3.bytes.subarray(mp3.frameOffsets[a], mp3.frameOffsets[b]);
}

/**
 * Erzeugt einen neuen Xing/Info-Frame für ein Teilstück, damit Player die Dauer
 * bei VBR korrekt anzeigen. Nur wenn die Quelle selbst einen hatte.
 */
export function makeInfoFrame(mp3, frames, audioBytes) {
  const inf = mp3.infoFrame;
  if (!inf || inf.tag === 'VBRI') return null;
  const f = new Uint8Array(inf.size);
  f.set(mp3.bytes.subarray(inf.offset, inf.offset + 4)); // Header übernehmen
  if (inf.pos + 16 > f.length) return null;
  const tag = inf.tag;
  for (let k = 0; k < 4; k++) f[inf.pos + k] = tag.charCodeAt(k);
  const v = new DataView(f.buffer);
  v.setUint32(inf.pos + 4, 0x3); // Flags: Frames + Bytes
  v.setUint32(inf.pos + 8, frames);
  v.setUint32(inf.pos + 12, audioBytes + f.length);
  return f;
}
