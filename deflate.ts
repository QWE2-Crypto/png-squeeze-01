// Optimal-parse DEFLATE compressor (zopfli-style, written for png-squeeze): greedy seed parse -> symbol
// statistics -> length-limited Huffman costs -> shortest-path (DP) parse over bounded LZ77 match options ->
// re-statistics -> one more DP -> emit the smaller of a dynamic-Huffman or fixed-Huffman block stream.
// Deterministic: every choice depends on the input bytes and fixed work budgets, never on the clock.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// length (3..258) -> symbol index 0..28 (for symbols 257..285)
const LEN_SYM = new Int16Array(259);
const LEN_SYM_EXTRA = new Int16Array(259);
for (let s = 0; s < 29; s++) {
  const lo = LEN_BASE[s];
  const hi = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
  for (let l = lo; l <= hi; l++) { LEN_SYM[l] = s; LEN_SYM_EXTRA[l] = l - lo; }
}
// distance (1..32768) -> symbol 0..29
const DIST_SYM = new Int16Array(32769);
const DIST_SYM_EXTRA = new Int16Array(32769);
for (let s = 0; s < 30; s++) {
  const lo = DIST_BASE[s];
  const hi = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
  for (let d = lo; d <= hi; d++) { DIST_SYM[d] = s; DIST_SYM_EXTRA[d] = d - lo; }
}

/** Length-limited Huffman code lengths from symbol counts: Huffman tree depths, clamped to maxBits, then
 * repaired to an exact Kraft sum by lengthening the least frequent symbols (and shortening back if a step
 * overshoots). Callers verify the Kraft sum and fall back to fixed codes if it is not exactly 1. */
function codeLengthsFromCounts(counts: ArrayLike<number>, maxBits: number): Int32Array {
  const n = counts.length;
  const lengths = new Int32Array(n);
  const used: number[] = [];
  for (let i = 0; i < n; i++) if (counts[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) { lengths[used[0]] = 1; return lengths; }
  // Huffman tree via the two-queue method; record raw leaf depths.
  const leaves = used
    .map((sym) => ({ w: counts[sym], sym, left: null as any, right: null as any }))
    .sort((a, b) => a.w - b.w || a.sym - b.sym);
  const internal: typeof leaves = [];
  let li = 0;
  const next = (): any => {
    const a = li < leaves.length ? leaves[li] : null;
    const b = internal.length ? internal[0] : null;
    if (a && (!b || a.w <= b.w)) { li++; return a; }
    return internal.shift();
  };
  while ((leaves.length - li) + internal.length > 1) {
    const a = next();
    const b = next();
    internal.push({ w: a.w + b.w, sym: -1, left: a, right: b });
  }
  const root = next();
  const walk = (node: any, depth: number) => {
    if (node.sym >= 0) { lengths[node.sym] = Math.min(depth, maxBits); return; }
    walk(node.left, depth + 1);
    walk(node.right, depth + 1);
  };
  walk(root, 0);
  // Exact Kraft repair in integer units of 2^-maxBits.
  const MAX = 1 << maxBits;
  let S = 0;
  for (const s of used) S += 1 << (maxBits - lengths[s]);
  let guard = 0;
  while (S > MAX && guard++ < 1000000) {
    // Lengthen the least frequent symbol whose step does not overshoot; else the smallest step available.
    let best = -1;
    let bestDec = 0;
    let fallback = -1;
    let fallbackDec = Infinity;
    for (const s of used) {
      if (lengths[s] >= maxBits) continue;
      const dec = 1 << (maxBits - lengths[s] - 1);
      if (dec < fallbackDec) { fallbackDec = dec; fallback = s; }
      if (dec <= S - MAX && (best < 0 || counts[s] < counts[best] || (counts[s] === counts[best] && dec > bestDec))) {
        best = s; bestDec = dec;
      }
    }
    const pick = best >= 0 ? best : fallback;
    if (pick < 0) break;
    S -= 1 << (maxBits - lengths[pick] - 1);
    lengths[pick]++;
  }
  while (S < MAX && guard++ < 1000000) {
    // Shorten the most frequent symbol with length > 1 whose step does not overshoot.
    let best = -1;
    let fallback = -1;
    let fallbackInc = Infinity;
    for (const s of used) {
      if (lengths[s] <= 1) continue;
      const inc = 1 << (maxBits - lengths[s]);
      if (inc < fallbackInc) { fallbackInc = inc; fallback = s; }
      if (inc <= MAX - S && (best < 0 || counts[s] > counts[best])) best = s;
    }
    const pick = best >= 0 ? best : fallback;
    if (pick < 0) break;
    S += 1 << (maxBits - lengths[pick]);
    lengths[pick]--;
  }
  return lengths;
}

/** True when the lengths form a complete prefix code (Kraft sum exactly 1) over at least two symbols. */
function kraftComplete(lengths: Int32Array, maxBits: number): boolean {
  let used = 0;
  let S = 0;
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) { used++; S += 1 << (maxBits - lengths[i]); }
  }
  return used >= 2 && S === (1 << maxBits);
}

