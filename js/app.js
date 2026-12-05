import { analyzeMp3, timeToFrame, frameBytes, makeInfoFrame } from './mp3.js';
import { readId3, buildId3 } from './id3.js';
import { makeZip } from './zip.js';
import { parseTime, formatTime, parseTracklist, parseCue, readTextFile } from './tracklist.js';
import { computeLevels, findSilenceCuts, WINDOW } from './levels.js';
import { searchReleases, searchReleasesByTracks, loadRelease, loadCover } from './musicbrainz.js';
import { findWikipediaTracks } from './wikipedia.js';

const $ = (id) => document.getElementById(id);

const state = {
  mode: 'split', // split = lange Datei aufteilen | tag = Einzeltitel taggen
  file: null,
  mp3: null,
  levels: null,
  tracks: [], // {start, title, artist, item?} – item nur im Einzeltitel-Modus
  cutSource: 'none', // none | silence | manual | reference
  cover: null, // {mime, data}
  built: null,
  playing: -1,
  playUrl: null,
};

// ---------- Hilfsfunktionen ----------

function showError(msg) {
  const el = $('error');
  el.textContent = msg;
  el.hidden = !msg;
  if (msg) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function setProgress(el, frac) {
  el.hidden = frac == null;
  if (frac != null) el.firstElementChild.style.width = `${Math.round(frac * 100)}%`;
}

function mb(n) {
  return (n / 1048576).toFixed(1).replace('.', ',') + ' MB';
}

function sanitize(name) {
  return (
    name
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s]+|[.\s]+$/g, '')
      .slice(0, 100) || 'Ohne Titel'
  );
}

function albumFields() {
  return {
    albumArtist: $('f-albumartist').value.trim(),
    album: $('f-album').value.trim(),
    genre: $('f-genre').value.trim(),
    year: $('f-year').value.trim(),
    comment: $('f-comment').value.trim(),
  };
}

function invalidate() {
  if (state.built) {
    URL.revokeObjectURL($('zip-link').href);
    state.built = null;
  }
  $('export-actions').hidden = true;
  $('build').hidden = false;
}

// ---------- Datei laden ----------

async function loadFile(file) {
  showError('');
  stopPlayback();
  invalidate();
  state.file = file;
  state.levels = null;
  $('drop-text').textContent = file.name;
  $('file-info').hidden = false;
  $('file-info').textContent = 'Lese Datei …';
  setProgress($('analyze-progress'), 0.1);

  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch (e) {
    setProgress($('analyze-progress'), null);
    showError('Die Datei konnte nicht gelesen werden (zu gross für den Speicher?).');
    return;
  }
  let mp3;
  try {
    mp3 = analyzeMp3(bytes);
  } catch (e) {
    setProgress($('analyze-progress'), null);
    $('file-info').textContent = '';
    showError(e.message);
    return;
  }
  setProgress($('analyze-progress'), null);
  state.mp3 = mp3;

  const tags = readId3(bytes);
  $('f-albumartist').value = tags.albumArtist || tags.artist || '';
  $('f-album').value = tags.album || '';
  $('f-genre').value = tags.genre || '';
  $('f-year').value = tags.year || '';
  $('f-comment').value = tags.comment || '';
  setCover(tags.cover);
  // Suchbegriffe vorbelegen: Tags, sonst Dateiname «Künstler - Album.mp3»
  const base = file.name.replace(/\.mp3$/i, '').replace(/_/g, ' ');
  const parts = base.split(/\s+[-–—]\s+/);
  $('mb-artist').value = tags.albumArtist || tags.artist || (parts.length > 1 ? parts[0] : '');
  $('mb-album').value = tags.album || (parts.length > 1 ? parts.slice(1).join(' - ') : base);
  $('mb-results').textContent = '';
  mbResults = [];
  $('mb-box').open = true;
  const lookup = mbSearch(); // läuft parallel zur Pegelanalyse

  const kbps = Math.round((frameBytes(mp3, 0, mp3.frameCount).length * 8) / mp3.duration / 1000);
  $('file-info').textContent =
    `${formatTime(mp3.duration)} · ${mb(file.size)} · ${mp3.sampleRate / 1000} kHz · ` +
    `${mp3.channels === 1 ? 'Mono' : 'Stereo'} · ~${kbps} kbit/s${mp3.infoFrame ? ' (VBR-Header)' : ''}`;

  view = null;
  state.cutSource = 'none';
  state.tracks = [{ start: 0, title: '', artist: '' }]; // Titel der Gesamtdatei passt nicht zum ersten Stück
  $('tracklist').value = '';
  for (const id of ['step-cuts', 'step-tracks', 'step-export']) $(id).hidden = false;
  renderTracks();
  drawWave();

  // Pegel für Wellenform und Stille-Erkennung berechnen
  const lp = $('level-progress');
  setProgress(lp, 0);
  $('silence-hint').textContent = 'Analysiere Pegel …';
  try {
    const levels = await computeLevels(mp3, (f) => {
      if (state.mp3 === mp3) setProgress(lp, f);
    });
    if (state.mp3 !== mp3) return; // inzwischen andere Datei gewählt
    state.levels = levels;
    setProgress(lp, null);
    updateSilencePreview();
    // Noch keine Schnitte gesetzt? Dann Vorschlag direkt übernehmen.
    if (state.tracks.length === 1 && silenceCuts().length) applySilence();
  } catch (e) {
    setProgress(lp, null);
    $('silence-hint').textContent = 'Pegelanalyse nicht möglich – setze die Schnitte per Zeitmarken oder Cue-Datei.';
  }
  drawWave();
  await lookup;
  autoApply(mp3);
}

// ---------- Einzeltitel-Modus ----------

function resetSession() {
  stopPlayback();
  invalidate();
  state.file = null;
  state.mp3 = null;
  state.levels = null;
  state.tracks = [];
  state.cutSource = 'none';
  for (const id of ['step-cuts', 'step-tracks', 'step-export']) $(id).hidden = true;
  $('file-info').hidden = true;
  $('drop-text').textContent = state.mode === 'tag' ? 'Tippen, um MP3s auszuwählen (mehrere möglich)' : 'Tippen, um eine MP3 auszuwählen';
}

function setMode(mode) {
  if (mode === state.mode) return;
  state.mode = mode;
  document.querySelectorAll('.mode').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  document.body.classList.toggle('tagmode', mode === 'tag');
  $('file').multiple = mode === 'tag';
  $('add-track').hidden = mode === 'tag';
  $('clear-tracks').hidden = mode === 'tag';
  document.querySelector('#step-tracks .num').textContent = mode === 'tag' ? '2' : '3';
  document.querySelector('#step-export .num').textContent = mode === 'tag' ? '3' : '4';
  showError('');
  resetSession();
}

document.querySelectorAll('.mode').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));

