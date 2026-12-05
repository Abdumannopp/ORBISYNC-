// The production image must not run as root, must have a health check, and must not copy secrets or tests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const root = path.join(__dirname, '..');
const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
const ignore = fs.readFileSync(path.join(root, '.dockerignore'), 'utf8').split('\n').map((l) => l.trim());

test('Dockerfile: unprivileged user is set before the server starts, with a health check', () => {
  const user = dockerfile.search(/^USER\s+node\s*$/m);
  assert.ok(user > 0, 'USER node is set');
  assert.ok(user < dockerfile.indexOf('CMD ['), 'USER comes before CMD');
  assert.doesNotMatch(dockerfile, /^USER\s+(root|0)\b/m);
  assert.match(dockerfile, /^HEALTHCHECK /m);
  assert.match(dockerfile, /\/api\/health/);
  assert.match(dockerfile, /chown -R node:node \/app\/data/);
});

test('.dockerignore keeps secrets, databases, backups, git history and tests out of the image', () => {
  for (const entry of ['.env', '.env.*', '*.pem', '*.key', 'data', '.git', 'test', '*.bak', 'node_modules']) assert.ok(ignore.includes(entry), entry);
});
