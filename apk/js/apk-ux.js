// SPDX-License-Identifier: GPL-3.0-or-later
/*
 * apk-ux.js — trk-apk の「端末ならでは」の画面まわり（2026-11-28・M4）
 *
 * 上流（trk）は一切書き換えない。ここだけを重ねる。
 *
 * 1. 画面の向きの固定（TrkDisplay プラグイン）
 *    - 動画の全画面表示（TrkVideoMax）を開いている間 → 横画面（既定ON）
 *    - ゲーム中（core.phase === "playing" / "paused"）      → 横画面（既定ON）
 *    どちらも設定で OFF にできる。状況が重なったときは「動画 ＞ ゲーム ＞ 自動」の順で決める。
 *
 * 2. 動画の全画面から「フリックで戻る」（既定は下スワイプ）
 *    縦型の画面で全画面にすると、上・下のバーが画面の外に出て「最大化」「戻る」に
 *    触れなくなる。そこで全画面の上に指でスワイプするだけで閉じられる道を作る。
 *    設定で 下／右／両方／使用しない を選べる（既定＝下）。
 *
 * 3. 全ファイルのブラウズ（TrkLibraryPlugin.listRoots / listDir）
 *    VLC の「内部メモリ＞Download」と同じように、端末の実際のフォルダーを辿って
 *    曲・動画・字幕・画像まで一覧し、そのまま trk の曲一覧へ読み込む。
 *
 * 設計の約束：
 * - 上流のファイルには触らない（このファイルと CSS を足すだけ）。
 * - 上流の設定・保存の仕組み（core.settings／localStorage）は使わず、APK 側の
 *   localStorage（trk_apk_*）に保存する。上流のバックアップ・移行に影響しない。
 * - 端末の向きの制御が無い環境（ブラウザー）では何もしない（例外も出さない）。
 */