/** Titel aus dem Dateinamen raten: «03 - Künstler - Titel.mp3» → «Titel» */
function titleFromName(name, albumArtist) {
  let t = name.replace(/\.mp3$/i, '').replace(/_/g, ' ').trim();
  t = t.replace(/^\d{1,3}(?:[-.]\d{1,3})?[\s.)\-–]+/, '');
  const p = t.split(/\s+[-–—]\s+/);
  if (p.length > 1 && albumArtist && p[0].toLowerCase() === albumArtist.toLowerCase()) t = p.slice(1).join(' - ');
  return t.trim();
}

function mostCommon(values) {
  const count = new Map();
  for (const v of values) if (v) count.set(v, (count.get(v) || 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
}

/** Mehrere fertige MP3s einlesen, um nur ihre Tags zu bearbeiten. */
async function loadSingles(files) {
  showError('');
  stopPlayback();
  invalidate();
  const session = { duration: 0, tagmode: true };
  state.mp3 = session;
  state.levels = null;
  state.file = null;
  $('drop-text').textContent = files.length === 1 ? files[0].name : `${files.length} Dateien`;
  $('file-info').hidden = false;
  const items = [];
  const failed = [];
  for (const [k, file] of files.entries()) {
    $('file-info').textContent = `Lese ${k + 1} von ${files.length} …`;
    setProgress($('analyze-progress'), (k + 1) / files.length);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const mp3 = analyzeMp3(bytes);
      items.push({ file, mp3, tags: readId3(bytes), duration: mp3.duration });
    } catch {
      failed.push(file.name);
    }
    if (state.mp3 !== session) return; // inzwischen neu gewählt
  }
  setProgress($('analyze-progress'), null);
  if (!items.length) {
    $('file-info').textContent = '';
    return showError('Keine lesbaren MP3-Dateien ausgewählt.');
  }

  // Album-Angaben: häufigster Wert über alle Dateien
  // Künstler aus Tags, sonst aus Dateinamen «Künstler - Titel.mp3», wenn er bei den meisten gleich ist
  const prefixes = items
    .map((it) => it.file.name.replace(/\.mp3$/i, '').replace(/_/g, ' ').replace(/^\d{1,3}(?:[-.]\d{1,3})?[\s.)\-–]+/, '').split(/\s+[-–—]\s+/))
    .filter((p) => p.length > 1)
    .map((p) => p[0].trim());
  const commonPrefix = mostCommon(prefixes);
  const nameArtist = commonPrefix && prefixes.filter((p) => p === commonPrefix).length >= Math.max(2, Math.ceil(items.length / 2)) ? commonPrefix : '';
  const albumArtist = mostCommon(items.map((it) => it.tags.albumArtist || it.tags.artist)) || nameArtist;
  $('f-albumartist').value = albumArtist;
  $('f-album').value = mostCommon(items.map((it) => it.tags.album));
  $('f-genre').value = mostCommon(items.map((it) => it.tags.genre));
  $('f-year').value = mostCommon(items.map((it) => it.tags.year));
  $('f-comment').value = mostCommon(items.map((it) => it.tags.comment));
  setCover(items.find((it) => it.tags.cover)?.tags.cover || null);

  // Reihenfolge: vorhandene Disc-/Tracknummern, sonst Dateiname
  items.sort((a, b) => (a.tags.disc || 1) - (b.tags.disc || 1) || (a.tags.track || 999) - (b.tags.track || 999) ||
    a.file.name.localeCompare(b.file.name, 'de', { numeric: true }));

  state.tracks = items.map((it) => ({
    start: 0,
    item: it,
    title: it.tags.title || titleFromName(it.file.name, albumArtist),
    origTitle: it.tags.title || titleFromName(it.file.name, albumArtist), // bleibt für spätere Zuordnungen
    artist: it.tags.artist && it.tags.artist !== albumArtist ? it.tags.artist : '',
  }));
  session.duration = items.reduce((n, it) => n + it.duration, 0);
  state.cutSource = 'manual';

  const size = items.reduce((n, it) => n + it.file.size, 0);
  $('file-info').textContent = `${items.length} ${items.length === 1 ? 'Titel' : 'Titel'} · ${formatTime(session.duration)} · ${mb(size)}` +
    (failed.length ? ` · nicht lesbar: ${failed.join(', ')}` : '');
  $('step-cuts').hidden = true;
  $('step-tracks').hidden = false;
  $('step-export').hidden = false;
  renderTracks();

  // Suchbegriffe: Tags, sonst Ordner-/Dateiname «Künstler - Album»
  const firstName = items[0].file.name.replace(/\.mp3$/i, '').replace(/_/g, ' ');
  const parts = firstName.split(/\s+[-–—]\s+/);
  $('mb-artist').value = albumArtist || (parts.length > 2 ? parts[0] : '');
  $('mb-album').value = $('f-album').value || (parts.length > 2 ? parts[1] : '');
  $('mb-results').textContent = '';
  mbResults = [];
  $('mb-box').open = true;
  await mbSearch(); // füllt leere Suchfelder selbst und sucht notfalls über die Titel
  autoApply(session);
}

/** Titel vergleichbar machen: «Rock’n’Roll» = «Rock 'n' Roll», «—» = «-», Akzente egal. */
function normTitle(s) {
  return (s || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '');
}

/** 2 = gleicher Titel, 1 = gleicher Kern (ohne Klammerzusatz) oder enthalten, 0 = kein Bezug */
function titleScore(a, b) {
  const x = normTitle(a);
  const y = normTitle(b);
  if (!x || !y) return 0;
  if (x === y) return 2;
  const core = (s) => normTitle(s.replace(/[([].*?[)\]]/g, ''));
  const cx = core(a);
  const cy = core(b);
  if (cx.length >= 4 && cx === cy) return 1;
  if (Math.min(x.length, y.length) >= 6 && (x.includes(y) || y.includes(x))) return 1;
  return 0;
}

/**
 * Einzeltitel: offizielle Trackliste den Dateien zuordnen.
 * Zuerst über den Titel (Dateiname/Tag), dann über die Länge (±3 s).
 * Dateien ohne Treffer behalten ihren Titel – es wird nie blind der Reihe nach überschrieben.
 */
