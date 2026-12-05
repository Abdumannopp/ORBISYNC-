// Invoice API. Permissions: invoices:read to look and download, invoices:write to create, edit and cancel drafts and
// send, invoices:approve to approve (gives the number), cancel an approved invoice, and change the invoice settings.
// The public link /i/:token gives the customer the PDF of one approved invoice, nothing else.
const invoicing = require('./invoicing');
const { renderInvoicePdf } = require('./invoice-pdf');
const timeLib = require('./time');

function register(app, { authMiddleware, requirePermission, hasPermission, audit, sendError, sendText, publicLimiter, publicUrl, runAsSystem, runAsTenant }) {
  const read = [authMiddleware, requirePermission('invoices:read')];
  const write = [authMiddleware, requirePermission('invoices:write')];
  const approver = [authMiddleware, requirePermission('invoices:approve')];
  const tenant = (req) => req.user.tenantId;
  const today = (req) => timeLib.localDate(req.user.region?.timeZone);
  const fail = (res, error, label) => sendError(res, error, 'The invoice request failed.', label);
  const invoiceId = (req) => invoicing.id(req.params.id, 'Invoice');
  async function found(req, res) {
    const invoice = await invoicing.getInvoice(tenant(req), invoiceId(req));
    if (!invoice) { res.status(404).json({ success: false, message: 'Invoice not found.' }); return null; }
    return invoice;
  }
  async function pdfOf(tenantId, invoice) {
    return renderInvoicePdf(invoice, await invoicing.getSettings(tenantId));
  }
  // framed: the staff screen shows the PDF in its own page (same origin only); every other page stays unframeable.
  const sendPdf = (res, invoice, bytes, inline, framed = false) => {
    const name = `${invoice.number || `draft-${invoice.id}`}.pdf`.replace(/[^\w.-]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${name}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (inline && framed) {
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'");
    }
    return res.send(bytes);
  };

  app.get('/api/invoices', ...read, async (req, res) => {
    try {
      const status = typeof req.query.status === 'string' && req.query.status ? req.query.status : null;
      return res.json({ success: true, invoices: await invoicing.listInvoices(tenant(req), { status }) });
    } catch (error) { return fail(res, error, 'invoice list'); }
  });

  // A draft from typed lines, or from a load ({ fromShipment: "SHP-12" }).
  app.post('/api/invoices', ...write, async (req, res) => {
    try {
      const body = req.body || {};
      const invoice = body.fromShipment !== undefined
        ? await invoicing.draftFromShipment(tenant(req), req.user.id, body.fromShipment, { today: today(req) })
        : await invoicing.createDraft(tenant(req), req.user.id, body, { currencyDefault: req.user.region?.currency || 'USD' });
      audit(req, 'invoice.created', `draft ${invoice.id}`);
      return res.status(201).json({ success: true, invoice });
    } catch (error) { return fail(res, error, 'invoice create'); }
  });

  app.get('/api/invoices/settings', ...read, async (req, res) => {
    try { return res.json({ success: true, settings: await invoicing.getSettings(tenant(req)) }); } catch (error) { return fail(res, error, 'invoice settings'); }
  });
  app.put('/api/invoices/settings', ...approver, async (req, res) => {
    try {
      const settings = await invoicing.saveSettings(tenant(req), req.body || {});
      audit(req, 'invoice.settings_changed', settings.prefix);
      return res.json({ success: true, settings });
    } catch (error) { return fail(res, error, 'invoice settings save'); }
  });

  app.get('/api/invoices/:id', ...read, async (req, res) => {
    try {
      const invoice = await found(req, res);
      if (!invoice) return undefined;
      return res.json({ success: true, invoice, events: await invoicing.listEvents(tenant(req), invoice.id) });
    } catch (error) { return fail(res, error, 'invoice'); }
  });

  app.put('/api/invoices/:id', ...write, async (req, res) => {
    try {
      const invoice = await invoicing.updateDraft(tenant(req), req.user.id, invoiceId(req), req.body || {});
      audit(req, 'invoice.edited', `draft ${invoice.id}`);
      return res.json({ success: true, invoice });
    } catch (error) { return fail(res, error, 'invoice edit'); }
  });

  app.post('/api/invoices/:id/approve', ...approver, async (req, res) => {
    try {
      const invoice = await invoicing.approve(tenant(req), req.user.id, invoiceId(req), { today: today(req), version: req.body?.version });
      audit(req, 'invoice.approved', invoice.number);
      return res.json({ success: true, invoice });
    } catch (error) { return fail(res, error, 'invoice approve'); }
  });

  // A draft can be cancelled by anyone who may write; an approved or sent invoice only by an approver.
  app.post('/api/invoices/:id/cancel', ...write, async (req, res) => {
    try {
      const current = await found(req, res);
      if (!current) return undefined;
      if (current.status !== 'draft' && !hasPermission(req.user, 'invoices:approve')) {
        return res.status(403).json({ success: false, message: 'Only a person who can approve invoices can cancel an approved one.' });
      }
      const invoice = await invoicing.cancel(tenant(req), req.user.id, current.id, req.body?.reason);
      audit(req, 'invoice.cancelled', invoice.number || `draft ${invoice.id}`);
      return res.json({ success: true, invoice });
    } catch (error) { return fail(res, error, 'invoice cancel'); }
  });

  // The PDF (made from the stored amounts each time, so it always matches). POST as in the spec; GET for a browser tab.
  const pdfRoute = async (req, res) => {
    try {
      const invoice = await found(req, res);
      if (!invoice) return undefined;
      const bytes = await pdfOf(tenant(req), invoice);
      await invoicing.recordPdf(tenant(req), req.user.id, invoice.id, 'staff');
      return sendPdf(res, invoice, bytes, req.query.inline === '1', true);
    } catch (error) { return fail(res, error, 'invoice pdf'); }
  };
  app.post('/api/invoices/:id/pdf', ...read, pdfRoute);
  app.get('/api/invoices/:id/pdf', ...read, pdfRoute);

  // Sending: "manual" records that it was handed over another way (email, paper); "sms" / "whatsapp" sends a private
  // link to the PDF to the customer's phone. A failed send is kept in the history and the status does not change.
  app.post('/api/invoices/:id/send', ...write, async (req, res) => {
    try {
      const invoice = await found(req, res);
      if (!invoice) return undefined;
      if (!['approved', 'sent'].includes(invoice.status)) return res.status(409).json({ success: false, message: 'Approve the invoice before sending it.' });
      const channel = req.body?.channel;
      if (!['manual', 'sms', 'whatsapp'].includes(channel)) return res.status(400).json({ success: false, message: 'channel must be manual, sms or whatsapp.' });
      if (channel === 'manual') {
        const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 200) : null;
        await invoicing.recordSend(tenant(req), req.user.id, invoice.id, { channel, to: note, ok: true });
        audit(req, 'invoice.sent', `${invoice.number} manual`);
        return res.json({ success: true, invoice: await invoicing.getInvoice(tenant(req), invoice.id) });
      }
      if (!publicUrl) return res.status(409).json({ success: false, message: 'PUBLIC_URL is not set, so a link for the customer cannot be made.' });
      // Only to the phone on the invoice (edited while it was a draft), never to a number given in this request.
      const to = invoice.customer.phone;
      if (!to || !/^\+?[0-9 ()-]{6,24}$/.test(to)) return res.status(400).json({ success: false, message: 'Put the customer phone number on the invoice (while it is a draft) to send it by SMS or WhatsApp.' });
      const link = await invoicing.createShareLink(tenant(req), invoice.id);
      const url = `${publicUrl}/i/${link.token}`;
      const body = `Invoice ${invoice.number}: ${invoice.total} ${invoice.currency}${invoice.dueDate ? `, due ${invoice.dueDate}` : ''}. ${url}`;
      let result;
      try { result = await sendText(req, { channel, to, body }); } catch (error) { result = { status: 'failed', error: error.message }; }
      const ok = result?.status === 'sent';
      await invoicing.recordSend(tenant(req), req.user.id, invoice.id, { channel, to, ok, error: ok ? null : String(result?.error || 'not sent').slice(0, 200), providerMessageId: result?.providerMessageId || null });
      if (!ok) return res.status(502).json({ success: false, message: `The invoice was not sent: ${result?.error || 'unknown error'}` });
      audit(req, 'invoice.sent', `${invoice.number} ${channel}`);
      return res.json({ success: true, invoice: await invoicing.getInvoice(tenant(req), invoice.id) });
    } catch (error) { return fail(res, error, 'invoice send'); }
  });

  // The customer's link: the PDF of that one invoice, while it is approved/sent and the link has not expired.
  app.get('/i/:token', publicLimiter, async (req, res) => {
    try {
      const hit = await runAsSystem(() => invoicing.findByShareToken(req.params.token));
      if (!hit) return res.status(404).type('text').send('This link is not valid or has expired.');
      return await runAsTenant(hit.tenantId, async () => {
        const invoice = await invoicing.getInvoice(hit.tenantId, hit.invoiceId);
        const bytes = await pdfOf(hit.tenantId, invoice);
        await invoicing.recordPdf(hit.tenantId, null, invoice.id, 'customer link');
        res.setHeader('Referrer-Policy', 'no-referrer');
        return sendPdf(res, invoice, bytes, true);
      });
    } catch (error) { return fail(res, error, 'invoice public link'); }
  });
}

module.exports = { register };
