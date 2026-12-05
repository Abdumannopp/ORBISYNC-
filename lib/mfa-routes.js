// Two-factor and signed-in-device endpoints. server.js calls register() once; the two-step sign-in itself is in server.js.
//   Own account:  /api/me/mfa, /setup, /confirm, /disable, /backup-codes;  /api/me/sessions
//   Administrator: /api/admin/users/:id/mfa/reset, /sessions, /sessions/revoke;  /api/settings/security (company policy)
// Every change that weakens an account (set up, switch off, new codes, reset) asks for the current password again.
const bcrypt = require('bcryptjs');
const database = require('../database');
const mfa = require('./mfa');

// "Chrome on Windows" from a User-Agent header; anything unknown is shown as "Unknown device".
function deviceName(userAgent) {
  const text = String(userAgent || '');
  if (!text) return 'Unknown device';
  const browser = /Edg\//.test(text) ? 'Edge' : /OPR\/|Opera/.test(text) ? 'Opera' : /Firefox\//.test(text) ? 'Firefox' : /Chrome\//.test(text) ? 'Chrome' : /Safari\//.test(text) ? 'Safari' : null;
  const system = /Windows/.test(text) ? 'Windows' : /Android/.test(text) ? 'Android' : /iPhone|iPad|iOS/.test(text) ? 'iOS' : /Mac OS X|Macintosh/.test(text) ? 'macOS' : /Linux/.test(text) ? 'Linux' : null;
  if (browser && system) return `${browser} on ${system}`;
  return browser || system || 'Unknown device';
}

const iso = (seconds) => (seconds ? new Date(Number(seconds) * 1000).toISOString() : null);