function applyReferenceToFiles(ref, label) {
  const notes = [];
  const n = state.tracks.length;
  const pairs = [];
  state.tracks.forEach((t, i) =>
    ref.forEach((r, j) => {
      const ts = titleScore(t.origTitle, r.title);
      const d = r.length > 0 ? Math.abs(r.length - t.item.duration) : Infinity;
      if (ts > 0 || d <= 3) pairs.push({ i, j, ts, d, order: Math.abs(i - j) });
    })
  );
  // Titel schlägt Länge; bei Gleichstand die kleinere Abweichung, dann die bisherige Reihenfolge
  pairs.sort((a, b) => b.ts - a.ts || a.d - b.d || a.order - b.order);
  const fileTo = new Map();
  const usedRef = new Set();
  for (const p of pairs) if (!fileTo.has(p.i) && !usedRef.has(p.j)) { fileTo.set(p.i, p.j); usedRef.add(p.j); }

  if (fileTo.size) {
    state.tracks.forEach((t, i) => {
      if (!fileTo.has(i)) { t.refIndex = Infinity; t.trackNo = 0; return; }
      const r = ref[fileTo.get(i)];
      Object.assign(t, { title: r.title, artist: r.artist || '', refIndex: fileTo.get(i) });
    });
    // Album-Reihenfolge; Dateien ohne Treffer ans Ende (stabil)
    state.tracks.sort((a, b) => a.refIndex - b.refIndex);
    const all = fileTo.size === n && n === ref.length;
    state.tracks.forEach((t) => (t.trackNo = all || t.refIndex === Infinity ? 0 : t.refIndex + 1));
    state.trackTotal = ref.length;
    notes.push(fileTo.size === n
      ? `${n === ref.length ? 'Alle' : `${n} von ${ref.length}`} Titel zugeordnet (${label}) und in Album-Reihenfolge gebracht.`
      : `${fileTo.size} von ${n} Dateien zugeordnet (${label}); die übrigen behalten ihren Titel und stehen am Ende.`);
  } else {
    notes.push(`Weder Titel noch Längen passen zu ${label} – nichts geändert. Andere Ausgabe wählen oder Titel selbst eintragen.`);
  }
  renderTracks();
  invalidate();
  return notes;
}

// ---------- Cover ----------

function setCover(cover) {
  state.cover = cover && cover.data && cover.data.length ? cover : null;
  const img = $('cover-img');
  if (img.src) URL.revokeObjectURL(img.src);
  if (state.cover) {
    img.src = URL.createObjectURL(new Blob([state.cover.data], { type: state.cover.mime }));
    img.hidden = false;
    $('cover-text').textContent = 'Cover ändern';
    $('cover-remove').hidden = false;
  } else {
    img.removeAttribute('src');
    img.hidden = true;
    $('cover-text').textContent = 'Cover wählen';
    $('cover-remove').hidden = true;
  }
  invalidate();
}

/** Grosse Bilder auf 1000 px verkleinern, damit jedes Stück nicht unnötig wächst. */
async function prepareCover(file) {
  const raw = new Uint8Array(await file.arrayBuffer());
  const mime = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
  try {
    const bmp = await createImageBitmap(file);
    const max = 1000;
    if (bmp.width <= max && bmp.height <= max && raw.length < 400000) return { mime, data: raw };
    const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale);
    c.height = Math.round(bmp.height * scale);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.88));
    return { mime: 'image/jpeg', data: new Uint8Array(await blob.arrayBuffer()) };
  } catch {
    return { mime, data: raw };
  }
}

// ---------- Schnitte ----------

function silenceOptions() {
  return { threshold: Number($('thr').value), minSilence: Number($('minsil').value), minTrack: Number($('mintrack').value) };
}

function silenceCuts() {
  if (!state.levels) return [];
  return findSilenceCuts(state.levels, state.mp3.duration, silenceOptions());
}

function updateSilencePreview() {
  const o = silenceOptions();
  $('thr-out').textContent = `${o.threshold} dB`;
  $('minsil-out').textContent = `${o.minSilence.toFixed(1)} s`;
  $('mintrack-out').textContent = `${o.minTrack} s`;
  if (!state.levels) return;
  const n = silenceCuts().length;
  $('silence-hint').textContent = n ? `${n} Pausen gefunden → ${n + 1} Stücke (gestrichelt in der Wellenform).` : 'Keine passenden Pausen gefunden. Schwelle erhöhen oder Min. Pause verkürzen.';
  drawWave();
}

function applySilence() {
  const cuts = silenceCuts();
  const old = state.tracks;
  state.tracks = [0, ...cuts].map((start, i) => ({ start, title: old[i]?.title || '', artist: old[i]?.artist || '' }));
  state.cutSource = 'silence';
  afterCutsChanged();
}

function setTracks(list) {
  if (!list.length) {
    showError('Keine Zeitmarken gefunden. Format z. B. «3:45 Titel» – eine Zeile pro Stück.');
    return false;
  }
  const dur = state.mp3.duration;
  list = list.filter((t) => t.start < dur - 0.5);
  list.sort((a, b) => a.start - b.start);
  list[0].start = 0; // Der Anfang gehört immer zum ersten Stück
  const dedup = list.filter((t, i) => i === 0 || t.start - list[i - 1].start > 0.2);
  state.tracks = dedup.map((t) => ({ start: t.start, title: t.title || '', artist: t.artist || '' }));
  showError('');
  afterCutsChanged();
  return true;
}

function addCut(t) {
  const dur = state.mp3.duration;
  if (t <= 0.2 || t >= dur - 0.2) return;
  if (state.tracks.some((x) => Math.abs(x.start - t) < 0.2)) return;
  state.tracks.push({ start: t, title: '', artist: '' });
  state.tracks.sort((a, b) => a.start - b.start);
  state.cutSource = 'manual';
  afterCutsChanged();
}

function afterCutsChanged() {
  stopPlayback();
  invalidate();
  renderTracks();
  drawWave();
}

function trackEnd(i) {
  if (state.mode === 'tag') return state.tracks[i].item.duration;
  return i + 1 < state.tracks.length ? state.tracks[i + 1].start : state.mp3.duration;
}

// ---------- Stückliste ----------

function renderTracks() {
  const ol = $('tracks');
  ol.textContent = '';
  const tpl = $('track-tpl');
  state.tracks.forEach((t, i) => {
    const li = tpl.content.firstElementChild.cloneNode(true);
    li.dataset.i = i;
    li.querySelector('.tno').textContent = String(i + 1).padStart(2, '0');
    const start = li.querySelector('.t-start');
    if (state.mode === 'tag') {
      start.hidden = true;
      const f = li.querySelector('.t-file');
      f.hidden = false;
      f.textContent = t.item.file.name;
      li.querySelector('.t-len').textContent = formatTime(t.item.duration);
      li.querySelector('.up').hidden = i === 0;
      li.querySelector('.down').hidden = i === state.tracks.length - 1;
      li.querySelector('.del').setAttribute('aria-label', 'Datei entfernen');
    } else {
      start.value = formatTime(t.start, i > 0);
      start.disabled = i === 0;
      li.querySelector('.t-len').textContent = formatTime(trackEnd(i) - t.start);
      li.querySelector('.del').hidden = i === 0;
    }
    li.querySelector('.t-title').value = t.title;
    li.querySelector('.t-artist').value = t.artist;
    if (i === state.playing) li.classList.add('playing');
    ol.append(li);
  });
  $('track-count').textContent = `${state.tracks.length} ${state.mode === 'tag' ? (state.tracks.length === 1 ? 'Datei' : 'Dateien') : state.tracks.length === 1 ? 'Stück' : 'Stücke'}`;
}

$('tracks').addEventListener('input', (e) => {
  const li = e.target.closest('.track');
  if (!li) return;
  const t = state.tracks[li.dataset.i];
  if (e.target.classList.contains('t-title')) t.title = e.target.value;
  if (e.target.classList.contains('t-artist')) t.artist = e.target.value;
  invalidate();
});

