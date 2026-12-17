#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Browser-level UX regression for the APK mobile shell. Fake native plugins; this is not Android WebView.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../mobile-web");
if (!fs.existsSync(path.join(root, "index.html"))) throw new Error("Run npm run prepare:mobile first");
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".wasm": "application/wasm" };
const server = http.createServer((req, res) => {
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname); }
  catch { res.writeHead(400).end(); return; }
  const file = path.resolve(root, "." + (pathname === "/" ? "/index.html" : pathname));
  if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "Content-Type": mime[path.extname(file)] || "application/octet-stream" }).end(data);
  });
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
let browser;
try {
  if (!process.env.SMOKE_CHROME) throw new Error("Set SMOKE_CHROME to a Chromium/Chrome executable");
  browser = await puppeteer.launch({ executablePath: process.env.SMOKE_CHROME, headless: true, args: JSON.parse(process.env.SMOKE_CHROME_ARGS || "[]") });
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.evaluateOnNewDocument(() => {
    window.Capacitor = { Plugins: {
      TrkFiles: { installFileServer: () => Promise.resolve(), requestNotificationPermission: () => Promise.resolve({}) },
      TrkMedia: { setState: () => Promise.resolve() },
      TrkDisplay: { getScreenState: () => Promise.resolve({ interactive: true }), addListener: () => Promise.resolve({ remove() {} }) }
    } };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: "load", timeout: 60000 });
  await page.waitForFunction(() => window.Trk?.mobileShell && window.Trk?.core && window.TrkMediaPlayer, { timeout: 20000 });
  const result = await page.evaluate(async () => {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    document.getElementById("welcomeCloseBtn")?.click();
    await wait(100);
    window.Trk.mobileShell.setMode("mobile");
    await wait(300);
    const gear = document.getElementById("openSettingsBtn");
    const gearVisible = !!gear && gear.textContent.includes("⚙") && getComputedStyle(gear).display !== "none";
    gear?.click();
    await wait(100);
    const settings = document.querySelector("#settingsScreen .card.wide");
    const settingsRect = settings?.getBoundingClientRect();
    const settingsFits = !!settingsRect && settingsRect.width <= innerWidth + 0.5 && settingsRect.left >= -0.5 && settingsRect.right <= innerWidth + 0.5;
    document.getElementById("closeSettingsBtn")?.click();
    await wait(100);
    document.getElementById("mediaOpenBtn")?.click();
    await wait(400);
    const nav = document.querySelector("#mediaPlayerMode .mediaDialog .trk-mobile-nav");
    const navRect = nav?.getBoundingClientRect();
    const navVisible = !!nav && !nav.hidden && navRect.height > 0 && navRect.bottom <= innerHeight + 0.5;
    const dialog = document.querySelector("#mediaPlayerMode .mediaDialog");
    const dialogRect = dialog?.getBoundingClientRect();
    const dialogFits = !!dialogRect && dialogRect.width <= innerWidth + 0.5 && dialogRect.left >= -0.5 && dialogRect.right <= innerWidth + 0.5;
    return { gearVisible, settingsFits, settingsWidth: settingsRect?.width, navVisible, navHidden: nav?.hidden, navDisplay: nav && getComputedStyle(nav).display, navPosition: nav && getComputedStyle(nav).position, playerOpen: window._trkMediaPlayerMode, selectHidden: document.getElementById("selectScreen")?.hidden, dialogFits, dialogWidth: dialogRect?.width };
  });
  console.log("Mobile shell UX smoke report:", JSON.stringify(result));
  assert.equal(result.gearVisible, true, "settings gear icon should be visible");
  assert.equal(result.settingsFits, true, "settings panel should fit the 390px viewport");
  assert.equal(result.navVisible, true, "mobile navigation should remain visible in the media player");
  assert.equal(result.navPosition, "static", "navigation should participate in the media dialog layout");
  assert.equal(result.dialogFits, true, "media player dialog should fit the viewport");
  assert.deepEqual(errors, []);
  console.log("OK: mobile UX", JSON.stringify(result));
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}
