/**
 * 0.72.0-multimodalny-czat: ekstrakcja warstwy tekstowej PDF
 * w Workerze — bez zależności zewnętrznych (repo nie ma żadnej
 * biblioteki PDF, a przyrost nie dokłada płatnych usług).
 *
 * Zakres uczciwy: typowe PDF-y z warstwą tekstową (generowane
 * programowo — faktury, umowy, pisma): strumienie FlateDecode
 * rozpakowywane przez DecompressionStream, operatory Tj / TJ /
 * ' / " , ciągi literalne i heksadecymalne, mapy ToUnicode
 * (bfchar/bfrange), gdy dokument je niesie — to one dają polskie
 * znaki w fontach CID. Bez ToUnicode ciągi bajtowe dekoduje
 * windows-1250 (typowe kodowanie polskich generatorów pod etykietą
 * WinAnsi). Skan bez warstwy tekstu daje pusty wynik i wołający
 * nazywa to błędem pdf_no_text_layer — niczego nie wymyślamy.
 */

const MAX_PDF_TEXT_CHARS = 100_000;

function latin1(bytes: Uint8Array): string {
  let out = '';
  const CHUNK = 32_768;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return out;
}

async function inflate(data: Uint8Array): Promise<Uint8Array | null> {
  for (const format of ['deflate', 'deflate-raw', 'gzip'] as const) {
    try {
      const ds = new DecompressionStream(format);
      const stream = new Blob([data.slice().buffer as ArrayBuffer]).stream().pipeThrough(ds);
      const buf = await new Response(stream).arrayBuffer();
      return new Uint8Array(buf);
    } catch {
      /* próbuj następny format */
    }
  }
  return null;
}

function unicodeFromHex(hex: string): string {
  const clean = hex.replace(/\s+/g, '');
  let out = '';
  for (let i = 0; i + 4 <= clean.length; i += 4) {
    out += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
  }
  if (clean.length % 4 === 2 && clean.length >= 2) {
    // jednobajtowy ogon (rzadkie mapy 8-bitowe)
    out += String.fromCharCode(parseInt(clean.slice(-2), 16));
  }
  return out;
}

/** Mapy ToUnicode ze wszystkich strumieni: kod (HEX, wielkie
 * litery) -> tekst Unicode. Jedna wspólna mapa na dokument —
 * typowy dokument ma jedną rodzinę fontów tekstowych; dokumenty
 * wielofontowe bez map i tak spadają na windows-1250. */
function collectToUnicode(streams: string[], map: Map<string, string>): void {
  for (const s of streams) {
    if (!s.includes('beginbfchar') && !s.includes('beginbfrange')) continue;
    for (const m of s.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      // pary bfchar; pary zakresu też tu wpadną (lo/hi) — nadpisze
      // je właściwa obsługa bfrange poniżej tylko dla zakresów
      // liczbowych; wpisy bfchar są dokładne.
      if (!map.has(m[1]!.toUpperCase())) map.set(m[1]!.toUpperCase(), unicodeFromHex(m[2]!));
    }
    for (const m of s.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const lo = parseInt(m[1]!, 16);
      const hi = parseInt(m[2]!, 16);
      const dst = parseInt(m[3]!, 16);
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi - lo > 512) continue;
      const width = m[1]!.length;
      for (let code = lo; code <= hi; code++) {
        const key = code.toString(16).toUpperCase().padStart(width, '0');
        map.set(key, String.fromCharCode(dst + (code - lo)));
      }
    }
    for (const m of s.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([^\]]*)\]/g)) {
      const lo = parseInt(m[1]!, 16);
      const parts = [...m[3]!.matchAll(/<([0-9A-Fa-f]+)>/g)].map((x) => x[1]!);
      const width = m[1]!.length;
      parts.forEach((dstHex, i) => {
        const key = (lo + i).toString(16).toUpperCase().padStart(width, '0');
        map.set(key, unicodeFromHex(dstHex));
      });
    }
  }
}

const cp1250 = (() => {
  try {
    return new TextDecoder('windows-1250');
  } catch {
    return new TextDecoder('iso-8859-1');
  }
})();

function decodeLiteral(raw: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[++i]!;
      if (next === 'n') bytes.push(10);
      else if (next === 'r') bytes.push(13);
      else if (next === 't') bytes.push(9);
      else if (next === 'b') bytes.push(8);
      else if (next === 'f') bytes.push(12);
      else if (next === '(' || next === ')' || next === '\\') bytes.push(next.charCodeAt(0));
      else if (next >= '0' && next <= '7') {
        let oct = next;
        for (let k = 0; k < 2 && i + 1 < raw.length && raw[i + 1]! >= '0' && raw[i + 1]! <= '7'; k++) oct += raw[++i];
        bytes.push(parseInt(oct, 8));
      } else if (next !== '\n' && next !== '\r') bytes.push(next.charCodeAt(0));
      continue;
    }
    bytes.push(ch.charCodeAt(0) & 0xff);
  }
  return cp1250.decode(new Uint8Array(bytes));
}

