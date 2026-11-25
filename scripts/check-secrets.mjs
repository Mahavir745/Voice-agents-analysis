// Secret + PII scan. Usage: node scripts/check-secrets.mjs [--staged]
// Exit code 1 if anything suspicious is found.
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';

const staged = process.argv.includes('--staged');

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8' }).split('\n').filter(Boolean);
}

const files = staged
  ? git(['diff', '--cached', '--name-only', '--diff-filter=ACM'])
  : git(['ls-files', '-co', '--exclude-standard']);

const SECRET_PATTERNS = [
  [/sk-[A-Za-z0-9_-]{20,}/, 'OpenAI-style key'],
  [/AIza[0-9A-Za-z_-]{35}/, 'Google API key'],
  [/\bsk_[A-Za-z0-9_]{16,}/, 'Sarvam-style key'],
  // dotenv-style lines only (start of line, no spaces around =), so code like `X = process.env.X` passes
  [/^\s*(OPENAI|GEMINI|SARVAM)_API_KEY=[^\s#]{8,}/m, 'API key assignment'],
  [/^\s*APP_PASSWORD=[^\s#]{4,}/m, 'password assignment'],
];
// Applied only to test data and docs prompts: real-looking phone / Aadhaar numbers.
// Fake data must use X placeholders (e.g. 98XXXXXXXX), so these never match it.
const PII_PATTERNS = [
  [/(?<!\d)[6-9]\d{9}(?!\d)/, 'Indian mobile-number-like digits'],
  [/(?<!\d)\d{4}\s\d{4}\s\d{4}(?!\d)/, 'Aadhaar-like digits'],
];
const PII_PATHS = /^(data\/testset\/|config\/prompts)/;

const problems = [];
for (const f of files) {
  if (/(^|\/)\.env(\..*)?$/.test(f) && !f.endsWith('.env.example')) {
    problems.push(`${f}: .env files must never be committed`);
    continue;
  }
  if (!existsSync(f) || /\.(wav|mp3|png|jpg|db)$/i.test(f)) continue;
  if (f === 'scripts/check-secrets.mjs') continue;
  let text;
  try {
    text = readFileSync(f, 'utf8');
  } catch {
    continue;
  }
  for (const [re, label] of SECRET_PATTERNS) {
    if (re.test(text))
      problems.push(
        `${f}: ${label}${f.endsWith('.env.example') ? ' (.env.example must stay blank: put real keys in .env)' : ''}`,
      );
  }
  if (PII_PATHS.test(f)) {
    for (const [re, label] of PII_PATTERNS) if (re.test(text)) problems.push(`${f}: ${label}`);
  }
}

if (problems.length) {
  console.error('check-secrets: blocked\n  ' + problems.join('\n  '));
  console.error('Remove the secret/PII (use env vars or X-placeholders) and retry.');
  process.exit(1);
}
console.log(`check-secrets: ok (${files.length} files scanned)`);
