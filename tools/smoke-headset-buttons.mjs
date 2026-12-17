#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// 2026-12-17: headset buttons in the staged APK (Chromium, fake Capacitor plugins).
// Native sends physical keys as TrkMediaDispatch("hwkey", {key, code}); window.TrkApkButtons maps them.
// Default profile = Shokz OpenRun Pro 2: one click (PLAY/PAUSE) toggles by the live state,
// double click (NEXT) = next song, triple click (PREVIOUS) = previous song.
// Regression: upstream media-player-mode.js (trk330) replaced window.TrkMediaDispatch with a function that
// reads every action other than toggle/play/pause as "toggle", so next/previous paused or resumed instead.
// Chromium is NOT Android: AVRCP, MediaSession routing and the headset itself are not covered.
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
  try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); } catch { res.writeHead(400).end(); return; }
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
  if (!process.env.SMOKE_CHROME) throw new Error('Set SMOKE_CHROME to a Chromium/Chrome executable');
  const args = JSON.parse(process.env.SMOKE_CHROME_ARGS || '[]').concat(['--autoplay-policy=no-user-gesture-required']);
  browser = await puppeteer.launch({ executablePath: process.env.SMOKE_CHROME, headless: true, args });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.evaluateOnNewDocument(() => {
    window.Capacitor = { Plugins: {
      TrkFiles: { installFileServer: () => Promise.resolve(), requestNotificationPermission: () => Promise.resolve({}) },
      TrkMedia: { setState: () => Promise.resolve() }
    } };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(() => window.TrkNative && window.TrkMediaPlayer && window.Trk && window.Trk.library && window.TrkApkButtons, { timeout: 20000 });
  const r = await page.evaluate(async () => {
    const sleep = ms => new Promise(res => setTimeout(res, ms));
    const wav = name => {
      const rate = 8000, secs = 30, n = rate * secs, buf = new ArrayBuffer(44 + n * 2), dv = new DataView(buf);
      const w = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
      w(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
      dv.setUint16(22, 1, true); dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true); dv.setUint16(32, 2, true);
      dv.setUint16(34, 16, true); w(36, 'data'); dv.setUint32(40, n * 2, true);
      return new File([buf], name, { type: 'audio/wav' });
    };
    await window.Trk.library.addSongFiles([wav('btn-a.wav'), wav('btn-b.wav'), wav('btn-c.wav')]);
    await sleep(400);
    const core = window.Trk.core, v = core.video, B = window.TrkApkButtons;
    const songs = window.Trk.library.allSongs().filter(s => /btn-[abc]/.test(`${s.title || ''} ${s.base || ''} ${s.name || ''}`));
    const key = () => core.currentSong && core.currentSong.key;
    const press = async (k, code, ms = 1500) => { window.TrkMediaDispatch('hwkey', { key: k, code }); await sleep(ms); };
    const out = { ownDispatch: window.TrkMediaDispatch('hwkey', { key: 'unknown' }) === undefined && !/mediaDispatch\(action\)/.test(String(window.TrkMediaDispatch)) };
    out.defaultProfile = B.profile;
    await window.TrkMediaPlayer.play(songs[0]); await sleep(1200);
    if (v.paused) { window.TrkMediaDispatch('play', {}); await sleep(600); }
    const first = key(); out.startedPlaying = !v.paused;
    await press('next', 87); out.nextChanged = key() !== first; out.nextStillPlaying = !v.paused;
    const second = key();
    await press('previous', 88); out.prevChanged = key() !== second;
    /* OpenRun Pro 2 sends PLAY when it believes the music is paused: the profile toggles by the live state. */
    await press('play', 126, 600); out.playWhilePlayingPauses = v.paused;
    await press('play', 126, 600); out.playWhilePausedPlays = !v.paused;
    await press('pause', 127, 600); out.pausePauses = v.paused;
    await press('pause', 127, 600); out.pauseWhilePausedPlays = !v.paused;
    /* Standard profile: keys as named. */
    B.setProfile('standard');
    await press('play', 126, 600); out.standardPlayKeepsPlaying = !v.paused;
    await press('pause', 127, 600); out.standardPause = v.paused;
    await press('pause', 127, 600); out.standardPauseStaysPaused = v.paused;
    await press('play', 126, 600);
    /* Custom: switch "next" off. */
    B.assign('next', 'none'); const before = key();
    await press('next', 87, 800); out.customNoneKeeps = key() === before && B.profile === 'custom';
    B.setProfile('shokz-orp2');
    /* Notification / lock screen next (not a hardware key) also skips. */
    const beforeNote = key();
    window.TrkMediaDispatch('nexttrack', {}); await sleep(1500); out.notificationNext = key() !== beforeNote;
    /* Inside the open player: next goes through the player's stepMedia and keeps playing. */
    window.TrkMediaPlayer.open(); await sleep(800);
    if (v.paused) { window.TrkMediaDispatch('play', {}); await sleep(600); }
    const beforePlayer = key();
    await press('next', 87, 2000); out.playerNext = window.TrkMediaPlayer.isOpen() && key() !== beforePlayer && !v.paused;
    window.TrkMediaPlayer.close(); await sleep(500);
    out.persisted = JSON.parse(localStorage.getItem('trk_apk_buttons') || '{}').profile === 'shokz-orp2';
    out.ui = !!document.getElementById('trkApkButtonProfile') && !!document.getElementById('trkApkButton_next');
    const bc = window.TrkApkPresets.command('bugcheck buttons');
    out.bugcheck = /Headset buttons/.test(bc.out[0].text) && /next \(code 87\) → nexttrack/.test(bc.out[0].text);
    return out;
  });
  const expected = {
    ownDispatch: true, defaultProfile: 'shokz-orp2', startedPlaying: true, nextChanged: true, nextStillPlaying: true, prevChanged: true,
    playWhilePlayingPauses: true, playWhilePausedPlays: true, pausePauses: true, pauseWhilePausedPlays: true,
    standardPlayKeepsPlaying: true, standardPause: true, standardPauseStaysPaused: true, customNoneKeeps: true,
    notificationNext: true, playerNext: true, persisted: true, ui: true, bugcheck: true
  };
  assert.deepEqual(r, expected);
  assert.deepEqual(errors, []);
  console.log('OK: headset buttons (OpenRun Pro 2 profile, standard, custom), notification next, bugcheck buttons');
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}
