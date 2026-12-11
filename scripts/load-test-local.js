// Load test on a throw-away local server (roadmap O-4). Nothing outside this computer is touched.
//
//   npm run load:local
//   Options (environment):
//     LOAD_STAGES            how many simulated people at once, one stage each (default "10,25,50,100,200")
//     LOAD_STAGE_SECONDS     length of each stage (default 20)
//     LOAD_SEED_SHIPMENTS    loads created before the test (default 300)
//     LOAD_ACCOUNTS          dispatcher accounts the simulated people share (default 40)
//     LOAD_WRITE_SHARE       share of requests that write (a location update), 0..1 (default 0.1)
//     LOAD_LOGIN_BURST       people signing in at the same moment (default 30; 0 = skip)
//     LOAD_OFFICE_PEOPLE     people behind one office internet address, each clicking every 3 s, against the
//                            DEFAULT request limit (default 15; 0 = skip). Shows when "Too many requests" starts.
//     LOAD_OFFICE_SECONDS    length of that check (default 45)
//     LOAD_TEST_DATABASE_URL a PostgreSQL address to run on instead of SQLite (a test database: it gets demo data)
//     LOAD_GATE_USERS        the stage that must pass (default 50); LOAD_MAX_ERROR_PCT (1) and LOAD_MAX_P95_MS (2000)
//     LOAD_REPORT            where to write the JSON report (default load-test-report.json)
//
// The server is started in development mode with its demo data, on 127.0.0.1 only, in its own process (so the load
// generator does not share its CPU thread). Each simulated person sends the next request as soon as the previous one
// answered (no pause), so "N people" here is much heavier than N real people, who click every few seconds.
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const num = (value, fallback) => (value === undefined || value === '' || !Number.isFinite(Number(value)) ? fallback : Number(value));
const percentile = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : 0);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readOptions(env = process.env) {
  return {
    stages: String(env.LOAD_STAGES || '10,25,50,100,200').split(',').map((v) => Math.floor(Number(v.trim()))).filter((v) => v > 0),
    stageSeconds: num(env.LOAD_STAGE_SECONDS, 20),
    seedShipments: num(env.LOAD_SEED_SHIPMENTS, 300),
    accounts: Math.max(1, num(env.LOAD_ACCOUNTS, 40)),
    writeShare: Math.min(1, Math.max(0, num(env.LOAD_WRITE_SHARE, 0.1))),
    loginBurst: num(env.LOAD_LOGIN_BURST, 30),
    officePeople: num(env.LOAD_OFFICE_PEOPLE, 15),
    officeSeconds: num(env.LOAD_OFFICE_SECONDS, 45),
    databaseUrl: env.LOAD_TEST_DATABASE_URL || null,
    gateUsers: num(env.LOAD_GATE_USERS, 50),
    maxErrorPct: num(env.LOAD_MAX_ERROR_PCT, 1),
    maxP95Ms: num(env.LOAD_MAX_P95_MS, 2000),
    reportPath: env.LOAD_REPORT || 'load-test-report.json'
  };
}

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

// Starts server.js in its own process. limits: environment overrides for the request limits.
async function startServer({ databaseUrl, limits }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbisync-load-'));
  const port = await freePort();
  const env = { ...process.env };
  for (const key of ['DATABASE_URL', 'PG_TEST_SCHEMAS', 'HOST', 'ALLOWED_ORIGIN']) delete env[key];
  Object.assign(env, {
    NODE_ENV: 'development', HOST: '127.0.0.1', PORT: String(port), DATABASE_PATH: path.join(dir, 'load.db'),
    JWT_SECRET: crypto.randomBytes(32).toString('hex'), NEXUS_ENABLED: 'false', BACKUP_ENABLED: 'false',
    DOCUMENT_STORAGE: 'database', BCRYPT_COST: env.BCRYPT_COST || '12', ...limits
  });
  if (databaseUrl) env.DATABASE_URL = databaseUrl;
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = [];
  const keep = (chunk) => { log.push(String(chunk)); if (log.length > 200) log.shift(); };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  const base = `http://127.0.0.1:${port}`;
  const started = Date.now();
  while (Date.now() - started < 90000) {
    if (child.exitCode !== null) throw new Error(`The server stopped while starting:\n${log.join('').slice(-3000)}`);
    try {
      if ((await fetch(`${base}/api/health`)).ok) break;
    } catch (_) { /* not listening yet */ }
    await sleep(250);
  }
  if (Date.now() - started >= 90000) throw new Error(`The server did not start within 90 s:\n${log.join('').slice(-3000)}`);
  const stop = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(5000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { base, pid: child.pid, stop, log };
}

// Resident memory of the server process in MB (Linux only; null elsewhere).
function memoryMb(pid) {
  try {
    const match = fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)\s+kB/);
    return match ? Math.round(Number(match[1]) / 1024) : null;
  } catch (_) {
    return null;
  }
}

