#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * 上流（git submodule `trk/`）のステージングスクリプトを実行し、その結果を
 * リポジトリ直下の `mobile-web/` へ複製する。
 *
 * ファイル一覧（どこをアプリに入れるか）は**上流の tools/prepare-mobile-web.mjs が正本**。
 * このスクリプトは上流の出力を移すだけなので、上流がファイル一覧を変えても自動で追従する。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sub = path.join(root, "trk");
const upstreamScript = path.join(sub, "tools", "prepare-mobile-web.mjs");

if (!fs.existsSync(upstreamScript)) {
  console.error("Submodule `trk/` is missing. Run: git submodule update --init");
  process.exit(1);
}

/* 上流のステージング（出力は trk/mobile-web/。上流の .gitignore で管理外） */
execFileSync(process.execPath, [upstreamScript], { stdio: "inherit" });

/* APK が参照する re-modern 登録簿。上流 data/ を staging で明示的に梱包し、
   ファイル欠落を許さない。上流側で data staging が導入されたら通常コピーに統合する。 */
{
  const dataSource = path.join(sub, "data");
  const dataDestination = path.join(sub, "mobile-web", "data");
  const registry = path.join(dataSource, "re-modern-registry.json");
  if (!fs.existsSync(registry)) throw new Error("Upstream data/re-modern-registry.json is missing");
  fs.mkdirSync(dataDestination, { recursive: true });
  for (const name of ["re-modern-registry.json", "re-modern-registry.meta.json"]) {
    const from = path.join(dataSource, name);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dataDestination, name));
  }
}

/* ルートの mobile-web/ へミラー（capacitor.config.ts の webDir） */
const source = path.join(sub, "mobile-web");
const destination = path.join(root, "mobile-web");
if (!fs.existsSync(source)) throw new Error("Upstream staging did not produce trk/mobile-web/");
fs.rmSync(destination, { recursive: true, force: true });
fs.cpSync(source, destination, { recursive: true });

/* APK 専用オーバーレイ（apk/）を最優先で重ねる。上流のファイルを書き換えないため、
   上流追従とAPK固有のブリッジを並存できる。 */
const overlay = path.join(root, "apk");
if (fs.existsSync(overlay)) {
  let count = 0;
  for (const entry of fs.readdirSync(overlay)) {
    if (entry === "README.md") continue;
    fs.cpSync(path.join(overlay, entry), path.join(destination, entry), { recursive: true });
    count++;
  }
  if (count) console.log(`Overlay applied: ${count} top-level entries from apk/`);
}

/* スキン集（apk/skins/*.css）は **拡張子を残して** 配る：上流は CSS を集めないので overlay の
   コピー対象から漏れる。ブラウズ画面の見た目はこの CSS でも差し替えられる（apk/css/apk-ux.css の
   変数を上書きする）。 */
{
  const skinsFrom = path.join(root, "apk", "skins");
  const skinsTo = path.join(destination, "skins");
  if (fs.existsSync(skinsFrom)) {
    fs.mkdirSync(skinsTo, { recursive: true });
    let n = 0;
    for (const f of fs.readdirSync(skinsFrom)) {
      if (!f.endsWith(".css")) continue;                 /* README.md は配らない */
      fs.copyFileSync(path.join(skinsFrom, f), path.join(skinsTo, f));
      n++;
    }
    /* 説明書（README.md）はアプリには入れない */
    for (const extra of fs.readdirSync(skinsTo)) {
      if (!extra.endsWith(".css")) fs.rmSync(path.join(skinsTo, extra), { force: true });
    }
    if (n) console.log(`Copied ${n} skin(s) to skins/`);
    /* スキンは index.html で読み込む（apk-ux.css の後に置く＝変数を上書きできる） */
    const htmlPath = path.join(destination, "index.html");
    let h = fs.readFileSync(htmlPath, "utf8");
    const missing = fs.readdirSync(skinsTo).filter(f => f.endsWith(".css") && !h.includes(`skins/${f}`)).sort();
    if (missing.length) {
      const at = h.lastIndexOf("</head>");
      if (at === -1) throw new Error("</head> not found in index.html");
      const tags = missing.map(f => `<link rel="stylesheet" href="skins/${f}">`).join("\n");
      h = h.slice(0, at) + tags + "\n" + h.slice(at);
      fs.writeFileSync(htmlPath, h);
      console.log(`Injected ${missing.length} skin stylesheet(s) before </head>`);
    }
  }
}