$('tracks').addEventListener('change', (e) => {
  if (!e.target.classList.contains('t-start')) return;
  const i = Number(e.target.closest('.track').dataset.i);
  const v = parseTime(e.target.value);
  const prev = state.tracks[i - 1].start;
  const next = trackEnd(i);
  if (v == null || v <= prev + 0.2 || v >= next - 0.2) {
    e.target.classList.add('bad');
    showError(`Startzeit für Stück ${i + 1} muss zwischen ${formatTime(prev, true)} und ${formatTime(next, true)} liegen (Format m:ss oder h:mm:ss).`);
    return;
  }
  e.target.classList.remove('bad');
  showError('');
  state.tracks[i].start = v;
  state.cutSource = 'manual';
  afterCutsChanged();
});

$('tracks').addEventListener('click', (e) => {
  const li = e.target.closest('.track');
  if (!li) return;
  const i = Number(li.dataset.i);
  if (state.mode === 'tag' && e.target.classList.contains('del')) {
    stopPlayback();
    state.tracks.splice(i, 1);
    if (!state.tracks.length) return resetSession();
    state.mp3.duration = state.tracks.reduce((n, t) => n + t.item.duration, 0);
    invalidate();
    renderTracks();
  } else if (e.target.classList.contains('up') || e.target.classList.contains('down')) {
    stopPlayback();
    const k = e.target.classList.contains('up') ? i - 1 : i + 1;
    [state.tracks[k], state.tracks[i]] = [state.tracks[i], state.tracks[k]];
    state.tracks.forEach((t) => (t.trackNo = 0)); // eigene Reihenfolge = eigene Nummern
    invalidate();
    renderTracks();
    document.querySelector(`.track[data-i="${k}"] .${e.target.classList.contains('up') ? 'up' : 'down'}`)?.focus();
  } else if (e.target.classList.contains('del')) {
    // Schnitt entfernen = Stück mit dem vorherigen zusammenführen
    const [removed] = state.tracks.splice(i, 1);
    const prev = state.tracks[i - 1];
    if (!prev.title && removed.title) prev.title = removed.title;
    state.cutSource = 'manual';
    afterCutsChanged();
  } else if (e.target.classList.contains('play')) {
    togglePlay(i);
  }
});

$('add-track').addEventListener('click', () => {
  // Längstes Stück halbieren
  let best = 0;
  state.tracks.forEach((t, i) => {
    if (trackEnd(i) - t.start > trackEnd(best) - state.tracks[best].start) best = i;
  });
  addCut((state.tracks[best].start + trackEnd(best)) / 2);
});

$('clear-tracks').addEventListener('click', () => {
  state.tracks = [{ start: 0, title: state.tracks[0]?.title || '', artist: '' }];
  state.cutSource = 'none';
  afterCutsChanged();
});

// ---------- Vorhören ----------

const player = $('player');

function stopPlayback() {
  player.pause();
  if (state.playUrl) URL.revokeObjectURL(state.playUrl);
  state.playUrl = null;
  state.playing = -1;
  document.querySelectorAll('.track.playing').forEach((li) => li.classList.remove('playing'));
  drawWave();
}

function togglePlay(i) {
  const was = state.playing;
  stopPlayback();
  if (was === i) return;
  if (state.mode === 'tag') {
    state.playUrl = URL.createObjectURL(state.tracks[i].item.file);
  } else {
    const mp3 = state.mp3;
    const a = timeToFrame(mp3, state.tracks[i].start);
    const b = timeToFrame(mp3, trackEnd(i));
    state.playUrl = URL.createObjectURL(new Blob([frameBytes(mp3, a, b)], { type: 'audio/mpeg' }));
  }
  state.playing = i;
  player.src = state.playUrl;
  player.play().catch(() => stopPlayback());
  document.querySelector(`.track[data-i="${i}"]`)?.classList.add('playing');
}

player.addEventListener('ended', stopPlayback);
player.addEventListener('timeupdate', drawWave);

// ---------- Wellenform (zoombar: Fingerspreizen, Wischen, Trackpad) ----------

const canvas = $('wave');
const MIN_SPAN = 4; // kleinster sichtbarer Ausschnitt in Sekunden
let view = null; // {t0, span} – null = ganze Datei

function viewRange() {
  const dur = state.mp3.duration;
  if (!view) return { t0: 0, span: dur };
  const span = Math.min(dur, Math.max(Math.min(MIN_SPAN, dur), view.span));
  const t0 = Math.min(Math.max(0, view.t0), dur - span);
  return { t0, span };
}

function setView(t0, span) {
  const dur = state.mp3.duration;
  span = Math.min(dur, Math.max(Math.min(MIN_SPAN, dur), span));
  t0 = Math.min(Math.max(0, t0), dur - span);
  view = span >= dur - 0.001 ? null : { t0, span };
  drawWave();
}

function resetView() {
  view = null;
  drawWave();
}

/** Zoomen um den Faktor f (>1 = hinein) mit festem Punkt bei Zeit tc. */
function zoomAt(tc, f) {
  const { t0, span } = viewRange();
  const ns = span / f;
  setView(tc - ((tc - t0) / span) * ns, ns);
}

function niceStep(span, w) {
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  return steps.find((s) => span / s <= w / 70) || 3600;
}

