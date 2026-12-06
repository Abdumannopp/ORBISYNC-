// The invoice as a PDF file (A4), drawn with pdfkit and the bundled DejaVu Sans font (Latin, Cyrillic, Uzbek letters).
// Amounts come from the database as computed by lib/invoicing.js; nothing is recalculated here.
const path = require('node:path');
const PDFDocument = require('pdfkit');
const { minorDigits } = require('./money');

const FONT = path.join(__dirname, '..', 'assets', 'fonts', 'DejaVuSans.ttf');
const FONT_BOLD = path.join(__dirname, '..', 'assets', 'fonts', 'DejaVuSans-Bold.ttf');

function formatAmount(value, currency) {
  const digits = minorDigits(currency);
  const [whole, fraction] = Math.abs(value).toFixed(digits).split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${value < 0 ? '-' : ''}${grouped}${fraction ? `.${fraction}` : ''} ${currency}`;
}

function renderInvoicePdf(invoice, settings) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: `Invoice ${invoice.number || 'draft'}`, Producer: 'ORBISYNC' } });
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.registerFont('body', FONT);
    doc.registerFont('bold', FONT_BOLD);
    const c = invoice.currency;
    const left = 48;
    const width = doc.page.width - 96;

    if (invoice.status === 'draft' || invoice.status === 'cancelled') {
      doc.save().font('bold').fontSize(60).fillColor('#d33', 0.18)
        .rotate(-30, { origin: [300, 420] }).text(invoice.status === 'draft' ? 'DRAFT' : 'CANCELLED', 80, 380, { width: 450, align: 'center' }).restore();
      doc.fillColor('black', 1);
    }

    doc.font('bold').fontSize(18).text(settings.sellerName || 'Invoice', left, 48, { width: width / 2 });
    doc.font('body').fontSize(9).fillColor('#444');
    if (settings.sellerAddress) doc.text(settings.sellerAddress, { width: width / 2 });
    if (settings.sellerTaxId) doc.text(`Tax ID: ${settings.sellerTaxId}`, { width: width / 2 });
    doc.fillColor('black');

    const metaX = left + width / 2;
    doc.font('bold').fontSize(14).text('INVOICE', metaX, 48, { width: width / 2, align: 'right' });
    doc.font('body').fontSize(9);
    const meta = [
      ['Number', invoice.number || 'not numbered yet (draft)'],
      ['Issue date', invoice.issueDate || '—'],
      ['Due date', invoice.dueDate || '—'],
      ['Load', invoice.shipmentId || '—'],
      ['Status', invoice.status]
    ];
    for (const [label, value] of meta) doc.text(`${label}: ${value}`, metaX, doc.y, { width: width / 2, align: 'right' });

    doc.moveDown(2);
    let y = Math.max(doc.y, 150);
    doc.font('bold').fontSize(10).text('Bill to', left, y);
    doc.font('body').fontSize(9).text(invoice.customer.name, left);
    if (invoice.customer.address) doc.text(invoice.customer.address, left, doc.y, { width: width / 2 });
    if (invoice.customer.taxId) doc.text(`Tax ID: ${invoice.customer.taxId}`, left);

    // Lines
    y = doc.y + 18;
    const cols = [
      ['#', 22, 'left'], ['Description', 0, 'left'], ['Qty', 50, 'right'], ['Unit price', 80, 'right'],
      ['Disc. %', 45, 'right'], [`${settings.taxLabel || 'Tax'} %`, 45, 'right'], ['Total', 90, 'right']
    ];
    const fixed = cols.reduce((sum, col) => sum + col[1], 0);
    cols[1][1] = width - fixed;
    const drawRow = (values, font) => {
      doc.font(font).fontSize(8.5);
      let x = left;
      const height = Math.max(...values.map((value, i) => doc.heightOfString(String(value), { width: cols[i][1] - 4 })));
      if (y + height > doc.page.height - 120) { doc.addPage(); y = 48; }
      values.forEach((value, i) => { doc.text(String(value), x + 2, y, { width: cols[i][1] - 4, align: cols[i][2] }); x += cols[i][1]; });
      y += height + 6;
      doc.moveTo(left, y - 3).lineTo(left + width, y - 3).strokeColor('#ddd').stroke();
    };
    drawRow(cols.map((col) => col[0]), 'bold');
    for (const line of invoice.lines) {
      drawRow([line.position, line.description, line.quantity, formatAmount(line.unitPrice, c).replace(` ${c}`, ''), line.discountPercent, line.taxRate, formatAmount(line.total, c)], 'body');
    }

    // Totals
    y += 8;
    const totals = [['Subtotal', invoice.subtotal], ['Discount', -invoice.discountTotal], [settings.taxLabel || 'Tax', invoice.taxTotal]];
    doc.font('body').fontSize(9);
    for (const [label, value] of totals) {
      doc.text(label, left + width - 230, y, { width: 120, align: 'right' });
      doc.text(formatAmount(value, c), left + width - 110, y, { width: 110, align: 'right' });
      y += 14;
    }
    doc.font('bold').fontSize(11).text('Total due', left + width - 230, y + 4, { width: 120, align: 'right' });
    doc.text(formatAmount(invoice.total, c), left + width - 110, y + 4, { width: 110, align: 'right' });
    y += 34;

    doc.font('body').fontSize(8.5).fillColor('#333');
    if (settings.bankDetails) { doc.font('bold').text('Payment details', left, y); doc.font('body').text(settings.bankDetails, left, doc.y, { width }); }
    if (invoice.notes) { doc.moveDown(0.5).font('bold').text('Notes', left); doc.font('body').text(invoice.notes, left, doc.y, { width }); }
    if (invoice.status === 'cancelled' && invoice.cancelReason) { doc.moveDown(0.5).fillColor('#b00').text(`Cancelled: ${invoice.cancelReason}`, left, doc.y, { width }); }
    doc.fillColor('#666').fontSize(7.5);
    const footer = [settings.footer, 'Commercial invoice. Not an official electronic tax invoice.'].filter(Boolean).join('\n');
    doc.text(footer, left, doc.page.height - 90, { width, align: 'center' });
    doc.end();
  });
}

module.exports = { renderInvoicePdf, formatAmount };
