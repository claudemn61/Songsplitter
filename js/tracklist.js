// Schnittpunkte aus Text (Zeitmarken-Liste) oder Cue-Datei lesen.

/** "1:02:03.5", "62:03", "3:45" -> Sekunden; null wenn ungültig */
export function parseTime(s) {
  const m = String(s).trim().match(/^(?:(\d+):)?(\d{1,3}):(\d{1,2}(?:[.,]\d+)?)$/);
  if (!m) return null;
  const h = m[1] ? Number(m[1]) : 0;
  return h * 3600 + Number(m[2]) * 60 + Number(m[3].replace(',', '.'));
}

export function formatTime(t, withFraction = false) {
  if (!isFinite(t)) t = 0;
  const neg = t < 0;
  t = Math.abs(t);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  const ss = withFraction ? s.toFixed(1).padStart(4, '0') : String(Math.floor(s)).padStart(2, '0');
  return (neg ? '-' : '') + (h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`);
}

const TIME_RE = /(?:^|[\s\[(])((?:\d+:)?\d{1,3}:\d{2}(?:[.,]\d+)?)(?=$|[\s\])\-–—|:.,])/;

/**
 * Liest eine Trackliste wie
 *   0:00 Intro
 *   03:45 - Künstler – Titel
 *   1. Titel (12:30)
 * @param {string} text
 * @param {boolean} splitArtist  "Künstler - Titel" auftrennen
 */
export function parseTracklist(text, splitArtist) {
  const tracks = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(TIME_RE);
    if (!m) continue;
    const start = parseTime(m[1]);
    if (start == null) continue;
    let after = m.index + m[0].length;
    if (/^[\[(]/.test(m[0]) && /[\])]/.test(line[after] || '')) after++; // "(12:30)" ganz entfernen
    let rest = (line.slice(0, m.index) + ' ' + line.slice(after)).trim();
    rest = rest
      .replace(/^[\s\-–—|:.)\]]+/, '')
      .replace(/[\s\-–—|:([]+$/, '')
      .replace(/^\d{1,3}[.)]\s+/, '')
      .replace(/\(\s*\)|\[\s*\]/g, '')
      .trim();
    let artist = '';
    let title = rest;
    if (splitArtist) {
      const p = rest.split(/\s+[-–—]\s+/);
      if (p.length >= 2) {
        artist = p.shift().trim();
        title = p.join(' - ').trim();
      }
    }
    tracks.push({ start, title, artist });
  }
  tracks.sort((a, b) => a.start - b.start);
  return tracks;
}

function unquote(s) {
  s = s.trim();
  return s.startsWith('"') && s.endsWith('"') && s.length >= 2 ? s.slice(1, -1) : s;
}

/** Liest eine Cue-Datei. Gibt Album-Infos und Tracks zurück. */
export function parseCue(text) {
  const album = { title: '', performer: '', genre: '', year: '', comment: '' };
  const tracks = [];
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const m = line.match(/^(\S+)\s*(.*)$/);
    if (!m) continue;
    const cmd = m[1].toUpperCase();
    const arg = m[2];
    if (cmd === 'TRACK') {
      cur = { title: '', artist: '', start: null };
      tracks.push(cur);
    } else if (cmd === 'TITLE') {
      (cur ? cur : album).title = unquote(arg);
    } else if (cmd === 'PERFORMER') {
      if (cur) cur.artist = unquote(arg);
      else album.performer = unquote(arg);
    } else if (cmd === 'INDEX' && cur) {
      const im = arg.match(/^(\d+)\s+(\d+):(\d+):(\d+)/);
      if (im && Number(im[1]) === 1) cur.start = Number(im[2]) * 60 + Number(im[3]) + Number(im[4]) / 75;
    } else if (cmd === 'REM' && !cur) {
      const rm = arg.match(/^(\S+)\s+(.*)$/);
      if (!rm) continue;
      const key = rm[1].toUpperCase();
      if (key === 'GENRE') album.genre = unquote(rm[2]);
      if (key === 'DATE') album.year = unquote(rm[2]).slice(0, 4);
      if (key === 'COMMENT') album.comment = unquote(rm[2]);
    }
  }
  return { album, tracks: tracks.filter((t) => t.start != null) };
}

/** Text-Datei lesen: UTF-8, bei Fehlern Windows-1252 (typisch für ältere Cue-Dateien). */
export async function readTextFile(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, '');
  } catch {
    return new TextDecoder('windows-1252').decode(buf);
  }
}
