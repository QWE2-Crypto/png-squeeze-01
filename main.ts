// png-squeeze entry: lossless PNG re-encoder. Reads each /input/<id>/image.png, writes the same pixels as the
// smallest PNG it can to /output/<id>/image.png. Node built-ins only; deterministic (choices depend on the
// data alone, never on the clock).
import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------- PNG basics ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

interface Decoded { width: number; height: number; rgba: Uint8Array }

/** Decode any PNG the contest accepts into RGBA bytes. */
function decodePng(buf: Uint8Array): Decoded {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let at = 8;
  let width = 0, height = 0, colourType = 6;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (at < buf.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(buf[at + 4], buf[at + 5], buf[at + 6], buf[at + 7]);
    const data = buf.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      colourType = data[9];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  let total = 0;
  for (const d of idat) total += d.length;
  const joined = new Uint8Array(total);
  let off = 0;
  for (const d of idat) { joined.set(d, off); off += d.length; }
  const raw = new Uint8Array(inflateSync(joined));
  const ch = CHANNELS[colourType];
  const stride = width * ch;
  const samples = new Uint8Array(stride * height);
  // Unfilter.
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const rowAt = y * stride;
    const srcAt = y * (stride + 1) + 1;
    const upAt = rowAt - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[srcAt + x];
      const left = x >= ch ? samples[rowAt + x - ch] : 0;
      const up = y > 0 ? samples[upAt + x] : 0;
      const upLeft = y > 0 && x >= ch ? samples[upAt + x - ch] : 0;
      let out: number;
      if (f === 0) out = v;
      else if (f === 1) out = v + left;
      else if (f === 2) out = v + up;
      else if (f === 3) out = v + ((left + up) >> 1);
      else out = v + paeth(left, up, upLeft);
      samples[rowAt + x] = out & 0xff;
    }
  }
  // Expand to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    for (let i = 0, j = 0; i < samples.length; i += 3, j += 4) {
      rgba[j] = samples[i]; rgba[j + 1] = samples[i + 1]; rgba[j + 2] = samples[i + 2]; rgba[j + 3] = 255;
    }
    if (trns && trns.length >= 6) {
      const tr = (trns[0] << 8) | trns[1], tg = (trns[2] << 8) | trns[3], tb = (trns[4] << 8) | trns[5];
      for (let j = 0; j < rgba.length; j += 4) if (rgba[j] === tr && rgba[j + 1] === tg && rgba[j + 2] === tb) rgba[j + 3] = 0;
    }
  } else if (colourType === 0) {
    const tg = trns && trns.length >= 2 ? (trns[0] << 8) | trns[1] : -1;
    for (let i = 0, j = 0; i < samples.length; i++, j += 4) {
      const g = samples[i];
      rgba[j] = g; rgba[j + 1] = g; rgba[j + 2] = g; rgba[j + 3] = g === tg ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, j = 0; i < samples.length; i += 2, j += 4) {
      const g = samples[i];
      rgba[j] = g; rgba[j + 1] = g; rgba[j + 2] = g; rgba[j + 3] = samples[i + 1];
    }
  } else if (colourType === 3 && plte) {
    for (let i = 0, j = 0; i < samples.length; i++, j += 4) {
      const p = samples[i] * 3;
      rgba[j] = plte[p]; rgba[j + 1] = plte[p + 1]; rgba[j + 2] = plte[p + 2];
      rgba[j + 3] = trns && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- Filtering ----------
/** Write one filtered row (filter f) of cur into out (length stride). prev may be null on the first row. */
function filterRowInto(f: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const stride = cur.length;
  if (f === 0) { out.set(cur); return; }
  for (let x = 0; x < stride; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev ? prev[x] : 0;
    const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (f === 1) pred = left;
    else if (f === 2) pred = up;
    else if (f === 3) pred = (left + up) >> 1;
    else pred = paeth(left, up, upLeft);
    out[x] = (cur[x] - pred) & 0xff;
  }
}

/** Sum of |signed byte| over a filtered row (the PNG spec's minimum-sum heuristic cost). */
function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const b = row[i]; s += b < 128 ? b : 256 - b; }
  return s;
}