async function login(base, email, password) {
  const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  if (!res.ok) throw new Error(`Sign-in as ${email} failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return String(res.headers.get('set-cookie') || '').split(';')[0];
}

async function api(base, cookie, method, url, body) {
  const res = await fetch(`${base}${url}`, { method, headers: { 'content-type': 'application/json', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let parsed = null; try { parsed = JSON.parse(text); } catch (_) { parsed = null; }
  return { status: res.status, body: parsed, text };
}

// Demo data: loads, and dispatcher accounts (LOAD_ACCOUNTS; the simulated people share them, so sessions are spread).
async function seed(base, options) {
  const admin = await login(base, 'admin@veyra.ai', 'admin123');
  const people = [];
  const password = 'Load-test-2026!';
  for (let i = 1; i <= options.accounts; i += 1) {
    const email = `dispatcher${i}@load.example`;
    const res = await api(base, admin, 'POST', '/api/admin/users', { name: `Dispatcher ${i}`, email, password, role: 'operations' });
    if (res.status !== 201) {
      if (people.length) break; // the plan's user limit: share the accounts made so far
      throw new Error(`Could not add a test account (${res.status}): ${res.text.slice(0, 200)}`);
    }
    people.push(email);
  }
  const cities = ['Tashkent', 'Samarkand', 'Almaty', 'Bishkek', 'Moscow', 'Istanbul', 'Bukhara', 'Andijan'];
  let made = 0; let stoppedBy = null;
  const queue = Array.from({ length: options.seedShipments }, (_, i) => i);
  const maker = async () => {
    while (queue.length && !stoppedBy) {
      const i = queue.shift();
      const res = await api(base, admin, 'POST', '/api/shipments', {
        customer: `Customer ${i % 37}`, origin: cities[i % cities.length], destination: cities[(i + 3) % cities.length],
        pickup: '2030-05-10', delivery: '2030-05-14', weight: 1000 + (i % 20) * 500, equipment: 'Dry Van', customerRate: 1500 + (i % 9) * 100
      });
      if (res.status === 201) made += 1;
      else stoppedBy = `${res.status} ${(res.body && res.body.message) || res.text.slice(0, 120)}`;
    }
  };
  await Promise.all(Array.from({ length: 5 }, maker));
  const list = await api(base, admin, 'GET', '/api/shipments?limit=200');
  const ids = (Array.isArray(list.body) ? list.body : []).map((shipment) => shipment.id);
  return { admin, people, password, ids, made, stoppedBy };
}

// One stage: `users` people, each with its own session, for `seconds`. thinkMs: pause between one person's requests.
async function runStage(base, { cookies, ids, users, seconds, writeShare, thinkMs = 0, pid = null }) {
  const timings = []; const byEndpoint = {}; const statuses = {}; const firstErrors = [];
  let errors = 0; let tooMany = 0; let firstTooManyAt = null;
  const started = Date.now();
  const end = started + seconds * 1000;
  const pick = (step) => {
    const id = ids.length ? ids[(step * 7) % ids.length] : null;
    const roll = Math.random();
    if (id && roll < writeShare) return { name: 'write: location update', method: 'POST', url: `/api/shipments/${id}/tracking`, body: { location: `Checkpoint ${step % 50}`, note: 'load test' } };
    const reads = [
      { name: 'dashboard', url: '/api/dashboard' },
      { name: 'shipment list', url: '/api/shipments?limit=50' },
      { name: 'search', url: `/api/shipments/search?q=Customer%20${step % 37}&limit=25` },
      { name: 'one shipment', url: id ? `/api/v2/shipments/${encodeURIComponent(id)}` : '/api/shipments?limit=50' },
      { name: 'alerts', url: '/api/alerts' },
      { name: 'analytics', url: '/api/analytics' },
      { name: 'me', url: '/api/me' }
    ];
    return { method: 'GET', ...reads[step % reads.length] };
  };
  const person = async (index) => {
    const cookie = cookies[index % cookies.length];
    let step = index;
    while (Date.now() < end) {
      const request = pick(step);
      const t0 = performance.now();
      let status = 0;
      try {
        const res = await fetch(`${base}${request.url}`, { method: request.method, headers: { 'content-type': 'application/json', cookie }, body: request.body ? JSON.stringify(request.body) : undefined });
        await res.arrayBuffer();
        status = res.status;
      } catch (error) {
        status = 0;
        if (firstErrors.length < 5) firstErrors.push(`${request.name}: ${error.message}`);
      }
      const ms = performance.now() - t0;
      timings.push(ms);
      (byEndpoint[request.name] ||= []).push(ms);
      statuses[status] = (statuses[status] || 0) + 1;
      if (status === 429) {
        tooMany += 1;
        if (firstTooManyAt === null) firstTooManyAt = Math.round((Date.now() - started) / 1000);
      }
      if (!(status >= 200 && status < 300)) {
        errors += 1;
        if (status && firstErrors.length < 5) firstErrors.push(`${request.name} answered ${status}`);
      }
      step += 1;
      if (thinkMs) await sleep(thinkMs);
    }
  };
  await Promise.all(Array.from({ length: users }, (_, i) => person(i)));
  const elapsed = (Date.now() - started) / 1000;
  const sorted = [...timings].sort((a, b) => a - b);
  const summary = (list) => {
    const s = [...list].sort((a, b) => a - b);
    return { requests: s.length, median: Math.round(percentile(s, 50)), p95: Math.round(percentile(s, 95)), p99: Math.round(percentile(s, 99)) };
  };
  return {
    users, seconds: Math.round(elapsed), requests: timings.length, perSecond: Math.round(timings.length / elapsed),
    errorPct: timings.length ? Math.round((errors / timings.length) * 1000) / 10 : 0, tooMany, firstTooManyAt, statuses, firstErrors,
    ms: { median: Math.round(percentile(sorted, 50)), p95: Math.round(percentile(sorted, 95)), p99: Math.round(percentile(sorted, 99)), max: Math.round(sorted[sorted.length - 1] || 0) },
    endpoints: Object.fromEntries(Object.entries(byEndpoint).map(([name, list]) => [name, summary(list)])),
    memoryMb: pid ? memoryMb(pid) : null
  };
}

// Many people signing in at the same moment (password hashing is the slowest step of a sign-in on purpose).
async function loginBurst(base, people, password, count) {
  const timings = []; let failed = 0;
  const started = Date.now();
  await Promise.all(Array.from({ length: count }, async (_, i) => {
    const t0 = performance.now();
    const res = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: people[i % people.length], password }) });
    await res.arrayBuffer();
    if (!res.ok) failed += 1;
    timings.push(performance.now() - t0);
  }));
  const sorted = timings.sort((a, b) => a - b);
  return { people: count, failed, seconds: Math.round((Date.now() - started) / 100) / 10, ms: { median: Math.round(percentile(sorted, 50)), p95: Math.round(percentile(sorted, 95)), max: Math.round(sorted[sorted.length - 1] || 0) } };
}

function markdown(report) {
  const lines = [
    `## Load test (${report.database}, ${report.stageSeconds} s per stage, ${Math.round(report.writeShare * 100)}% writes)`,
    '',
    `Demo data: ${report.seed.shipments} loads, ${report.seed.accounts} dispatcher accounts.${report.seed.stoppedBy ? ` Seeding stopped: ${report.seed.stoppedBy}.` : ''}`,
    '',
    '| People at once | Requests/s | Errors | Median | 95% under | 99% under | Slowest | Server memory |',
    '|---:|---:|---:|---:|---:|---:|---:|---:|'
  ];
  for (const s of report.stages) {
    lines.push(`| ${s.users} | ${s.perSecond} | ${s.errorPct}% | ${s.ms.median} ms | ${s.ms.p95} ms | ${s.ms.p99} ms | ${s.ms.max} ms | ${s.memoryMb ?? '?'} MB |`);
  }
  const last = report.stages[report.stages.length - 1];
  if (last) {
    lines.push('', `Slowest kinds of request at ${last.users} people (95% under):`, '');
    for (const [name, e] of Object.entries(last.endpoints).sort((a, b) => b[1].p95 - a[1].p95)) lines.push(`- ${name}: ${e.p95} ms (median ${e.median} ms, ${e.requests} requests)`);
  }
  if (report.loginBurst) {
    const l = report.loginBurst;
    lines.push('', `Sign-in burst: ${l.people} people at once finished in ${l.seconds} s (median ${l.ms.median} ms, slowest ${l.ms.max} ms, ${l.failed} failed).`);
  }
  if (report.office) {
    const o = report.office;
    lines.push('', `One office address, default request limit: ${o.users} people clicking every 3 s for ${o.seconds} s sent ${o.requests} requests; `
      + `${o.tooMany} were refused with "Too many requests"${o.firstTooManyAt !== null ? `, the first after ${o.firstTooManyAt} s` : ''}.`);
  }
  lines.push('', `Gate: ${report.gate.users} people, errors at most ${report.gate.maxErrorPct}% and 95% under ${report.gate.maxP95Ms} ms: **${report.gate.passed ? 'passed' : 'failed'}**${report.gate.reason ? ` (${report.gate.reason})` : ''}.`);
  return lines.join('\n');
}

