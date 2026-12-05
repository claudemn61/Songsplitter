// Metadaten und Cover aus MusicBrainz / Cover Art Archive (frei, ohne Konto, CORS-fähig).
// Es werden nur die Suchbegriffe übertragen – nie die Audiodatei.

const API = 'https://musicbrainz.org/ws/2';
let lastCall = 0;

async function mbFetch(path) {
  // MusicBrainz erlaubt ca. 1 Anfrage pro Sekunde
  const wait = lastCall + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCall = Date.now();
  const res = await fetch(`${API}${path}${path.includes('?') ? '&' : '?'}fmt=json`, { headers: { Accept: 'application/json' } });
  if (res.status === 503) throw new Error('MusicBrainz ist gerade ausgelastet – bitte gleich nochmals versuchen.');
  if (!res.ok) throw new Error(`MusicBrainz antwortet mit Fehler ${res.status}.`);
  return res.json();
}

export function creditName(credit) {
  return (credit || []).map((c) => (c.name || c.artist?.name || '') + (c.joinphrase || '')).join('').trim();
}

const esc = (s) => s.replace(/([+\-&|!(){}[\]^"~*?:\\/])/g, '\\$1');

/** Sucht Veröffentlichungen. artist/album können leer sein, free ist eine freie Suche. */
export async function searchReleases({ artist, album, free }) {
  let q;
  if (artist || album) {
    q = [album && `release:(${esc(album)})`, artist && `artist:(${esc(artist)})`].filter(Boolean).join(' AND ');
  } else {
    q = esc(free || '');
  }
  if (!q.trim()) return [];
  const data = await mbFetch(`/release/?query=${encodeURIComponent(q)}&limit=25`);
  return (data.releases || []).map((r) => ({
    id: r.id,
    title: r.title,
    artist: creditName(r['artist-credit']),
    year: (r.date || '').slice(0, 4),
    country: r.country || '',
    format: [...new Set((r.media || []).map((m) => m.format).filter(Boolean))].join(' + '),
    trackCount: r['track-count'] ?? (r.media || []).reduce((n, m) => n + (m['track-count'] || 0), 0),
    score: r.score ?? 0,
    releaseGroup: r['release-group']?.id || '',
  }));
}

function titleCase(s) {
  return s.replace(/(^|[\s-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
}

function topGenre(list) {
  const g = (list || []).slice().sort((a, b) => (b.count || 0) - (a.count || 0))[0];
  return g ? titleCase(g.name) : '';
}

/** Lädt eine Veröffentlichung mit Trackliste und Genre. */
export async function loadRelease(id) {
  const r = await mbFetch(`/release/${id}?inc=recordings+artist-credits+genres+release-groups`);
  const albumArtist = creditName(r['artist-credit']);
  const tracks = [];
  for (const m of r.media || []) {
    for (const t of m.tracks || []) {
      const artist = creditName(t['artist-credit']);
      tracks.push({
        title: t.title || t.recording?.title || '',
        artist: artist && artist !== albumArtist ? artist : '',
        length: (t.length ?? t.recording?.length ?? 0) / 1000,
        disc: m.position || 1,
      });
    }
  }
  let genre = topGenre(r.genres) || topGenre(r['release-group']?.genres);
  const rg = r['release-group']?.id;
  if (!genre && rg) {
    try {
      genre = topGenre((await mbFetch(`/release-group/${rg}?inc=genres`)).genres);
    } catch {
      /* Genre ist optional */
    }
  }
  return {
    id: r.id,
    releaseGroup: rg || '',
    album: r.title || '',
    albumArtist,
    year: (r.date || r['release-group']?.['first-release-date'] || '').slice(0, 4),
    genre,
    tracks,
    discCount: (r.media || []).length,
  };
}

/** Holt das Frontcover (zuerst der Veröffentlichung, sonst der Release-Gruppe). */
export async function loadCover(releaseId, releaseGroupId) {
  const urls = [`https://coverartarchive.org/release/${releaseId}/front-500`];
  if (releaseGroupId) urls.push(`https://coverartarchive.org/release-group/${releaseGroupId}/front-500`);
  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const blob = await res.blob();
      if (!blob.type.startsWith('image/')) continue;
      return { mime: blob.type === 'image/png' ? 'image/png' : 'image/jpeg', data: new Uint8Array(await blob.arrayBuffer()) };
    } catch {
      /* nächste Quelle */
    }
  }
  return null;
}

/**
 * Album über bekannte Titel finden (wenn der Albumname fehlt):
 * sucht jede Aufnahme und zählt, in welchen Veröffentlichungen möglichst viele davon vorkommen.
 * @param {string} artist
 * @param {string[]} titles
 * @param {(done:number, total:number) => void} [onProgress]
 */
export async function searchReleasesByTracks(artist, titles, onProgress) {
  const list = titles.slice(0, 6); // MusicBrainz erlaubt ~1 Anfrage/s
  const found = new Map();
  for (const [k, title] of list.entries()) {
    onProgress && onProgress(k, list.length);
    const q = `recording:(${esc(title)})` + (artist ? ` AND artist:(${esc(artist)})` : '');
    const data = await mbFetch(`/recording/?query=${encodeURIComponent(q)}&limit=25`);
    const seen = new Set();
    for (const rec of data.recordings || []) {
      if ((rec.score ?? 0) < 70) continue;
      for (const r of rec.releases || []) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        let e = found.get(r.id);
        if (!e) {
          e = {
            id: r.id,
            title: r.title,
            artist: creditName(r['artist-credit']) || creditName(rec['artist-credit']),
            year: (r.date || '').slice(0, 4),
            country: r.country || '',
            format: [...new Set((r.media || []).map((m) => m.format).filter(Boolean))].join(' + '),
            trackCount: r['track-count'] ?? (r.media || []).reduce((n, m) => n + (m['track-count'] || 0), 0),
            score: 0,
            matches: 0,
            releaseGroup: r['release-group']?.id || '',
          };
          found.set(r.id, e);
        }
        e.matches++;
      }
    }
  }
  onProgress && onProgress(list.length, list.length);
  const out = [...found.values()];
  for (const e of out) e.score = Math.round((100 * e.matches) / list.length);
  out.sort((a, b) => b.matches - a.matches || (a.year || '9999').localeCompare(b.year || '9999'));
  return { releases: out.slice(0, 25), searched: list.length };
}
