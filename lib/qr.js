// A small QR code encoder: byte mode, error correction level M, versions 1 to 10 (up to 213 bytes). It exists so the
// two-factor setup can draw its QR code on our own server: the secret key never goes to an outside QR service.
// Output is an inline SVG (no image file, no change to the Content-Security-Policy). Pure functions, no dependencies.

// Level M, per version: [error-correction codewords per block, blocks in group 1, data codewords per block in group 1,
// blocks in group 2, data codewords per block in group 2] and the alignment pattern centres.
const VERSIONS = {
  1: [10, 1, 16, 0, 0, []], 2: [16, 1, 28, 0, 0, [6, 18]], 3: [26, 1, 44, 0, 0, [6, 22]], 4: [18, 2, 32, 0, 0, [6, 26]],
  5: [24, 2, 43, 0, 0, [6, 30]], 6: [16, 4, 27, 0, 0, [6, 34]], 7: [18, 4, 31, 0, 0, [6, 22, 38]],
  8: [22, 2, 38, 2, 39, [6, 24, 42]], 9: [22, 3, 36, 2, 37, [6, 26, 46]], 10: [26, 4, 43, 1, 44, [6, 28, 50]]
};
const REMAINDER_BITS = { 1: 0, 2: 7, 3: 7, 4: 7, 5: 7, 6: 7, 7: 0, 8: 0, 9: 0, 10: 0 };

/* ---------- Reed-Solomon over GF(256), polynomial 0x11D ---------- */
const EXP = new Array(512); const LOG = new Array(256);
(() => { let x = 1; for (let i = 0; i < 255; i += 1) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; } for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255]; })();
const mul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

function generator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j += 1) { next[j] ^= poly[j]; next[j + 1] ^= mul(poly[j], EXP[i]); }
    poly = next;
  }
  return poly;
}

function remainder(data, degree) {
  const gen = generator(degree);
  const out = new Array(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ out.shift();
    out.push(0);
    for (let i = 0; i < degree; i += 1) out[i] ^= mul(gen[i + 1], factor);
  }
  return out;
}

/* ---------- data codewords ---------- */
function pickVersion(length) {
  for (let version = 1; version <= 10; version += 1) {
    const [, g1, d1, g2, d2] = VERSIONS[version];
    const capacityBits = (g1 * d1 + g2 * d2) * 8;
    const headerBits = 4 + (version <= 9 ? 8 : 16);
    if (headerBits + length * 8 <= capacityBits) return version;
  }
  throw new RangeError('Text is too long for the QR code (213 bytes at most).');
}