function register(app, { authMiddleware, requirePermission, passwordLimiter, audit, sendError, getClientIp, getUserPasswordHash }) {
  const fail = (res, status, message, code) => res.status(status).json({ success: false, message, ...(code ? { code } : {}) });

  async function passwordOk(req) {
    const given = req.body?.currentPassword;
    if (typeof given !== 'string' || !given || given.length > 200) return false;
    const hash = await getUserPasswordHash(req.user.tenantId, req.user.id);
    return Boolean(hash) && bcrypt.compare(given, hash);
  }

  // A good code, or an error already sent. Wrong codes count against the person; too many make them wait.
  async function codeOk(req, res) {
    const lock = await mfa.lockStatus(req.user.id);
    if (lock.locked) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(lock.retryAfterMs / 1000))));
      fail(res, 429, 'Too many wrong codes. Try again in a few minutes.', 'MFA_LOCKED');
      return false;
    }
    const result = await mfa.verifyCode(req.user.id, req.body?.code);
    if (!result.ok) { await mfa.recordFailure(req.user.id); fail(res, 403, 'That code is not correct.', 'MFA_CODE_INVALID'); return false; }
    await mfa.clearFailures(req.user.id);
    return true;
  }

  const ownUser = (req) => ({ id: req.user.id, tenantId: req.user.tenantId, email: req.user.email });

  app.get('/api/me/mfa', authMiddleware, async (req, res) => {
    try {
      return res.json({ success: true, mfa: { ...(await mfa.status(req.user.id)), required: req.user.mfa.required, companyRequires: req.user.mfa.companyRequires, setupRequired: req.user.mfa.setupRequired } });
    } catch (error) { return sendError(res, error, 'Two-factor status unavailable.', 'mfa status'); }
  });

  app.post('/api/me/mfa/setup', authMiddleware, passwordLimiter, async (req, res) => {
    try {
      if (!(await passwordOk(req))) return fail(res, 403, 'The current password is not correct.');
      const setup = await mfa.beginEnrollment(ownUser(req));
      audit(req, 'mfa.setup_started', null);
      return res.status(201).json({ success: true, ...setup });
    } catch (error) { return sendError(res, error, 'Setup could not be started.', 'mfa setup'); }
  });

  app.post('/api/me/mfa/confirm', authMiddleware, passwordLimiter, async (req, res) => {
    try {
      const result = await mfa.confirmEnrollment(ownUser(req), req.body?.code, { keepJti: req.user.jti });
      if (!result.ok) return fail(res, 400, 'That code is not correct. Check that the clock on your phone is right.', 'MFA_CODE_INVALID');
      audit(req, 'mfa.enabled', null);
      return res.json({ success: true, backupCodes: result.backupCodes });
    } catch (error) { return sendError(res, error, 'Setup could not be finished.', 'mfa confirm'); }
  });

  app.post('/api/me/mfa/disable', authMiddleware, passwordLimiter, async (req, res) => {
    try {
      if (req.user.mfa.required) return fail(res, 403, 'Your company requires two-factor authentication, so it cannot be switched off.', 'MFA_REQUIRED_BY_POLICY');
      if (!req.user.mfa.enabled) return fail(res, 409, 'Two-factor authentication is not on.');
      if (!(await passwordOk(req))) return fail(res, 403, 'The current password is not correct.');
      if (!(await codeOk(req, res))) return undefined;
      await mfa.remove(req.user.id);
      await database.revokeUserSessionsExcept(req.user.id, req.user.jti);
      audit(req, 'mfa.disabled', null);
      return res.json({ success: true });
    } catch (error) { return sendError(res, error, 'Two-factor authentication could not be switched off.', 'mfa disable'); }
  });

  app.post('/api/me/mfa/backup-codes', authMiddleware, passwordLimiter, async (req, res) => {
    try {
      if (!req.user.mfa.enabled) return fail(res, 409, 'Two-factor authentication is not on.');
      if (!(await passwordOk(req))) return fail(res, 403, 'The current password is not correct.');
      if (!(await codeOk(req, res))) return undefined;
      const backupCodes = await mfa.regenerateBackupCodes(ownUser(req));
      audit(req, 'mfa.backup_codes_regenerated', null);
      return res.json({ success: true, backupCodes });
    } catch (error) { return sendError(res, error, 'Backup codes could not be created.', 'mfa backup codes'); }
  });

  /* ---------- signed-in devices ---------- */
  const shape = (rows, currentJti) => rows.map((row) => ({
    id: row.id, device: deviceName(row.userAgent), ip: row.ip || null, createdAt: iso(row.createdAt), lastSeenAt: iso(row.lastSeenAt),
    twoFactor: Boolean(row.mfa), current: row.jti === currentJti
  }));

  app.get('/api/me/sessions', authMiddleware, async (req, res) => {
    try { return res.json({ success: true, sessions: shape(await database.listAuthSessions(req.user.id), req.user.jti) }); }
    catch (error) { return sendError(res, error, 'Devices unavailable.', 'sessions'); }
  });

  app.post('/api/me/sessions/revoke-others', authMiddleware, async (req, res) => {
    try {
      await database.revokeUserSessionsExcept(req.user.id, req.user.jti);
      audit(req, 'session.revoked_others', null);
      return res.json({ success: true });
    } catch (error) { return sendError(res, error, 'Devices could not be signed out.', 'sessions revoke others'); }
  });

  app.delete('/api/me/sessions/:id', authMiddleware, async (req, res) => {
    try {
      if (!(await database.revokeSessionByPublicId(req.user.id, req.params.id))) return fail(res, 404, 'Device not found.');
      audit(req, 'session.revoked', null);
      return res.json({ success: true });
    } catch (error) { return sendError(res, error, 'Device could not be signed out.', 'session revoke'); }
  });

  /* ---------- administrator ---------- */
  // The person an administrator acts on: same company (a platform owner may act on any company), never a platform owner
  // unless the actor is one. 404 for another company's person, so the answer does not reveal who exists.
  async function target(req, res) {
    const id = Number(req.params.id);
    const found = Number.isInteger(id) && id > 0 ? await database.findUserById(id) : null;
    if (!found || (!req.user.isPlatformAdmin && found.tenantId !== req.user.tenantId)) { fail(res, 404, 'User not found.'); return null; }
    if (found.isPlatformAdmin && !req.user.isPlatformAdmin) { fail(res, 403, 'Only a platform owner can change a platform owner.'); return null; }
    return found;
  }
  const auditFor = (req, found, action) => database.recordAudit(found.tenantId, { actorId: req.user.id, action, detail: found.email, ip: getClientIp(req), userAgent: req.headers['user-agent'] })
    .catch((error) => console.error('[audit] failed:', error.message));

  app.post('/api/admin/users/:id/mfa/reset', authMiddleware, requirePermission('users:write'), passwordLimiter, async (req, res) => {
    try {
      const found = await target(req, res);
      if (!found) return undefined;
      if (found.id === req.user.id) return fail(res, 400, 'You cannot reset your own two-factor setup here. Use a backup code, or ask another administrator.');
      if (!(await passwordOk(req))) return fail(res, 403, 'Your password is not correct.');
      const current = await mfa.status(found.id);
      if (!current.enabled && !current.pending) return fail(res, 409, 'Two-factor authentication is not set up for this person.');
      await mfa.remove(found.id);
      await database.revokeUserSessions(found.id);
      await auditFor(req, found, 'mfa.reset');
      return res.json({ success: true });
    } catch (error) { return sendError(res, error, 'Two-factor setup could not be reset.', 'mfa reset'); }
  });

  app.get('/api/admin/users/:id/sessions', authMiddleware, requirePermission('users:write'), async (req, res) => {
    try {
      const found = await target(req, res);
      if (!found) return undefined;
      return res.json({ success: true, sessions: shape(await database.listAuthSessions(found.id), null) });
    } catch (error) { return sendError(res, error, 'Devices unavailable.', 'admin sessions'); }
  });

  app.post('/api/admin/users/:id/sessions/revoke', authMiddleware, requirePermission('users:write'), async (req, res) => {
    try {
      const found = await target(req, res);
      if (!found) return undefined;
      await database.revokeUserSessions(found.id);
      await auditFor(req, found, 'session.revoked_all');
      return res.json({ success: true });
    } catch (error) { return sendError(res, error, 'Devices could not be signed out.', 'admin sessions revoke'); }
  });

  /* ---------- company policy ---------- */
  app.get('/api/settings/security', authMiddleware, requirePermission('settings:write'), async (req, res) => {
    try {
      return res.json({ success: true, requireMfa: await mfa.getRequireMfa(req.user.tenantId), usersWithoutMfa: await mfa.countWithoutMfa(req.user.tenantId) });
    } catch (error) { return sendError(res, error, 'Security settings unavailable.', 'security settings'); }
  });

  // Two-factor and signed-in-device lines of the last 30 days (company administrators; only their own company).
  app.get('/api/settings/security/events', authMiddleware, requirePermission('settings:write'), async (req, res) => {
    try {
      const events = (await database.listSecurityEvents(req.user.tenantId)).map((row) => ({ id: row.id, action: row.action, detail: row.detail, ip: row.ip, device: row.userAgent ? deviceName(row.userAgent) : null, createdAt: row.createdAt, actor: row.actor }));
      return res.json({ success: true, days: 30, events });
    } catch (error) { return sendError(res, error, 'Security events unavailable.', 'security events'); }
  });

  app.put('/api/settings/security', authMiddleware, requirePermission('settings:write'), async (req, res) => {
    try {
      if (typeof req.body?.requireMfa !== 'boolean') return fail(res, 400, 'requireMfa must be true or false.');
      // The administrator must have it first, so turning the rule on can never lock the administrator out.
      if (req.body.requireMfa && !req.user.mfa.enabled) return fail(res, 409, 'Turn on two-factor authentication for your own account first.', 'MFA_ADMIN_FIRST');
      await mfa.setRequireMfa(req.user.tenantId, req.body.requireMfa);
      audit(req, 'mfa.policy_changed', req.body.requireMfa ? 'required' : 'optional');
      return res.json({ success: true, requireMfa: req.body.requireMfa, usersWithoutMfa: await mfa.countWithoutMfa(req.user.tenantId) });
    } catch (error) { return sendError(res, error, 'Security settings could not be saved.', 'security settings save'); }
  });
}

module.exports = { register, deviceName };
