// Barcodes and QR codes drawn without any extra library.
//   code128(text)  -> Code 128 (set B, printable ASCII): list of bar/space widths, starting with a bar.
//   qr(text)       -> QR code (byte mode, error correction level M, versions 1-10: up to 213 bytes): square matrix of booleans.
// Both are checked in test/codes.test.js (structure, and decoded by a real reader when one is installed).
const CODE128 = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112'];
const START_B = 104;

function code128(value) {
  const input = String(value);
  if (!input || input.length > 48) throw new Error('A barcode holds 1-48 characters.');
  const values = [START_B];
  for (const ch of input) {
    const n = ch.charCodeAt(0);
    if (n < 32 || n > 126) throw new Error('A barcode can hold letters, digits and common signs only.');
    values.push(n - 32);
  }
  let sum = values[0];
  for (let i = 1; i < values.length; i += 1) sum += values[i] * i;
  values.push(sum % 103, 106);
  return values.flatMap((v) => [...CODE128[v]].map(Number));
}

/* ---------- QR ---------- */
// Level M: [error-correction codewords per block, blocks of the first kind, data codewords each, blocks of the second kind, data codewords each]
const QR_M = { 1: [10, 1, 16, 0, 0], 2: [16, 1, 28, 0, 0], 3: [26, 1, 44, 0, 0], 4: [18, 2, 32, 0, 0], 5: [24, 2, 43, 0, 0], 6: [16, 4, 27, 0, 0], 7: [18, 4, 31, 0, 0], 8: [22, 2, 38, 2, 39], 9: [22, 3, 36, 2, 37], 10: [26, 4, 43, 1, 44] };
const ALIGN = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50] };

const EXP = new Array(512); const LOG = new Array(256);
for (let i = 0, x = 1; i < 255; i += 1) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255];
const gmul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function reedSolomon(data, count) {
  let generator = [1];
  for (let i = 0; i < count; i += 1) {
    const next = new Array(generator.length + 1).fill(0);
    generator.forEach((c, j) => { next[j] ^= c; next[j + 1] ^= gmul(c, EXP[i]); });
    generator = next;
  }
  const rest = new Array(count).fill(0);
  for (const byte of data) {
    const factor = byte ^ rest.shift();
    rest.push(0);
    generator.slice(1).forEach((c, i) => { rest[i] ^= gmul(c, factor); });
  }
  return rest;
}

