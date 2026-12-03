// Stage 5: rules for the React pages that need no browser. TypeScript is strict with no `any`, the sources use no
// HTML/code sinks and keep no token, the built bundle is same-origin and eval-free, index.html loads it as a module,
// the CSP is unchanged and the server's rollback switch (FRONTEND_REACT_VIEWS) works.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const root = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyra-fe-'));
Object.assign(process.env, { NODE_ENV: 'development', DATABASE_PATH: path.join(dir, 'f.db'), PORT: '0', BCRYPT_COST: '10', NEXUS_ENABLED: 'false' });
delete process.env.FRONTEND_REACT_VIEWS;

const { app, initialize } = require('../server');
let server; let base;
before(async () => {
  await initialize();
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => require('../database').db.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

const sources = (folder) => fs.readdirSync(folder, { recursive: true })
  .filter((name) => /\.(ts|tsx)$/.test(name))
  .map((name) => ({ name, text: fs.readFileSync(path.join(folder, name), 'utf8') }));

test('TypeScript is strict and the React sources use no any, no HTML sinks and keep no token', () => {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'frontend', 'tsconfig.json'), 'utf8'));
  assert.equal(config.compilerOptions.strict, true);
  const files = sources(path.join(root, 'frontend', 'src'));
  assert.ok(files.length >= 6);
  for (const { name, text } of files) {
    const code = text.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/:\s*any\b|\bas\s+any\b|<any>|any\[\]/.test(code), `${name} uses any`);
    assert.ok(!/dangerouslySetInnerHTML|\binnerHTML\b|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function\s*\(/.test(code), `${name} uses an HTML/code sink`);
    assert.ok(!/localStorage\.setItem|sessionStorage|document\.cookie/.test(code), `${name} writes to browser storage or cookies`);
    assert.ok(!/https?:\/\//.test(code), `${name} calls another origin`);
  }
});

test('the built bundle is a small same-origin module without eval, loaded by index.html', () => {
  const appDir = path.join(root, 'public', 'app');
  const entry = path.join(appDir, 'veyra-react.js');
  assert.ok(fs.existsSync(entry), 'run npm run build:frontend');
  // The entry on every page stays tiny; React comes later, in its own chunk.
  assert.ok(fs.statSync(entry).size < 4096, 'the loader is under 4 kB');
  const files = fs.readdirSync(appDir, { recursive: true }).filter((name) => name.endsWith('.js'));
  assert.ok(files.some((name) => /react-vendor-/.test(name)), 'React is a separate chunk');
  assert.ok(files.some((name) => /ShipmentsPage-/.test(name)) && files.some((name) => /CommandPage-/.test(name)), 'each page is its own chunk');
  assert.ok(!/react-dom|createRoot/.test(fs.readFileSync(entry, 'utf8')), 'the loader does not contain React');
  for (const name of files) {
    const text = fs.readFileSync(path.join(appDir, name), 'utf8');
    assert.ok(!/\beval\s*\(|new Function\s*\(/.test(text), `${name} uses eval`);
    assert.ok(!/import\s*\(\s*["'`]https?:|from\s*["'`]https?:/.test(text), `${name} imports from another origin`);
  }
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  assert.match(html, /<script type="module" src="app\/veyra-react\.js"><\/script>/);
});

test('the CSP is unchanged and the bundle is served from this origin', async () => {
  const page = await fetch(`${base}/`);
  const csp = page.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self'(;|$| https:\/\/cdn\.paddle\.com)/);
  assert.ok(!/unsafe-eval|script-src[^;]*unsafe-inline/.test(csp), csp);
  const entry = await fetch(`${base}/app/veyra-react.js`);
  assert.equal(entry.status, 200);
  assert.match(entry.headers.get('content-type'), /javascript/);
  const chunk = fs.readdirSync(path.join(root, 'public', 'app', 'chunks')).find((name) => /react-vendor-/.test(name));
  const vendor = await fetch(`${base}/app/chunks/${chunk}`);
  assert.equal(vendor.status, 200);
  assert.match(vendor.headers.get('cache-control'), /immutable/);
  assert.equal((await fetch(`${base}/app/chunks/missing-000.js`)).status, 404);
});

test('FRONTEND_REACT_VIEWS switches the React pages back to vanilla (rollback)', async () => {
  const views = async (value) => {
    if (value === undefined) delete process.env.FRONTEND_REACT_VIEWS;
    else process.env.FRONTEND_REACT_VIEWS = value;
    return (await (await fetch(`${base}/api/config`)).json()).reactViews;
  };
  try {
    assert.deepEqual(await views(undefined), ['shipments', 'command']);
    assert.deepEqual(await views('off'), []);
    assert.deepEqual(await views('none'), []);
    assert.deepEqual(await views('command'), ['command']);
    assert.deepEqual(await views('shipments, carriers'), ['shipments']);
  } finally {
    delete process.env.FRONTEND_REACT_VIEWS;
  }
});

test('views.js stays the only router and keeps the vanilla pages as fallback', () => {
  const views = fs.readFileSync(path.join(root, 'public', 'views.js'), 'utf8');
  assert.match(views, /async function renderShipments\(\)/);
  assert.match(views, /async function renderCommand\(\)/);
  assert.match(views, /window\.VeyraReact\?\.unmountExcept\(useReact \? view : null\)/);
  const react = sources(path.join(root, 'frontend', 'src')).map(({ text }) => text).join('\n');
  assert.ok(!/hashchange|popstate|history\.pushState|react-router/.test(react), 'React has no router of its own');
});