(() => {
  "use strict";

  const ORIENT_VIDEO_KEY = "trk_apk_orient_video";   /* 動画の全画面で横画面にする（既定 ON） */
  const ORIENT_GAME_KEY = "trk_apk_orient_game";     /* ゲーム中に横画面にする（既定 ON） */
  const SWIPE_KEY = "trk_apk_max_swipe";             /* 全画面から戻るフリック（down/right/both/off） */

  const boolFromLS = (key, dflt) => {
    try {
      const v = localStorage.getItem(key);
      if (v === "0") return false;
      if (v === "1") return true;
    } catch (_) { /* noop */ }
    return dflt;
  };
  const saveLS = (key, value) => {
    try { localStorage.setItem(key, String(value)); } catch (_) { /* noop */ }
  };

  let orientVideo = boolFromLS(ORIENT_VIDEO_KEY, true);
  let orientGame = boolFromLS(ORIENT_GAME_KEY, true);
  let swipeMode = "down";
  try {
    const v = localStorage.getItem(SWIPE_KEY);
    if (v === "down" || v === "right" || v === "both" || v === "off") swipeMode = v;
  } catch (_) { /* noop */ }

  const plugin = () => {
    try { return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.TrkDisplay) || null; } catch (_) { return null; }
  };

  function toast(text) {
    if (!text) return;
    try {
      if (window.Trk && window.Trk.play && typeof window.Trk.play.showToast === "function") {
        window.Trk.play.showToast(text);
        return;
      }
    } catch (_) { /* noop */ }
    try { console.info("[trk-apk]", text); } catch (_) { /* noop */ }
  }

  /* ================= 1. 画面の向き ================= */

  let applied = "";
  function currentOrientation() {
    const maxOn = !!(window.TrkVideoMax && typeof window.TrkVideoMax.isOpen === "function" && window.TrkVideoMax.isOpen());
    if (maxOn && orientVideo) return "landscape";
    let phase = "";
    try { phase = window.Trk && window.Trk.core ? String(window.Trk.core.phase || "") : ""; } catch (_) { phase = ""; }
    if ((phase === "playing" || phase === "paused") && orientGame) return "landscape";
    return "auto";
  }

  function syncOrientation() {
    const want = currentOrientation();
    if (want === applied) return want;
    applied = want;
    const p = plugin();
    if (!p || typeof p.setOrientation !== "function") return want;
    try {
      Promise.resolve(p.setOrientation({ mode: want })).catch(() => { /* noop */ });
      /* 横向きの全画面では画面を消さない（動画を見ている間だけ） */
      if (typeof p.setKeepScreenOn === "function") {
        const keep = want === "landscape" && !!(window.TrkVideoMax && window.TrkVideoMax.isOpen());
        Promise.resolve(p.setKeepScreenOn({ on: keep })).catch(() => { /* noop */ });
      }
    } catch (_) { /* noop */ }
    return want;
  }

  /* ================= 2. 全画面からフリックで戻る ================= */

  const SWIPE_MIN_PX = 64;          /* これだけ動いたら「フリック」とみなす */
  const SWIPE_RATIO = 1.35;         /* 縦横のうち、どちらが大きいか（斜めの誤爆を防ぐ） */
  const SWIPE_MAX_MS = 900;         /* ゆっくり動かしたときは「ドラッグ（移動）」の扱い */
  const SWIPE_START_ZONE = 0.18;    /* 画面の上端 18% から始まったスワイプだけ拾う（演出の競合を避ける） */

  let swipe = null;                 /* { id, x0, y0, t0, zone } */
  let hintNode = null;

  function maxIsOpen() {
    try { return !!(window.TrkVideoMax && window.TrkVideoMax.isOpen()); } catch (_) { return false; }
  }
  function maxRoot() {
    /* 上流（video-max.js）が作る全画面のルート。無ければ body の最後の固定要素を探さない（安全側）。 */
    try { return document.getElementById("videoMaxView"); } catch (_) { return null; }
  }

  function showSwipeHint() {
    if (swipeMode === "off" || !maxIsOpen()) return;
    if (!document || !document.body || typeof document.createElement !== "function") return;
    if (!hintNode) {
      hintNode = document.createElement("div");
      hintNode.id = "trkSwipeHint";
      hintNode.setAttribute("role", "status");
      hintNode.style.cssText = "position:fixed;left:50%;transform:translateX(-50%);top:calc(10px + env(safe-area-inset-top));" +
        "z-index:60001;background:rgba(12,14,22,.9);color:#ffe1a0;border:1px solid rgba(255,209,102,.45);" +
        "border-radius:999px;padding:6px 14px;font-size:13px;font-weight:700;pointer-events:none;" +
        "opacity:0;transition:opacity .25s";
      document.body.append(hintNode);
    }
    hintNode.textContent = swipeMode === "right" ? "→ 右へスワイプで戻る"
      : swipeMode === "both" ? "↓ 下か → 右へスワイプで戻る"
        : "↓ 下へスワイプで戻る";
    hintNode.style.opacity = "1";
    clearTimeout(hintNode.__trkTimer);
    hintNode.__trkTimer = setTimeout(() => { if (hintNode) hintNode.style.opacity = "0"; }, 2600);
  }

  function onDown(e) {
    if (!maxIsOpen() || swipeMode === "off") return;
    if (e.pointerType === "mouse") return;               /* マウスのドラッグは拡大・移動に使う */
    if (swipe || !e.isPrimary) return;
    const root = maxRoot();
    const rect = root ? root.getBoundingClientRect() : null;
    const h = (rect && rect.height) || window.innerHeight || 1;
    const y = (e.clientY || 0) - (rect ? rect.top : 0);
    /* 上端寄りで始まったスワイプだけ（操作バー・シークの上で始まったものは邪魔しない） */
    if (y > h * SWIPE_START_ZONE) return;
    swipe = { id: e.pointerId, x0: e.clientX || 0, y0: e.clientY || 0, t0: Date.now() };
  }

  function onMove(e) {
    if (!swipe || e.pointerId !== swipe.id) return;
    if (!maxIsOpen()) { swipe = null; return; }
    const dx = (e.clientX || 0) - swipe.x0, dy = (e.clientY || 0) - swipe.y0;
    const down = swipeMode === "down" || swipeMode === "both";
    const right = swipeMode === "right" || swipeMode === "both";
    const ok = (down && dy >= SWIPE_MIN_PX && dy >= Math.abs(dx) * SWIPE_RATIO)
      || (right && dx >= SWIPE_MIN_PX && dx >= Math.abs(dy) * SWIPE_RATIO);
    if (!ok) return;
    if (Date.now() - swipe.t0 > SWIPE_MAX_MS) { swipe = null; return; }   /* ゆっくり＝移動の操作 */
    swipe = null;
    try { if (e.cancelable) e.preventDefault(); } catch (_) { /* noop */ }
    try { window.TrkVideoMax.close(); } catch (_) { /* noop */ }
    toast(right && !down ? "→ 元の画面に戻りました" : "↓ 元の画面に戻りました");
    syncOrientation();
  }

  function onUp(e) {
    if (swipe && e.pointerId === swipe.id) swipe = null;
  }

  function installSwipe() {
    if (typeof window.addEventListener !== "function") return;
    window.addEventListener("pointerdown", onDown, { passive: true, capture: true });
    window.addEventListener("pointermove", onMove, { passive: false, capture: true });
    window.addEventListener("pointerup", onUp, { passive: true, capture: true });
    window.addEventListener("pointercancel", onUp, { passive: true, capture: true });
  }

  /* ================= 3. 全ファイルのブラウズ（本体は apk/js/apk-browse.js） =================
     画面・検索・並べ替え・スキンは apk-browse.js（window.TrkBrowse）が持つ。
     ここは入口（設定のボタン・曲一覧のボタン）から呼ぶ薄い橋渡しだけにする。 */

  function openBrowser(opts) {
    const b = window.TrkBrowse;
    if (!b || typeof b.open !== "function") { toast("この画面は APK でだけ使えます"); return; }
    try { Promise.resolve(b.open(opts || {})).catch(e => console.error(e)); } catch (e) { console.error(e); }
  }
  function closeBrowser() {
    try { if (window.TrkBrowse) window.TrkBrowse.close(); } catch (_) { /* noop */ }
  }

  /* ================= 設定 UI（設定 → オプション の下に足す） ================= */

  function injectSettings() {
    try {
      if (!document || typeof document.getElementById !== "function") return;
      if (document.getElementById("trkApkUxBox")) return;
      const box = document.getElementById("trkUnplayableBox") || document.getElementById("trkDecoderBox");
      if (!box || typeof box.insertAdjacentElement !== "function") return;
      const wrap = el("div", "");
      wrap.id = "trkApkUxBox";
      wrap.append(el("h3", "", "画面（APK）"));

      /* 画面の向き */
      const orientRow = el("div", "trkApkRow");
      orientRow.append(el("span", "trkApkRowLabel", "画面の向き"));
      const seg = el("div", "seg");
      seg.id = "trkOrientPicker";
      seg.setAttribute("role", "group");
      seg.setAttribute("aria-label", "画面の向き");
      const mk = (key, label, get, set) => {
        const b = el("button", "", label);
        b.type = "button";
        b.dataset.orient = key;
        const sync = () => {
          const on = !!get();
          b.classList.toggle("selected", on);
          b.setAttribute("aria-pressed", String(on));
        };
        b.addEventListener("click", () => { set(!get()); sync(); syncOrientation(); });
        seg.append(b);
        sync();
        return { sync };
      };
      mk("video", "動画は横画面", () => orientVideo, v => { orientVideo = v; saveLS(ORIENT_VIDEO_KEY, v ? "1" : "0"); updateHints(); });
      mk("game", "ゲーム中は横画面", () => orientGame, v => { orientGame = v; saveLS(ORIENT_GAME_KEY, v ? "1" : "0"); updateHints(); });
      orientRow.append(seg);

      /* 全画面から戻るフリック */
      const swipeRow = el("div", "trkApkRow");
      swipeRow.append(el("span", "trkApkRowLabel", "全画面から戻るフリック"));
      const swipeSeg = el("div", "seg");
      swipeSeg.id = "trkSwipePicker";
      swipeSeg.setAttribute("role", "group");
      swipeSeg.setAttribute("aria-label", "全画面から戻るフリック");
      for (const [value, label] of [["down", "下"], ["right", "右"], ["both", "両方"], ["off", "使わない"]]) {
        const b = el("button", "", label);
        b.type = "button";
        b.dataset.swipe = value;
        b.addEventListener("click", () => { setSwipe(value); });
        swipeSeg.append(b);
      }
      swipeRow.append(swipeSeg);

      /* 上流のアンテナ設定とは独立した、APK 専用の「裏での再生」の設定（どれも既定 ON）。
         2026-11-30：裏画面／画面オフ（自動スリープ）／プレイヤー画面の外、の3つに分けた。 */
      const bgApi = window.TrkApkBackground;
      const bgPrefsNow = bgApi && bgApi.prefs ? bgApi.prefs : { background: true, screenOff: true, outside: true };
      const backgroundRows = [];
      for (const [name, id, text] of [
        ["background", "trkApkBackgroundPlayback", " ホーム・他のアプリに切り替えても再生を続ける（既定ON）"],
        ["screenOff", "trkApkScreenOffPlayback", " 画面が消えても再生を続ける（自動スリープ・電源ボタン。既定ON）"],
        ["outside", "trkApkBackgroundOutside", " プレイヤー画面を閉じて流している曲にも当てる（既定ON）"]
      ]) {
        const row = el("div", "trkApkRow");
        const label = el("label", "");
        const input = el("input", "");
        input.type = "checkbox";
        input.id = id;
        input.checked = bgPrefsNow[name] !== false;
        input.addEventListener("change", () => {
          if (bgApi && typeof bgApi.set === "function") bgApi.set(name, input.checked);
        });
        label.append(input, document.createTextNode(text));
        row.append(label);
        backgroundRows.push(row);
      }
      const backgroundHint = el("div", "hint", "OFFにした場面では一時停止します。戻っても自動では再開しません。ゲーム中は従来どおり止まります。");
      const interactionRows = [];
      for (const [name, id, text] of [
        ["holdSeek", "trkApkHoldSeek", " プレイヤーの全画面で長押しによる巻き戻し・早送りを使う（既定OFF）"],
        ["holdSeekOutside", "trkApkHoldSeekOutside", " プレイヤー以外でも全画面の長押しシークを使う（既定OFF）"],
        ["effectsNow", "trkApkEffectsNow", " 通常のエフェクトタブに曲名と再生／一時停止ボタンを表示（既定ON）"],
        ["noAutoGameFromHw", "trkApkNoAutoGameFromHw", " イヤホン操作でゲームを自動開始しない（既定ON）"]
      ]) {
        const row = el("div", "trkApkRow"), label = el("label", ""), input = el("input", "");
        input.type = "checkbox"; input.id = id;
        input.checked = !!(window.TrkApkUiPrefs && window.TrkApkUiPrefs[name]);
        input.addEventListener("change", () => window.TrkApkUiPrefs && window.TrkApkUiPrefs.set(name, input.checked));
        label.append(input, document.createTextNode(text)); row.append(label); interactionRows.push(row);
      }
      const hint = el("div", "hint");
      hint.id = "trkApkUxHint";
      const fileRow = el("div", "trkApkRow");
      const openBrowse = el("button", "", "📂 端末のファイルを見る（全ファイル）");
      openBrowse.type = "button";
      openBrowse.id = "trkBrowseOpenBtn";
      openBrowse.addEventListener("click", () => { openBrowser(); });
      fileRow.append(openBrowse);

      /* 🔄 2026-12-17: presetRow は緊急復旧タブに移動（apk-ux.jsからは削除） */
      wrap.append(...backgroundRows, backgroundHint, ...interactionRows, orientRow, swipeRow, hint, fileRow);
      box.insertAdjacentElement("afterend", wrap);
      setSwipe(swipeMode, true);
      updateHints();
    } catch (_) { /* noop */ }
  }

  function setSwipe(value, silent) {
    if (["down", "right", "both", "off"].includes(value)) {
      swipeMode = value;
      saveLS(SWIPE_KEY, value);
    }
    try {
      const seg = document.getElementById("trkSwipePicker");
      if (seg && typeof seg.querySelectorAll === "function") {
        for (const b of seg.querySelectorAll("button[data-swipe]")) {
          const on = b.dataset.swipe === swipeMode;
          b.classList.toggle("selected", on);
          b.setAttribute("aria-pressed", String(on));
        }
      }
    } catch (_) { /* noop */ }
    updateHints();
    if (!silent) toast(swipeMode === "off" ? "全画面から戻るフリックを止めました" : "全画面から戻るフリックを変えました");
  }

  function updateHints() {
    try {
      const h = document.getElementById("trkApkUxHint");
      if (!h) return;
      const swipeText = swipeMode === "off" ? "全画面は ✕ か ESC で閉じます"
        : swipeMode === "right" ? "全画面の上端から右へスワイプすると元の画面に戻ります"
          : swipeMode === "both" ? "全画面の上端から下か右へスワイプすると元の画面に戻ります"
            : "全画面の上端から下へスワイプすると元の画面に戻ります";
      const orientText = (orientVideo || orientGame)
        ? `横画面の固定：${orientVideo ? "動画" : ""}${orientVideo && orientGame ? "・" : ""}${orientGame ? "ゲーム中" : ""}`
        : "横画面の固定：しません（端末の自動回転に任せます）";
      h.textContent = `${orientText}。${swipeText}。`;
    } catch (_) { /* noop */ }
  }

  /* 曲一覧の「＋」の並びにも入口を足す（設定を開かなくても使えるように）。
     上流のボタンを包むのではなく、横に 1 つ足すだけ（id が変わらないので配線は壊れない）。 */
  function injectLibraryButton() {
    try {
      if (typeof document === "undefined" || !document || typeof document.getElementById !== "function") return;
      if (document.getElementById("trkBrowseOpenBtnLib")) return;
      const anchor = document.getElementById("libOpenBtn") || document.getElementById("libShareBtn");
      if (!anchor || typeof anchor.insertAdjacentElement !== "function") return;
      const b = el("button", "trkBrowseLibBtn", "📂 ファイルを見る");
      b.type = "button";
      b.id = "trkBrowseOpenBtnLib";
      b.title = "端末のフォルダーをそのまま辿って曲を読み込みます（VLC の内部メモリ相当）";
      b.addEventListener("click", () => { openBrowser(); });
      anchor.insertAdjacentElement("afterend", b);
    } catch (_) { /* noop */ }
  }

  /* 見た目（スキン）の入口。apk-browse.js のスキン集（night/paper/midnight/…）を切り替える。 */
  function applyBrowseSkin(id) {
    try {
      const b = window.TrkBrowse;
      if (!b || typeof b.applySkin !== "function") return false;
      b.applySkin(id, { announce: true });
      return true;
    } catch (_) { return false; }
  }

  /* ================= 起動時の接続 ================= */

  function hookUpstream() {
    /* 全画面の開閉（TrkVideoMax.onChange）とゲームの局面（core.on("phase")）で向きを合わせる */
    try {
      if (window.TrkVideoMax && typeof window.TrkVideoMax.onChange === "function") {
        window.TrkVideoMax.onChange(open => {
          syncOrientation();
          if (open) setTimeout(showSwipeHint, 350);
        });
      }
    } catch (_) { /* noop */ }
    try {
      const core = window.Trk && window.Trk.core;
      if (core && typeof core.on === "function") {
        core.on("phase", () => { syncOrientation(); });
        core.on("screen", () => { syncOrientation(); });
      }
    } catch (_) { /* noop */ }
  }

  function start() {
    installSwipe();
    const compact = typeof document.getElementById === "function" ? document.getElementById("trkApkCompactEffects") : null;
    if (compact && window.TrkApkUiPrefs) {
      compact.checked = window.TrkApkUiPrefs.compactEffects;
      compact.addEventListener("change", () => window.TrkApkUiPrefs.set("compactEffects", compact.checked));
    }
    /* 2026-12-17: UX機能を注入 */
    if (typeof injectLibrarySortExtensions === "function") injectLibrarySortExtensions();
    if (typeof injectSettingsReorganization === "function") injectSettingsReorganization();
    if (typeof injectEmergencyPresetButton === "function") injectEmergencyPresetButton();
    
    injectSettings();
    injectLibraryButton();
    hookUpstream();
    syncOrientation();
    /* 設定画面は遅れて組み立てられることがあるので、数回だけ様子を見る */
    let tries = 0;
    const timer = setInterval(() => {
      tries++;
      injectSettings();
      injectLibraryButton();
      hookUpstream();
      if (typeof injectLibrarySortExtensions === "function") injectLibrarySortExtensions();
      if (typeof injectSettingsReorganization === "function") injectSettingsReorganization();
      if (typeof injectEmergencyPresetButton === "function") injectEmergencyPresetButton();
      if (tries > 20) clearInterval(timer);
    }, 500);
  }

  if (typeof document !== "undefined" && document) {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
    else start();
  }

  /* 外部（テスト・診断）から触れる API */
  window.TrkApkUx = Object.freeze({
    version: 1,
    syncOrientation,
    get orientation() { return currentOrientation(); },
    get orientVideo() { return orientVideo; },
    set orientVideo(v) { orientVideo = !!v; saveLS(ORIENT_VIDEO_KEY, v ? "1" : "0"); updateHints(); },
    get orientGame() { return orientGame; },
    set orientGame(v) { orientGame = !!v; saveLS(ORIENT_GAME_KEY, v ? "1" : "0"); updateHints(); },
    get swipeMode() { return swipeMode; },
    setSwipe,
    openBrowser,
    closeBrowser,
    applyBrowseSkin,
    get browseSkins() { try { return window.TrkBrowse ? window.TrkBrowse.skins() : []; } catch (_) { return []; } },
    /* テスト用：スワイプの判定だけを抜き出して試せるようにする */
    swipeDecision(dx, dy, ms) {
      const down = swipeMode === "down" || swipeMode === "both";
      const right = swipeMode === "right" || swipeMode === "both";
      if (swipeMode === "off") return "";
      if (ms > SWIPE_MAX_MS) return "";
      if (down && dy >= SWIPE_MIN_PX && dy >= Math.abs(dx) * SWIPE_RATIO) return "down";
      if (right && dx >= SWIPE_MIN_PX && dx >= Math.abs(dy) * SWIPE_RATIO) return "right";
      return "";
    }
  });
})();