/** Distinct adjacent byte pairs in a filtered row (the scale compressor's other heuristic). */
function pairCount(row: Uint8Array): number {
  const seen = new Uint8Array(65536);
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const k = (row[i - 1] << 8) | row[i];
    if (!seen[k]) { seen[k] = 1; n++; }
  }
  return n;
}

type Strategy = number | 'minsum' | 'pairs';

/** Filter a whole image (rows of samples) by a fixed filter number or a per-row heuristic strategy. */
function filterImage(samples: Uint8Array, width: number, height: number, bpp: number, strategy: Strategy): Uint8Array {
  const stride = width * bpp;
  const out = new Uint8Array((stride + 1) * height);
  const scratch: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) scratch.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? samples.subarray((y - 1) * stride, y * stride) : null;
    const at = y * (stride + 1);
    let f: number;
    if (typeof strategy === 'number') {
      f = strategy;
      filterRowInto(f, cur, prev, bpp, out.subarray(at + 1, at + 1 + stride));
    } else {
      let bestCost = Infinity;
      let bestT = 0;
      for (let t = 0; t < 5; t++) {
        filterRowInto(t, cur, prev, bpp, scratch[t]);
        const cost = strategy === 'minsum' ? signedSum(scratch[t]) : pairCount(scratch[t]);
        if (cost < bestCost) { bestCost = cost; bestT = t; }
      }
      f = bestT;
      out.set(scratch[bestT], at + 1);
    }
    out[at] = f;
  }
  return out;
}

// ---------- Deflate: zlib level 9 vs the optimal-parse compressor, smallest wins ----------
import { deflateOptimal, zlibWrap } from './deflate.ts';

function deflateZlib(data: Uint8Array): Uint8Array {
  let best: Uint8Array | null = null;
  for (const strategy of [0, 1]) {
    const z = deflateSync(data, { level: 9, memLevel: 9, strategy });
    if (!best || z.length < best.length) best = new Uint8Array(z);
  }
  return best!;
}

/** The full treatment: zlib level 9 and the optimal-parse compressor, smallest wins. Streams over
 *  3 MB skip the optimal parse: its store pass is the one superlinear cost in the program, and the
 *  sandbox wall is hard. The threshold is on the data itself, never the clock, so runs are identical. */
function deflateBest(data: Uint8Array): Uint8Array {
  let best = deflateZlib(data);
  if (data.length > 3000000) return best;
  const cfg = data.length <= 1048576
    ? { maxCandidates: 96, iterations: 3 }
    : { maxCandidates: 48, iterations: 2 };
  const opt = zlibWrap(deflateOptimal(data, cfg), data);
  if (opt.length < best.length) best = opt;
  return best;
}

function deflateScreen(data: Uint8Array): number {
  return deflateSync(data, { level: 6, memLevel: 8 }).length;
}

// ---------- Forms ----------
interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  overhead: number; // bytes of PLTE + tRNS chunks incl. framing
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: { rgba: [number, number, number, number]; count: number }[] | null;
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  const colours = many ? null : [...counts.entries()].map(([key, count]) => ({
    rgba: [(key >>> 24) & 0xff, (key >>> 16) & 0xff, (key >>> 8) & 0xff, key & 0xff] as [number, number, number, number],
    count,
  }));
  return { opaque, grey, colours };
}

