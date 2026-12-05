// ID3v2 lesen (v2.3/v2.4) und schreiben (v2.3, maximal kompatibel mit Apple Musik/iTunes).

function decodeText(bytes, enc) {
  // Abschliessende Nullbytes entfernen
  let end = bytes.length;
  if (enc === 1 || enc === 2) {
    while (end >= 2 && bytes[end - 1] === 0 && bytes[end - 2] === 0) end -= 2;
  } else {
    while (end >= 1 && bytes[end - 1] === 0) end--;
  }
  const b = bytes.subarray(0, end);
  const label = ['iso-8859-1', 'utf-16', 'utf-16be', 'utf-8'][enc] || 'iso-8859-1';
  try {
    return new TextDecoder(label).decode(b);
  } catch {
    return '';
  }
}

/** Länge eines nullterminierten Strings in der gegebenen Kodierung (inkl. Terminator). */
function termLength(b, i, enc) {
  if (enc === 1 || enc === 2) {
    for (let k = i; k + 1 < b.length; k += 2) if (b[k] === 0 && b[k + 1] === 0) return k - i + 2;
  } else {
    for (let k = i; k < b.length; k++) if (b[k] === 0) return k - i + 1;
  }
  return b.length - i;
}

const syncsafe = (b, i) => ((b[i] & 0x7f) << 21) | ((b[i + 1] & 0x7f) << 14) | ((b[i + 2] & 0x7f) << 7) | (b[i + 3] & 0x7f);

/** Liest die wichtigsten Tags aus einem ID3v2-Tag am Dateianfang. */
export function readId3(b) {
  const out = {};
  if (b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return out;
  const ver = b[3];
  if (ver !== 3 && ver !== 4) return out;
  const flags = b[5];
  if (flags & 0x80) return out; // Unsynchronisation – selten, nicht unterstützt
  const size = syncsafe(b, 6);
  let i = 10;
  const end = Math.min(b.length, 10 + size);
  if (flags & 0x40) i += ver === 4 ? syncsafe(b, 10) : ((b[10] << 24) | (b[11] << 16) | (b[12] << 8) | b[13]) + 4;

  while (i + 10 <= end) {
    const id = String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const fsize = ver === 4 ? syncsafe(b, i + 4) : ((b[i + 4] << 24) | (b[i + 5] << 16) | (b[i + 6] << 8) | b[i + 7]) >>> 0;
    const data = b.subarray(i + 10, Math.min(end, i + 10 + fsize));
    i += 10 + fsize;
    if (!data.length) continue;
    const enc = data[0];
    if (id[0] === 'T' && id !== 'TXXX') {
      out[id] = decodeText(data.subarray(1), enc).split('\0')[0];
    } else if (id === 'COMM' && !out.COMM) {
      const rest = data.subarray(4);
      const n = termLength(rest, 0, enc);
      out.COMM = decodeText(rest.subarray(n), enc);
    } else if (id === 'APIC' && !out.APIC) {
      let k = 1;
      const mimeEnd = data.indexOf(0, k);
      const mime = decodeText(data.subarray(k, mimeEnd), 0) || 'image/jpeg';
      k = mimeEnd + 2; // Bildtyp überspringen
      k += termLength(data, k, enc);
      out.APIC = { mime: mime.includes('/') ? mime : 'image/' + mime.toLowerCase(), data: data.slice(k) };
    }
  }
  const genre = (out.TCON || '').replace(/^\(\d+\)/, '').trim();
  return {
    title: out.TIT2 || '',
    artist: out.TPE1 || '',
    albumArtist: out.TPE2 || '',
    album: out.TALB || '',
    genre,
    year: (out.TYER || out.TDRC || '').slice(0, 4),
    track: parseInt(out.TRCK, 10) || 0,
    disc: parseInt(out.TPOS, 10) || 0,
    comment: out.COMM || '',
    cover: out.APIC || null,
  };
}

// ---------- Schreiben ----------

const isLatin1 = (s) => /^[\x00-\xff]*$/.test(s);

function encodeString(s, enc, terminate) {
  if (enc === 0) {
    const a = new Uint8Array(s.length + (terminate ? 1 : 0));
    for (let k = 0; k < s.length; k++) a[k] = s.charCodeAt(k);
    return a;
  }
  // UTF-16 mit BOM (Little Endian)
  const a = new Uint8Array(2 + s.length * 2 + (terminate ? 2 : 0));
  a[0] = 0xff;
  a[1] = 0xfe;
  for (let k = 0; k < s.length; k++) {
    const c = s.charCodeAt(k);
    a[2 + k * 2] = c & 0xff;
    a[3 + k * 2] = c >> 8;
  }
  return a;
}

function concat(parts) {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function frame(id, body) {
  const h = new Uint8Array(10);
  for (let k = 0; k < 4; k++) h[k] = id.charCodeAt(k);
  new DataView(h.buffer).setUint32(4, body.length);
  return concat([h, body]);
}

function textFrame(id, value) {
  const enc = isLatin1(value) ? 0 : 1;
  return frame(id, concat([Uint8Array.of(enc), encodeString(value, enc, false)]));
}

/**
 * Baut einen ID3v2.3-Tag.
 * @param {{title?:string, artist?:string, albumArtist?:string, album?:string, genre?:string,
 *          year?:string, comment?:string, track?:number, trackTotal?:number,
 *          cover?:{mime:string, data:Uint8Array}|null}} t
 */
export function buildId3(t) {
  const frames = [];
  const add = (id, v) => {
    if (v != null && String(v).trim() !== '') frames.push(textFrame(id, String(v).trim()));
  };
  add('TIT2', t.title);
  add('TPE1', t.artist);
  add('TPE2', t.albumArtist);
  add('TALB', t.album);
  add('TCON', t.genre);
  add('TYER', t.year);
  if (t.track) add('TRCK', t.trackTotal ? `${t.track}/${t.trackTotal}` : String(t.track));
  if (t.comment && t.comment.trim()) {
    const c = t.comment.trim();
    const enc = isLatin1(c) ? 0 : 1;
    frames.push(
      frame('COMM', concat([Uint8Array.of(enc), Uint8Array.of(0x64, 0x65, 0x75), encodeString('', enc, true), encodeString(c, enc, false)]))
    );
  }
  if (t.cover && t.cover.data && t.cover.data.length) {
    frames.push(frame('APIC', concat([Uint8Array.of(0), encodeString(t.cover.mime || 'image/jpeg', 0, true), Uint8Array.of(3, 0), t.cover.data])));
  }
  const body = concat(frames);
  const size = body.length + 256; // etwas Padding
  const h = Uint8Array.of(0x49, 0x44, 0x33, 3, 0, 0, (size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f);
  return concat([h, body, new Uint8Array(256)]);
}