function dataCodewords(bytes, version) {
  const [, g1, d1, g2, d2] = VERSIONS[version];
  const total = g1 * d1 + g2 * d2;
  const bits = [];
  const push = (value, count) => { for (let i = count - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1); };
  push(0b0100, 4);
  push(bytes.length, version <= 9 ? 8 : 16);
  for (const byte of bytes) push(byte, 8);
  push(0, Math.min(4, total * 8 - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const words = [];
  for (let i = 0; i < bits.length; i += 8) words.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; words.length < total; pad = pad === 0xec ? 0x11 : 0xec) words.push(pad);
  return words;
}

// Splits into blocks, adds error correction to each and interleaves them as the standard requires.
function finalCodewords(words, version) {
  const [ec, g1, d1, g2, d2] = VERSIONS[version];
  const blocks = []; let at = 0;
  for (let i = 0; i < g1 + g2; i += 1) { const size = i < g1 ? d1 : d2; blocks.push(words.slice(at, at + size)); at += size; }
  const ecBlocks = blocks.map((block) => remainder(block, ec));
  const out = [];
  for (let i = 0; i < Math.max(d1, d2); i += 1) for (const block of blocks) if (i < block.length) out.push(block[i]);
  for (let i = 0; i < ec; i += 1) for (const block of ecBlocks) out.push(block[i]);
  return out;
}

/* ---------- the matrix ---------- */
const bit = (value, index) => ((value >>> index) & 1) === 1;

function build(version, codewords) {
  const size = 17 + 4 * version;
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const isFunction = Array.from({ length: size }, () => new Array(size).fill(false));
  const setFunction = (x, y, dark) => { modules[y][x] = dark; isFunction[y][x] = true; };

  for (let i = 0; i < size; i += 1) { setFunction(6, i, i % 2 === 0); setFunction(i, 6, i % 2 === 0); }
  const finder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy += 1) for (let dx = -4; dx <= 4; dx += 1) {
      const x = cx + dx; const y = cy + dy; const dist = Math.max(Math.abs(dx), Math.abs(dy));
      if (x >= 0 && x < size && y >= 0 && y < size) setFunction(x, y, dist !== 2 && dist !== 4);
    }
  };
  finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
  const centres = VERSIONS[version][5];
  centres.forEach((cy, i) => centres.forEach((cx, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === centres.length - 1) || (i === centres.length - 1 && j === 0)) return;
    for (let dy = -2; dy <= 2; dy += 1) for (let dx = -2; dx <= 2; dx += 1) setFunction(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }));

  const formatBits = (mask) => {
    const data = (0 << 3) | mask; // level M is 00
    let rem = data;
    for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    return ((data << 10) | rem) ^ 0x5412;
  };
  const drawFormat = (mask) => {
    const bits = formatBits(mask);
    for (let i = 0; i <= 5; i += 1) setFunction(8, i, bit(bits, i));
    setFunction(8, 7, bit(bits, 6)); setFunction(8, 8, bit(bits, 7)); setFunction(7, 8, bit(bits, 8));
    for (let i = 9; i < 15; i += 1) setFunction(14 - i, 8, bit(bits, i));
    for (let i = 0; i < 8; i += 1) setFunction(size - 1 - i, 8, bit(bits, i));
    for (let i = 8; i < 15; i += 1) setFunction(8, size - 15 + i, bit(bits, i));
    setFunction(8, size - 8, true);
  };
  drawFormat(0); // reserves the format areas before the data is placed
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const a = size - 11 + (i % 3); const b = Math.floor(i / 3);
      setFunction(a, b, bit(bits, i)); setFunction(b, a, bit(bits, i));
    }
  }

  // Data goes in two-column strips from the bottom right, upward then downward, skipping the timing column.
  let index = 0; const totalBits = codewords.length * 8 + REMAINDER_BITS[version];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j; const upward = ((right + 1) & 2) === 0; const y = upward ? size - 1 - vert : vert;
        if (!isFunction[y][x] && index < totalBits) {
          modules[y][x] = index < codewords.length * 8 ? bit(codewords[index >>> 3], 7 - (index & 7)) : false;
          index += 1;
        }
      }
    }
  }

  const MASKS = [
    (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
  ];
  const applyMask = (mask) => { for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) if (!isFunction[y][x] && MASKS[mask](x, y)) modules[y][x] = !modules[y][x]; };

  const penalty = () => {
    let score = 0;
    const lines = [];
    for (let y = 0; y < size; y += 1) lines.push(modules[y].map(Number).join(''));
    for (let x = 0; x < size; x += 1) lines.push(modules.map((row) => Number(row[x])).join(''));
    for (const line of lines) {
      for (const run of line.match(/0+|1+/g)) if (run.length >= 5) score += 3 + (run.length - 5);
      for (const pattern of ['10111010000', '00001011101']) for (let at = line.indexOf(pattern); at >= 0; at = line.indexOf(pattern, at + 1)) score += 40;
    }
    for (let y = 0; y < size - 1; y += 1) for (let x = 0; x < size - 1; x += 1) {
      const c = modules[y][x];
      if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) score += 3;
    }
    const dark = modules.reduce((sum, row) => sum + row.filter(Boolean).length, 0);
    score += (Math.ceil(Math.abs(dark * 20 - size * size * 10) / (size * size)) - 1) * 10;
    return score;
  };

  let best = 0; let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask += 1) {
    applyMask(mask); drawFormat(mask);
    const score = penalty();
    if (score < bestScore) { best = mask; bestScore = score; }
    applyMask(mask); // masks undo themselves
  }
  applyMask(best); drawFormat(best);
  return modules;
}

// The QR matrix (true = dark) for a text.
function encode(text) {
  const bytes = Buffer.from(String(text), 'utf8');
  const version = pickVersion(bytes.length);
  return build(version, finalCodewords(dataCodewords([...bytes], version), version));
}

// An inline SVG: white background, four-module quiet zone, dark modules as one path.
function toSvg(text, { label = 'QR code' } = {}) {
  const matrix = encode(text);
  const size = matrix.length; const quiet = 4; const full = size + quiet * 2;
  let path = '';
  matrix.forEach((row, y) => {
    for (let x = 0; x < size; x += 1) {
      if (!row[x]) continue;
      let end = x; while (end + 1 < size && row[end + 1]) end += 1;
      path += `M${x + quiet} ${y + quiet}h${end - x + 1}v1h-${end - x + 1}z`;
      x = end;
    }
  });
  const safe = String(label).replace(/[<>&"']/g, '');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges" role="img" aria-label="${safe}"><rect width="${full}" height="${full}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

module.exports = { encode, toSvg, remainder, MAX_BYTES: 213 };
