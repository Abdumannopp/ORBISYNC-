// Printable labels (A4 sheet, 3 x 7) with a QR code and a Code 128 barcode, drawn with PDFKit and lib/codes.js.
// What a label encodes is exactly what "scan" looks up: a product's barcode (or SKU) and a location's code.
const PDFDocument = require('pdfkit');
const { code128, qr } = require('./codes');

const MM = 72 / 25.4;
const COLS = 3; const ROWS = 7; const W = 70 * MM; const H = 42.4 * MM;
const PER_PAGE = COLS * ROWS;
const MAX_LABELS = 105;

function drawQr(doc, value, x, y, size) {
  const m = qr(value); const n = m.length; const quiet = 2; const cell = size / (n + quiet * 2);
  doc.rect(x, y, size, size).fill('#ffffff');
  doc.fillColor('#000000');
  for (let r = 0; r < n; r += 1) for (let c = 0; c < n; c += 1) if (m[r][c]) doc.rect(x + (c + quiet) * cell, y + (r + quiet) * cell, cell + 0.15, cell + 0.15).fill();
}

function drawBarcode(doc, value, x, y, width, height) {
  const widths = code128(value); const modules = widths.reduce((a, b) => a + b, 0); const quiet = 10;
  const unit = width / (modules + quiet * 2);
  let at = x + quiet * unit;
  doc.fillColor('#000000');
  widths.forEach((w, i) => { if (i % 2 === 0) doc.rect(at, y, w * unit + 0.1, height).fill(); at += w * unit; });
}

// items: [{ title, subtitle, code }]; one label each (repeat an item for more copies).
async function build(items) {
  if (!items.length) throw new Error('Nothing to print.');
  if (items.length > MAX_LABELS) throw new Error(`Print at most ${MAX_LABELS} labels at a time.`);
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 0, info: { Title: 'Labels', Producer: 'ORBISYNC' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
    const left = (595.28 - COLS * W) / 2; const top = (841.89 - ROWS * H) / 2;
    items.forEach((item, i) => {
      if (i > 0 && i % PER_PAGE === 0) doc.addPage();
      const slot = i % PER_PAGE; const x = left + (slot % COLS) * W; const y = top + Math.floor(slot / COLS) * H;
      doc.save();
      doc.lineWidth(0.4).dash(2, { space: 2 }).rect(x + 1, y + 1, W - 2, H - 2).stroke('#bbbbbb').undash();
      const qrSize = 22 * MM;
      drawQr(doc, item.code, x + 3 * MM, y + 3 * MM, qrSize);
      doc.fillColor('#000000').font('Helvetica-Bold').fontSize(10).text(item.title, x + 27 * MM, y + 4 * MM, { width: W - 30 * MM, height: 20 * MM, ellipsis: true });
      if (item.subtitle) doc.font('Helvetica').fontSize(8).fillColor('#444444').text(item.subtitle, x + 27 * MM, y + 20 * MM, { width: W - 30 * MM, height: 6 * MM, ellipsis: true, lineBreak: false });
      drawBarcode(doc, item.code, x + 3 * MM, y + 27 * MM, W - 6 * MM, 9 * MM);
      doc.fillColor('#000000').font('Helvetica').fontSize(7).text(item.code, x + 3 * MM, y + 37 * MM, { width: W - 6 * MM, align: 'center', lineBreak: false });
      doc.restore();
    });
    doc.end();
  });
}

module.exports = { build, MAX_LABELS };