function drawWave() {
  if (!state.mp3 || canvas.offsetParent === null) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr)) canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const css = getComputedStyle(document.documentElement);
  const dur = state.mp3.duration;
  const { t0, span } = viewRange();
  const x = (t) => ((t - t0) / span) * w;
  const axis = 14; // Platz für die Zeitachse unten
  const wh = h - axis; // Höhe der Wellenform
  const visible = (t) => t >= t0 - span * 0.01 && t <= t0 + span * 1.01;

  if (state.levels) {
    const L = state.levels;
    const thr = Number($('thr').value);
    g.fillStyle = css.getPropertyValue('--wave');
    for (let px = 0; px < w; px++) {
      const ta = t0 + (px / w) * span;
      const tb = t0 + ((px + 1) / w) * span;
      const i0 = Math.floor(ta / WINDOW);
      const i1 = Math.max(i0 + 1, Math.floor(tb / WINDOW));
      let m = -100;
      for (let i = i0; i < i1 && i < L.length; i++) if (L[i] > m) m = L[i];
      const v = Math.max(0, (m + 60) / 60);
      const bh = v * (wh - 6);
      g.fillRect(px, (wh - bh) / 2, 1, Math.max(1, bh));
    }
    // Schwellenlinie (oben/unten symmetrisch)
    const tv = Math.max(0, (thr + 60) / 60) * (wh - 6);
    g.fillStyle = 'rgba(128,128,128,.25)';
    g.fillRect(0, (wh - tv) / 2, w, tv);
    // Vorschlag aus Stille-Erkennung
    g.strokeStyle = css.getPropertyValue('--muted');
    g.setLineDash([3, 3]);
    g.lineWidth = 1;
    for (const c of silenceCuts()) {
      if (!visible(c)) continue;
      g.beginPath();
      g.moveTo(Math.round(x(c)) + 0.5, 0);
      g.lineTo(Math.round(x(c)) + 0.5, wh);
      g.stroke();
    }
    g.setLineDash([]);
  } else {
    g.fillStyle = css.getPropertyValue('--muted');
    g.font = '13px -apple-system, sans-serif';
    g.fillText('Wellenform wird berechnet …', 10, wh / 2 + 4);
  }

  // Zeitachse
  g.fillStyle = css.getPropertyValue('--muted');
  g.font = '10px -apple-system, sans-serif';
  const step = niceStep(span, w);
  for (let t = Math.ceil(t0 / step) * step; t <= t0 + span; t += step) {
    const px = Math.round(x(t));
    g.fillRect(px, wh, 1, 3);
    const label = formatTime(t, step < 1);
    const lw = g.measureText(label).width;
    if (px - lw / 2 > 0 && px + lw / 2 < w) g.fillText(label, px - lw / 2, h - 2);
  }

  // Gesetzte Schnitte
  g.strokeStyle = css.getPropertyValue('--cut');
  g.lineWidth = 2;
  g.fillStyle = css.getPropertyValue('--cut');
  g.font = '600 10px -apple-system, sans-serif';
  state.tracks.forEach((t, i) => {
    if (i === 0 || !visible(t.start)) return;
    const px = Math.round(x(t.start));
    g.beginPath();
    g.moveTo(px, 0);
    g.lineTo(px, wh);
    g.stroke();
    g.fillText(String(i + 1), px + 3, 11);
  });

  // Abspielposition (läuft beim Zoomen mit)
  if (state.playing >= 0) {
    const t = state.tracks[state.playing].start + (player.currentTime || 0);
    if (view && !pointers.size && (t < t0 || t > t0 + span)) return setView(t - span * 0.1, span);
    g.fillStyle = css.getPropertyValue('--text');
    g.fillRect(Math.round(x(t)), 0, 2, wh);
  }

  // Übersicht: sichtbarer Ausschnitt
  if (view) {
    g.fillStyle = 'rgba(128,128,128,.25)';
    g.fillRect(0, h - 3, w, 3);
    g.fillStyle = css.getPropertyValue('--accent');
    g.fillRect((t0 / dur) * w, h - 3, Math.max(3, (span / dur) * w), 3);
  }
  $('zoom-label').textContent = view ? `${formatTime(t0)} – ${formatTime(t0 + span)}` : 'Ganze Datei';
  $('zoom-reset').disabled = !view;
  $('zoom-out').disabled = !view;
  $('zoom-in').disabled = span <= Math.min(MIN_SPAN, dur) + 0.001;
}

/** Sucht die leiseste Stelle im Umkreis von radius Sekunden. */
function snapToQuiet(t, radius) {
  const L = state.levels;
  if (!L) return t;
  const i0 = Math.max(0, Math.floor((t - radius) / WINDOW));
  const i1 = Math.min(L.length - 1, Math.ceil((t + radius) / WINDOW));
  let best = Math.min(L.length - 1, Math.max(0, Math.round(t / WINDOW)));
  for (let i = i0; i <= i1; i++) if (L[i] < L[best] - 3) best = i;
  // Mitte einer längeren Pause statt deren Rand
  let a = best, b = best;
  while (a > i0 && L[a - 1] <= L[best] + 3) a--;
  while (b < i1 && L[b + 1] <= L[best] + 3) b++;
  return ((a + b) / 2 + 0.5) * WINDOW;
}

// --- Gesten: 1 Finger tippen = Schnitt, 1 Finger wischen = verschieben, 2 Finger = zoomen
const pointers = new Map();
let gesture = null;

function timeAtX(clientX) {
  const r = canvas.getBoundingClientRect();
  const { t0, span } = viewRange();
  return t0 + ((clientX - r.left) / r.width) * span;
}

function startGesture() {
  const pts = [...pointers.values()];
  const { t0, span } = viewRange();
  if (pts.length >= 2) {
    const [a, b] = pts;
    const cx = (a.x + b.x) / 2;
    gesture = { type: 'pinch', dist: Math.max(10, Math.abs(a.x - b.x)), tc: timeAtX(cx), span, moved: true };
  } else if (pts.length === 1) {
    gesture = { type: gesture ? 'pan-after-pinch' : 'pan', x: pts[0].x, t0, span, moved: gesture?.moved || false, downAt: Date.now() };
  } else {
    gesture = null;
  }
}

canvas.addEventListener('pointerdown', (e) => {
  if (!state.mp3) return;
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX });
  startGesture();
});

canvas.addEventListener('pointermove', (e) => {
  if (!pointers.has(e.pointerId) || !gesture) return;
  pointers.get(e.pointerId).x = e.clientX;
  const pts = [...pointers.values()];
  const r = canvas.getBoundingClientRect();
  if (gesture.type === 'pinch' && pts.length >= 2) {
    const [a, b] = pts;
    const dist = Math.max(10, Math.abs(a.x - b.x));
    const span = gesture.span * (gesture.dist / dist);
    const f = ((a.x + b.x) / 2 - r.left) / r.width; // Mitte zwischen den Fingern bleibt fest
    setView(gesture.tc - f * span, span);
  } else if (pts.length === 1) {
    const dx = pts[0].x - gesture.x;
    if (Math.abs(dx) > 6) gesture.moved = true;
    if (gesture.moved) setView(gesture.t0 - (dx / r.width) * gesture.span, gesture.span);
  }
});

function endPointer(e) {
  if (!pointers.has(e.pointerId)) return;
  const wasTap = gesture && gesture.type === 'pan' && !gesture.moved && pointers.size === 1 && e.type === 'pointerup';
  pointers.delete(e.pointerId);
  if (wasTap) {
    const r = canvas.getBoundingClientRect();
    const { span } = viewRange();
    const t = timeAtX(e.clientX);
    // Auf die leiseste Stelle in der Nähe einrasten (Finger sind ungenau) – Radius ~6 px
    addCut(snapToQuiet(t, Math.max(0.15, (6 / r.width) * span)));
  }
  if (pointers.size) startGesture();
  else gesture = null;
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

// Safari: eigene Pinch-Gesten nicht als Seitenzoom behandeln
canvas.addEventListener('gesturestart', (e) => e.preventDefault());

// Mac-Trackpad / Mausrad: Pinch (ctrlKey) zoomt, seitliches Wischen verschiebt
canvas.addEventListener('wheel', (e) => {
  if (!state.mp3) return;
  if (e.ctrlKey) {
    e.preventDefault();
    zoomAt(timeAtX(e.clientX), Math.exp(-e.deltaY * 0.01));
  } else if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && view) {
    e.preventDefault();
    const { t0, span } = viewRange();
    setView(t0 + (e.deltaX / canvas.clientWidth) * span, span);
  }
}, { passive: false });

$('zoom-in').addEventListener('click', () => {
  const { t0, span } = viewRange();
  zoomAt(t0 + span / 2, 2.5);
});
$('zoom-out').addEventListener('click', () => {
  const { t0, span } = viewRange();
  zoomAt(t0 + span / 2, 1 / 2.5);
});
$('zoom-reset').addEventListener('click', resetView);

