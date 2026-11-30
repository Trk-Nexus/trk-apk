#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Chromium smoke for the staged APK overlay. Fake Capacitor plugins are NOT Android.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../mobile-web');
if (!fs.existsSync(path.join(root, 'index.html'))) throw new Error('Run npm run prepare:mobile first');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.wasm': 'application/wasm' };
const server = http.createServer((req, res) => {
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); }
  catch { res.writeHead(400).end(); return; }
  const file = path.resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
  if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' }).end(data);
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  const executablePath = process.env.SMOKE_CHROME;
  if (!executablePath) throw new Error('Set SMOKE_CHROME to a Chromium/Chrome executable');
  browser = await puppeteer.launch({ executablePath, headless: true, args: JSON.parse(process.env.SMOKE_CHROME_ARGS || '[]') });
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.evaluateOnNewDocument(() => {
    window.__mediaStates = [];
    window.__notifyRequests = 0;
    window.Capacitor = { Plugins: {
      TrkFiles: {
        installFileServer: () => Promise.resolve(),
        requestNotificationPermission: () => { window.__notifyRequests++; return Promise.resolve({}); }
      },
      TrkMedia: { setState: ({ state }) => { window.__mediaStates.push(state); return Promise.resolve(); } }
    } };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(() => window.TrkNative && window.TrkBrowse && window.TrkApkUx, { timeout: 15000 });
  const result = await page.evaluate(async () => {
    const scripts = [...document.querySelectorAll('script[src]')].map(s => s.getAttribute('src'));
    navigator.mediaSession.playbackState = 'paused';
    const sentFrom = window.__mediaStates.length;
    const permissionBefore = window.__notifyRequests;
    let dispatched = null;
    navigator.mediaSession.setActionHandler('seekto', details => { dispatched = details.seekTime; });
    navigator.mediaSession.metadata = new MediaMetadata({ title: 'Smoke track', artist: 'Smoke artist' });
    navigator.mediaSession.setPositionState({ duration: 120, position: 20, playbackRate: 1 });
    navigator.mediaSession.playbackState = 'playing';
    navigator.mediaSession.playbackState = 'paused';
    navigator.mediaSession.playbackState = 'playing';
    window.TrkMediaDispatch('seekto', { seekTime: 42 });
    await new Promise(resolve => setTimeout(resolve, 100));
    return { native: window.TrkNative.available, scripts, states: window.__mediaStates.slice(sentFrom), permissionDelta: window.__notifyRequests - permissionBefore, permissionTotal: window.__notifyRequests, dispatched, skins: window.TrkBrowse.skins().length };
  });
  assert.equal(result.native, true);
  assert.ok(result.scripts.indexOf('js/native-bridge.js') >= 0 && result.scripts.indexOf('js/native-bridge.js') < result.scripts.indexOf('js/fx-dock.js'), 'bridge must load before fx-dock');
  assert.ok(result.states.some(s => s.title === 'Smoke track' && s.artist === 'Smoke artist'));
  assert.ok(result.states.some(s => s.position?.position === 20));
  assert.ok(result.states.some(s => s.playbackState === 'playing'));
  assert.ok(result.states.some(s => s.playbackState === 'paused'));
  assert.ok(result.states.some(s => s.actions?.includes('seekto')));
  assert.equal(result.dispatched, 42);
  assert.equal(result.permissionTotal, 1, 'notification is requested exactly once per page');
  assert.ok(result.permissionDelta <= 1);
  assert.ok(result.skins >= 7);
  assert.deepEqual(errors, [], 'uncaught page errors');
  console.log('OK: staged mobile-web boot, bridge injection, simulated media state/actions and skins');
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}
