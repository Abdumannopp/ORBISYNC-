// Reports v2 API: GET /api/reports/:name?from=&to=&format=csv. Read only; always the signed-in person's own company
// (there is no company parameter, so nobody, the platform owner included, can read another company's money).
// Money reports need shipments:finance, the others analytics:read; the warehouse report also needs the inventory module.
const reports = require('./reports');

function register(app, { authMiddleware, requirePermission, requireModule, hasPermission, audit, sendError }) {
  const base = [authMiddleware, requirePermission('analytics:read')];
  app.get('/api/reports', ...base, (req, res) => {
    const finance = hasPermission(req.user, 'shipments:finance');
    res.json({ success: true, reports: reports.NAMES.filter((name) => finance || !reports.MONEY_REPORTS.has(name)) });
  });
  app.get('/api/reports/:name', ...base, async (req, res, next) => {
    const name = req.params.name;
    if (!reports.NAMES.includes(name)) return res.status(404).json({ success: false, message: 'Unknown report.' });
    if (reports.MONEY_REPORTS.has(name) && !hasPermission(req.user, 'shipments:finance')) return res.status(403).json({ success: false, message: 'Money reports are for people who can see finance.' });
    if (name === 'warehouse') {
      if (!hasPermission(req.user, 'inventory:read')) return res.status(403).json({ success: false, message: 'You do not have permission for this.' });
      return requireModule('inventory')(req, res, () => run(req, res, name));
    }
    return run(req, res, name);
  });

  async function run(req, res, name) {
    try {
      const report = await reports.build(name, req.user.tenantId, req.query || {});
      if (req.query.format === 'csv') {
        audit(req, 'reports.exported', `${name} ${report.period.from || ''}..${report.period.to}`);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="report-${name}.csv"`);
        res.setHeader('Cache-Control', 'no-store');
        return res.send(reports.toCsv(report));
      }
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ success: true, report });
    } catch (error) {
      if (error instanceof reports.ReportError) return res.status(error.status).json({ success: false, message: error.message });
      return sendError(res, error, 'The report is unavailable.', `report ${name}`);
    }
  }
}

module.exports = { register };