/* index.html へ native-bridge の script タグを注入（**staged copy のみ**。上流は触らない）。
   最初の js ロード以前でなければならない：
   - library.js の canPickDir 判定（load 時の showDirectoryPicker の有無）
   - fx-dock.js の load 時 mediaSession キャプチャ（M3 の通知ブリッジ）
   両方を満たすため「最初の <script src="js/…"> の前」に注入する（無ければ
   shared-folders.js アンカーへフォールバック）。 */
const bridgeScript = path.join(destination, "js", "native-bridge.js");
if (fs.existsSync(bridgeScript)) {
  const indexPath = path.join(destination, "index.html");
  let html = fs.readFileSync(indexPath, "utf8");
  if (!html.includes("js/native-bridge.js")) {
    const firstJs = html.search(/<script src="js\/[^"]+"><\/script>/);
    if (firstJs !== -1) {
      html = html.slice(0, firstJs) + '<script src="js/native-bridge.js"></script>\n' + html.slice(firstJs);
      console.log("Injected js/native-bridge.js before first js script");
    } else {
      const anchor = '<script src="js/shared-folders.js"></script>';
      if (!html.includes(anchor)) throw new Error("anchor <script src=\"js/shared-folders.js\"> not found in index.html");
      html = html.replace(anchor, '<script src="js/native-bridge.js"></script>\n' + anchor);
      console.log("Injected js/native-bridge.js before shared-folders.js");
    }
    fs.writeFileSync(indexPath, html);
  }
}

/* 上流プレイヤーは visibilitychange で無条件に pause する。
   APK のプレイヤーだけ、設定で継続を選んだ場合はその一文を飛ばす。
   イベント自体は止めず、長押し/逆再生の後始末や他のリスナーは残す。
   上流の変更で対象箇所が変わったら黙って壊さずビルドを止める。 */
{
  const playerPath = path.join(destination, "js", "media-player-mode.js");
  const player = fs.readFileSync(playerPath, "utf8");
  const original = 'if (document.hidden && mediaOpen) { releaseHeldLoop(); stopReverse(false, true); core.video.pause(); }';
  const patched = 'if (document.hidden && mediaOpen) { releaseHeldLoop(); stopReverse(false, true); if (!(window.TrkApkBackground && window.TrkApkBackground.keepPlaying())) core.video.pause(); }';
  if (player.split(original).length !== 2) throw new Error("Upstream media visibility handler changed; review APK background playback patch");
  fs.writeFileSync(playerPath, player.replace(original, patched));
  const libraryPath = path.join(destination, "js", "library.js");
  const library = fs.readFileSync(libraryPath, "utf8");
  const libraryOriginal = 'document.addEventListener("visibilitychange", () => { if (document.hidden && core.phase === "title") stopPreview(); });';
  const libraryPatched = 'document.addEventListener("visibilitychange", () => { if (document.hidden && core.phase === "title" && !(window.TrkApkBackground && window.TrkApkBackground.keepPlaying())) stopPreview(); });';
  if (library.split(libraryOriginal).length !== 2) throw new Error("Upstream preview visibility handler changed; review APK background playback patch");
  fs.writeFileSync(libraryPath, library.replace(libraryOriginal, libraryPatched));
  console.log("Patched staged player and preview visibility pauses for APK background setting");
}

