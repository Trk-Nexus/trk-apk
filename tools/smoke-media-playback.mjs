#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// 2026-11-30: real <video> playback in Chromium through the staged APK overlay.
// Covers the pause/resume path used by headset, notification and lock-screen buttons
// (TrkMediaDispatch), the upstream audio-keep.js interplay, background keeping and the
// position guard. Fake Capacitor plugins; Chromium is NOT Android WebView.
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
  const args = JSON.parse(process.env.SMOKE_CHROME_ARGS || '[]').concat(['--autoplay-policy=no-user-gesture-required']);
  browser = await puppeteer.launch({ executablePath, headless: true, args });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.evaluateOnNewDocument(() => {
    window.__mediaStates = [];
    window.Capacitor = { Plugins: {
      TrkFiles: { installFileServer: () => Promise.resolve(), requestNotificationPermission: () => Promise.resolve({}) },
      TrkMedia: { setState: ({ state }) => { window.__mediaStates.push(state); return Promise.resolve(); } }
    } };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(() => window.TrkNative && window.TrkMediaPlayer && window.Trk && window.Trk.audioKeep, { timeout: 20000 });
  const r = await page.evaluate(async () => {
    const sleep = ms => new Promise(res => setTimeout(res, ms));
    /* 30 秒の無音 WAV（8 kHz・モノラル・16 bit） */
    const rate = 8000, secs = 30, n = rate * secs, buf = new ArrayBuffer(44 + n * 2), dv = new DataView(buf);
    const w = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
    dv.setUint16(22, 1, true); dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true); dv.setUint16(32, 2, true);
    dv.setUint16(34, 16, true); w(36, 'data'); dv.setUint32(40, n * 2, true);
    await window.Trk.library.addSongFiles([new File([buf], 'smoke-silence.wav', { type: 'audio/wav' })]);
    await sleep(300);
    const songs = window.Trk.library.allSongs();
    const it = songs.find(s => /smoke-silence/.test(`${s.title || ''} ${s.base || ''} ${s.name || ''}`)) || songs[songs.length - 1];
    // Fresh session: select from the library without ever opening the player.
    await window.Trk.library.selectSong(it);
    await sleep(1200);
    const initialVideo = window.Trk.core.video;
    if (initialVideo.paused) await initialVideo.play();
    await sleep(300);
    window.Trk.mobileShell.setMode('mobile');
    window.Trk.mobileShell.navigate('effects'); await sleep(200);
    const now = document.querySelector('#trkEffects .trk-effects-now');
    const nowButton = document.getElementById('trkEffectsPlay');
    const interaction = {
      defaultHoldOff: !document.getElementById('trkApkHoldSeek').checked && !window.TrkApkUiPrefs.holdSeek,
      defaultEffectsOn: document.getElementById('trkApkEffectsNow').checked && !now.hidden,
      trackName: now.textContent.includes('smoke-silence')
    };
    nowButton.click(); await sleep(500); interaction.normalPaused = initialVideo.paused;
    nowButton.click(); await sleep(500); interaction.normalResumed = !initialVideo.paused;
    const effectSetting = document.getElementById('trkApkEffectsNow');
    effectSetting.checked = false; effectSetting.dispatchEvent(new Event('change', { bubbles: true }));
    interaction.normalHidden = now.hidden && localStorage.getItem('trk_apk_effects_now') === '0';
    effectSetting.checked = true; effectSetting.dispatchEvent(new Event('change', { bubbles: true }));
    interaction.normalShown = !now.hidden;
    window.Trk.mobileShell.navigate('library'); await sleep(200);
    const hideBeforeOpen = h => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: h });
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: h ? 'hidden' : 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    const outsideScreens = {};
    for (const screen of ['library', 'study', 'settings']) {
      if (screen === 'study') window.TrkStudyRoom.open();
      if (screen === 'settings') window.Trk.core.openSettings();
      await sleep(200);
      const actuallyOpen = screen === 'study' ? window.TrkStudyRoom.isOpen()
        : screen === 'settings' ? !document.getElementById('settingsScreen').hidden
        : !document.getElementById('selectScreen').hidden;
      hideBeforeOpen(true); await sleep(300);
      window.TrkMediaDispatch('toggle', {}); await sleep(600);
      const paused = initialVideo.paused;
      const at = initialVideo.currentTime;
      window.TrkMediaDispatch('toggle', {}); await sleep(600);
      outsideScreens[screen] = { actuallyOpen, paused, resumed: !initialVideo.paused, position: initialVideo.currentTime >= at - 0.5 };
      hideBeforeOpen(false);
      if (screen === 'study') window.TrkStudyRoom.close();
      if (screen === 'settings') window.Trk.core.closeSettings();
      await sleep(300);
    }
    document.getElementById('mediaOpenBtn').click();
    await sleep(200);
    await window.TrkMediaPlayer.play(it, true);
    await sleep(1500);
    const v = window.Trk.core.video;
    const P = HTMLMediaElement.prototype;
    const ct = Object.getOwnPropertyDescriptor(P, 'currentTime');
    // Default: player -> normal effects, without interrupting the selected track,
    // even if the upstream player-exit preview settings would normally stop it.
    const compactSetting = document.getElementById('trkApkCompactEffects');
    interaction.mysteryDefaultOff = !compactSetting.checked && !window.TrkApkUiPrefs.compactEffects &&
      !!compactSetting.closest('details.panel') && !!compactSetting.closest('label').previousElementSibling?.matches('[data-i18n="secMystery"]');
    const oldPreview = window.Trk.core.settings.previewEnabled, oldReload = window.Trk.core.settings.mediaReloadOnExit;
    window.Trk.core.settings.previewEnabled = false; window.Trk.core.settings.mediaReloadOnExit = true;
    v.playbackRate = 1.25;
    const beforeMove = v.currentTime;
    document.querySelector('.trk-mobile-nav [data-destination="effects"]').click(); await sleep(400);
    interaction.defaultNormalEffects = !window.TrkMediaPlayer.isOpen() && window.Trk.mobileShell.view() === 'effects' && !now.hidden && !now.closest('#mediaPlayerMode');
    interaction.playingContinues = !v.paused && v.currentTime >= beforeMove && v.playbackRate === 1.25;
    nowButton.click(); await sleep(400); interaction.normalAfterMovePaused = v.paused;
    window.Trk.mobileShell.navigate('player'); await sleep(200);
    // Check that a paused track stays paused when navigating back to effects.
    window.Trk.mobileShell.navigate('effects'); await sleep(300);
    interaction.pausedStaysPaused = v.paused;
    nowButton.click(); await sleep(400);
    window.Trk.core.settings.previewEnabled = oldPreview; window.Trk.core.settings.mediaReloadOnExit = oldReload;
    window.Trk.mobileShell.navigate('player'); await sleep(200);
    // Opt in restores the original compact page; its controls remain visible
    // even when the normal page's separate track-bar option is off.
    compactSetting.checked = true; compactSetting.dispatchEvent(new Event('change', { bubbles: true }));
    effectSetting.checked = false; effectSetting.dispatchEvent(new Event('change', { bubbles: true }));
    window.Trk.mobileShell.navigate('effects'); await sleep(200);
    interaction.compactAlwaysShown = !now.hidden && !!now.closest('#mediaPlayerMode');
    nowButton.click(); await sleep(400); interaction.compactPaused = v.paused;
    nowButton.click(); await sleep(400); interaction.compactResumed = !v.paused;
    window.Trk.mobileShell.navigate('player');
    effectSetting.checked = true; effectSetting.dispatchEvent(new Event('change', { bubbles: true }));
    const hide = h => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: h });
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: h ? 'hidden' : 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    // Fullscreen hold-seek: disabled by default, opt-in, and cancel safely.
    window.TrkVideoMax.open(); await sleep(200);
    v.pause(); await sleep(150);
    const stage = document.querySelector('.videoMaxStage');
    if (!stage) throw new Error('fullscreen stage missing');
    const rect = stage.getBoundingClientRect();
    const pointer = (type, target = stage) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 9, isPrimary: true, button: 0, clientX: rect.left + rect.width * 0.75, clientY: rect.top + rect.height * 0.5 }));
    v.currentTime = 4; await sleep(100);
    pointer('pointerdown'); await sleep(750); pointer('pointerup', window); await sleep(100);
    interaction.holdDefaultNoSeek = v.currentTime < 5;
    const holdSetting = document.getElementById('trkApkHoldSeek');
    holdSetting.checked = true; holdSetting.dispatchEvent(new Event('change', { bubbles: true }));
    pointer('pointerdown'); await sleep(750); pointer('pointercancel', window); await sleep(200);
    const afterCancel = v.currentTime; await sleep(500);
    interaction.holdEnabledSeek = afterCancel >= 6;
    interaction.cancelStops = Math.abs(v.currentTime - afterCancel) < 0.1;
    pointer('pointerdown'); await sleep(700); pointer('pointerup', window);
    const afterUp = v.currentTime; await sleep(400);
    interaction.releaseStops = Math.abs(v.currentTime - afterUp) < 0.1;
    pointer('pointerdown'); await sleep(700); pointer('lostpointercapture');
    const afterLost = v.currentTime; await sleep(400);
    interaction.lostCaptureStops = Math.abs(v.currentTime - afterLost) < 0.1;
    pointer('pointerdown'); await sleep(700);
    holdSetting.checked = false; holdSetting.dispatchEvent(new Event('change', { bubbles: true }));
    const afterDisable = v.currentTime; await sleep(500);
    interaction.disableStops = Math.abs(v.currentTime - afterDisable) < 0.1 && localStorage.getItem('trk_apk_media_hold_seek') === '0';
    pointer('pointerup', window); window.TrkVideoMax.close();
    await v.play(); await sleep(300);
    const out = { started: !v.paused, wrapperName: v.pause.name, outsideScreens, interaction };
    /* A single-button headset toggle must alternate, not depend on delayed native state. */
    window.TrkMediaDispatch('toggle', {}); await sleep(900);
    out.togglePaused = v.paused;
    window.TrkMediaDispatch('toggle', {}); await sleep(600);
    out.toggleResumed = !v.paused;
    hide(true); await sleep(200);
    window.TrkMediaDispatch('toggle', {}); await sleep(900);
    out.hiddenTogglePaused = v.paused;
    window.TrkMediaDispatch('toggle', {}); await sleep(600);
    out.hiddenToggleResumed = !v.paused;
    hide(false);
    /* 1) 画面に出ているときのボタンの一時停止が、audio-keep に戻されない */
    window.TrkMediaDispatch('pause', {}); await sleep(900);
    out.visiblePauseSticks = v.paused;
    window.TrkMediaDispatch('play', {}); await sleep(600);
    out.visiblePlay = !v.paused;
    /* 2) 裏で一時停止 → 画面に戻っても勝手に鳴らない → ボタンで再開できる */
    hide(true); await sleep(200);
    window.TrkMediaDispatch('pause', {}); await sleep(600);
    hide(false); await sleep(2300);
    out.noResumeOnReturn = v.paused;
    hide(true);
    window.TrkMediaDispatch('play', {}); await sleep(600);
    out.hiddenPlay = !v.paused;
    /* 3) 裏で、アプリが頼んでいない一時停止 → 立て直す（裏でも鳴らす設定・既定 ON） */
    P.pause.call(v); await sleep(900);
    out.hiddenKeep = !v.paused;
    /* 4) 再開したら頭から鳴り出した → 止めた位置へ戻す */
    window.TrkMediaDispatch('pause', {}); await sleep(300);
    out.pausedAt = v.currentTime;
    ct.set.call(v, 0);
    window.TrkMediaDispatch('play', {}); await sleep(700);
    out.resumedAt = v.currentTime;
    /* 5) アプリ自身の「頭から」は戻さない */
    window.TrkMediaDispatch('pause', {}); await sleep(300);
    v.currentTime = 0;
    window.TrkMediaDispatch('play', {}); await sleep(500);
    out.userRestartKept = v.currentTime < 1.5;
    hide(false);
    /* 6) プレイヤー画面を閉じて流している曲も、裏で鳴り続ける（既定 ON） */
    window.TrkMediaPlayer.close(); await sleep(200);
    await Promise.resolve(v.play()).catch(() => {}); await sleep(300);
    hide(true); await sleep(900);
    out.outsideKeeps = !v.paused && window.Trk.core.phase === 'title';
    window.TrkMediaDispatch('toggle', {}); await sleep(900);
    out.outsideTogglePaused = v.paused;
    window.TrkMediaDispatch('toggle', {}); await sleep(600);
    out.outsideToggleResumed = !v.paused;
    hide(false);
    // Title playback must work even if the upstream handlers are removed.
    navigator.mediaSession.setActionHandler('play', null);
    navigator.mediaSession.setActionHandler('pause', null);
    hide(true);
    window.TrkMediaDispatch('toggle', {}); await sleep(600);
    out.noHandlerPause = v.paused;
    window.TrkMediaDispatch('play', {}); await sleep(600);
    out.noHandlerPlay = !v.paused;
    window.TrkMediaDispatch('pause', {}); await sleep(600);
    out.noHandlerExplicitPause = v.paused;
    hide(false);
    out.positions = window.__mediaStates.filter(s => s.position && s.position.duration === 30).length;
    v.pause();
    return out;
  });
  for (const [check, passed] of Object.entries(r.interaction)) assert.equal(passed, true, `interaction: ${check}`);
  for (const [screen, result] of Object.entries(r.outsideScreens)) {
    assert.deepEqual(result, { actuallyOpen: true, paused: true, resumed: true, position: true }, `${screen} background toggle before opening player`);
  }
  assert.equal(r.noHandlerPause, true, 'title toggle pauses without an upstream handler');
  assert.equal(r.noHandlerPlay, true, 'title play resumes without an upstream handler');
  assert.equal(r.noHandlerExplicitPause, true, 'title pause works without an upstream handler');
  assert.equal(r.started, true, 'playback started');
  assert.equal(r.togglePaused, true, 'headset toggle pauses in foreground');
  assert.equal(r.toggleResumed, true, 'headset toggle resumes in foreground');
  assert.equal(r.hiddenTogglePaused, true, 'headset toggle pauses in background');
  assert.equal(r.hiddenToggleResumed, true, 'headset toggle resumes in background');
  assert.equal(r.wrapperName, 'pause', 'audio-keep wraps the APK facade (facade installed first)');
  assert.equal(r.visiblePauseSticks, true, 'a button pause is not undone by audio-keep');
  assert.equal(r.visiblePlay, true);
  assert.equal(r.noResumeOnReturn, true, 'a pause made in the background stays paused when the app returns');
  assert.equal(r.hiddenPlay, true, 'play from a button works in the background');
  assert.equal(r.hiddenKeep, true, 'an unrequested pause in the background is recovered');
  assert.ok(r.pausedAt > 2, 'paused mid-track');
  assert.ok(r.resumedAt >= r.pausedAt - 0.5, `position restored after an internal restart (${r.pausedAt} -> ${r.resumedAt})`);
  assert.equal(r.userRestartKept, true, 'an app restart from the top is respected');
  assert.equal(r.outsideKeeps, true, 'a track playing outside the player keeps playing in the background');
  assert.equal(r.outsideTogglePaused, true, 'headset toggle pauses outside player');
  assert.equal(r.outsideToggleResumed, true, 'headset toggle resumes outside player');
  assert.ok(r.positions >= 3, 'position is pushed from the element itself');
  await page.evaluate(() => {
    const hold = document.getElementById('trkApkHoldSeek'), effects = document.getElementById('trkApkEffectsNow');
    hold.checked = true; hold.dispatchEvent(new Event('change', { bubbles: true }));
    effects.checked = false; effects.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => document.getElementById('trkApkHoldSeek') && window.TrkApkUiPrefs);
  const persisted = await page.evaluate(() => ({
    hold: document.getElementById('trkApkHoldSeek').checked && window.TrkApkUiPrefs.holdSeek,
    effectsOff: !document.getElementById('trkApkEffectsNow').checked && !window.TrkApkUiPrefs.effectsNow,
    compact: document.getElementById('trkApkCompactEffects').checked && window.TrkApkUiPrefs.compactEffects
  }));
  assert.deepEqual(persisted, { hold: true, effectsOff: true, compact: true }, 'interaction settings survive reload');
  const reloadedView = await page.evaluate(async () => {
    window.Trk.mobileShell.setMode('mobile'); window.Trk.mobileShell.navigate('player');
    window.Trk.mobileShell.navigate('effects');
    await new Promise(resolve => setTimeout(resolve, 100));
    return window.TrkMediaPlayer.isOpen() && !!document.querySelector('#mediaPlayerMode #trkEffects');
  });
  assert.equal(reloadedView, true, 'compact option works after reload');
  assert.deepEqual(errors, [], 'uncaught page errors');
  console.log('OK: button pause/resume, background keep and position guard on real playback (Chromium, fake plugins)');
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}
