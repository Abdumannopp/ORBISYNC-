// Production start-up rules for the keys. Returns a list of problems (empty = fine). Never contains a key's value.
const MIN_LENGTH = 32;

function secretProblems(env = process.env) {
  const problems = [];
  const jwt = String(env.JWT_SECRET || '');
  const secrets = String(env.SECRETS_KEY || '');
  if (!jwt) problems.push('JWT_SECRET is required in production.');
  else if (jwt.length < MIN_LENGTH) problems.push(`JWT_SECRET must be at least ${MIN_LENGTH} characters. Generate one: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`);
  if (!secrets) problems.push('SECRETS_KEY is required in production and must differ from JWT_SECRET (it encrypts stored passwords and tokens). Existing installs: follow the migration steps in DEPLOYMENT.md, "Keys and secrets".');
  else if (secrets.length < MIN_LENGTH) problems.push(`SECRETS_KEY must be at least ${MIN_LENGTH} characters.`);
  else if (secrets === jwt) problems.push('SECRETS_KEY must be a different value from JWT_SECRET.');
  return problems;
}

module.exports = { secretProblems, MIN_LENGTH };