/** Canonical codes from lengths. Returns [codes, maxBits]. */
function canonicalCodes(lengths: Int32Array): Int32Array {
  const codes = new Int32Array(lengths.length);
  const blCount = new Int32Array(16);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l > 0) codes[i] = nextCode[l]++;
  }
  return codes;
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

class BitWriter {
  buf: Uint8Array;
  at = 0;
  bitBuf = 0;
  bitCnt = 0;
  constructor(capacity: number) { this.buf = new Uint8Array(capacity); }
  bits(value: number, count: number): void {
    this.bitBuf |= (value << this.bitCnt) >>> 0;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      if (this.at >= this.buf.length) {
        const bigger = new Uint8Array(this.buf.length * 2);
        bigger.set(this.buf);
        this.buf = bigger;
      }
      this.buf[this.at++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
    this.bitBuf &= (1 << this.bitCnt) - 1;
  }
  finish(): Uint8Array {
    if (this.bitCnt > 0) {
      if (this.at >= this.buf.length) {
        const bigger = new Uint8Array(this.buf.length + 1);
        bigger.set(this.buf);
        this.buf = bigger;
      }
      this.buf[this.at++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
    return this.buf.subarray(0, this.at);
  }
}

// ---------------- Match finding ----------------
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;

function hash4(data: Uint8Array, i: number): number {
  const v = (data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2];
  return (Math.imul(v, 0x9e3779b1) >>> (32 - HASH_BITS)) & (HASH_SIZE - 1);
}

/** Build a match-length function for one buffer (word-at-a-time compares, alignment handled once). */
function makeMatcher(data: Uint8Array): (a: number, b: number, maxLen: number) => number {
  const n = data.length;
  if ((data.byteOffset & 3) === 0 && n >= 8) {
    const u32 = new Uint32Array(data.buffer, data.byteOffset, n >> 2);
    const nWords = u32.length;
    const wordLimit = nWords * 4; // word compares only where both reads stay inside complete words
    return (a: number, b: number, maxLen: number): number => {
      let len = 0;
      const sa = (a & 3) << 3;
      const sb = (b & 3) << 3;
      let ia = a >> 2;
      let ib = b >> 2;
      if (sa === 0 && sb === 0) {
        while (len + 4 <= maxLen && a + len + 4 <= wordLimit && b + len + 4 <= wordLimit) {
          if (u32[ia] !== u32[ib]) break;
          ia++; ib++; len += 4;
        }
      } else if (sb === 0) {
        while (len + 4 <= maxLen && a + len + 4 <= wordLimit && b + len + 4 <= wordLimit) {
          const wa = ((u32[ia] >>> sa) | (ia + 1 < nWords ? u32[ia + 1] << (32 - sa) : 0)) >>> 0;
          if (wa !== u32[ib]) break;
          ia++; ib++; len += 4;
        }
      } else if (sa === 0) {
        while (len + 4 <= maxLen && a + len + 4 <= wordLimit && b + len + 4 <= wordLimit) {
          const wb = ((u32[ib] >>> sb) | (ib + 1 < nWords ? u32[ib + 1] << (32 - sb) : 0)) >>> 0;
          if (u32[ia] !== wb) break;
          ia++; ib++; len += 4;
        }
      } else {
        while (len + 4 <= maxLen && a + len + 4 <= wordLimit && b + len + 4 <= wordLimit) {
          const wa = ((u32[ia] >>> sa) | (ia + 1 < nWords ? u32[ia + 1] << (32 - sa) : 0)) >>> 0;
          const wb = ((u32[ib] >>> sb) | (ib + 1 < nWords ? u32[ib + 1] << (32 - sb) : 0)) >>> 0;
          if (wa !== wb) break;
          ia++; ib++; len += 4;
        }
      }
      while (len < maxLen && data[a + len] === data[b + len]) len++;
      return len;
    };
  }
  return (a: number, b: number, maxLen: number): number => {
    let len = 0;
    while (len < maxLen && data[a + len] === data[b + len]) len++;
    return len;
  };
}

// One LZ77 token stream: parallel arrays.
interface Parse {
  kind: Uint8Array; // 0 literal, 1 match
  lit: Uint8Array; // literal byte when kind 0
  len: Int32Array; // match length when kind 1
  dist: Int32Array; // match distance when kind 1
  count: number;
}

function newParse(capacity: number): Parse {
  return {
    kind: new Uint8Array(capacity),
    lit: new Uint8Array(capacity),
    len: new Int32Array(capacity),
    dist: new Int32Array(capacity),
    count: 0,
  };
}

interface MatchStore {
  len1: Uint16Array; // longest match length at each position (0 when < 3)
  dist1: Uint16Array; // its distance
  len2: Uint16Array; // longest near-distance (<= 1024) match when it differs from the longest
  dist2: Uint16Array;
}

/** One forward pass over the data recording, per position, the longest match and the longest near match. */
function buildStore(data: Uint8Array, maxCand: number): MatchStore {
  const n = data.length;
  const matchLength = makeMatcher(data);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(Math.max(n, 1)).fill(-1);
  const store: MatchStore = {
    len1: new Uint16Array(n),
    dist1: new Uint16Array(n),
    len2: new Uint16Array(n),
    dist2: new Uint16Array(n),
  };
  // Hot distances: the distances that most often give the longest match (in screenshots, the row stride).
  // Probed directly at every position, since chain walks drown in same-row candidates before reaching them.
  const distFreq = new Int32Array(32769);
  const hot: number[] = [];
  const hotFreq: number[] = [];
  const noteBest = (dist: number) => {
    if (dist === 0) return;
    const f = ++distFreq[dist];
    const at = hot.indexOf(dist);
    if (at >= 0) { hotFreq[at] = f; return; }
    if (hot.length < 4) { hot.push(dist); hotFreq.push(f); return; }
    let minAt = 0;
    for (let q = 1; q < 4; q++) if (hotFreq[q] < hotFreq[minAt]) minAt = q;
    if (f > hotFreq[minAt]) { hot[minAt] = dist; hotFreq[minAt] = f; }
  };
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) {
      const h = hash4(data, i);
      prev[i] = head[h];
      head[h] = i;
    }
    if (i + 2 >= n) continue;
    const maxLen = Math.min(258, n - i);
    // A long match found earlier seeds its own continuation: position i may already hold a valid match.
    const seedLen = store.len1[i];
    const seedDist = store.dist1[i];
    let bestLen = seedLen;
    let bestDist = seedDist;
    let nearLen = 0;
    let nearDist = 0;
    if (bestLen >= 3 && bestDist <= 1024) { nearLen = bestLen; nearDist = bestDist; }
    const probeDist = (dist: number) => {
      if (dist <= 0 || dist > i) return;
      // Only a match longer than the current best helps; check the byte just past it first.
      if (bestLen >= 3 && data[i - dist + bestLen] !== data[i + bestLen]) return;
      // Capped compare: a probe far past the current best is recorded at the cap (still a valid match);
      // the next positions' probes extend it further if it truly runs on.
      const l = matchLength(i - dist, i, Math.min(maxLen, Math.max(bestLen + 24, 64)));
      if (l >= 3) {
        if (l > bestLen || (l === bestLen && dist < bestDist)) { bestLen = l; bestDist = dist; }
        if (dist <= 1024 && (l > nearLen || (l === nearLen && dist < nearDist))) { nearLen = l; nearDist = dist; }
      }
    };
    // The previous position's best distance often continues here (rows repeat): try it first, then the
    // hot distances seen so far.
    const prevDist = i > 0 ? store.dist1[i - 1] : 0;
    if (prevDist > 0) probeDist(prevDist);
    for (let q = 0; q < hot.length; q++) if (hot[q] !== prevDist) probeDist(hot[q]);
    // Chain walk, tiered by what the seeds and probes already found: a position already holding a long
    // match rarely gains from a full walk, and screenshots are full of such positions.
    const budget0 = bestLen >= 48 ? 0 : bestLen >= 20 ? Math.min(maxCand, 6) : bestLen >= 10 ? Math.min(maxCand, 14) : maxCand;
    if (budget0 > 0) {
      let cand = prev[i];
      let tried = 0;
      let budget = budget0;
      while (cand >= 0 && tried < budget) {
        const dist = i - cand;
        if (dist > 32768) break;
        const near = dist <= 1024;
        const bar = near ? Math.max(bestLen, nearLen) : bestLen;
        if (bar < 3 || data[cand + bar] === data[i + bar]) {
          const l = matchLength(cand, i, Math.min(maxLen, Math.max(bar + 64, 96)));
          if (l >= 3) {
            if (l > bestLen || (l === bestLen && dist < bestDist)) { bestLen = l; bestDist = dist; }
            if (near && (l > nearLen || (l === nearLen && dist < nearDist))) { nearLen = l; nearDist = dist; }
            if (bestLen >= maxLen) break;
            if (bestLen >= 128) budget = Math.min(budget, tried + 4);
            else if (bestLen >= 32) budget = Math.min(budget, tried + 16);
          }
        }
        cand = prev[cand];
        tried++;
        if (tried === 48 && bestLen <= 6) break;
        if (tried === 16 && bestLen >= 16) budget = Math.min(budget, tried + 8);
      }
    }
    if (bestLen >= 3) {
      noteBest(bestDist);
      store.len1[i] = bestLen;
      store.dist1[i] = bestDist;
      if (nearLen >= 3 && nearDist !== bestDist) {
        store.len2[i] = nearLen;
        store.dist2[i] = nearDist;
      }
      // Seed the continuation of a long match: position i+j inherits length bestLen-j at the same
      // distance. Only a match found at this very position needs seeding; an inherited one was already
      // seeded by the fill that produced it.
      if (bestLen >= 16 && (bestLen > seedLen || bestDist !== seedDist)) {
        const d = bestDist;
        const lim = Math.min(bestLen - 1, n - 1 - i);
        for (let j = 1; j <= lim; j++) {
          const v = bestLen - j;
          if (v <= store.len1[i + j]) break;
          store.len1[i + j] = v;
          store.dist1[i + j] = d;
        }
      }
    }
  }
  return store;
}

/** Greedy parse with lazy evaluation over the store, used to seed symbol statistics. */
function greedyParse(data: Uint8Array, store: MatchStore): Parse {
  const n = data.length;
  const parse = newParse(Math.max(n, 1));
  let i = 0;
  while (i < n) {
    const L = store.len1[i];
    if (L >= 3) {
      const nextL = i + 1 < n ? store.len1[i + 1] : 0;
      if (nextL > L) {
        parse.kind[parse.count] = 0;
        parse.lit[parse.count] = data[i];
        parse.count++;
        i++;
        continue;
      }
      parse.kind[parse.count] = 1;
      parse.len[parse.count] = L;
      parse.dist[parse.count] = store.dist1[i];
      parse.count++;
      i += L;
    } else {
      parse.kind[parse.count] = 0;
      parse.lit[parse.count] = data[i];
      parse.count++;
      i++;
    }
  }
  return parse;
}

/** Optimal (shortest-path) parse under the given per-symbol bit costs (fixed point, 1/256 bit), store-driven. */
function optimalParse(data: Uint8Array, store: MatchStore, litCost: Int32Array, lenCost: Int32Array, distCost: Int32Array): Parse {
  const n = data.length;
  const dp = new Int32Array(n + 1);
  const choiceLen = new Int32Array(n + 1); // 0 = literal
  const choiceDist = new Int32Array(n + 1);
  for (let i = 1; i <= n; i++) dp[i] = 0x3fffffff;
  dp[0] = 0;
  for (let i = 0; i < n; i++) {
    const base = dp[i];
    if (base + litCost[data[i]] < dp[i + 1]) {
      dp[i + 1] = base + litCost[data[i]];
      choiceLen[i + 1] = 0;
    }
    const L1 = store.len1[i];
    if (L1 >= 3) {
      const dc = distCost[store.dist1[i]];
      const full = base + dc + lenCost[L1];
      if (full < dp[i + L1]) { dp[i + L1] = full; choiceLen[i + L1] = L1; choiceDist[i + L1] = store.dist1[i]; }
      const cap = Math.min(L1 - 1, 20);
      for (let l = 3; l <= cap; l++) {
        const c = base + dc + lenCost[l];
        if (c < dp[i + l]) { dp[i + l] = c; choiceLen[i + l] = l; choiceDist[i + l] = store.dist1[i]; }
      }
      for (let s = 0; s < 29; s++) {
        const l = LEN_BASE[s];
        if (l > 20 && l < L1) {
          const c = base + dc + lenCost[l];
          if (c < dp[i + l]) { dp[i + l] = c; choiceLen[i + l] = l; choiceDist[i + l] = store.dist1[i]; }
        }
      }
      const L2 = store.len2[i];
      if (L2 >= 3) {
        const dc2 = distCost[store.dist2[i]];
        const c2 = base + dc2 + lenCost[L2];
        if (c2 < dp[i + L2]) { dp[i + L2] = c2; choiceLen[i + L2] = L2; choiceDist[i + L2] = store.dist2[i]; }
        if (L2 > 4) {
          const l = L2 - 1;
          const c3 = base + dc2 + lenCost[l];
          if (c3 < dp[i + l]) { dp[i + l] = c3; choiceLen[i + l] = l; choiceDist[i + l] = store.dist2[i]; }
        }
      }
    }
  }
  // Reconstruct.
  const parse = newParse(Math.max(n, 1));
  const stackLen: number[] = [];
  const stackDist: number[] = [];
  let pos = n;
  while (pos > 0) {
    const L = choiceLen[pos];
    if (L === 0) { stackLen.push(-1); stackDist.push(data[pos - 1]); pos -= 1; }
    else { stackLen.push(L); stackDist.push(choiceDist[pos]); pos -= L; }
  }
  for (let s = stackLen.length - 1; s >= 0; s--) {
    const L = stackLen[s];
    if (L < 0) {
      parse.kind[parse.count] = 0;
      parse.lit[parse.count] = stackDist[s];
    } else {
      parse.kind[parse.count] = 1;
      parse.len[parse.count] = L;
      parse.dist[parse.count] = stackDist[s];
    }
    parse.count++;
  }
  return parse;
}

function countsOf(parse: Parse, start = 0, end = parse.count): { litCounts: Int32Array; distCounts: Int32Array } {
  const litCounts = new Int32Array(286);
  const distCounts = new Int32Array(30);
  for (let t = start; t < end; t++) {
    if (parse.kind[t] === 0) litCounts[parse.lit[t]]++;
    else {
      litCounts[257 + LEN_SYM[parse.len[t]]]++;
      distCounts[DIST_SYM[parse.dist[t]]]++;
    }
  }
  litCounts[256] = 1;
  return { litCounts, distCounts };
}

// ---------------- Emission ----------------
function costsFromLengths(litLengths: Int32Array, distLengths: Int32Array): { litCost: Int32Array; lenCost: Int32Array; distCost: Int32Array } {
  // Fixed-point costs at 1/256 bit: symbol cost = code length (+ extra bits) in bits.
  const litCost = new Int32Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = (litLengths[i] || 32) << 8;
  const lenCost = new Int32Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = LEN_SYM[l];
    lenCost[l] = ((litLengths[257 + s] || 32) + LEN_EXTRA[s]) << 8;
  }
  const distCost = new Int32Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = DIST_SYM[d];
    distCost[d] = ((distLengths[s] || 32) + DIST_EXTRA[s]) << 8;
  }
  return { litCost, lenCost, distCost };
}

