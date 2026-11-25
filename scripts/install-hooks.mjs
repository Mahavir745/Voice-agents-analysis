// Points git at .githooks so the secret/PII pre-commit check runs. Safe no-op outside a git repo.
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

if (existsSync('.git')) {
  try {
    execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { stdio: 'ignore' });
  } catch {
    /* git not available: ignore */
  }
}
