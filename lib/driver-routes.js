// Driver link routes (the rules are in driver-links.js).
// Dispatcher (signed in): make, remove and look at a load's driver link. Making or removing one needs shipments:status,
// because the link lets the driver move the load to In Transit and Delivered.
// Driver (no account): the page /d/:token and three calls under /api/public/driver/:token, each with its own limits.
const express = require('express');
const driverLinks = require('./driver-links');

function register(app, {
  authMiddleware, requirePermission, audit, sendError, runAsSystem, runAsTenant, parseShipmentId, createRateLimiter, getClientIp,
  publicUrl, publicDir, emit, maxPhotoBytes, maxDocumentsPerShipment
}) {
  const fail = (res, error, label) => sendError(res, error, 'The driver link request failed.', label);
  const shipmentOf = (req, res) => {
    const id = parseShipmentId(req.params.id);
    if (!id) res.status(400).json({ success: false, message: 'Valid shipment ID is required.' });
    return id;
  };

  app.get('/api/shipments/:id/driver-link', authMiddleware, requirePermission('shipments:read'), async (req, res) => {
    const shipmentId = shipmentOf(req, res);
    if (!shipmentId) return null;
    try {
      return res.json({ success: true, ...(await driverLinks.linkStatus(req.user.tenantId, shipmentId)) });
    } catch (error) { return fail(res, error, 'driver link status'); }
  });

  // { hours } (1 to 336, default 72). The address is shown once; a new link makes the old one stop working.
  app.post('/api/shipments/:id/driver-link', authMiddleware, requirePermission('shipments:status'), async (req, res) => {
    const shipmentId = shipmentOf(req, res);
    if (!shipmentId) return null;
    try {
      const { token, expiresAt } = await driverLinks.createLink(req.user.tenantId, shipmentId, req.user.id, { hours: req.body?.hours });
      audit(req, 'driver_link.created', `SHP-${shipmentId} until ${expiresAt}`);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(201).json({ success: true, path: `/d/${token}`, url: publicUrl ? `${publicUrl}/d/${token}` : null, expiresAt });
    } catch (error) { return fail(res, error, 'driver link create'); }
  });

  app.delete('/api/shipments/:id/driver-link', authMiddleware, requirePermission('shipments:status'), async (req, res) => {
    const shipmentId = shipmentOf(req, res);
    if (!shipmentId) return null;
    try {
      const removed = await driverLinks.revokeLinks(req.user.tenantId, shipmentId);
      if (removed) audit(req, 'driver_link.removed', `SHP-${shipmentId}`);
      return res.json({ success: true, removed });
    } catch (error) { return fail(res, error, 'driver link remove'); }
  });

  /* ---------- the driver's phone ---------- */
  // Per address: guessing links is pointless (192-bit secrets), but this keeps one address from hammering the routes.
  const perAddress = createRateLimiter({ windowMs: 60 * 1000, max: 120, keyGenerator: (req) => `driver-ip:${getClientIp(req)}`, message: 'Too many requests. Please wait a minute.' });
  // Per link: a phone sending its queue after a dead zone stays well under these.
  const perLinkReports = createRateLimiter({ windowMs: 60 * 1000, max: 30, keyGenerator: (req) => `driver-report:${driverLinks.hashToken(req.params.token)}`, message: 'Too many taps. Please wait a minute.' });
  const perLinkPhotos = createRateLimiter({ windowMs: 60 * 1000, max: 10, keyGenerator: (req) => `driver-photo:${driverLinks.hashToken(req.params.token)}`, message: 'Too many photos. Please wait a minute.' });
  const gone = (res) => res.status(404).json({ success: false, message: 'This driver link is not valid any more. Please ask the office for a new one.' });
  const noStore = (res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  };

  // Finds the link as the server, then does the work as that link's company only.
  const withLink = (work) => async (req, res) => {
    noStore(res);
    try {
      const link = await runAsSystem(() => driverLinks.findLink(req.params.token));
      if (!link) return gone(res);
      return await runAsTenant(link.tenantId, async () => {
        const view = await driverLinks.driverView(link);
        if (!view) return gone(res);
        return work(req, res, link, view);
      });
    } catch (error) { return fail(res, error, 'driver link'); }
  };

  app.get('/api/public/driver/:token', perAddress, withLink(async (req, res, link, view) => res.json({ success: true, ...view })));

  // { clientId, kind: loaded | on_the_way | delivered, at, lat, lng, accuracy }
  app.post('/api/public/driver/:token/report', perAddress, perLinkReports, withLink(async (req, res, link) => {
    const outcome = await driverLinks.report(link, req.body && typeof req.body === 'object' ? req.body : {});
    for (const status of outcome.statuses) emit('shipment.status', { tenantId: link.tenantId, shipmentId: link.shipmentId, status });
    const view = await driverLinks.driverView(link);
    return res.json({ success: true, ...outcome, load: view });
  }));

  // The photo is the request body (image/jpeg, image/png or image/webp); ?clientId=…&at=… name the tap.
  // The link is checked before the body is read, so a dead link never uploads anything.
  const rawPhoto = express.raw({ limit: maxPhotoBytes, type: (req) => driverLinks.PHOTO_TYPES.includes(String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()) });
  app.post('/api/public/driver/:token/pod', perAddress, perLinkPhotos, withLink(async (req, res, link) => {
    await new Promise((resolve, reject) => rawPhoto(req, res, (error) => (error ? reject(error) : resolve())));
    const outcome = await driverLinks.addPhoto(link, {
      clientId: req.query.clientId, at: req.query.at, content: req.body,
      claimedType: String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase(), maxPerShipment: maxDocumentsPerShipment
    });
    // VAULT reads a proof of delivery and compares it with the load, like a POD the office uploads.
    if (outcome.document) emit('document.uploaded', { tenantId: link.tenantId, shipmentId: link.shipmentId, documentId: outcome.document.id });
    const view = await driverLinks.driverView(link);
    return res.status(outcome.document ? 201 : 200).json({ success: true, duplicate: outcome.duplicate, message: outcome.message, load: view });
  }));

  // The driver's page. Only this page may ask for the phone's location and camera; every other page refuses both.
  app.get('/d/:token', (req, res) => {
    noStore(res);
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(self), payment=()');
    res.setHeader('Referrer-Policy', 'no-referrer');
    return res.sendFile(require('node:path').join(publicDir, 'driver.html'));
  });
}

module.exports = { register };