/* ================= UX Features Implementation ================= */

/* 4. ライブラリのソート拡張（2026-12-17） */
const LIB_SORT_KEY = "trk_apk_lib_sort_order";

function injectLibrarySortExtensions() {
  const libSort = typeof document.getElementById === "function" ? document.getElementById("libSort") : null;
  if (!libSort || libSort.dataset.apkSortInjected) return;
  
  // 4つの新しいソートオプションを追加
  const newOptions = [
    { value: "added", text: "追加した順" },
    { value: "artist", text: "アーティスト順" },
    { value: "album", text: "アルバム順" },
    { value: "duration", text: "長さ順" }
  ];
  
  newOptions.forEach(opt => {
    const option = document.createElement("option");
    option.value = opt.value;
    option.textContent = opt.text;
    libSort.appendChild(option);
  });
  
  // 昇順/降順ボタンを追加
  const libHeader = libSort.closest(".libHeader") || libSort.parentElement;
  if (libHeader && !document.getElementById("libSortOrderBtn")) {
    const orderBtn = document.createElement("button");
    orderBtn.id = "libSortOrderBtn";
    orderBtn.type = "button";
    orderBtn.className = "miniBtn";
    orderBtn.textContent = "↑";
    orderBtn.title = "昇順";
    
    // 設定から初期値を取得
    let sortOrder = 1;
    try {
      const saved = localStorage.getItem(LIB_SORT_KEY);
      if (saved === "-1") sortOrder = -1;
    } catch (_) { /* noop */ }
    
    if (sortOrder === -1) {
      orderBtn.textContent = "↓";
      orderBtn.title = "降順";
    }
    
    orderBtn.addEventListener("click", () => {
      sortOrder *= -1;
      orderBtn.textContent = sortOrder === 1 ? "↑" : "↓";
      orderBtn.title = sortOrder === 1 ? "昇順" : "降順";
      try {
        localStorage.setItem(LIB_SORT_KEY, String(sortOrder));
      } catch (_) { /* noop */ }
      
      // ライブラリを再描画
      if (window.Trk && window.Trk.lib && typeof window.Trk.lib.renderLib === "function") {
        window.Trk.lib.renderLib();
      }
    });
    
    libHeader.appendChild(orderBtn);
  }
  
  libSort.dataset.apkSortInjected = "1";
}

