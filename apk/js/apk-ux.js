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

  /* ================= 3. 全ファイルのブラウズ ================= */

  const browse = {
    root: null, path: "", stack: [], files: [], node: null, listNode: null, pathNode: null, titleNode: null
  };

  const library = () => {
    try { return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.TrkLibrary) || null; } catch (_) { return null; }
  };

  /* 曲・動画として読めるもの（trk の MEDIA_EXT を拡張。上流の一覧に載らない形式も拾う） */
  const MEDIA_EXT_EXTRA = ["m4a", "aac", "flac", "mp3", "ogg", "oga", "opus", "wav", "mka", "mkv", "mp4", "m4v",
    "webm", "avi", "mpg", "mpeg", "m2ts", "ts", "alac", "ape", "wv", "dsf", "dff", "aiff", "aif", "mpc", "tta"];
  const SUB_EXT = ["srt", "vtt", "lrc", "txt"];
  const extOf = name => {
    const s = String(name || "");
    const i = s.lastIndexOf(".");
    return i > 0 ? s.slice(i + 1).toLowerCase() : "";
  };

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  function fmtSize(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return "";
    if (n < 1024) return n + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(0) + " KB";
    if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(1) + " MB";
    return (n / 1073741824).toFixed(2) + " GB";
  }

  async function openBrowser() {
    const lib = library();
    if (!lib || typeof lib.listRoots !== "function") {
      toast("この画面は APK でだけ使えます");
      return;
    }
    buildBrowser();
    browse.node.hidden = false;
    document.body.classList.add("trkBrowseOpen");
    browse.listNode.textContent = "";
    const note = el("div", "trkBrowseNote", "📂 読み込み中…");
    browse.listNode.append(note);
    try {
      const res = await lib.listRoots({});
      browse.root = res || {};
      browse.stack = [];
      browse.path = "";
      renderRoots();
    } catch (e) {
      console.error(e);
      note.textContent = "フォルダーを読めませんでした（全ファイルアクセスの許可を確認してください）";
    }
  }

  function closeBrowser() {
    if (!browse.node) return;
    browse.node.hidden = true;
    document.body.classList.remove("trkBrowseOpen");
  }

  function buildBrowser() {
    if (browse.node) return browse.node;
    const wrap = el("div", "trkBrowseOverlay");
    wrap.id = "trkBrowse";
    wrap.hidden = true;
    wrap.setAttribute("role", "dialog");
    wrap.setAttribute("aria-modal", "true");
    wrap.setAttribute("aria-label", "ファイルを見る");

    const head = el("div", "trkBrowseHead");
    const back = el("button", "trkBrowseBack", "←");
    back.type = "button";
    back.setAttribute("aria-label", "上のフォルダーへ");
    back.addEventListener("click", () => goUp());
    browse.titleNode = el("strong", "trkBrowseTitle", "ファイルを見る");
    const close = el("button", "trkBrowseClose", "✕");
    close.type = "button";
    close.setAttribute("aria-label", "閉じる");
    close.addEventListener("click", closeBrowser);
    head.append(back, browse.titleNode, close);

    browse.pathNode = el("div", "trkBrowsePath", "");
    browse.listNode = el("div", "trkBrowseList");
    browse.listNode.setAttribute("role", "list");

    const foot = el("div", "trkBrowseFoot");
    const addAll = el("button", "trkBrowseAdd", "🎵 このフォルダーの曲をまとめて読み込む");
    addAll.type = "button";
    addAll.addEventListener("click", () => addFolderToLibrary());
    foot.append(addAll);

    wrap.append(head, browse.pathNode, browse.listNode, foot);
    wrap.addEventListener("keydown", e => { if (e.key === "Escape") { e.preventDefault(); goUp(); } });
    document.body.append(wrap);
    browse.node = wrap;
    return wrap;
  }

  function renderRoots() {
    const roots = (browse.root && browse.root.roots) || [];
    browse.titleNode.textContent = "ファイルを見る";
    browse.pathNode.textContent = browse.root && browse.root.allFiles === false
      ? "全ファイルアクセスが許可されていません（設定 → 全ファイルアクセス）"
      : "内部メモリ・SD カード";
    browse.listNode.textContent = "";
    if (!roots.length) {
      browse.listNode.append(el("div", "trkBrowseNote", "読み込める場所がありません"));
      return;
    }
    for (const r of roots) {
      const row = rowFor({ kind: "dir", name: r.name, path: r.path, count: "" });
      browse.listNode.append(row);
    }
  }

  function rowFor(entry) {
    const row = el("button", "trkBrowseRow");
    row.type = "button";
    row.setAttribute("role", "listitem");
    const icon = el("span", "trkBrowseIcon", entry.kind === "dir" ? "📁" : iconFor(entry.name));
    const name = el("span", "trkBrowseName", entry.name);
    const meta = el("span", "trkBrowseMeta", entry.kind === "dir"
      ? (entry.count === "" ? "" : String(entry.count) + " 項目")
      : [fmtSize(entry.size), extOf(entry.name).toUpperCase()].filter(Boolean).join(" · "));
    row.append(icon, name, meta);
    row.addEventListener("click", () => {
      if (entry.kind === "dir") openDir(entry);
      else addFiles([entry]);
    });
    return row;
  }

  function iconFor(name) {
    const ext = extOf(name);
    if (["mp4", "m4v", "mkv", "webm", "avi", "mpg", "mpeg", "m2ts", "ts"].includes(ext)) return "🎬";
    if (MEDIA_EXT_EXTRA.includes(ext)) return "🎵";
    if (SUB_EXT.includes(ext)) return "💬";
    if (["jpg", "jpeg", "png", "webp", "bmp"].includes(ext)) return "🖼";
    return "📄";
  }

  async function openDir(entry) {
    const lib = library();
    if (!lib || typeof lib.listDir !== "function") return;
    browse.listNode.textContent = "";
    browse.listNode.append(el("div", "trkBrowseNote", "読み込み中…"));
    try {
      const res = await lib.listDir({ path: entry.path });
      browse.path = res.path || entry.path;
      browse.titleNode.textContent = res.name || entry.name;
      browse.pathNode.textContent = browse.path;
      browse.stack.push({ path: browse.path, name: browse.titleNode.textContent });
      browse.files = (res.files || []).map(f => ({ kind: "file", ...f }));
      renderEntries(res);
    } catch (e) {
      console.error(e);
      browse.listNode.textContent = "";
      browse.listNode.append(el("div", "trkBrowseNote", "開けませんでした（権限が無いフォルダーかもしれません）"));
    }
  }

  function renderEntries(res) {
    browse.listNode.textContent = "";
    const dirs = res.dirs || [], files = res.files || [];
    if (!dirs.length && !files.length) {
      browse.listNode.append(el("div", "trkBrowseNote", "このフォルダーは空です"));
      return;
    }
    for (const d of dirs) browse.listNode.append(rowFor({ kind: "dir", ...d }));
    for (const f of files) browse.listNode.append(rowFor({ kind: "file", ...f }));
    if (res.truncated) browse.listNode.append(el("div", "trkBrowseNote", "多すぎるため途中まで表示しています"));
  }

  function goUp() {
    if (!browse.stack.length) { closeBrowser(); return; }
    saveSwipe();
    browse.stack.pop();
    const prev = browse.stack[browse.stack.length - 1];
    if (!prev) { browse.path = ""; renderRoots(); return; }
    openDir({ path: prev.path, name: prev.name });
  }

  function saveSwipe() { /* 予約（戻る位置の記憶は次の版で） */ }

  /* ---- 選んだファイルを trk の曲一覧へ ----
     上流の addSongFiles は MEDIA_EXT（mp3/m4a/flac/ogg/wav など）だけを受け付け、それ以外は
     黙って捨てる。ブラウズは全ファイルを出すので、ここで
       ・曲として読める形式 → addSongFiles（全形式を通すため MEDIA_EXT の外は Game1 の道）
       ・それ以外（.mkv/.ts など）→ addVideoFiles（映像としての下調べつき）
     を使い分ける。どちらも「一時の曲」として入る（ファイルは端末の中のまま）。 */
  const AUDIO_EXT_X = ["mp3", "m4a", "aac", "flac", "ogg", "oga", "opus", "wav"];
  const VIDEO_EXT_X = ["mp4", "m4v", "mkv", "webm", "mov", "avi", "mpg", "mpeg", "m2ts", "ts", "3gp", "ogv"];

  function nativeFileOf(f) {
    return {
      name: f.name,
      size: Math.max(0, Number(f.size) || 0),
      type: String(f.mime || ""),
      lastModified: Math.max(0, Number(f.modified) || Date.now()),
      __trkNativeFile: String(f.uri)
    };
  }

  async function addFiles(entries) {
    const lib = window.Trk && window.Trk.library;
    if (!lib) { toast("曲一覧に追加できませんでした"); return; }
    const audio = [], video = [];
    let skipped = 0;
    for (const f of entries) {
      if (!f || !f.uri) continue;
      const ext = extOf(f.name);
      if (VIDEO_EXT_X.includes(ext)) video.push(nativeFileOf(f));
      else if (AUDIO_EXT_X.includes(ext)) audio.push(nativeFileOf(f));
      else skipped++;                       /* 画像・PDF・字幕だけ等は曲にしない（一覧には出る） */
    }
    let added = 0;
    try {
      if (audio.length && typeof lib.addSongFiles === "function") { await lib.addSongFiles(audio); added += audio.length; }
      if (video.length && typeof lib.addVideoFiles === "function") { await lib.addVideoFiles(video); added += video.length; }
    } catch (e) {
      console.error(e);
    }
    if (!added) toast(skipped ? "この種類のファイルは曲として読み込めません" : "曲一覧に追加できませんでした");
    else toast(`🎵 ${added}件を曲一覧に追加しました${skipped ? `（${skipped}件は曲ではないので飛ばしました）` : ""}`);
    if (added) closeBrowser();
  }

  async function addFolderToLibrary() {
    /* このフォルダーを丸ごと読む（サブフォルダーも辿る）。端末の実フォルダーは SAF ではなく
       パスなので、ネイティブの一覧をそのまま辿って集める。件数が多いと時間がかかるので、
       途中経過を出しながら 1 回だけまとめて追加する。 */
    if (!browse.path) { toast("先にフォルダーを開いてください"); return; }
    const lib = library();
    if (!lib || typeof lib.listDir !== "function") return;
    const footBtn = browse.node && browse.node.querySelector ? browse.node.querySelector(".trkBrowseAdd") : null;
    if (footBtn) { footBtn.disabled = true; footBtn.textContent = "📂 読み込んでいます…"; }
    const files = [];
    let dirs = 0;
    const walk = async (path, depth) => {
      if (depth > 8 || files.length > 3000) return;
      let res;
      try { res = await lib.listDir({ path }); } catch (_) { return; }
      for (const f of (res.files || [])) {
        const ext = extOf(f.name);
        if (MEDIA_EXT_EXTRA.includes(ext) || VIDEO_EXT_X.includes(ext)) files.push(f);
      }
      for (const d of (res.dirs || [])) { dirs++; await walk(d.path, depth + 1); }
    };
    try {
      await walk(browse.path, 0);
    } finally {
      if (footBtn) { footBtn.disabled = false; footBtn.textContent = "🎵 このフォルダーの曲をまとめて読み込む"; }
    }
    if (!files.length) { toast("このフォルダーには曲・動画がありません"); return; }
    toast(`📂 ${files.length}件（${dirs}フォルダー）を読み込みます…`);
    await addFiles(files);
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

      const hint = el("div", "hint");
      hint.id = "trkApkUxHint";
      const fileRow = el("div", "trkApkRow");
      const openBrowse = el("button", "", "📂 端末のファイルを見る（全ファイル）");
      openBrowse.type = "button";
      openBrowse.id = "trkBrowseOpenBtn";
      openBrowse.addEventListener("click", () => { openBrowser(); });
      fileRow.append(openBrowse);

      wrap.append(orientRow, swipeRow, hint, fileRow);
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
      applySkinHook(b);
    } catch (_) { /* noop */ }
  }

  /* スキン差し替えの入口：CSS 変数（--trk-browse-*）を変えるだけで見た目が変わる。
     将来スキン集（apk/skins/*.css）から呼べるように、関数として公開しておく。 */
  const SKIN_VARS = ["--trk-browse-bg", "--trk-browse-fg", "--trk-browse-muted", "--trk-browse-accent",
    "--trk-browse-row", "--trk-browse-row-active", "--trk-browse-line"];
  function applySkinHook(node, vars) {
    /* 何もしない（既定は apk/css/apk-ux.css の変数）。スキンを当てるときの差し込み口。 */
    void node; void vars;
  }
  function applyBrowseSkin(vars) {
    try {
      const wrap = browse.node || buildBrowser();
      if (!wrap || !vars || typeof vars !== "object") return false;
      for (const k of Object.keys(vars)) {
        if (SKIN_VARS.includes(k)) wrap.style.setProperty(k, String(vars[k]));
      }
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