function formsOf(rgba: Uint8Array, width: number, height: number, an: Analysis): Form[] {
  const forms: Form[] = [];
  const n = width * height;
  if (an.colours) {
    // Palette forms: transparent entries first (short tRNS), the rest by count or by luminance.
    const withAlpha = an.colours.some((c) => c.rgba[3] !== 255);
    const orders: { rgba: [number, number, number, number]; count: number }[][] = [];
    const byCount = [...an.colours].sort((x, y) => y.count - x.count);
    const lum = (c: [number, number, number, number]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    const byLum = [...an.colours].sort((x, y) => lum(x.rgba) - lum(y.rgba) || y.count - x.count);
    for (const base of [byCount, byLum]) {
      const trans = base.filter((c) => c.rgba[3] !== 255);
      const rest = base.filter((c) => c.rgba[3] === 255);
      orders.push([...trans, ...rest]);
    }
    for (const order of orders) {
      const index = new Map<number, number>();
      order.forEach((c, i) => index.set((c.rgba[0] << 24) | (c.rgba[1] << 16) | (c.rgba[2] << 8) | c.rgba[3], i));
      const samples = new Uint8Array(n);
      for (let i = 0, d = 0; i < n; i++, d += 4) {
        samples[i] = index.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3])!;
      }
      const plte = new Uint8Array(order.length * 3);
      order.forEach((c, i) => { plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2]; });
      let trns: Uint8Array | null = null;
      if (withAlpha) {
        let last = -1;
        order.forEach((c, i) => { if (c.rgba[3] !== 255) last = i; });
        trns = new Uint8Array(last + 1);
        order.forEach((c, i) => { if (i <= last) trns![i] = c.rgba[3]; });
      }
      forms.push({
        colourType: 3, bpp: 1, samples, plte, trns,
        overhead: 12 + plte.length + (trns ? 12 + trns.length : 0),
      });
    }
    if (!an.grey) return forms; // a palette holds a non-grey image in a third of the bytes; skip RGB/RGBA forms
  }
  if (an.grey) {
    if (an.opaque) {
      const samples = new Uint8Array(n);
      for (let i = 0, d = 0; i < n; i++, d += 4) samples[i] = rgba[d];
      forms.push({ colourType: 0, bpp: 1, samples, plte: null, trns: null, overhead: 0 });
    } else {
      const samples = new Uint8Array(n * 2);
      for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 2) { samples[s] = rgba[d]; samples[s + 1] = rgba[d + 3]; }
      forms.push({ colourType: 4, bpp: 2, samples, plte: null, trns: null, overhead: 0 });
    }
  }
  if (an.opaque && !an.grey) {
    const samples = new Uint8Array(n * 3);
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) {
      samples[s] = rgba[d]; samples[s + 1] = rgba[d + 1]; samples[s + 2] = rgba[d + 2];
    }
    forms.push({ colourType: 2, bpp: 3, samples, plte: null, trns: null, overhead: 0 });
  }
  if (!an.opaque && !an.grey && !an.colours) {
    forms.push({ colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null, overhead: 0 });
  }
  return forms;
}

// ---------- Per-image squeeze ----------
function squeeze(img: Decoded): Uint8Array {
  const { width, height, rgba } = img;
  const an = analyse(rgba);
  const forms = formsOf(rgba, width, height, an);

  const strategies: Strategy[] = [0, 2, 4, 'minsum', 'pairs'];
  const strategiesBigBpp: Strategy[] = [0, 'minsum', 'pairs'];
  // Screen every (form, strategy) cheaply with zlib level 6, then run the real deflater on the best two
  // distinct pairs overall (the better deflater can flip a close screening result).
  const screened: { form: Form; data: Uint8Array; size: number }[] = [];
  for (const form of forms) {
    for (const st of form.bpp >= 3 ? strategiesBigBpp : strategies) {
      const data = filterImage(form.samples, width, height, form.bpp, st);
      screened.push({ form, data, size: deflateScreen(data) + form.overhead });
    }
  }
  screened.sort((a, b) => a.size - b.size);

  let bestPng: Uint8Array | null = null;
  let bestSize = Infinity;
  screened.slice(0, 2).forEach((cand, rank) => {
    const z = rank === 0 ? deflateBest(cand.data) : deflateZlib(cand.data);

    const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, cand.form.colourType)]];
    if (cand.form.plte) chunks.push(['PLTE', cand.form.plte]);
    if (cand.form.trns) chunks.push(['tRNS', cand.form.trns]);
    chunks.push(['IDAT', z]);
    chunks.push(['IEND', new Uint8Array(0)]);
    const png = pngOf(chunks);
    if (png.length < bestSize) { bestSize = png.length; bestPng = png; }
  });
  return bestPng!;
}

// ---------- Main ----------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const img = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const png = squeeze(img);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}