window.addEventListener('resize', drawWave);

// ---------- Export ----------

function buildFiles() {
  const mp3 = state.mp3;
  const alb = albumFields();
  const total = state.tracks.length;
  const digits = Math.max(2, String(total).length);
  const files = [];
  const usedNames = new Set();
  state.tracks.forEach((t, i) => {
    let audio;
    let info = null;
    if (state.mode === 'tag') {
      // Audio unverändert übernehmen (inkl. VBR-Header), nur alte Tags ersetzen
      const m = t.item.mp3;
      audio = m.bytes.subarray(m.infoFrame ? Math.min(m.infoFrame.offset, m.frameOffsets[0]) : m.frameOffsets[0], m.frameOffsets[m.frameCount]);
    } else {
      const a = timeToFrame(mp3, t.start);
      const b = timeToFrame(mp3, trackEnd(i));
      if (b <= a) return;
      audio = frameBytes(mp3, a, b);
      info = makeInfoFrame(mp3, b - a, audio.length);
    }
    const title = t.title.trim() || `Track ${i + 1}`;
    const id3 = buildId3({
      title,
      artist: t.artist.trim() || alb.albumArtist,
      albumArtist: alb.albumArtist,
      album: alb.album,
      genre: alb.genre,
      year: alb.year,
      comment: alb.comment,
      track: t.trackNo || i + 1,
      trackTotal: (t.trackNo && state.trackTotal) || total,
      cover: state.cover,
    });
    const parts = info ? [id3, info, audio] : [id3, audio];
    const no = t.trackNo || i + 1;
    let name = `${String(no).padStart(digits, '0')} - ${sanitize(title)}`;
    while (usedNames.has(name.toLowerCase())) name += '_';
    usedNames.add(name.toLowerCase());
    files.push({ name: name + '.mp3', parts });
  });
  return files;
}

$('build').addEventListener('click', () => {
  showError('');
  stopPlayback();
  try {
    const alb = albumFields();
    const folder = sanitize([alb.albumArtist, alb.album].filter(Boolean).join(' - ') || (state.mode === 'tag' ? 'Getaggte Titel' : state.file.name.replace(/\.mp3$/i, '')));
    const entries = buildFiles();
    const files = entries.map((e) => new File(e.parts, e.name, { type: 'audio/mpeg' }));
    const zip = makeZip(entries.map((e) => ({ name: `${folder}/${e.name}`, parts: e.parts })));
    state.built = { folder, entries, files, zip };

    const link = $('zip-link');
    link.href = URL.createObjectURL(zip);
    link.download = `${folder}.zip`;
    // Mobilgeräte: Teilen-Menü («In Dateien sichern»). Desktop (Mac): «Kopieren» im Teilen-Menü
    // verdoppelt bei mehreren Dateien die letzte – dort ist die ZIP-Datei der bessere Weg.
    const mobile = navigator.maxTouchPoints > 0 || /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
    const canShare = mobile && !!(navigator.canShare && navigator.canShare({ files }));
    const canDir = !!window.showDirectoryPicker;
    $('share').hidden = !canShare;
    $('save-dir').hidden = !canDir;
    $('save-dir').className = canDir && !canShare ? 'primary' : 'secondary';
    link.className = 'button ' + (canShare || canDir ? 'secondary' : 'primary');
    $('export-info').textContent = `${files.length} Stücke bereit · ${mb(zip.size)} · Ordner «${folder}»`;
    $('export-hint').textContent = canShare
      ? 'Tipp: «Teilen» → «In Dateien sichern» → Ordner wählen (oder neuen Ordner anlegen). Die ZIP-Datei landet in «Downloads» und wird in der Dateien-App per Tippen entpackt.'
      : canDir
        ? '«In Ordner speichern» legt den Ordner mit allen Stücken direkt an. Alternativ die ZIP-Datei laden und per Doppelklick entpacken.'
        : 'Die ZIP-Datei enthält den Ordner mit allen Stücken. Safari entpackt sie nach dem Laden automatisch in «Downloads» (sonst im Finder doppelklicken).';
    $('build').hidden = true;
    $('export-actions').hidden = false;
  } catch (e) {
    showError('Erstellen fehlgeschlagen: ' + e.message);
  }
});

$('share').addEventListener('click', async () => {
  const b = state.built;
  if (!b) return;
  try {
    await navigator.share({ files: b.files, title: b.folder });
  } catch (e) {
    if (e.name !== 'AbortError') showError('Teilen fehlgeschlagen: ' + e.message + ' – nimm stattdessen die ZIP-Datei.');
  }
});

$('save-dir').addEventListener('click', async () => {
  const b = state.built;
  if (!b) return;
  try {
    const root = await window.showDirectoryPicker({ mode: 'readwrite' });
    const dir = await root.getDirectoryHandle(b.folder, { create: true });
    for (const e of b.entries) {
      const fh = await dir.getFileHandle(e.name, { create: true });
      const w = await fh.createWritable();
      for (const p of e.parts) await w.write(p);
      await w.close();
    }
    $('export-info').textContent = `Gespeichert im Ordner «${b.folder}».`;
  } catch (e) {
    if (e.name !== 'AbortError') showError('Speichern fehlgeschlagen: ' + e.message);
  }
});

// ---------- Ereignisse ----------

$('file').addEventListener('change', (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  if (state.mode === 'tag') loadSingles(files);
  else loadFile(files[0]);
});

const drop = $('drop');
drop.addEventListener('dragover', (e) => {
  e.preventDefault();
  drop.classList.add('over');
});
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  const files = [...e.dataTransfer.files].filter((f) => /\.mp3$/i.test(f.name) || f.type === 'audio/mpeg');
  if (!files.length) return;
  if (state.mode === 'tag') loadSingles(files);
  else loadFile(files[0]);
});

document.querySelectorAll('.tab').forEach((tab) =>
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.tabpanel').forEach((p) => (p.hidden = p.dataset.panel !== tab.dataset.tab));
    if (tab.dataset.tab === 'text' && !$('tracklist').value.trim() && state.mp3) {
      $('tracklist').value = state.tracks
        .map((t) => `${formatTime(t.start, t.start % 1 > 0.05)} ${t.artist ? t.artist + ' - ' : ''}${t.title}`.trim())
        .join('\n');
      if (state.tracks.some((t) => t.artist)) $('split-artist').checked = true;
    }
  })
);

for (const id of ['thr', 'minsil', 'mintrack']) $(id).addEventListener('input', updateSilencePreview);
$('apply-silence').addEventListener('click', applySilence);

$('apply-text').addEventListener('click', () => {
  if (setTracks(parseTracklist($('tracklist').value, $('split-artist').checked))) state.cutSource = 'manual';
});