async function main(options = readOptions()) {
  const report = {
    startedAt: new Date().toISOString(), node: process.version, cpus: os.cpus().length, database: options.databaseUrl ? 'PostgreSQL' : 'SQLite',
    stageSeconds: options.stageSeconds, writeShare: options.writeShare, stages: []
  };
  // The capacity run: request limits raised so the limits do not hide what the server can do.
  const server = await startServer({
    databaseUrl: options.databaseUrl,
    limits: { API_RATE_LIMIT_MAX: '100000000', LOGIN_RATE_LIMIT_MAX: '100000', LOGIN_RATE_LIMIT_IP_MAX: '100000', LOGIN_RATE_LIMIT_ACCOUNT_MAX: '100000' }
  });
  try {
    const data = await seed(server.base, options);
    report.seed = { shipments: data.ids.length, made: data.made, accounts: data.people.length, stoppedBy: data.stoppedBy };
    console.log(`Seeded ${data.ids.length} loads and ${data.people.length} accounts. Server memory ${memoryMb(server.pid) ?? '?'} MB.`);
    const cookies = [];
    for (const email of data.people) cookies.push(await login(server.base, email, data.password));
    if (options.loginBurst > 0) {
      report.loginBurst = await loginBurst(server.base, data.people, data.password, options.loginBurst);
      console.log(`Sign-in burst: ${options.loginBurst} at once in ${report.loginBurst.seconds} s (median ${report.loginBurst.ms.median} ms).`);
    }
    for (const users of options.stages) {
      const stage = await runStage(server.base, { cookies, ids: data.ids, users, seconds: options.stageSeconds, writeShare: options.writeShare, pid: server.pid });
      report.stages.push(stage);
      console.log(`${String(users).padStart(4)} people: ${stage.perSecond} req/s, errors ${stage.errorPct}%, median ${stage.ms.median} ms, 95% ${stage.ms.p95} ms, 99% ${stage.ms.p99} ms, max ${stage.ms.max} ms, memory ${stage.memoryMb ?? '?'} MB`);
      if (stage.firstErrors.length) console.log(`      first errors: ${stage.firstErrors.join('; ')}`);
    }
  } finally {
    await server.stop();
  }
  // The office check: the request limit as shipped, many people behind one address (a NAT, a VPN).
  if (options.officePeople > 0) {
    const office = await startServer({ databaseUrl: options.databaseUrl, limits: { LOGIN_RATE_LIMIT_MAX: '100000', LOGIN_RATE_LIMIT_IP_MAX: '100000', LOGIN_RATE_LIMIT_ACCOUNT_MAX: '100000' } });
    try {
      const cookie = await login(office.base, 'admin@veyra.ai', 'admin123');
      report.office = await runStage(office.base, { cookies: [cookie], ids: [], users: options.officePeople, seconds: options.officeSeconds, writeShare: 0, thinkMs: 3000, pid: office.pid });
      console.log(`Office check: ${options.officePeople} people, ${report.office.requests} requests, ${report.office.tooMany} refused as too many (first after ${report.office.firstTooManyAt ?? '-'} s).`);
    } finally {
      await office.stop();
    }
  }
  const gateStage = report.stages.find((stage) => stage.users === options.gateUsers) || null;
  report.gate = { users: options.gateUsers, maxErrorPct: options.maxErrorPct, maxP95Ms: options.maxP95Ms, passed: true, reason: null };
  if (!gateStage) report.gate.reason = 'no stage with that many people; not checked';
  else if (gateStage.errorPct > options.maxErrorPct) Object.assign(report.gate, { passed: false, reason: `errors ${gateStage.errorPct}%` });
  else if (gateStage.ms.p95 > options.maxP95Ms) Object.assign(report.gate, { passed: false, reason: `95% took up to ${gateStage.ms.p95} ms` });
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(options.reportPath, `${JSON.stringify(report, null, 2)}\n`);
  const md = markdown(report);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
  console.log(`\n${md}\n\nReport: ${options.reportPath}`);
  return report;
}

if (require.main === module) {
  main().then((report) => process.exit(report.gate.passed ? 0 : 1)).catch((error) => {
    console.error(error.message);
    process.exit(2);
  });
}

module.exports = { main, readOptions, runStage, startServer, markdown };
