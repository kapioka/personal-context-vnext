import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Identify only a clean local build source. Dirty/unavailable sources are unknown.
let release = 'unknown';
try {
  if (!execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()) {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    if (/^[a-f0-9]{40}$/.test(head)) release = head;
  }
} catch {}
const result = spawnSync(process.execPath, [fileURLToPath(new URL('../../node_modules/wrangler/bin/wrangler.js', import.meta.url)),
  ...process.argv.slice(2), '--define', `__BUILD_RELEASE__:${JSON.stringify(release)}`], { stdio: 'inherit' });
process.exit(result.status ?? 1);