/* 5. 設定タブの再編（2026-12-17） */
function injectSettingsReorganization() {
  // 「書体と題字の追加」パネルを作成
  const appearancePanel = typeof document.querySelector === "function" ? document.querySelector('details[data-i18n="secDisplay"]') : null;
  if (!appearancePanel || document.getElementById("fontsLogosPanel")) return;
  
  // 新しいパネルを作成
  const newPanel = document.createElement("details");
  newPanel.id = "fontsLogosPanel";
  newPanel.className = "panel";
  newPanel.open = true;
  
  const summary = document.createElement("summary");
  summary.setAttribute("data-i18n", "secFontsLogos");
  summary.textContent = "🔤 書体と題字の追加";
  newPanel.appendChild(summary);
  
  // 書体の組み合わせを移動
  const typoLabel = appearancePanel.querySelector('label:has(#typoPairing)');
  const typoHint = appearancePanel.querySelector('[data-i18n="typoHint"]');
  const typoState = document.getElementById("typoState");
  const typoUse = document.getElementById("typoUse");
  const typoImportBtn = document.getElementById("typoImportBtn");
  const typoImportFile = document.getElementById("typoImportFile");
  const typoImportHint = appearancePanel.querySelector('[data-i18n="typoImportHint"]');
  const typoImportState = document.getElementById("typoImportState");
  
  if (typoLabel) newPanel.appendChild(typoLabel.cloneNode(true));
  if (typoHint) newPanel.appendChild(typoHint.cloneNode(true));
  if (typoState) newPanel.appendChild(typoState);
  if (typoUse) newPanel.appendChild(typoUse);
  if (typoImportBtn) {
    const miniActions = document.createElement("div");
    miniActions.className = "miniActions";
    miniActions.appendChild(typoImportBtn);
    newPanel.appendChild(miniActions);
  }
  if (typoImportFile) newPanel.appendChild(typoImportFile);
  if (typoImportHint) newPanel.appendChild(typoImportHint.cloneNode(true));
  if (typoImportState) newPanel.appendChild(typoImportState);
  
  // 題字の書体を移動
  const tfHeading = appearancePanel.querySelector('[data-i18n="tfHeading"]');
  const titleFontPanel = document.getElementById("titleFontPanel");
  if (tfHeading) newPanel.appendChild(tfHeading.cloneNode(true));
  if (titleFontPanel) newPanel.appendChild(titleFontPanel);
  
  // 各モードの専用設定を移動
  const modeViewPanel = document.getElementById("modeViewPanel");
  if (modeViewPanel) newPanel.appendChild(modeViewPanel);
  
  // 見た目パネルの後に挿入
  appearancePanel.parentElement.insertBefore(newPanel, appearancePanel.nextSibling);
}