function fixedLengths(): { lit: Int32Array; dist: Int32Array } {
  const lit = new Int32Array(288);
  for (let i = 0; i < 288; i++) lit[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  const dist = new Int32Array(32).fill(5);
  return { lit, dist };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Exact bit cost of the dynamic header for the given length sets, plus the RLE symbol counts. */
function dynamicHeader(parse: Parse, litLengths: Int32Array, distLengths: Int32Array): { bits: number; hlit: number; hdist: number; clLengths: Int32Array; seq: { sym: number; extra: number; extraBits: number }[]; clValid: boolean } {
  // Trim trailing zero lengths (keep at least 1 dist length; HLIT at least 257).
  let hlit = 288;
  while (hlit > 257 && litLengths[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLengths[hdist - 1] === 0) hdist--;
  const seqRaw: number[] = [];
  for (let i = 0; i < hlit; i++) seqRaw.push(litLengths[i]);
  for (let i = 0; i < hdist; i++) seqRaw.push(distLengths[i]);
  // RLE encode.
  const seq: { sym: number; extra: number; extraBits: number }[] = [];
  const clCounts = new Int32Array(19);
  let i = 0;
  while (i < seqRaw.length) {
    const v = seqRaw[i];
    let run = 1;
    while (i + run < seqRaw.length && seqRaw[i + run] === v) run++;
    i += run;
    if (v === 0) {
      while (run >= 11) { const take = Math.min(run, 138); seq.push({ sym: 18, extra: take - 11, extraBits: 7 }); clCounts[18]++; run -= take; }
      while (run >= 3) { const take = Math.min(run, 10); seq.push({ sym: 17, extra: take - 3, extraBits: 3 }); clCounts[17]++; run -= take; }
      while (run > 0) { seq.push({ sym: 0, extra: 0, extraBits: 0 }); clCounts[0]++; run--; }
    } else {
      seq.push({ sym: v, extra: 0, extraBits: 0 });
      clCounts[v]++;
      run--;
      while (run >= 3) { const take = Math.min(run, 6); seq.push({ sym: 16, extra: take - 3, extraBits: 2 }); clCounts[16]++; run -= take; }
      while (run > 0) { seq.push({ sym: v, extra: 0, extraBits: 0 }); clCounts[v]++; run--; }
    }
  }
  let usedClKinds = 0;
  for (let i = 0; i < 19; i++) if (clCounts[i] > 0) usedClKinds++;
  if (usedClKinds === 1) {
    for (let i = 0; i < 19; i++) if (clCounts[i] === 0) { clCounts[i] = 1; break; }
  }
  const clLengths = codeLengthsFromCounts(clCounts, 7);
  // HCLEN: trailing zeros in the permuted order, at least 4 codes.
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 14 + hclen * 3;
  for (const s of seq) bits += clLengths[s.sym] + s.extraBits;
  return { bits, hlit, hdist, clLengths, seq, clValid: kraftComplete(clLengths, 7) };
}

interface BlockPlan {
  start: number;
  end: number;
  litLengths: Int32Array;
  distLengths: Int32Array;
  dynamic: boolean;
  hdr: ReturnType<typeof dynamicHeader> | null;
  bits: number;
}

/** Plan one block over tokens [start, end): its own Huffman lengths, dynamic when valid and smaller. */
function planBlock(parse: Parse, start: number, end: number): BlockPlan {
  const { litCounts, distCounts } = countsOf(parse, start, end);
  let usedDistKinds = 0;
  for (let i = 0; i < 30; i++) if (distCounts[i] > 0) usedDistKinds++;
  if (usedDistKinds === 1) {
    for (let i = 0; i < 30; i++) if (distCounts[i] === 0) { distCounts[i] = 1; break; }
  }
  const litLengths = codeLengthsFromCounts(litCounts, 15);
  const distLengthsFull = codeLengthsFromCounts(distCounts, 15);
  const distLengths = new Int32Array(32);
  for (let i = 0; i < 30; i++) distLengths[i] = distLengthsFull[i];
  const litFull = new Int32Array(288);
  for (let i = 0; i < 286; i++) litFull[i] = litLengths[i];
  const hdr = dynamicHeader(parse, litFull, distLengths);
  const dynOk = kraftComplete(litFull, 15) && kraftComplete(distLengths, 15) && hdr.clValid;
  const dynBits = dynOk ? 3 + hdr.bits + parseBitSize(parse, litFull, distLengths, start, end) : Infinity;
  const fx = fixedLengths();
  const fixBits = 3 + parseBitSize(parse, fx.lit, fx.dist, start, end);
  if (dynBits <= fixBits) return { start, end, litLengths: litFull, distLengths, dynamic: true, hdr, bits: dynBits };
  return { start, end, litLengths: fx.lit, distLengths: fx.dist, dynamic: false, hdr: null, bits: fixBits };
}

function emitBlock(w: BitWriter, parse: Parse, plan: BlockPlan, bfinal: boolean): void {
  const { litLengths, distLengths } = plan;
  const litCodesRaw = canonicalCodes(litLengths);
  const distCodesRaw = canonicalCodes(distLengths);
  const litCodes = new Int32Array(288);
  const distCodes = new Int32Array(32);
  for (let i = 0; i < 288; i++) litCodes[i] = litLengths[i] ? reverseBits(litCodesRaw[i], litLengths[i]) : 0;
  for (let i = 0; i < 32; i++) distCodes[i] = distLengths[i] ? reverseBits(distCodesRaw[i], distLengths[i]) : 0;
  w.bits(bfinal ? 1 : 0, 1);
  if (plan.dynamic && plan.hdr) {
    const hdr = plan.hdr;
    w.bits(2, 2);
    w.bits(hdr.hlit - 257, 5);
    w.bits(hdr.hdist - 1, 5);
    const clCodesRaw = canonicalCodes(hdr.clLengths);
    const clCodes = new Int32Array(19);
    for (let i = 0; i < 19; i++) clCodes[i] = hdr.clLengths[i] ? reverseBits(clCodesRaw[i], hdr.clLengths[i]) : 0;
    let hclen = 19;
    while (hclen > 4 && hdr.clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
    w.bits(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) w.bits(hdr.clLengths[CL_ORDER[i]], 3);
    for (const s of hdr.seq) {
      w.bits(clCodes[s.sym], hdr.clLengths[s.sym]);
      if (s.extraBits) w.bits(s.extra, s.extraBits);
    }
  } else {
    w.bits(1, 2);
  }
  for (let t = plan.start; t < plan.end; t++) {
    if (parse.kind[t] === 0) {
      const lit = parse.lit[t];
      w.bits(litCodes[lit], litLengths[lit]);
    } else {
      const L = parse.len[t];
      const ls = LEN_SYM[L];
      w.bits(litCodes[257 + ls], litLengths[257 + ls]);
      if (LEN_EXTRA[ls]) w.bits(LEN_SYM_EXTRA[L], LEN_EXTRA[ls]);
      const d = parse.dist[t];
      const ds = DIST_SYM[d];
      w.bits(distCodes[ds], distLengths[ds]);
      if (DIST_EXTRA[ds]) w.bits(DIST_SYM_EXTRA[d], DIST_EXTRA[ds]);
    }
  }
  w.bits(litCodes[256], litLengths[256]);
}

/** Emit the parse as `blockCount` blocks split at even byte boundaries; returns the bytes. */
function emitBlocks(parse: Parse, dataLength: number, blockCount: number): Uint8Array {
  // Token byte offsets.
  const plans: BlockPlan[] = [];
  if (blockCount <= 1 || parse.count === 0) {
    plans.push(planBlock(parse, 0, parse.count));
  } else {
    let start = 0;
    let byteAt = 0;
    let block = 1;
    let target = Math.ceil(dataLength / blockCount);
    for (let t = 0; t < parse.count; t++) {
      const span = parse.kind[t] === 0 ? 1 : parse.len[t];
      if (block < blockCount && byteAt + span > target && byteAt > 0) {
        plans.push(planBlock(parse, start, t));
        start = t;
        block++;
        target = Math.ceil((dataLength * block) / blockCount);
      }
      byteAt += span;
    }
    plans.push(planBlock(parse, start, parse.count));
  }
  const w = new BitWriter(Math.max(1024, dataLength >> 1));
  plans.forEach((plan, i) => emitBlock(w, parse, plan, i === plans.length - 1));
  return w.finish();
}

/** Exact total bits of the cheapest plan among the given block counts (emits nothing). */
function bestBlockBits(parse: Parse, dataLength: number, blockCounts: number[]): { bits: number; count: number } {
  let best = { bits: Infinity, count: 1 };
  for (const bc of blockCounts) {
    // Recompute plans to total their bits (planning is pure).
    const saved = emitBlocksDryRun(parse, dataLength, bc);
    if (saved < best.bits) best = { bits: saved, count: bc };
  }
  return best;
}

function emitBlocksDryRun(parse: Parse, dataLength: number, blockCount: number): number {
  let total = 0;
  if (blockCount <= 1 || parse.count === 0) return planBlock(parse, 0, parse.count).bits;
  let start = 0;
  let byteAt = 0;
  let block = 1;
  let target = Math.ceil(dataLength / blockCount);
  for (let t = 0; t < parse.count; t++) {
    const span = parse.kind[t] === 0 ? 1 : parse.len[t];
    if (block < blockCount && byteAt + span > target && byteAt > 0) {
      total += planBlock(parse, start, t).bits;
      start = t;
      block++;
      target = Math.ceil((dataLength * block) / blockCount);
    }
    byteAt += span;
  }
  total += planBlock(parse, start, parse.count).bits;
  return total;
}

function parseBitSize(parse: Parse, litLengths: Int32Array, distLengths: Int32Array, start = 0, end = parse.count): number {
  let bits = 0;
  for (let t = start; t < end; t++) {
    if (parse.kind[t] === 0) bits += litLengths[parse.lit[t]];
    else {
      const ls = LEN_SYM[parse.len[t]];
      const ds = DIST_SYM[parse.dist[t]];
      bits += litLengths[257 + ls] + LEN_EXTRA[ls] + distLengths[ds] + DIST_EXTRA[ds];
    }
  }
  return bits + litLengths[256];
}

/** Compress data into a raw DEFLATE stream with an optimal-parse, iterated cost model. */
export function deflateOptimal(data: Uint8Array, opts: DeflateOptions): Uint8Array {
  const store = buildStore(data, opts.maxCandidates);
  const greedy = greedyParse(data, store);
  let parse = greedy;
  for (let iter = 0; iter < opts.iterations; iter++) {
    const { litCounts, distCounts } = countsOf(parse);
    let usedDistKinds = 0;
    for (let i = 0; i < 30; i++) if (distCounts[i] > 0) usedDistKinds++;
    if (usedDistKinds === 1) {
      for (let i = 0; i < 30; i++) if (distCounts[i] === 0) { distCounts[i] = 1; break; }
    }
    const litLengths = codeLengthsFromCounts(litCounts, 15);
    const distLengthsFull = codeLengthsFromCounts(distCounts, 15);
    const distLengths = new Int32Array(32);
    for (let i = 0; i < 30; i++) distLengths[i] = distLengthsFull[i];
    const litFull = new Int32Array(288);
    for (let i = 0; i < 286; i++) litFull[i] = litLengths[i];
    const { litCost, lenCost, distCost } = costsFromLengths(litFull, distLengths);
    parse = optimalParse(data, store, litCost, lenCost, distCost);
  }
  // Choose the parse and block count by exact planned bits, then emit once. The greedy parse is the
  // safety fallback if an optimal parse ever planned worse (it should not).
  const blockCounts = [1, 2, 4, 8, 16, 32];
  let bestBits = Infinity;
  let bestParse = greedy;
  let bestCount = 1;
  for (const p of [greedy, parse]) {
    for (const bc of blockCounts) {
      const bits = emitBlocksDryRun(p, data.length, bc);
      if (bits < bestBits) { bestBits = bits; bestParse = p; bestCount = bc; }
    }
  }
  return emitBlocks(bestParse, data.length, bestCount);
}

/** Wrap a raw deflate stream as a zlib stream (what a PNG IDAT holds). */
export function zlibWrap(deflate: Uint8Array, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(deflate.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(deflate, 2);
  // Adler-32 of the uncompressed data.
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521;
    b %= 65521;
  }
  const adler = ((b << 16) | a) >>> 0;
  const at = 2 + deflate.length;
  out[at] = (adler >>> 24) & 0xff;
  out[at + 1] = (adler >>> 16) & 0xff;
  out[at + 2] = (adler >>> 8) & 0xff;
  out[at + 3] = adler & 0xff;
  return out;
}