/* APK interaction settings: patch only the staged, pinned upstream copies.
   Exact-match checks make upstream changes fail visibly rather than silently. */
{
  function patchFile(name, changes) {
    const file = path.join(destination, "js", name);
    let text = fs.readFileSync(file, "utf8");
    for (const [oldText, newText] of changes) {
      if (text.split(oldText).length !== 2) throw new Error(`Upstream ${name} changed; review APK interaction patch`);
      text = text.replace(oldText, newText);
    }
    fs.writeFileSync(file, text);
  }
  const indexFile = path.join(destination, "index.html");
  const html = fs.readFileSync(indexFile, "utf8");
  const anchor = '<h3 data-i18n="secMystery"></h3>';
  if (html.split(anchor).length !== 2) throw new Error("Upstream mystery settings changed; review APK compact effects setting");
  /* trk330 の上流は同じ切り替えを ⚙ に持つ（effectsNow・videoMaxHoldSeek・playerExitEffects）。
     APK では TrkApkUiPrefs が正本なので、上流の 3 つは staged copy から外す（同じ意味の欄が 2 つ並ばないように）。 */
  let stagedHtml = html.replace(anchor, anchor + "__APK_COMPACT__");
  for (const id of ["effectsNow", "videoMaxHoldSeek", "playerExitEffects"]) {
    const re = new RegExp(`\\n[ \\t]*<label class="check"><input id="${id}" type="checkbox"><span data-i18n="${id}"></span></label>\\n[ \\t]*<div class="hint" data-i18n="${id}Hint"></div>`);
    if (!re.test(stagedHtml)) throw new Error(`Upstream ${id} setting changed; review APK settings mapping`);
    stagedHtml = stagedHtml.replace(re, "");
  }
  fs.writeFileSync(indexFile, stagedHtml.replace("__APK_COMPACT__", '\n            <label class="check"><input id="trkApkCompactEffects" type="checkbox"><span> 再生からエフェクトへ移動したときに簡略操作を表示する（既定OFF）</span></label>\n            <div class="hint">OFFではプレイヤーを閉じて通常のエフェクトタブを表示し、再生中の曲はそのまま続きます。</div>'));
  /* trk330 以降の上流は、移動で再生を止めない（closeMedia の keepPlayback）・プレイヤーでの長押しシーク既定オフ・
     エフェクトタブの曲名と再生ボタン（effectsNow）・lostpointercapture の後始末・長押しなしの説明文を自前で持つ。
     APK 側では「どの設定で切り替えるか」だけを TrkApkUiPrefs へつなぎ替える。 */
  patchFile("video-max.js", [
    ['const holdSeekAllowed = () => window._trkMediaPlayerMode !== true || !!(core.settings && core.settings.videoMaxHoldSeek === true);',
     '/* trk-apk: プレイヤー内は holdSeek、プレイヤー外は holdSeekOutside（どちらも既定OFF） */\nconst holdSeekAllowed = () => window._trkMediaPlayerMode === true ? !!(window.TrkApkUiPrefs && window.TrkApkUiPrefs.holdSeek) : !!(window.TrkApkUiPrefs && window.TrkApkUiPrefs.holdSeekOutside);'],
    ['stage.addEventListener("lostpointercapture", e => { capturedPointers.delete(e.pointerId); if (e.pointerId === holdPointer) stopHoldSeek(); });',
     'stage.addEventListener("lostpointercapture", e => { capturedPointers.delete(e.pointerId); if (e.pointerId === holdPointer) stopHoldSeek(); });\n  addEventListener("trk-apk-ui-prefs", () => { if (!holdSeekAllowed()) stopHoldSeek(); applyTexts(); });']
  ]);
  patchFile("mobile-shell.js", [
    /* 既定（compactEffects OFF）＝上流の playerExitEffects 既定と同じ「通常のエフェクトタブ」 */
    ['if (name === "effects" && open && core.settings.playerExitEffects !== false) {',
     'if (name === "effects" && open && !(window.TrkApkUiPrefs && window.TrkApkUiPrefs.compactEffects)) {'],
    ['const showNow = open || core.settings.effectsNow !== false;',
     'const showNow = open || !!(window.TrkApkUiPrefs && window.TrkApkUiPrefs.effectsNow);'],
    ['if (core.video) for (const event of ["play", "pause", "ended"]) core.video.addEventListener(event, syncEffects);',
     'if (core.video) for (const event of ["play", "pause", "ended"]) core.video.addEventListener(event, syncEffects);\n  addEventListener("trk-apk-ui-prefs", syncEffects);'],
    ['nav.hidden = core.phase !== "title" || !select || select.hidden || document.body.classList.contains("study-room-open") || blockingModal;',
     '/* APK: player open hides selectScreen, but its bottom navigation remains in the dialog. */\n    nav.hidden = core.phase !== "title" || (!open && (!select || select.hidden)) || document.body.classList.contains("study-room-open") || blockingModal;'],
    ['if (!node.closest("[hidden]") && !node.classList.contains("mediaDialog")) return true;',
     'if (!node.closest("[hidden]") && !node.classList.contains("mediaDialog") && !(node.classList.contains("mediaOverlay") && isMediaOpen())) return true;']
  ]);
  patchFile("main.js", [
    ['headTools.register({ id: "openSettingsBtn", order: 20, labelKey: "openSettings", onActivate: () => core.openSettings() });',
     'headTools.register({ id: "openSettingsBtn", order: 20, icon: "⚙", labelKey: "openSettings", onActivate: () => core.openSettings() });']
  ]);
  const mobileCssPath = path.join(destination, "css", "mobile-shell.css");
  let mobileCss = fs.readFileSync(mobileCssPath, "utf8");
  const mobileCardRule = '.trk-mobile #stage[data-phase="title"] .card {\n  width: 100%;';
  const mobileCardPatched = '.trk-mobile #stage[data-phase="title"] .card {\n  box-sizing: border-box;\n  width: 100%;';
  if (mobileCss.split(mobileCardRule).length !== 2) throw new Error("Upstream mobile shell card rule changed; review APK width fix");
  mobileCss = mobileCss.replace(mobileCardRule, mobileCardPatched);
  const cardRuleEnd = 'calc(100px + env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left));\n}';
  if (mobileCss.split(cardRuleEnd).length !== 2) throw new Error("Upstream mobile shell card padding changed; review APK width fix");
  mobileCss = mobileCss.replace(cardRuleEnd, cardRuleEnd + '\n/* APK: keep settings readable on wide phones/tablets while preserving card scrolling. */\n.trk-mobile #settingsScreen .card.wide { width: min(100%, 760px); max-width: 760px; box-sizing: border-box; margin-inline: auto; }');
  fs.writeFileSync(mobileCssPath, mobileCss);
  /* 2026-12-17: イヤホン操作でゲームモードに入らない（❓謎設定 noAutoGameFromHw） */
  patchFile("media-player-mode.js", [
    ['act("previoustrack", () => mediaActive() ? stepMedia(-1) : sessionSong(-1));',
     'act("previoustrack", () => mediaActive() ? stepMedia(-1) : (window.TrkApkUiPrefs && window.TrkApkUiPrefs.noAutoGameFromHw ? apkSessionSongNoAuto(-1) : sessionSong(-1)));'],
    ['act("nexttrack", () => mediaActive() ? stepMedia(1) : sessionSong(1));',
     'act("nexttrack", () => mediaActive() ? stepMedia(1) : (window.TrkApkUiPrefs && window.TrkApkUiPrefs.noAutoGameFromHw ? apkSessionSongNoAuto(1) : sessionSong(1)));'],
    ['function installMediaSession() {\n  const ms = navigator.mediaSession; if (!ms) return;',
     '/* 🎧 trk-apk: イヤホンの次/前の操作でゲームを始めない（❓謎設定 noAutoGameFromHw） */\nasync function apkSessionSongNoAuto(dir) {\n  const pick = dir > 0 ? window.Trk.library.nextSong : window.Trk.library.prevSong;\n  if (typeof pick !== "function" || typeof selectSong !== "function") return;\n  const it = pick(); if (!it) return;\n  const wasPlaying = !!(core.video && !core.video.paused && !core.video.ended);\n  if (core.phase !== "title" && typeof toTitle === "function") window.Trk.play.toTitle();\n  await window.Trk.library.selectSong(it);\n  /* autoPlay を見ない: イヤホン操作ではゲームを始めない */\n  /* 2026-12-17：鳴っていたら新しい曲も続けて鳴らす（以前は曲が替わって止まっていた）。ゲームは始めない */\n  if (wasPlaying) { let tries = 0; const go = () => { if (core.phase !== "title" || !core.currentSong || core.currentSong.key !== it.key || !core.video || !core.video.paused) return; if (core.videoReady && typeof window.TrkMediaDispatch === "function") { window.TrkMediaDispatch("play"); return; } if (++tries < 50) setTimeout(go, 100); }; go(); }\n}\nfunction installMediaSession() {\n  const ms = navigator.mediaSession; if (!ms) return;']
  ]);
  /* 2026-12-17: fx-dock の goNext も同じ問題を持つ（タイトル画面で次の曲 → autoPlay でゲーム開始） */
  patchFile("fx-dock.js", [
    ['setAct("nexttrack", () => { goNext(); });',
     'setAct("nexttrack", () => { if (window.TrkApkUiPrefs && window.TrkApkUiPrefs.noAutoGameFromHw) { apkGoNextNoAuto(); } else { goNext(); } });'],
    ['async function goNext() {',
     '/* 🎧 trk-apk: イヤホンの次の曲でゲームを始めない */\nasync function apkGoNextNoAuto() {\n  if (typeof nextSong !== "function" || typeof selectSong !== "function") return;\n  const nx = nextSong(); if (!nx) return;\n  const wasPlaying = !!(core.video && !core.video.paused && !core.video.ended);\n  if (core.phase !== "title") window.Trk.play.toTitle();\n  await selectSong(nx);\n  /* autoPlay を見ない: イヤホン操作ではゲームを始めない */\n  /* 2026-12-17：鳴っていたら新しい曲も続けて鳴らす（以前は曲が替わって止まっていた）。ゲームは始めない */\n  if (wasPlaying) { let tries = 0; const go = () => { if (core.phase !== "title" || !core.currentSong || core.currentSong.key !== nx.key || !core.video || !core.video.paused) return; if (core.videoReady && typeof window.TrkMediaDispatch === "function") { window.TrkMediaDispatch("play"); return; } if (++tries < 50) setTimeout(go, 100); }; go(); }\n}\nasync function goNext() {']
  ]);
}

