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
      TrkMedia: { setState: ({ state }) => { window.__mediaStates.push(state); return Promise.resolve(); } },
      /* 2026-11-30：画面の点灯状態（裏画面と画面オフを見分ける） */
      TrkDisplay: {
        getScreenState: () => Promise.resolve({ interactive: window.__screenOn !== false }),
        addListener: (name, fn) => { if (name === 'screen') window.__screenListener = fn; return Promise.resolve({ remove() {} }); }
      }
    } };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(() => window.TrkNative && window.TrkBrowse && window.TrkApkUx, { timeout: 15000 });
  const result = await page.evaluate(async () => {
    const scripts = [...document.querySelectorAll('script[src]')].map(s => s.getAttribute('src'));
    navigator.mediaSession.playbackState = 'paused';
    const sentFrom = window.__mediaStates.length;
    const permissionBefore = window.__notifyRequests;
    window.__dispatchProbe = null;
    navigator.mediaSession.metadata = new MediaMetadata({ title: 'Smoke track', artist: 'Smoke artist' });
    navigator.mediaSession.setPositionState({ duration: 120, position: 20, playbackRate: 1 });
    navigator.mediaSession.playbackState = 'playing';
    navigator.mediaSession.playbackState = 'paused';
    navigator.mediaSession.playbackState = 'playing';
    /* Upstream may refresh its MediaSession handlers during state updates; install the
       probe after those updates so it cannot be replaced before dispatch. */
    navigator.mediaSession.setActionHandler('trk-smoke-probe', details => { window.__dispatchProbe = details.seekTime; });
    const probeHandlerRegistered = window.__trkMediaHandlers?.has('trk-smoke-probe') === true;
    window.TrkMediaDispatch('trk-smoke-probe', { seekTime: 42 });
    await new Promise(resolve => setTimeout(resolve, 100));
    return { native: window.TrkNative.available, scripts, states: window.__mediaStates.slice(sentFrom), permissionDelta: window.__notifyRequests - permissionBefore, permissionTotal: window.__notifyRequests, dispatched: window.__dispatchProbe, probeHandlerRegistered, skins: window.TrkBrowse.skins().length };
  });
  console.log(`SMOKE_PROBE dispatched=${String(result.dispatched)} registered=${result.probeHandlerRegistered} states=${result.states.length}`);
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
  const bg = await page.evaluate(async () => {
    const tick = () => new Promise(resolve => setTimeout(resolve, 30));
    const ids = ['trkApkBackgroundPlayback', 'trkApkScreenOffPlayback', 'trkApkBackgroundOutside'];
    const controls = ids.map(id => document.getElementById(id));
    if (controls.some(c => !c)) throw new Error('background settings not injected');
    const [control, screenControl, outsideControl] = controls;
    const policy = window.TrkApkBackground;
    const defaultOn = controls.every(c => c.checked) && policy.enabled && policy.prefs.screenOff && policy.prefs.outside;
    const toggle = (c, on) => { c.checked = on; c.dispatchEvent(new Event('change', { bubbles: true })); };
    document.getElementById('mediaOpenBtn').click();
    if (!window._trkMediaPlayerMode) throw new Error('player did not open');
    const v = window.Trk.core.video;
    const originalPause = v.pause;
    const originalPlay = v.play;
    let pauses = 0, plays = 0;
    v.pause = () => { pauses++; };
    v.play = () => { plays++; return Promise.resolve(); };
    Object.defineProperty(v, 'paused', { configurable: true, value: false });
    const hide = h => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: h });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    const count = async fn => { const start = pauses; await fn(); await tick(); return pauses - start; };
    window.__screenOn = true;
    const continuePauses = await count(() => hide(true));
    /* 裏画面 OFF（画面は点いている）→ 止まる */
    toggle(control, false);
    const saved = localStorage.getItem('trk_apk_background_playback');
    const stopPauses = await count(() => hide(true));
    window.Trk.core.settings.fxAntenna = true;
    const antennaPauses = await count(() => hide(true));
    window.Trk.core.settings.fxAntenna = false;
    /* 裏画面 OFF でも、画面オフ（自動スリープ）が ON なら、画面が消えて隠れたときは鳴らし続ける */
    window.__screenOn = false;
    const sleepPauses = await count(() => hide(true));
    window.__screenOn = true;
    toggle(control, true);
    /* 画面オフ OFF：裏画面のまま、あとから画面が消えたら止まる */
    toggle(screenControl, false);
    const screenSaved = localStorage.getItem('trk_apk_screenoff_playback');
    const hiddenScreenOnPauses = await count(() => hide(true));
    window.__screenOn = false;
    const laterScreenOffPauses = await count(() => window.__screenListener && window.__screenListener({ interactive: false }));
    // A delayed older screen query must not undo the newer screen-off broadcast.
    const display = window.Capacitor.Plugins.TrkDisplay;
    const getScreenState = display.getScreenState;
    let resolveOld;
    display.getScreenState = () => new Promise(resolve => { resolveOld = resolve; });
    policy.enforce();
    window.__screenListener({ interactive: false });
    resolveOld({ interactive: true });
    await tick();
    const staleScreenIgnored = policy.screenOn === false;
    display.getScreenState = () => Promise.reject(new Error('unavailable'));
    const failedScreenCheckPauses = await count(() => policy.enforce());
    display.getScreenState = getScreenState;
    window.__screenOn = true;
    if (window.__screenListener) window.__screenListener({ interactive: true });
    toggle(screenControl, true);
    hide(false);
    const resumePlays = plays;
    /* プレイヤー画面の外（タイトル画面で流している曲）：既定 ON では止めない／OFF なら従来どおり止める */
    window.TrkMediaPlayer.close();
    const outsideKeepPauses = await count(() => hide(true));
    toggle(outsideControl, false);
    const outsideOffPauses = await count(() => hide(true));
    toggle(outsideControl, true);
    const originalPhase = window.Trk.core.phase;
    const originalPauseGame = window.Trk.play.pauseGame;
    let gamePauses = 0;
    window.Trk.core.phase = 'playing';
    window.Trk.play.pauseGame = () => { gamePauses++; };
    hide(true);
    await tick();
    window.Trk.play.pauseGame = originalPauseGame;
    window.Trk.core.phase = originalPhase;
    /* 再読み込み後の保存の確認用に OFF のまま残す */
    policy.setEnabled(false);
    v.pause = originalPause;
    v.play = originalPlay;
    delete v.paused;
    delete document.hidden;
    return { defaultOn, continuePauses, stopPauses, antennaPauses, sleepPauses, hiddenScreenOnPauses, laterScreenOffPauses,
      resumePlays, outsideKeepPauses, outsideOffPauses, gamePauses, saved, screenSaved, staleScreenIgnored, failedScreenCheckPauses, disabled: !policy.enabled };
  });
  assert.equal(bg.defaultOn, true, 'all background settings default to on');
  assert.equal(bg.continuePauses, 0, 'hiding an open player does not explicitly pause by default');
  assert.ok(bg.stopPauses >= 1, 'background opt-out pauses the player');
  assert.ok(bg.antennaPauses >= 1, 'opt-out wins over upstream antenna');
  assert.equal(bg.sleepPauses, 0, 'screen-off (auto sleep) keeps playing while that setting is on');
  assert.equal(bg.hiddenScreenOnPauses, 0, 'background on keeps playing while the screen is on');
  assert.ok(bg.laterScreenOffPauses >= 1, 'screen-off opt-out pauses when the screen turns off later');
  assert.equal(bg.staleScreenIgnored, true, 'a stale query cannot override a newer screen event');
  assert.ok(bg.failedScreenCheckPauses >= 1, 'unknown screen state respects an explicit opt-out');
  assert.equal(bg.resumePlays, 0, 'returning to the foreground does not restart playback');
  assert.equal(bg.outsideKeepPauses, 0, 'a track playing outside the player keeps playing by default');
  assert.ok(bg.outsideOffPauses >= 1, 'outside-player opt-out pauses as before');
  assert.equal(bg.gamePauses, 1, 'manual gameplay still pauses on hide');
  assert.equal(bg.saved, 'pause');
  assert.equal(bg.screenSaved, 'pause');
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
