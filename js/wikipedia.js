// Tracklisten mit Längen aus Wikipedia (Ausweichquelle, wenn MusicBrainz keine Längen kennt).
// Nutzt die öffentliche MediaWiki-API mit origin=* (CORS). Übertragen werden nur die Suchbegriffe.

import { parseTime } from './tracklist.js';

async function api(lang, params) {
  const url = `https://${lang}.wikipedia.org/w/api.php?` + new URLSearchParams({ format: 'json', origin: '*', ...params });
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Wikipedia antwortet mit Fehler ${res.status}.`);
  return res.json();
}

/** Wiki-Markup aus einem Titel entfernen. */
export function cleanWiki(s) {
  return s
    .replace(/<ref[^>]*\/>/gi, '')
    .replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1')
    .replace(/\{\{[^{}]*\}\}/g, '')
    .replace(/'{2,}/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/^["„“«»\s]+|["“”«»\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Inhalt aller {{Track listing}}-Vorlagen (verschachtelte Klammern beachten). */
function trackListingBlocks(text) {
  const blocks = [];
  const re = /\{\{\s*(?:Track ?listing|Tracklist|Titelliste)\b/gi;
  let m;
  while ((m = re.exec(text))) {
    let depth = 0;
    let i = m.index;
    for (; i < text.length - 1; i++) {
      if (text[i] === '{' && text[i + 1] === '{') { depth++; i++; }
      else if (text[i] === '}' && text[i + 1] === '}') { depth--; i++; if (depth === 0) break; }
    }
    blocks.push(text.slice(m.index + 2, i - 1));
    re.lastIndex = i;
  }
  return blocks;
}

/** Parameter einer Vorlage auf oberster Ebene trennen. */
function templateParams(body) {
  const out = {};
  let depth = 0;
  let cur = '';
  const parts = [];
  for (let i = 0; i < body.length; i++) {
    const two = body.slice(i, i + 2);
    if (two === '{{' || two === '[[') { depth++; cur += two; i++; continue; }
    if (two === '}}' || two === ']]') { depth--; cur += two; i++; continue; }
    if (body[i] === '|' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += body[i];
  }
  parts.push(cur);
  for (const p of parts.slice(1)) {
    const k = p.indexOf('=');
    if (k > 0) out[p.slice(0, k).trim().toLowerCase()] = p.slice(k + 1).trim();
  }
  return out;
}

/** Tracks aus Wikitext lesen: zuerst Vorlagen, sonst nummerierte Listen «# Titel – 3:45». */
export function parseWikiTracks(text) {
  const tracks = [];
  for (const block of trackListingBlocks(text)) {
    const p = templateParams(block);
    // Nummern können je Seite neu oder fortlaufend beginnen – alle titleN sammeln und sortieren
    const nums = Object.keys(p)
      .map((k) => k.match(/^(?:title|titel)(\d+)$/)?.[1])
      .filter(Boolean)
      .map(Number)
      .sort((a, b) => a - b);
    for (const n of nums) {
      const title = cleanWiki(p[`title${n}`] ?? p[`titel${n}`] ?? '');
      const length = parseTime(cleanWiki(p[`length${n}`] ?? p[`länge${n}`] ?? p[`laenge${n}`] ?? '')) ?? 0;
      tracks.push({ title, artist: '', length });
    }
  }
  if (tracks.length) return tracks;

  // Abschnitt «Titelliste»/«Track listing» als nummerierte Liste
  const sec = text.match(/==\s*(?:Track ?listing|Titelliste|Trackliste|Songs?)\s*==([\s\S]*?)(?:\n==[^=]|$)/i);
  const body = sec ? sec[1] : '';
  for (const line of body.split('\n')) {
    if (!/^#/.test(line)) continue;
    const plain = cleanWiki(line.replace(/^#+\s*/, ''));
    const m = plain.match(/^(.*?)[\s–—\-:(]*((?:\d+:)?\d{1,3}:\d{2})\)?\s*$/);
    if (!m) continue;
    tracks.push({ title: m[1].replace(/[\s–—\-:(]+$/, '').trim(), artist: '', length: parseTime(m[2]) ?? 0 });
  }
  return tracks;
}

/**
 * Sucht das Album in der englischen und deutschen Wikipedia und liefert die erste brauchbare Trackliste.
 * @returns {Promise<{page:string, lang:string, url:string, tracks:{title:string, artist:string, length:number}[]}|null>}
 */
export async function findWikipediaTracks(artist, album) {
  const q = [album, artist].filter(Boolean).join(' ');
  if (!q.trim()) return null;
  for (const lang of ['en', 'de']) {
    const s = await api(lang, { action: 'query', list: 'search', srsearch: `${q} album`, srlimit: '4' });
    for (const hit of s.query?.search || []) {
      const p = await api(lang, { action: 'parse', page: hit.title, prop: 'wikitext', redirects: '1' });
      const text = p.parse?.wikitext?.['*'] || '';
      const tracks = parseWikiTracks(text);
      if (tracks.length >= 2 && tracks.every((t) => t.length > 0)) {
        return { page: hit.title, lang, url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(hit.title.replace(/ /g, '_'))}`, tracks };
      }
    }
  }
  return null;
}