/* APK-only named debug commands; do not intercept Seed or modify upstream. */
{
  const cliPath = path.join(destination, "js", "cli.js");
  let cli = fs.readFileSync(cliPath, "utf8");
  for (const [original, replacement] of [
    ['const res = await execute(line, deps);', 'const res = (window.TrkApkPresets && window.TrkApkPresets.command(line)) || await execute(line, deps);'],
    ['run: line => execute(line, deps),', 'run: line => Promise.resolve((window.TrkApkPresets && window.TrkApkPresets.command(line)) || execute(line, deps)),']
  ]) {
    if (cli.split(original).length !== 2) throw new Error("Upstream CLI changed; review APK preset integration");
    cli = cli.replace(original, replacement);
  }
  fs.writeFileSync(cliPath, cli);
}

/* 2026-11-28：画面まわり（画面の向き・全画面のフリック・全ファイルのブラウズ）の CSS と JS。
   - CSS は </head> の直前（上流の CSS より後＝上書きできる）
   - JS は最後の script の後（上流の TrkVideoMax などが出来たあと。無ければ </body> の直前）
   どちらも**staged copy だけ**を触る（上流は無改修）。 */
{
  const indexPath = path.join(destination, "index.html");
  let html = fs.readFileSync(indexPath, "utf8");
  const apkCss = path.join(destination, "css", "apk-ux.css");
  const apkJs = path.join(destination, "js", "apk-ux.js");
  if (fs.existsSync(apkCss) && !html.includes("css/apk-ux.css")) {
    const at = html.lastIndexOf("</head>");
    if (at === -1) throw new Error("</head> not found in index.html");
    html = html.slice(0, at) + '<link rel="stylesheet" href="css/apk-ux.css">\n' + html.slice(at);
    console.log("Injected css/apk-ux.css before </head>");
  }
  if (fs.existsSync(apkJs) && !html.includes("js/apk-ux.js")) {
    const at = html.lastIndexOf("</body>");
    if (at === -1) throw new Error("</body> not found in index.html");
    /* apk-browse.js を先に読む（apk-ux.js が window.TrkBrowse を入口に使う） */
    const has = f => fs.existsSync(path.join(destination, "js", f));
    const inject = (has("apk-browse.js") ? '<script src="js/apk-browse.js"></script>\n' : "")
      + (has("apk-skin.js") ? '<script src="js/apk-skin.js"></script>\n' : "")
      + (has("apk-presets.js") ? '<script src="js/apk-presets.js"></script>\n' : "")
      + '<script src="js/apk-ux.js"></script>\n';
    html = html.slice(0, at) + inject + html.slice(at);
    console.log("Injected js/apk-browse.js + js/apk-skin.js + js/apk-ux.js before </body>");
  }
  fs.writeFileSync(indexPath, html);
}

console.log(`Prepared mobile-web/ (staged from trk@${currentSha(sub)})`);
function currentSha(dir) {
  try {
    return execFileSync("git", ["-C", dir, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "?";
  }
}