function qrCodewords(bytes, version) {
  const [ecCount, n1, d1, n2, d2] = QR_M[version];
  const capacity = n1 * d1 + n2 * d2;
  const bits = [];
  const put = (value, length) => { for (let i = length - 1; i >= 0; i -= 1) bits.push((value >> i) & 1); };
  put(0b0100, 4); put(bytes.length, version < 10 ? 8 : 16);
  bytes.forEach((b) => put(b, 8));
  put(0, Math.min(4, capacity * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad);
  const blocks = [];
  let at = 0;
  for (const [count, size] of [[n1, d1], [n2, d2]]) for (let i = 0; i < count; i += 1) { blocks.push(data.slice(at, at + size)); at += size; }
  const ecs = blocks.map((block) => reedSolomon(block, ecCount));
  const out = [];
  for (let i = 0; i < Math.max(d1, d2); i += 1) blocks.forEach((block) => { if (i < block.length) out.push(block[i]); });
  for (let i = 0; i < ecCount; i += 1) ecs.forEach((ec) => out.push(ec[i]));
  return out;
}

const bch = (value, poly, bitsLength) => {
  let v = value << bitsLength;
  const top = (n) => 31 - Math.clz32(n);
  while (v && top(v) >= top(poly)) v ^= poly << (top(v) - top(poly));
  return v;
};
const MASKS = [(r, c) => (r + c) % 2 === 0, (r) => r % 2 === 0, (r, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0, (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0, (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0];

function qrMatrix(codewords, version, mask) {
  const size = 17 + version * 4;
  const m = Array.from({ length: size }, () => new Array(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (r, c, dark) => { if (r >= 0 && c >= 0 && r < size && c < size) { m[r][c] = dark; fixed[r][c] = true; } };
  const finder = (r0, c0) => { for (let r = -1; r <= 7; r += 1) for (let c = -1; c <= 7; c += 1) set(r0 + r, c0 + c, r >= 0 && r <= 6 && c >= 0 && c <= 6 && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4))); };
  finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
  for (let i = 8; i < size - 8; i += 1) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  const marks = ALIGN[version];
  marks.forEach((r) => marks.forEach((c) => {
    if ((r === 6 && c === 6) || (r === 6 && c === marks[marks.length - 1]) || (c === 6 && r === marks[marks.length - 1])) return;
    for (let dr = -2; dr <= 2; dr += 1) for (let dc = -2; dc <= 2; dc += 1) set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
  }));
  // Reserve the format and version areas; they are filled in below.
  for (let i = 0; i < 9; i += 1) { fixed[8][i] = true; fixed[i][8] = true; }
  for (let i = 0; i < 8; i += 1) { fixed[8][size - 1 - i] = true; fixed[size - 1 - i][8] = true; }
  set(size - 8, 8, true);
  if (version >= 7) for (let i = 0; i < 6; i += 1) for (let j = 0; j < 3; j += 1) { fixed[i][size - 11 + j] = true; fixed[size - 11 + j][i] = true; }
  // Data, zig-zag from the bottom right.
  const bits = [];
  codewords.forEach((b) => { for (let i = 7; i >= 0; i -= 1) bits.push((b >> i) & 1); });
  let index = 0; let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (const c of [col, col - 1]) {
        if (fixed[r][c]) continue;
        const bit = index < bits.length ? bits[index] === 1 : false;
        index += 1;
        m[r][c] = bit !== MASKS[mask](r, c);
      }
    }
    upward = !upward;
  }
  // Format information (level M = 00, then the mask) and version information.
  const format = ((0b00 << 3) | mask);
  const formatBits = ((format << 10) | bch(format, 0x537, 10)) ^ 0x5412;
  const f = (i) => ((formatBits >> i) & 1) === 1;
  for (let i = 0; i <= 5; i += 1) m[i][8] = f(i);
  m[7][8] = f(6); m[8][8] = f(7); m[8][7] = f(8);
  for (let i = 9; i < 15; i += 1) m[8][14 - i] = f(i);
  for (let i = 0; i < 8; i += 1) m[8][size - 1 - i] = f(i);
  for (let i = 8; i < 15; i += 1) m[size - 15 + i][8] = f(i);
  if (version >= 7) {
    const info = (version << 12) | bch(version, 0x1f25, 12);
    for (let i = 0; i < 18; i += 1) { const dark = ((info >> i) & 1) === 1; m[Math.floor(i / 3)][size - 11 + (i % 3)] = dark; m[size - 11 + (i % 3)][Math.floor(i / 3)] = dark; }
  }
  return m;
}

function penalty(m) {
  const size = m.length; let score = 0;
  const run = (line) => {
    let s = 0; let count = 1;
    for (let i = 1; i <= line.length; i += 1) {
      if (i < line.length && line[i] === line[i - 1]) count += 1;
      else { if (count >= 5) s += 3 + (count - 5); count = 1; }
    }
    return s;
  };
  const pattern = [true, false, true, true, true, false, true, false, false, false, false];
  const finderLike = (line) => { let s = 0; for (let i = 0; i + 11 <= line.length; i += 1) { const w = line.slice(i, i + 11); if (w.every((v, k) => v === pattern[k]) || w.every((v, k) => v === pattern[10 - k])) s += 40; } return s; };
  for (let r = 0; r < size; r += 1) { score += run(m[r]) + finderLike(m[r]); const col = m.map((row) => row[r]); score += run(col) + finderLike(col); }
  for (let r = 0; r < size - 1; r += 1) for (let c = 0; c < size - 1; c += 1) if (m[r][c] === m[r][c + 1] && m[r][c] === m[r + 1][c] && m[r][c] === m[r + 1][c + 1]) score += 3;
  const dark = m.flat().filter(Boolean).length;
  score += Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10;
  return score;
}

function qr(value) {
  const bytes = [...Buffer.from(String(value), 'utf8')];
  if (!bytes.length) throw new Error('A QR code needs some text.');
  const version = Object.keys(QR_M).map(Number).find((v) => {
    const [, n1, d1, n2, d2] = QR_M[v];
    return bytes.length <= n1 * d1 + n2 * d2 - (v < 10 ? 2 : 3);
  });
  if (!version) throw new Error('That text is too long for a label QR code (213 bytes at most).');
  const words = qrCodewords(bytes, version);
  let best = null;
  for (let mask = 0; mask < 8; mask += 1) {
    const m = qrMatrix(words, version, mask);
    const score = penalty(m);
    if (!best || score < best.score) best = { m, score };
  }
  return best.m;
}

module.exports = { code128, qr };