$('cue').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  e.target.value = '';
  const cue = parseCue(await readTextFile(f));
  if (!cue.tracks.length) {
    showError('In der Cue-Datei wurden keine Tracks mit INDEX 01 gefunden.');
    return;
  }
  const a = cue.album;
  if (a.performer) $('f-albumartist').value = a.performer;
  if (a.title) $('f-album').value = a.title;
  if (a.genre) $('f-genre').value = a.genre;
  if (a.year) $('f-year').value = a.year;
  if (a.comment) $('f-comment').value = a.comment;
  // Track-Künstler nur behalten, wenn er vom Albumkünstler abweicht
  if (setTracks(cue.tracks.map((t) => ({ ...t, artist: t.artist === a.performer ? '' : t.artist })))) state.cutSource = 'manual';
});

$('cover').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  e.target.value = '';
  setCover(await prepareCover(f));
});
$('cover-remove').addEventListener('click', () => setCover(null));

// ---------- MusicBrainz ----------

let mbResults = [];

function mbStatus(msg) {
  $('mb-status').textContent = msg;
}

/** Brauchbare Titel der geladenen Stücke (keine «Track 3» o. ä.). */
function knownTitles() {
  return [...new Set(state.tracks
    .map((t) => (t.origTitle || t.title || '').trim())
    .filter((t) => t.length >= 2 && !/^(track|titel|stück|audio)\s*\d*$/i.test(t) && !/^\d+$/.test(t)))];
}

/** Künstler aus den Stücken ableiten: Albumkünstler, häufigster Track-Künstler oder gemeinsamer Dateinamen-Anfang. */
function guessArtist() {
  const f = $('f-albumartist').value.trim();
  if (f) return f;
  const fromTracks = mostCommon(state.tracks.map((t) => t.artist.trim() || t.item?.tags?.artist || ''));
  if (fromTracks) return fromTracks;
  const prefixes = state.tracks
    .map((t) => t.item?.file.name.replace(/\.mp3$/i, '').replace(/^\d{1,3}[\s.)\-–]+/, '').split(/\s+[-–—]\s+/))
    .filter((p) => p && p.length > 1)
    .map((p) => p[0].trim());
  const common = mostCommon(prefixes);
  return common && prefixes.filter((p) => p === common).length >= Math.max(2, Math.ceil(state.tracks.length / 2)) ? common : '';
}

/** Leere Suchfelder aus den Feldern und Stücken unten füllen. */
function fillSearchFields() {
  if (!$('mb-artist').value.trim()) $('mb-artist').value = guessArtist();
  if (!$('mb-album').value.trim()) $('mb-album').value = $('f-album').value.trim();
}

async function mbSearch() {
  fillSearchFields();
  const artist = $('mb-artist').value.trim();
  const album = $('mb-album').value.trim();
  const titles = knownTitles();
  if (!album && !titles.length) {
    return mbStatus(artist ? 'Bitte noch das Album eingeben (oder Titel in die Stücke eintragen).' : 'Bitte Künstler und/oder Album eingeben.');
  }
  $('mb-search').disabled = true;
  mbStatus('Suche …');
  $('mb-results').textContent = '';
  try {
    mbResults = album ? await searchReleases({ artist, album }) : [];
    // Wenn nichts gefunden: freie Suche über beide Begriffe
    if (!mbResults.length && artist && album) mbResults = await searchReleases({ free: `${artist} ${album}` });
    // Album unbekannt oder nicht gefunden: über die Titel der Stücke suchen
    if (!mbResults.length && titles.length) {
      const r = await searchReleasesByTracks(artist, titles, (k, n) => mbStatus(`Suche Album über die Titel … (${k}/${n})`));
      mbResults = r.releases;
      mbResults.searchedTitles = r.searched;
    }
    renderMbResults();
  } catch (e) {
    mbStatus(e.message.startsWith('MusicBrainz') ? e.message : 'Keine Verbindung zu MusicBrainz (offline?).');
  } finally {
    $('mb-search').disabled = false;
  }
}

function renderMbResults() {
  const ul = $('mb-results');
  ul.textContent = '';
  const n = state.tracks.length;
  if (!mbResults.length) return mbStatus('Nichts gefunden. Schreibweise prüfen oder nur das Album suchen.');
  mbStatus(`${mbResults.length} Treffer – tippe auf die passende Ausgabe. ✓ = gleiche Anzahl Stücke wie jetzt.`);
  for (const [i, r] of mbResults.entries()) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.dataset.i = i;
    if (r.trackCount === n) li.className = 'match';
    const t = document.createElement('span');
    t.className = 'r-title';
    t.textContent = `${r.title} – ${r.artist}`;
    const m = document.createElement('span');
    m.className = 'r-meta';
    m.textContent = [r.year, r.country, r.format].filter(Boolean).join(' · ');
    const badge = document.createElement('span');
    badge.className = 'r-badge';
    badge.textContent = `${r.trackCount} Tracks${r.trackCount === n ? ' ✓' : ''}` + (r.matches ? ` · ${r.matches}/${mbResults.searchedTitles} Titel` : '');
    btn.append(t, badge, m);
    li.append(btn);
    ul.append(li);
  }
}

/** Nach dem Laden: eindeutig passende Ausgabe automatisch übernehmen. */
function autoApply(mp3) {
  if (state.mp3 !== mp3) return;
  if (mbResults.length) renderMbResults(); // ✓-Markierungen zur aktuellen Stückzahl
  const good = mbResults.filter((r) => r.score >= 90 && (!r.matches || r.matches === mbResults.searchedTitles));
  const best = good.find((r) => r.trackCount === state.tracks.length) ||
    (state.mode === 'tag' ? good.find((r) => r.trackCount >= state.tracks.length) : null) ||
    (good[0]?.score === 100 ? good[0] : null);
  if (best) mbApply(best, true);
  else wikiApply(true); // nichts Eindeutiges in MusicBrainz → Wikipedia versuchen
}

/**
 * Offizielle Trackliste (Titel + Längen) auf die Datei anwenden.
 * Die Längen haben Vorrang vor erkannten Pausen, ausser die Pausen bestätigen sie
 * oder die Schnitte wurden von Hand gesetzt.
 */