function decodeHex(hexRaw: string, map: Map<string, string>): string {
  const clean = hexRaw.replace(/\s+/g, '').toUpperCase();
  if (clean.length === 0) return '';
  // Najpierw kody 2-bajtowe przez ToUnicode (fonty CID).
  if (clean.length % 4 === 0 && map.size > 0) {
    let out = '';
    let all = true;
    for (let i = 0; i < clean.length; i += 4) {
      const hit = map.get(clean.slice(i, i + 4));
      if (hit === undefined) {
        all = false;
        break;
      }
      out += hit;
    }
    if (all) return out;
  }
  if (clean.startsWith('FEFF')) {
    let out = '';
    for (let i = 4; i + 4 <= clean.length; i += 4) out += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
    return out;
  }
  // Kody 1-bajtowe przez mapę, gdy istnieje.
  if (map.size > 0) {
    let out = '';
    let any = false;
    for (let i = 0; i + 2 <= clean.length; i += 2) {
      const hit = map.get(clean.slice(i, i + 2));
      if (hit !== undefined) {
        out += hit;
        any = true;
      } else {
        out += cp1250.decode(new Uint8Array([parseInt(clean.slice(i, i + 2), 16)]));
      }
    }
    if (any) return out;
  }
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return cp1250.decode(bytes);
}

const TOKEN_RE = /\((?:\\.|[^\\()])*\)|<([0-9A-Fa-f\s]+)>|\b(Tj|TJ|Td|TD|Tm|T\*|'|")\b/g;

function extractFromContentStream(s: string, map: Map<string, string>): string {
  if (!s.includes('Tj') && !s.includes('TJ')) return '';
  let out = '';
  let pending = '';
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(s)) !== null) {
    const tok = m[0];
    if (tok.startsWith('(')) {
      pending += decodeLiteral(tok.slice(1, -1));
    } else if (tok.startsWith('<')) {
      if (tok.startsWith('<<')) continue; // słownik, nie ciąg
      pending += decodeHex(m[1] ?? '', map);
    } else {
      const op = m[2]!;
      if (op === 'Tj' || op === 'TJ' || op === "'" || op === '"') {
        out += pending;
        pending = '';
        if (op === "'" || op === '"') out += '\n';
      } else if (op === 'Td' || op === 'TD' || op === 'Tm' || op === 'T*') {
        if (out && !out.endsWith('\n')) out += '\n';
      }
    }
  }
  out += pending;
  return out;
}

/**
 * Tekst warstwy tekstowej PDF-a. Zwraca '' gdy dokument nie ma
 * czytelnej warstwy tekstu (skan/obraz) — wołający nazywa to
 * błędem, nie pustą odpowiedzią.
 */
export async function extractPdfText(bytes: Uint8Array): Promise<string> {
  const raw = latin1(bytes);
  const streamTexts: string[] = [];
  const re = /stream\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    let data = bytes.subarray(start, end);
    // Strumień może kończyć się EOL przed endstream.
    if (data.length >= 2 && data[data.length - 2] === 13 && data[data.length - 1] === 10) data = data.subarray(0, data.length - 2);
    else if (data.length >= 1 && (data[data.length - 1] === 10 || data[data.length - 1] === 13)) data = data.subarray(0, data.length - 1);
    const dict = raw.slice(Math.max(0, m.index - 1200), m.index);
    if (/\/FlateDecode/.test(dict)) {
      const inflated = await inflate(data);
      if (inflated) streamTexts.push(latin1(inflated));
    } else if (/\/Type\s*\/ObjStm/.test(dict) || dict.includes('beginbfchar') || dict.includes(' BT')) {
      streamTexts.push(latin1(data));
    }
    re.lastIndex = end + 9;
  }
  // Nieskompresowane strumienie treści (rzadkie, ale bywają).
  if (streamTexts.length === 0 && raw.includes('Tj')) streamTexts.push(raw);
  const map = new Map<string, string>();
  collectToUnicode(streamTexts, map);
  let text = '';
  for (const s of streamTexts) {
    const part = extractFromContentStream(s, map);
    if (part.trim()) text += (text ? '\n' : '') + part;
  }
  text = text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
    .trim();
  return text.slice(0, MAX_PDF_TEXT_CHARS);
}
