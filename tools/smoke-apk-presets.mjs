#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Real staged UI and CLI, localStorage persistence, and reload (fake Capacitor).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../mobile-web');
const server = http.createServer((req, res) => {
  const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  const file = path.resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
  if (!file.startsWith(root + path.sep)) return res.writeHead(403).end();
  fs.readFile(file, (err, data) => {
    if (err) return res.writeHead(404).end();
    const mime = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.json': 'application/json' };
    res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' }).end(data);
  });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
let browser;
try {
  if (!process.env.SMOKE_CHROME) throw new Error('Set SMOKE_CHROME');
  browser = await puppeteer.launch({ executablePath: process.env.SMOKE_CHROME, headless: true, args: JSON.parse(process.env.SMOKE_CHROME_ARGS || '[]') });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.evaluateOnNewDocument(() => {
    window.Capacitor = { Plugins: { TrkFiles: { installFileServer: () => Promise.resolve() }, TrkMedia: { setState: () => Promise.resolve() } } };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.TrkApkPresets && window.TrkCliOpen && document.getElementById('trkApkPresetTrk1'), { timeout: 10000 }).catch(async error => {
    console.error('initial preset readiness:', await page.evaluate(() => ({ preset: !!window.TrkApkPresets, trk: !!window.Trk, cli: !!window.Trk?.cli, button: !!document.getElementById('trkApkPresetTrk1'), scripts: [...document.scripts].filter(s => s.src).map(s => s.src).slice(-8) })));
    throw error;
  });
  const before = await page.evaluate(async () => {
    await window.TrkCliOpen.open(false); /* trk359 lazy-loads the CLI on demand */
    window.confirm = () => false;
    window.Trk.core.settings.musicVolume = .35;
    window.Trk.core.settings.specOn = true;
    window.Trk.core.saveUserPrefs();
    const raw = localStorage.getItem('shadow_taiko_preferences_v2');
    const listing = await window.Trk.cli.run('debug');
    const unknown = await window.Trk.cli.run('debug unknown');
    const cancelled = await window.Trk.cli.run('debug trk1');
    const phase = window.Trk.core.phase;
    window.Trk.core.phase = 'playing';
    const duringGame = await window.Trk.cli.run('debug trk1');
    window.Trk.core.phase = phase;
    return { listing, unknown, cancelled, duringGame, unchanged: raw === localStorage.getItem('shadow_taiko_preferences_v2') };
  });
  assert.match(before.listing.out[0].text, /debug trk1/);
  assert.equal(before.unknown.out[0].kind, 'err');
  assert.match(before.cancelled.out[0].text, /キャンセル/);
  assert.equal(before.duringGame.out[0].kind, 'err');
  assert.equal(before.unchanged, true);
  await page.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem('shadow_taiko_preferences_v2'));
    raw.testUnknownKey = 'keep me';
    localStorage.setItem('shadow_taiko_preferences_v2', JSON.stringify(raw));
    window.confirm = () => true;
  });
  await Promise.all([page.waitForNavigation({ waitUntil: 'load' }), page.evaluate(() => window.Trk.cli.run('debug trk1').then(r => {
    /* Upstream first-run maintenance (initLibrary) may call saveUserPrefs() before the reload lands.
       Do it deterministically here: the preset must survive a save from in-memory settings. */
    window.Trk.core.saveUserPrefs();
    return r;
  }))]);
  await page.waitForFunction(() => window.Trk?.core && window.TrkFX && window.TrkSpec && window.TrkLibSkins, { timeout: 10000 }).catch(async error => {
    console.error('post-reload preset readiness:', await page.evaluate(() => ({ trk: !!window.Trk, core: !!window.Trk?.core, fx: !!window.TrkFX, spec: !!window.TrkSpec, libSkins: !!window.TrkLibSkins, url: location.href })));
    throw error;
  });
  const actual = await page.evaluate(() => {
    const s = window.Trk.core.settings;
    const raw = JSON.parse(localStorage.getItem('shadow_taiko_preferences_v2'));
    return { fxOn:s.fxOn, fxPreset:s.fxPreset, rackOn:s.fxRackOn, rack:s.fxRack, video:s.videoStyle,
      zero:s.mediaStartFromZero, level:s.setLevel, display:s.displayMode, skin:s.skin, lib:s.libSkin,
      volume:s.musicVolume, style:s.specStyle, theme:s.specTheme, spec:s.specOn, unknown:raw.testUnknownKey };
  });
  assert.deepEqual({ ...actual, rack: actual.rack.map(s => s.type) }, {
    fxOn:true, fxPreset:'checkbuds', rackOn:true, rack:['gate','exciter','comp','gain'], video:'quality_cinema',
    zero:true, level:'wizard', display:'full', skin:'wizard-seven-military-classics', lib:'geta', volume:1,
    style:'city', theme:'mono', spec:false, unknown:'keep me'
  });
  // Exercise the visible button and the actual terminal submit path, not only cli.run.
  const ui = await page.evaluate(async () => {
    await window.TrkCliOpen.open(false); /* reload dropped the lazy-loaded CLI module */
    window.confirm = () => false;
    document.getElementById('trkApkPresetTrk1').click();
    /* The button now lives in upstream's #emergencyPanel .miniActions row; its result goes to its own status line. */
    const status = document.getElementById('trkApkPresetTrk1Status');
    const statusText = status ? status.textContent : '';
    const statusInPanel = !!(status && status.closest('#emergencyPanel'));
    const buttons = document.querySelectorAll('#trkApkPresetTrk1').length;
    window.Trk.cli.open();
    document.getElementById('cliInput').value = 'debug trk1';
    document.getElementById('cliForm').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 100));
    return { statusText, statusInPanel, buttons, log: document.getElementById('cliLog').textContent };
  });
  assert.equal(ui.buttons, 1, 'exactly one debug trk1 button');
  assert.equal(ui.statusInPanel, true, 'preset status line sits in the emergency panel');
  assert.match(ui.statusText, /キャンセル/);
  assert.match(ui.log, /キャンセル/);
  // Compare all cleaned amp parameters with the actual upstream standard stack button.
  const compare = await page.evaluate(() => {
    const chosen = JSON.stringify(window.TrkFX.rack().list);
    document.querySelector('[data-ampstack="trk"]').click();
    return chosen === JSON.stringify(window.TrkFX.rack().list);
  });
  assert.equal(compare, true, 'preset amp matches the upstream standard stack');
  assert.deepEqual(errors, []);
  console.log('OK: debug trk1 CLI, cancellation, actual settings and reload, standard amp and unrelated preferences');
} finally {
  if (browser) await browser.close();
  await new Promise(r => server.close(r));
}
