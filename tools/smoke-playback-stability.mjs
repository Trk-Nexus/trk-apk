#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// 2026-12-17: playback stability in the staged APK (Chromium, fake Capacitor plugins).
// 1) Pausing/resuming the player from the notification, earphone or lock screen must keep the
//    player's playback speed (mediaRate). Upstream speed.js used to apply the game speed
//    (settings.rate) on every title-phase "play", so the music sped up mid-song (trk369).
// 2) The opt-in "stable audio" setting makes upstream AudioContexts default to latencyHint "playback".
// 3) The playback health log records visibility, pauses and rate changes for device triage.
// Chromium is NOT Android WebView: screen-off CPU throttling and WebView media behaviour are not covered.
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
  const url = `http://127.0.0.1:${server.address().port}/`;
  await page.goto(url, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(() => window.TrkNative && window.TrkMediaPlayer && window.Trk && window.Trk.audioKeep && window.TrkPlaybackHealth, { timeout: 20000 });
  const r = await page.evaluate(async () => {
    const sleep = ms => new Promise(res => setTimeout(res, ms));
    const rate = 8000, secs = 60, n = rate * secs, buf = new ArrayBuffer(44 + n * 2), dv = new DataView(buf);
    const w = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
    dv.setUint16(22, 1, true); dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true); dv.setUint16(32, 2, true);
    dv.setUint16(34, 16, true); w(36, 'data'); dv.setUint32(40, n * 2, true);
    await window.Trk.library.addSongFiles([new File([buf], 'stability.wav', { type: 'audio/wav' })]);
    await sleep(300);
    const it = window.Trk.library.allSongs().find(s => /stability/.test(`${s.title || ''} ${s.base || ''} ${s.name || ''}`));
    const v = window.Trk.core.video;
    const hide = h => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: h });
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: h ? 'hidden' : 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    window.Trk.core.settings.rate = 1.5;            /* game / preview speed differs from the player's 1x */
    window.TrkPlaybackHealth.clear();
    await window.TrkMediaPlayer.play(it); await sleep(1200);
    const rates = { playing: v.playbackRate };
    window.TrkMediaDispatch('toggle', {}); await sleep(500);
    window.TrkMediaDispatch('toggle', {}); await sleep(700);
    rates.afterToggle = v.playbackRate; rates.resumed = !v.paused;
    hide(true); await sleep(500);
    window.TrkMediaDispatch('pause', {}); await sleep(400);
    window.TrkMediaDispatch('play', {}); await sleep(700);
    rates.hiddenResume = v.playbackRate;
    hide(false); await sleep(300);
    window.TrkMediaPlayer.close(); await sleep(500);   /* keep listening outside the player */
    if (v.paused) { await v.play(); await sleep(300); }
    v.pause(); await sleep(300); await v.play(); await sleep(500);
    rates.outsideResume = v.playbackRate;
    const kinds = window.TrkPlaybackHealth.log().map(x => x.kind);
    const out = window.TrkApkPresets.command('bugcheck playback');
    return { rates, kinds, latency: window.TrkPlaybackHealth.latency(), wrapped: window.AudioContext.__trkLatency || '', bugcheck: out && out.out && out.out[0] && out.out[0].text || '' };
  });
  assert.deepEqual(r.rates, { playing: 1, afterToggle: 1, resumed: true, hiddenResume: 1, outsideResume: 1 }, 'the player speed survives every pause/resume path');
  for (const kind of ['play', 'pause', 'vis']) assert.ok(r.kinds.includes(kind), `health log records ${kind}`);
  assert.ok(!r.kinds.includes('drift') && !r.kinds.includes('jump'), 'no drift or jump on plain playback: ' + r.kinds.join(','));
  assert.match(r.bugcheck, /Playback health/);
  assert.equal(r.latency, 'interactive'); assert.equal(r.wrapped, '');

  /* Opt-in stable audio: next launch creates AudioContexts with latencyHint "playback". */
  await page.evaluate(() => window.TrkPlaybackHealth.setLatency('playback'));
  await page.goto(url, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(() => window.TrkNative && window.TrkPlaybackHealth && window.Trk && window.Trk.media, { timeout: 20000 });
  const s = await page.evaluate(() => {
    const ac = new window.AudioContext();
    const ok = ac instanceof AudioContext && typeof ac.createMediaElementSource === 'function';
    const explicit = new window.AudioContext({ latencyHint: 'interactive' });
    const res = { wrapped: window.AudioContext.__trkLatency, ok, checkbox: !!document.getElementById('trkApkStableAudio'),
      def: ac.baseLatency, interactive: explicit.baseLatency };
    ac.close(); explicit.close();
    window.TrkPlaybackHealth.setLatency('');
    return res;
  });
  assert.equal(s.wrapped, 'playback');
  assert.equal(s.ok, true, 'wrapped constructor still yields a real AudioContext');
  assert.ok(s.def >= s.interactive, `playback latency (${s.def}) is not smaller than interactive (${s.interactive})`);
  assert.deepEqual(errors, []);
  console.log('OK: player speed kept across pause/resume, stable-audio opt-in, playback health log', JSON.stringify({ base: s.def, interactive: s.interactive, checkbox: s.checkbox }));
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}
