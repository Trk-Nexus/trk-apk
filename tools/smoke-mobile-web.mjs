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

  // Exercise the actual staged player's visibility listener, not just the policy helper.
  const bg = await page.evaluate(() => {
    const control = document.getElementById('trkApkBackgroundPlayback');
    if (!control) throw new Error('background setting not injected');
    const policy = window.TrkApkBackground;
    const defaultOn = control.checked && policy.enabled;
    document.getElementById('mediaOpenBtn').click();
    if (!window._trkMediaPlayerMode) throw new Error('player did not open');
    const v = window.Trk.core.video;
    const originalPause = v.pause;
    const originalPlay = v.play;
    let pauses = 0, plays = 0;
    v.pause = () => { pauses++; };
    v.play = () => { plays++; return Promise.resolve(); };
    Object.defineProperty(v, 'paused', { configurable: true, value: false });
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    const dispatch = () => document.dispatchEvent(new Event('visibilitychange'));
    const before = pauses;
    dispatch();
    const continuePauses = pauses - before;
    control.checked = false;
    control.dispatchEvent(new Event('change', { bubbles: true }));
    const saved = localStorage.getItem('trk_apk_background_playback');
    const start = pauses;
    dispatch();
    const stopPauses = pauses - start;
    // The upstream antenna can stop event propagation; opt-out must still pause first.
    window.Trk.core.settings.fxAntenna = true;
    const antennaStart = pauses;
    dispatch();
    const antennaPauses = pauses - antennaStart;
    window.Trk.core.settings.fxAntenna = false;
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    dispatch();
    const resumePlays = plays;
    // After exiting the player, the ordinary preview still pauses on hide.
    window.TrkMediaPlayer.close();
    policy.setEnabled(true);
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    const previewStart = pauses;
    dispatch();
    const previewPauses = pauses - previewStart;
    const originalPhase = window.Trk.core.phase;
    const originalPauseGame = window.Trk.play.pauseGame;
    let gamePauses = 0;
    window.Trk.core.phase = 'playing';
    window.Trk.play.pauseGame = () => { gamePauses++; };
    dispatch();
    window.Trk.play.pauseGame = originalPauseGame;
    window.Trk.core.phase = originalPhase;
    // Restore the opt-out for the reload/persistence assertion.
    policy.setEnabled(false);
    v.pause = originalPause;
    v.play = originalPlay;
    delete v.paused;
    delete document.hidden;
    return { defaultOn, continuePauses, stopPauses, antennaPauses, resumePlays, previewPauses, gamePauses, saved, disabled: !policy.enabled };
  });
  assert.equal(bg.defaultOn, true, 'background playback defaults to on');
  assert.equal(bg.continuePauses, 0, 'hiding an open player does not explicitly pause by default');
  assert.ok(bg.stopPauses >= 1, 'opt-out pauses the player');
  assert.ok(bg.antennaPauses >= 1, 'opt-out wins over upstream antenna');
  assert.equal(bg.resumePlays, 0, 'returning to the foreground does not restart playback');
  assert.ok(bg.previewPauses >= 1, 'ordinary preview still pauses');
  assert.equal(bg.gamePauses, 1, 'manual gameplay still pauses on hide');
  assert.equal(bg.saved, 'pause');
  assert.equal(bg.disabled, true);
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => !!document.getElementById('trkApkBackgroundPlayback'));
  assert.equal(await page.evaluate(() => window.TrkApkBackground.enabled), false, 'opt-out survives reload');
  assert.deepEqual(errors, [], 'uncaught page errors');
  console.log('OK: staged mobile-web boot, bridge injection, simulated media state/actions and skins');
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}