/* 6. 緊急復旧タブにdebug trk1ボタンを追加（2026-12-17） */
function injectEmergencyPresetButton() {
  const emergencyPanel = typeof document.getElementById === "function" ? document.getElementById("emergencyPanel") : null;
  if (!emergencyPanel || document.getElementById("trkApkPresetTrk1")) return;
  
  // ボタンを作成
  const miniActions = emergencyPanel.querySelector(".miniActions") || document.createElement("div");
  if (!miniActions.parentElement) {
    miniActions.className = "miniActions";
    emergencyPanel.appendChild(miniActions);
  }
  
  const presetBtn = document.createElement("button");
  presetBtn.id = "trkApkPresetTrk1";
  presetBtn.type = "button";
  presetBtn.textContent = "テスト設定 debug trk1 を適用";
  presetBtn.addEventListener("click", () => {
    const api = window.TrkApkPresets;
    if (!api) {
      const status = document.getElementById("trkApkPresetTrk1Status");
      if (status) status.textContent = "プリセットを読み込めませんでした。";
      return;
    }
    const res = api.apply("trk1");
    const status = document.getElementById("trkApkPresetTrk1Status");
    if (status) status.textContent = res.out.map(x => x.text).join(" ");
  });
  
  miniActions.appendChild(presetBtn);
  
  // ステータス表示を追加
  const status = document.createElement("div");
  status.id = "trkApkPresetTrk1Status";
  status.className = "hint status";
  emergencyPanel.appendChild(status);
}