function applyReference(ref, label) {
  if (state.mode === 'tag') return applyReferenceToFiles(ref, label);
  const notes = [];
  const dur = state.mp3.duration;
  const total = ref.reduce((s, t) => s + t.length, 0);
  const lengthsKnown = ref.length > 1 && ref.every((t) => t.length > 0);
  const fits = lengthsKnown && Math.abs(total - dur) / dur < 0.1;
  const sameCount = ref.length === state.tracks.length;

  if (fits) {
    const scale = dur / total;
    let acc = 0;
    const list = ref.map((t, i) => {
      const start = i === 0 ? 0 : snapToQuiet(acc * scale, 4);
      acc += t.length;
      return { start, title: t.title, artist: t.artist || '' };
    });
    const agrees = sameCount && list.every((t, i) => Math.abs(t.start - state.tracks[i].start) < 5);
    if (sameCount && (agrees || state.cutSource === 'manual')) {
      ref.forEach((t, i) => Object.assign(state.tracks[i], { title: t.title, artist: t.artist || '' }));
      notes.push(agrees && state.cutSource !== 'manual'
        ? `Erkannte Pausen stimmen mit den offiziellen Tracklängen (${label}) überein. Titel übernommen.`
        : `Titel übernommen, deine Schnitte bleiben unverändert.`);
    } else {
      const why = state.cutSource === 'silence' ? 'Die erkannten Pausen passten nicht zu den offiziellen Tracklängen. ' : '';
      setTracks(list);
      state.cutSource = 'reference';
      notes.push(`${why}${ref.length} Stücke nach den Tracklängen aus ${label} geschnitten (auf die nächste Pause eingerastet) – kurz reinhören.`);
    }
  } else if (sameCount) {
    ref.forEach((t, i) => Object.assign(state.tracks[i], { title: t.title, artist: t.artist || '' }));
    notes.push(`Titel für alle ${ref.length} Stücke übernommen, Schnitte unverändert.`);
  } else {
    ref.slice(0, state.tracks.length).forEach((t, i) => Object.assign(state.tracks[i], { title: t.title, artist: t.artist || '' }));
    notes.push(`Achtung: ${label} nennt ${ref.length} Tracks, du hast ${state.tracks.length} Stücke. Titel der Reihe nach übernommen.`);
  }
  if (total > 0 && !fits) notes.push(`Gesamtlänge laut ${label} ${formatTime(total)}, Datei ${formatTime(dur)} – evtl. andere Ausgabe.`);
  renderTracks();
  drawWave();
  invalidate();
  return notes;
}

/** Einzeltitel: passt jede Datei der Länge nach zu einem Track? */
const filesMatch = (ref) =>
  state.tracks.every((t) => ref.some((r) => titleScore(t.origTitle, r.title) > 0 || (r.length > 0 && Math.abs(r.length - t.item.duration) <= 3)));

const lengthsFit = (tracks) => {
  const total = tracks.reduce((n, t) => n + t.length, 0);
  return tracks.length > 1 && tracks.every((t) => t.length > 0) && Math.abs(total - state.mp3.duration) / state.mp3.duration < 0.1;
};

/** Trackliste mit Längen aus Wikipedia holen und anwenden. */
async function wikiApply(auto = false) {
  const artist = $('f-albumartist').value.trim() || $('mb-artist').value.trim();
  const album = $('f-album').value.trim() || $('mb-album').value.trim();
  if (!album && !artist) return mbStatus('Für Wikipedia bitte Künstler und Album eingeben.');
  const mp3 = state.mp3;
  $('wiki-search').disabled = true;
  mbStatus((auto ? 'Nichts Eindeutiges in MusicBrainz – ' : '') + 'suche Tracklängen in Wikipedia …');
  try {
    const wiki = await findWikipediaTracks(artist, album);
    if (state.mp3 !== mp3) return;
    if (!wiki) return mbStatus('Keine Trackliste mit Längen in Wikipedia gefunden. Ausgabe oben auswählen oder Zeitmarken eingeben.');
    if (auto && !(state.mode === 'tag' ? filesMatch(wiki.tracks) : lengthsFit(wiki.tracks))) return mbStatus(`Wikipedia-Artikel «${wiki.page}» passt nicht zur Dateilänge – bitte selbst wählen.`);
    const notes = applyReference(wiki.tracks, `Wikipedia («${wiki.page}»)`);
    mbStatus((auto ? 'Automatisch übernommen. ' : '') + notes.join(' '));
  } catch {
    mbStatus('Keine Verbindung zu Wikipedia (offline?).');
  } finally {
    $('wiki-search').disabled = false;
  }
}

async function mbApply(r, auto = false) {
  mbStatus(`Lade «${r.title}» …`);
  document.querySelectorAll('#mb-results button').forEach((b) => (b.disabled = true));
  try {
    const rel = await loadRelease(r.id);
    let ref = rel.tracks;
    let label = 'MusicBrainz';
    // Fehlen Längen in MusicBrainz oder passen sie nicht? Dann Wikipedia fragen.
    if (!(state.mode === 'tag' ? filesMatch(ref) : lengthsFit(ref))) {
      mbStatus('MusicBrainz kennt keine passenden Tracklängen – frage Wikipedia …');
      try {
        const wiki = await findWikipediaTracks(rel.albumArtist, rel.album);
        if (wiki && (state.mode === 'tag' ? filesMatch(wiki.tracks) : lengthsFit(wiki.tracks))) {
          if (wiki.tracks.length === ref.length) {
            ref = ref.map((t, i) => ({ ...t, length: wiki.tracks[i].length })); // Titel aus MusicBrainz, Längen aus Wikipedia
            label = `MusicBrainz + Wikipedia («${wiki.page}»)`;
          } else {
            ref = wiki.tracks;
            label = `Wikipedia («${wiki.page}»)`;
          }
        }
      } catch {
        /* Wikipedia optional */
      }
    }
    const relTotal = ref.reduce((n, t) => n + t.length, 0);
    if (auto && state.mode === 'tag' ? !filesMatch(ref) : auto && relTotal > 0 && Math.abs(relTotal - state.mp3.duration) / state.mp3.duration > 0.1) {
      mbStatus('Keine sicher passende Ausgabe gefunden – bitte unten die richtige antippen.');
      return;
    }
    $('f-albumartist').value = rel.albumArtist;
    $('f-album').value = rel.album;
    $('mb-artist').value = rel.albumArtist;
    $('mb-album').value = rel.album;
    if (rel.year) $('f-year').value = rel.year;
    if (rel.genre) $('f-genre').value = rel.genre;
    const notes = applyReference(ref, label);

    mbStatus(notes.join(' ') + ' Lade Cover …');
    const cover = await loadCover(rel.id, rel.releaseGroup);
    if (cover) setCover(cover);
    const prefix = auto ? `Automatisch übernommen: «${rel.album}» (${rel.year || 'o. J.'}). Falsche Ausgabe? Unten eine andere antippen. ` : '';
    mbStatus(prefix + notes.join(' ') + (cover ? ' Cover übernommen.' : ' Kein Cover gefunden.'));
  } catch (e) {
    mbStatus(e.message.startsWith('MusicBrainz') ? e.message : 'Laden fehlgeschlagen (offline?).');
  } finally {
    document.querySelectorAll('#mb-results button').forEach((b) => (b.disabled = false));
  }
}

$('mb-search').addEventListener('click', mbSearch);
$('wiki-search').addEventListener('click', () => wikiApply(false));
for (const id of ['mb-artist', 'mb-album']) $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') mbSearch(); });
$('mb-results').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (b) mbApply(mbResults[b.dataset.i]);
});

for (const id of ['f-albumartist', 'f-album', 'f-genre', 'f-year', 'f-comment']) $(id).addEventListener('input', invalidate);

updateSilencePreview();

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

// Albumkünstler/Album oben in die Suchfelder spiegeln
$('f-albumartist').addEventListener('input', () => ($('mb-artist').value = $('f-albumartist').value));
$('f-album').addEventListener('input', () => ($('mb-album').value = $('f-album').value));
