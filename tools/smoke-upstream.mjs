#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Run the pinned upstream's smoke with this repository's puppeteer-core.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const result = spawnSync(process.execPath, ['tools/smoke-browser.mjs', '--compare'], {
  cwd: path.join(root, 'trk'),
  env: { ...process.env, SMOKE_PUPPETEER: require.resolve('puppeteer-core') },
  stdio: 'inherit'
});
if (result.error) throw result.error;
if (result.signal) {
  console.error(`Upstream smoke terminated by ${result.signal}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
