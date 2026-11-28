// SPDX-License-Identifier: GPL-3.0-or-later
/*
 * apk/js/apk-browse.js — 全ファイルのブラウズ画面（2026-11-28・M3.6）
 *
 * VLC の「ブラウザー → 内部メモリ」に相当する画面。apk-ux.js から独立させて、
 * ・検索（このフォルダー／下の階層まで）
 * ・並べ替え（名前／更新日時／大きさ／種類・昇順・降順）
 * ・絞り込み（すべて／曲／動画／字幕／画像）
 * ・複数選択（チェックした曲だけ読み込む）
 * ・見た目（スキン：apk/skins/*.css の CSS 変数を当てる）
 * を持たせる。
 *
 * 画面は APK 側が作り（上流の index.html には何も足さない）、ネイティブの
 * TrkLibraryPlugin.listRoots / listDir だけを使う。
 * グローバルに window.TrkBrowse を公開する（apk-ux.js が入口ボタンを配線する）。
 */
(() => {
  "use strict";

  if (window.TrkBrowse && window.TrkBrowse.version) return;   /* 二重読み込みはしない */

  /* ---------------- 保存（APK 専用の localStorage。上流の設定には触れない） ---------------- */
  const K_SKIN = "trk_apk_browse_skin";
  const K_SORT = "trk_apk_browse_sort";
  const K_DIR = "trk_apk_browse_dir";
  const K_KIND = "trk_apk_browse_kind";
  const K_DEEP = "trk_apk_browse_deep";       /* 「下の階層まで検索」を既定にするか */
  const K_HISTORY = "trk_apk_browse_history"; /* 検索履歴（新しい順・最大 12 件） */
  const K_FAV = "trk_apk_browse_favs";       /* お気に入りフォルダー（並び順つき） */
  const K_RECENT = "trk_apk_browse_recentdirs"; /* 最近開いたフォルダー */
  const K_FAV_ORDER = "trk_apk_browse_fav_order"; /* お気に入りの並び順（manual/recent） */
  const K_VISITS = "trk_apk_browse_visits";   /* フォルダーを開いた回数（自動お気に入りの判定） */
  const K_HINT = "trk_apk_browse_hint_swipe"; /* スワイプ削除の案内を出したか */
  const K_FAV_OFF = "trk_apk_browse_fav_off"; /* 自分で外した場所（勝手に自動で戻さない） */
  const K_CACHE = "trk_apk_browse_cache";     /* 下の階層検索の結果（2 回目を速くする） */

  const readLS = (k, dflt) => { try { const v = localStorage.getItem(k); return v == null ? dflt : v; } catch (_) { return dflt; } };
  const writeLS = (k, v) => { try { localStorage.setItem(k, String(v)); } catch (_) { /* noop */ } };

  /* ---------------- 拡張子の分類 ----------------
     上流 trk の MEDIA_EXT は mp3/m4a/flac/ogg/wav などに限られる。ブラウズは「全ファイル」を
     出すのが役目なので、一覧には全部出し、曲として読むときにだけ種類で振り分ける。 */
  const AUDIO_EXT = ["mp3", "m4a", "m4b", "aac", "flac", "ogg", "oga", "opus", "wav", "mka", "weba",
    "aiff", "aif", "alac", "ape", "wv", "dsf", "dff", "mpc", "tta", "mid", "midi"];
  const VIDEO_EXT = ["mp4", "m4v", "mkv", "webm", "mov", "avi", "mpg", "mpeg", "mpe", "m2v", "m2ts", "ts", "3gp", "ogv"];
  const SUB_EXT = ["srt", "vtt", "lrc", "ass", "ssa", "txt"];
  const CHART_EXT = ["tja", "osu", "sm", "chart"];   /* trk の譜面（同名の曲に付く） */
  const IMAGE_EXT = ["jpg", "jpeg", "png", "webp", "bmp", "gif", "avif"];

  const extOf = name => {
    const s = String(name || "");
    const i = s.lastIndexOf(".");
    return i > 0 ? s.slice(i + 1).toLowerCase() : "";
  };
  const kindOf = name => {
    const e = extOf(name);
    if (VIDEO_EXT.includes(e)) return "video";
    if (AUDIO_EXT.includes(e)) return "audio";
    if (SUB_EXT.includes(e) || CHART_EXT.includes(e)) return "sub";
    if (IMAGE_EXT.includes(e)) return "image";
    return "other";
  };
  const iconOf = name => ({ video: "🎬", audio: "🎵", sub: "💬", image: "🖼" }[kindOf(name)] || "📄");

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  function toast(text) {
    if (!text) return;
    try {
      if (window.Trk && window.Trk.play && typeof window.Trk.play.showToast === "function") { window.Trk.play.showToast(text); return; }
    } catch (_) { /* noop */ }
    try { console.info("[trk-apk]", text); } catch (_) { /* noop */ }
  }
  const library = () => {
    try { return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.TrkLibrary) || null; } catch (_) { return null; }
  };
  /* ネイティブ呼び出しは必ずここを通す（診断・テストで「何を何回呼んだか」を見られる） */
  const nav = { listDir: 0, listRoots: 0 };
  function callListDir(lib, path) { nav.listDir++; return lib.listDir({ path }); }
  function callListRoots(lib) { nav.listRoots++; return lib.listRoots({}); }
  const fmtSize = bytes => {
    const n = Number(bytes) || 0;
    if (n <= 0) return "";
    if (n < 1024) return n + " B";
    if (n < 1048576) return (n / 1024).toFixed(0) + " KB";
    if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB";
    return (n / 1073741824).toFixed(2) + " GB";
  };

  /* ================= スキン（見た目の差し替え） =================
     スキンは「CSS 変数の組」だけで表す（apk/skins/*.css と同じ値を持つ）。
     画面を作り直さずに色を差し替えられるので、切り替えが一瞬で終わる。 */
  /* 内蔵スキン。色そのものは apk/skins/<id>.css が正本（index.html で読み込む）。
     ここは「並び順と名前」だけを持つ。JS で色を二重に持たないので、
     CSS を書き換えればそのまま見た目が変わる。 */
  const SKINS = [
    { id: "night", name: "夜" },
    { id: "paper", name: "紙" },
    { id: "midnight", name: "深藍" },
    { id: "forest", name: "森" },
    { id: "sakura", name: "桜" },
    { id: "neon", name: "ネオン" },
    { id: "hacker", name: "端末" }
  ];
  /* 実行中に足せるスキン（設定から自作を当てたいとき・将来のスキン配布用）。
     { id, name, vars:{ "--trk-browse-bg": ..., ... } } */
  const EXTRA_SKINS = [];
  function allSkins() { return SKINS.concat(EXTRA_SKINS); }

  const SKIN_IDS = () => allSkins().map(s => s.id);
  const skinById = id => allSkins().find(s => s.id === id) || SKINS[0];

  let skinId = readLS(K_SKIN, "night");
  if (!SKIN_IDS().includes(skinId)) skinId = "night";

  const skinWatchers = new Set();
  function notifySkin(id) { for (const fn of skinWatchers) { try { fn(id); } catch (_) { /* noop */ } } }

  function applySkin(id, opts) {
    if (SKIN_IDS().includes(id)) { skinId = id; writeLS(K_SKIN, id); }
    const skin = skinById(skinId);
    try {
      const wrap = ensureNode();
      if (wrap) {
        wrap.dataset.skin = skin.id;                       /* CSS（apk/skins/*.css）が色を決める */
        /* 実行中に足したスキン（CSS を持たないもの）だけ、変数を直接当てる */
        if (skin.vars && wrap.style && typeof wrap.style.setProperty === "function") {
          for (const k of Object.keys(skin.vars)) wrap.style.setProperty(k, skin.vars[k]);
        }
      }
      syncSkinPicker();
    } catch (_) { /* noop */ }
    notifySkin(skin.id);
    if (opts && opts.announce) toast(`🎨 見た目を「${skin.name}」にしました`);
    return skin.id;
  }

  /** 自作スキンを登録する（CSS を足さずに色だけ差し替えたいとき） */
  function registerSkin(def) {
    if (!def || !def.id || SKIN_IDS().includes(def.id)) return false;
    EXTRA_SKINS.push({ id: String(def.id), name: String(def.name || def.id), vars: def.vars || {} });
    renderSkinButtons();
    return true;
  }

  /* ---------------- 並べ替え・絞り込み（純粋な関数。テストから直接試せる） ---------------- */
  const SORTS = [
    { id: "name", label: "名前" },
    { id: "date", label: "更新日時" },
    { id: "size", label: "大きさ" },
    { id: "kind", label: "種類" }
  ];
  const KINDS = [
    { id: "all", label: "すべて" },
    { id: "audio", label: "🎵 曲" },
    { id: "video", label: "🎬 動画" },
    { id: "sub", label: "💬 字幕" },
    { id: "image", label: "🖼 画像" }
  ];

  /* sortSpec は "name" / "size-desc" / "date-asc" のような文字列で保存する */
  function parseSort(spec) {
    const s = String(spec || "name");
    const i = s.lastIndexOf("-");
    const dir = i > 0 && (s.slice(i + 1) === "desc" || s.slice(i + 1) === "asc") ? s.slice(i + 1) : "asc";
    const key = i > 0 ? s.slice(0, i) : s;
    return { key: ["name", "date", "size", "kind"].includes(key) ? key : "name", dir };
  }
  const sortSpec = (key, dir) => `${key}-${dir === "desc" ? "desc" : "asc"}`;

  /* ---------------- お気に入りと「最近開いた場所」 ----------------
     フォルダーを「☆ → ★」で溜めておき、ブラウズ画面を開いたときの**ホーム**に並べる。
     ・保存するのは「パス・名前・自動か手動か」だけ（ファイルは持たない）
     ・並び順は手動（↑↓ で入れ替え／設定で「最近使った順」にも切替可）
     ・スワイプ（横）で 1 件ずつ消せる（ゴミ箱のアイコンより速い） */
  const FAV_MAX = 24;
  const FAV_SHOW = 8;        /* ホームに最初に出す件数（多すぎると「探す」より遅い） */
  const RECENT_DIR_MAX = 8;

  const favState = { order: "manual" };   /* manual | recent */
  try { const v = readLS(K_FAV_ORDER, ""); if (v === "manual" || v === "recent") favState.order = v; } catch (_) { /* noop */ }

  let favs = [];
  try {
    const arr = JSON.parse(readLS(K_FAV, "[]"));
    if (Array.isArray(arr)) {
      favs = arr
        .filter(f => f && typeof f.path === "string" && f.path)
        .map(f => ({
          path: String(f.path),
          name: String(f.name || f.path.split("/").pop() || f.path),
          auto: !!f.auto,
          at: Number(f.at) || 0,
          seq: Number(f.seq) || 0
        }))
        .slice(0, FAV_MAX);
    }
  } catch (_) { favs = []; }

  let recentDirs = [];
  try {
    const arr = JSON.parse(readLS(K_RECENT, "[]"));
    if (Array.isArray(arr)) recentDirs = arr.filter(x => x && typeof x.path === "string").slice(0, RECENT_DIR_MAX);
  } catch (_) { recentDirs = []; }

  const saveFavs = () => writeLS(K_FAV, JSON.stringify(favs));
  const saveRecent = () => writeLS(K_RECENT, JSON.stringify(recentDirs));

  /* 開いた回数。1 回開いただけの場所をホームに並べても邪魔なので、
     「2 回以上開いた場所」だけを自動でお気に入りに足す（手動の☆は 1 回で入る）。 */
  const VISIT_AUTO = 2;
  let visits = {};
  try {
    const obj = JSON.parse(readLS(K_VISITS, "{}"));
    if (obj && typeof obj === "object") {
      for (const k of Object.keys(obj)) if (typeof obj[k] === "number" && obj[k] > 0) visits[k] = obj[k];
    }
  } catch (_) { visits = {}; }
  const saveVisits = () => writeLS(K_VISITS, JSON.stringify(visits));

  /* 自分で★を外した場所は「もう自動では戻さない」。これが無いと、
     外したそばから開くたびに戻ってきて、お気に入りが信用されなくなる。 */
  let favOff = [];
  try {
    const arr = JSON.parse(readLS(K_FAV_OFF, "[]"));
    if (Array.isArray(arr)) favOff = arr.filter(x => typeof x === "string").slice(-200);
  } catch (_) { favOff = []; }
  const saveFavOff = () => writeLS(K_FAV_OFF, JSON.stringify(favOff));

  /* 並びの基準は「時刻」ではなく単調増加の番号（Date.now() は同じミリ秒で衝突し、
     消える順番がぶれる）。保存済みの値から続きを始める。 */
  let favSeq = Math.max(0, ...favs.map(f => Number(f.seq) || 0));
  const nextSeq = () => ++favSeq;

  const favOf = path => favs.find(f => f.path === path) || null;
  const isFav = path => !!favOf(path);

  /** その場所を開いたことを数える（自動お気に入りの判定に使う）。 */
  function noteVisit(dir) {
    const path = String((dir && dir.path) || "");
    if (!path) return 0;
    visits[path] = (Number(visits[path]) || 0) + 1;
    /* 数えすぎないよう、ときどき掃除する（開かない場所の記録は捨てる） */
    const keys = Object.keys(visits);
    if (keys.length > 200) {
      keys.sort((a, b) => visits[b] - visits[a]);
      const keep = {};
      for (const k of keys.slice(0, 120)) keep[k] = visits[k];
      visits = keep;
    }
    saveVisits();
    return visits[path];
  }

  /** お気に入りに足す。auto=true なら「使ったら自動で覚える」ぶん（後で外せる）。 */
  function addFav(dir, opts) {
    const path = String((dir && dir.path) || "");
    if (!path) return false;
    const name = String((dir && dir.name) || path.split("/").pop() || path);
    const existing = favOf(path);
    if (existing) {
      existing.name = name || existing.name;
      existing.at = Date.now();
      existing.seq = nextSeq();
      if (opts && opts.auto === false) existing.auto = false;   /* 手動で☆を押したら「自動」を解除 */
      if (existing.auto) {
        /* 自動ぶんは、開くたびに「自動のいちばん上」へ持ち上げる（よく使う場所が上に来る） */
        const i = favs.indexOf(existing);
        if (i >= 0) { favs.splice(i, 1); favs.splice(favs.findIndex(f => f.auto) < 0 ? favs.length : favs.findIndex(f => f.auto), 0, existing); }
      }
      saveFavs();
      return false;                                            /* すでにあった */
    }
    const auto = !!(opts && opts.auto);
    if (auto && favOff.includes(path)) return false;    /* 自分で外した場所は自動では戻さない */
    if (!auto && favOff.includes(path)) { favOff = favOff.filter(x => x !== path); saveFavOff(); }
    /* 並びは「手動（☆）が先・追加した順」「自動はその後ろ・新しい順」。
       自分で選んだものが先に見えるほうが、探しやすい。 */
    const idxOfFirstAuto = () => {
      const i = favs.findIndex(f => f.auto);
      return i < 0 ? favs.length : i;
    };
    let item = null;
    if (favs.length >= FAV_MAX) {
      /* いっぱい。自動ぶんがあれば、いちばん古い 1 件を落として場所を空ける（手動の☆は消さない） */
      const autoIdx = favs.map((f, i) => (f.auto ? i : -1)).filter(i => i >= 0);
      if (!autoIdx.length) return false;
      let oldest = autoIdx[0];
      for (const i of autoIdx) if ((favs[i].seq || 0) < (favs[oldest].seq || 0)) oldest = i;
      favs.splice(oldest, 1);     /* 入れ替えで消えただけなので「外した」記録は残さない */
    }
    item = { path, name, auto, at: Date.now(), seq: nextSeq() };
    if (auto) {
      /* 自動は「手動のすぐ後ろ」に入れる＝自動どうしでは新しいものが上 */
      favs.splice(idxOfFirstAuto(), 0, item);
    } else {
      /* 手動は「手動の最後」に入れる＝☆を押した順に並ぶ */
      favs.splice(idxOfFirstAuto(), 0, item);
    }
    saveFavs();
    return true;
  }

  function removeFav(path, opts) {
    const before = favs.length;
    const p = String(path || "");
    favs = favs.filter(f => f.path !== p);
    if (opts && opts.remember === false) { /* 自動の入れ替えで消えただけ（外した記録は残さない） */ }
    else if (p && !favOff.includes(p)) { favOff.push(p); saveFavOff(); }
    if (favs.length !== before) { saveFavs(); return true; }
    return false;
  }

  /** お気に入りの並べ替え（↑↓）。index は favs の位置。 */
  function moveFav(path, delta) {
    const i = favs.findIndex(f => f.path === path);
    if (i < 0) return false;
    const j = i + Number(delta || 0);
    if (j < 0 || j >= favs.length) return false;
    const [item] = favs.splice(i, 1);
    favs.splice(j, 0, item);
    favState.order = "manual";
    writeLS(K_FAV_ORDER, "manual");
    saveFavs();
    return true;
  }

  function setFavOrder(order) {
    favState.order = order === "recent" ? "recent" : "manual";
    writeLS(K_FAV_ORDER, favState.order);
    pushHome();
    renderHome();
    return favState.order;
  }

  /** ホームに並べる順（手動 or 最近使った順） */
  function sortedFavs() {
    const list = favs.slice();
    if (favState.order === "recent") list.sort((a, b) => (b.seq || 0) - (a.seq || 0));
    return list;
  }

  /** 最近開いたフォルダー（お気に入りに入っているものは省く） */
  function rememberRecentDir(dir) {
    const path = String((dir && dir.path) || "");
    if (!path) return;
    recentDirs = [{ path, name: String(dir.name || path.split("/").pop() || path), at: Date.now() }]
      .concat(recentDirs.filter(x => x.path !== path))
      .slice(0, RECENT_DIR_MAX);
    saveRecent();
    if (favState.order === "recent") {
      const f = favOf(path);
      if (f) { f.at = Date.now(); f.seq = nextSeq(); saveFavs(); }
    }
  }

  /* ---------------- 検索履歴 ----------------
     「さっき探した名前」を残しておくと、Download のようなフォルダーで楽になる。
     保存は APK 専用の localStorage（上流の設定には触れない）。 */
  const HISTORY_MAX = 12;
  let history = [];
  try {
    const raw = readLS(K_HISTORY, "[]");
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) history = arr.filter(x => typeof x === "string" && x.trim()).slice(0, HISTORY_MAX);
  } catch (_) { history = []; }

  function rememberQuery(q) {
    const word = String(q || "").trim();
    /* 日本語は 1 文字（「曲」「花」）でも意味があるので覚える。英数字は 2 文字から
       （1 文字は打ち間違い・誤爆が多い）。 */
    const cjk = /[\u3000-\u9fff\uff00-\uffef]/.test(word);
    if (word.length < (cjk ? 1 : 2)) return history.slice();
    history = [word].concat(history.filter(x => x !== word)).slice(0, HISTORY_MAX);
    writeLS(K_HISTORY, JSON.stringify(history));
    renderHistory();
    return history.slice();
  }
  function forgetQuery(q) {
    history = history.filter(x => x !== q);
    writeLS(K_HISTORY, JSON.stringify(history));
    renderHistory();
    return history.slice();
  }
  function clearHistory() {
    history = [];
    writeLS(K_HISTORY, "[]");
    renderHistory();
    return [];
  }

  /* 日本語の名前を自然な順で（"曲2" < "曲10"）。localeCompare が無い環境でも落ちない。 */
  function compareName(a, b) {
    try { return String(a).localeCompare(String(b), "ja", { numeric: true, sensitivity: "base" }); }
    catch (_) { return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0; }
  }

  /**
   * 一覧を「並べ替え＋検索＋種類の絞り込み」する。
   * フォルダーは常に先頭（並べ替えは名前順）、ファイルは設定した順。
   * @returns {{dirs: Array, files: Array, matched: number, hidden: number}}
   */
  function applyView(entries, opts) {
    const o = opts || {};
    const query = String(o.query || "").trim().toLowerCase();
    const kind = KINDS.some(k => k.id === o.kind) ? o.kind : "all";
    const { key, dir } = parseSort(o.sort);
    const sign = dir === "desc" ? -1 : 1;
    const dirs = [], files = [];
    for (const e of (entries || [])) {
      if (!e) continue;
      if (query && !String(e.name || "").toLowerCase().includes(query)) continue;
      if (e.kind === "dir") { dirs.push(e); continue; }
      if (kind !== "all" && kindOf(e.name) !== kind) continue;
      files.push(e);
    }
    dirs.sort((a, b) => compareName(a.name, b.name));
    files.sort((a, b) => {
      if (key === "size") return sign * ((Number(a.size) || 0) - (Number(b.size) || 0)) || compareName(a.name, b.name);
      if (key === "date") return sign * ((Number(a.modified) || 0) - (Number(b.modified) || 0)) || compareName(a.name, b.name);
      if (key === "kind") {
        const order = ["audio", "video", "sub", "image", "other"];
        return sign * (order.indexOf(kindOf(a.name)) - order.indexOf(kindOf(b.name))) || compareName(a.name, b.name);
      }
      return sign * compareName(a.name, b.name);
    });
    return { dirs, files, matched: files.length, hidden: (entries || []).length - dirs.length - files.length };
  }

  /* ---------------- 画面の状態 ---------------- */
  const state = {
    node: null, listNode: null, pathNode: null, titleNode: null, searchNode: null,
    sortSeg: null, kindSeg: null, skinSeg: null, statusNode: null, footBtn: null,
    roots: [], stack: [], entries: [], path: "", title: "ファイルを見る",
    query: "", sort: readLS(K_SORT, "name-asc"), kind: readLS(K_KIND, "all"),
    selected: [], selectMode: false, loading: false,
    deep: readLS(K_DEEP, "0") === "1",       /* 「下の階層まで」検索が既定か */
    deepQuery: "", deepBusy: false, deepFiles: [],      /* 下の階層まで検索した結果 */
    deepScanned: 0, deepTotal: 0, deepDir: "",          /* 進捗（探索したフォルダー数） */
    deepCached: 0,                                      /* うち、覚えていた分（速く出せた数） */
    historyOpen: false,
    home: false,          /* ホーム（お気に入り＋最近の場所）を出しているか */
    cameHome: false,      /* ホームのカードから入った（← でホームへ戻る） */
    homeEdit: false,      /* ホームの編集モード（↑↓・✕ を出す。通常はタップで開くだけ） */
    homeAll: false,       /* お気に入りを全部出すか（既定はよく使う 8 件まで） */
    pathStack: []         /* 開いた場所（戻るときに、来た道をそのまま戻る） */
  };
  /* ホームの再描画（renderHome の定義後に本体を差し込む。それまでは何もしない） */
  let pushHome = () => {};
  if (!["all"].concat(KINDS.map(k => k.id)).includes(state.kind)) state.kind = "all";

  /* ---------------- 画面を組み立てる ---------------- */
  function ensureNode() {
    if (state.node) return state.node;
    if (typeof document === "undefined" || !document || typeof document.body === "undefined" || !document.body) return null;
    const wrap = el("div", "trkBrowseOverlay");
    wrap.id = "trkBrowse";
    wrap.hidden = true;
    wrap.setAttribute("role", "dialog");
    wrap.setAttribute("aria-modal", "true");
    wrap.setAttribute("aria-label", "ファイルを見る");
    wrap.dataset.skin = skinId;

    /* 1段目：戻る・見出し・閉じる */
    const head = el("div", "trkBrowseHead");
    const back = el("button", "trkBrowseBack", "←");
    back.type = "button";
    back.id = "trkBrowseBack";
    back.setAttribute("aria-label", "上のフォルダーへ");
    back.addEventListener("click", goUp);
    state.titleNode = el("strong", "trkBrowseTitle", "ファイルを見る");
    const close = el("button", "trkBrowseClose", "✕");
    close.type = "button";
    close.setAttribute("aria-label", "閉じる");
    close.addEventListener("click", close);
    head.append(back, state.titleNode, close);

    /* 🏠 ホーム（お気に入り）と ★（いまのフォルダーをお気に入りへ） */
    const homeBtn = el("button", "trkBrowseHomeBtn", "🏠");
    homeBtn.type = "button";
    homeBtn.id = "trkBrowseHomeBtn";
    homeBtn.setAttribute("aria-label", "お気に入りの場所へ");
    homeBtn.title = "お気に入りと最近の場所";
    homeBtn.addEventListener("click", () => { showHome(); });
    state.homeBtn = homeBtn;
    const favBtn = el("button", "trkBrowseFavBtn", "☆");
    favBtn.type = "button";
    favBtn.id = "trkBrowseFavBtn";
    favBtn.setAttribute("aria-label", "いまのフォルダーをお気に入りにする");
    favBtn.addEventListener("click", () => { toggleCurrentFav(); });
    state.favBtn = favBtn;
    /* 並び：←（戻る）🏠（ホーム） 見出し ☆（お気に入り） ✕（閉じる）
       よく押す「戻る」を左端に、行き先を変える 🏠 をその隣に置く。 */
    head.insertBefore(favBtn, close);
    head.insertBefore(homeBtn, back);

    state.pathNode = el("div", "trkBrowsePath", "");

    /* 2段目：検索・並べ替え・絞り込み */
    const tools = el("div", "trkBrowseTools");
    const searchWrap = el("label", "trkBrowseSearch");
    searchWrap.append(el("span", "trkBrowseSearchIcon", "🔎"));
    state.searchNode = document.createElement("input");
    state.searchNode.type = "search";
    state.searchNode.className = "trkBrowseSearchInput";
    state.searchNode.placeholder = "このフォルダーで検索";
    state.searchNode.setAttribute("aria-label", "ファイル名で検索");
    state.searchNode.addEventListener("input", () => {
      state.query = state.searchNode.value || "";
      state.deepFiles = []; state.deepQuery = "";     /* 打ち替えたら、下の階層の結果は捨てる */
      if (state.home) { renderHome(); return; }        /* ホームでは、その場でお気に入りを絞り込む */
      render();
    });
    state.searchNode.addEventListener("keydown", e => {
      if (e.key === "Enter") { e.preventDefault(); runSearch(state.query, { deep: state.deep }); }
    });
    state.searchNode.addEventListener("focus", () => { showHistory(true); });
    searchWrap.append(state.searchNode);
    const clearBtn = el("button", "trkBrowseSearchClear", "✕");
    clearBtn.type = "button";
    clearBtn.setAttribute("aria-label", "検索を消す");
    clearBtn.addEventListener("click", () => {
      state.query = ""; state.searchNode.value = "";
      state.deepFiles = []; state.deepQuery = ""; showHistory(false); render();
    });
    searchWrap.append(clearBtn);
    /* 🔽 「下の階層まで検索」— このフォルダーの下も探す（既定は設定で決める） */
    const deepBtn = el("button", "trkBrowseDeepBtn", "🔽 下も");
    deepBtn.type = "button";
    deepBtn.id = "trkBrowseDeepBtn";
    deepBtn.title = "このフォルダーの下の階層まで探す";
    deepBtn.addEventListener("click", () => {
      state.deep = !state.deep;
      writeLS(K_DEEP, state.deep ? "1" : "0");
      syncDeepPicker();
      if (state.query) runSearch(state.query, { deep: state.deep });
      if (state.deep) toast("🔽 下の階層まで探します（フォルダーが多いと時間がかかります）");
    });
    searchWrap.append(deepBtn);
    tools.append(searchWrap);

    /* 履歴（検索欄の下に、折りたたみで出す） */
    state.historyWrap = el("div", "trkBrowseHistory");
    state.historyWrap.hidden = true;
    state.historyWrap.id = "trkBrowseHistory";
    tools.append(state.historyWrap);

    const sortRow = el("div", "trkBrowseChips");
    state.sortSeg = el("div", "seg trkBrowseSeg");
    state.sortSeg.setAttribute("role", "group");
    state.sortSeg.setAttribute("aria-label", "並べ替え");
    for (const s of SORTS) {
      const b = el("button", "trkBrowseChip", s.label);
      b.type = "button";
      b.dataset.sort = s.id;
      b.addEventListener("click", () => {
        const cur = parseSort(state.sort);
        /* 同じ列をもう一度押したら昇順↔降順。別の列なら昇順から */
        setSort(cur.key === s.id ? sortSpec(s.id, cur.dir === "asc" ? "desc" : "asc") : sortSpec(s.id, "asc"));
      });
      state.sortSeg.append(b);
    }
    const dirBtn = el("button", "trkBrowseDirBtn", "↑");
    dirBtn.type = "button";
    dirBtn.id = "trkBrowseDirBtn";
    dirBtn.setAttribute("aria-label", "昇順・降順を切り替え");
    dirBtn.addEventListener("click", () => {
      const cur = parseSort(state.sort);
      setSort(sortSpec(cur.key, cur.dir === "asc" ? "desc" : "asc"));
    });
    state.sortSeg.append(dirBtn);
    sortRow.append(state.sortSeg);
    tools.append(sortRow);

    const kindRow = el("div", "trkBrowseChips");
    state.kindSeg = el("div", "seg trkBrowseSeg");
    state.kindSeg.setAttribute("role", "group");
    state.kindSeg.setAttribute("aria-label", "種類で絞り込む");
    for (const k of KINDS) {
      const b = el("button", "trkBrowseChip", k.label);
      b.type = "button";
      b.dataset.kind = k.id;
      b.addEventListener("click", () => { state.kind = k.id; writeLS(K_KIND, k.id); render(); });
      state.kindSeg.append(b);
    }
    kindRow.append(state.kindSeg);
    tools.append(kindRow);

    /* 3段目：一覧 */
    state.listNode = el("div", "trkBrowseList");
    state.listNode.id = "trkBrowseList";           /* 診断・テストから一覧を引くため */
    state.listNode.setAttribute("role", "list");
    state.statusNode = el("div", "trkBrowseStatus", "");
    state.statusNode.setAttribute("role", "status");
    state.statusNode.setAttribute("aria-live", "polite");

    /* 4段目：操作（選択したものを読み込む ／ まとめて読み込む） */
    const foot = el("div", "trkBrowseFoot");
    state.footBtn = el("button", "trkBrowseAdd", "🎵 このフォルダーの曲をまとめて読み込む");
    state.footBtn.type = "button";
    state.footBtn.addEventListener("click", () => addFolderToLibrary());
    const selectBtn = el("button", "trkBrowseSelect", "☑ 選ぶ");
    selectBtn.type = "button";
    selectBtn.id = "trkBrowseSelectBtn";
    selectBtn.addEventListener("click", () => {
      state.selectMode = !state.selectMode;
      if (!state.selectMode) state.selected = [];
      render();
    });
    const loadBtn = el("button", "trkBrowseAdd trkBrowseLoadSel", "✅ 選んだものを読み込む");
    loadBtn.type = "button";
    loadBtn.id = "trkBrowseLoadSelBtn";
    loadBtn.hidden = true;
    loadBtn.addEventListener("click", () => {
      const picked = state.entries.filter(e => e.uri && state.selected.includes(e.uri));
      if (!picked.length) { toast("読み込むファイルを選んでください"); return; }
      addFiles(picked);
    });
    state.selectBtn = selectBtn;
    state.loadBtn = loadBtn;
    const footRow = el("div", "trkBrowseFootRow");
    footRow.append(selectBtn, loadBtn);
    foot.append(footRow, state.footBtn);

    /* 5段目：見た目（スキン） */
    const skinRow = el("div", "trkBrowseChips trkBrowseSkinRow");
    state.skinSeg = el("div", "seg trkBrowseSeg");
    state.skinSeg.setAttribute("role", "group");
    state.skinSeg.setAttribute("aria-label", "見た目");
    renderSkinButtons();
    const skinLabel = el("span", "trkBrowseSkinLabel", "見た目");
    skinRow.append(skinLabel, state.skinSeg);
    skinRow.hidden = true;
    state.skinRow = skinRow;

    /* 🎨 見た目（スキン）は畳んでおく。ツール列の 🎨 で開く */
    const skinToggle = el("button", "trkBrowseChip trkBrowseSkinToggle", "🎨 見た目");
    skinToggle.type = "button";
    skinToggle.id = "trkBrowseSkinToggle";
    const skinWrap = el("div", "trkBrowseChips");
    skinWrap.append(skinToggle);
    tools.append(skinWrap);
    skinToggle.addEventListener("click", () => {
      skinRow.hidden = !skinRow.hidden;
      skinToggle.classList.toggle("selected", !skinRow.hidden);
      skinToggle.textContent = skinRow.hidden ? "🎨 見た目" : "🎨 見た目を閉じる";
    });

    wrap.append(head, state.pathNode, tools, state.listNode, state.statusNode, foot, skinRow);
    wrap.addEventListener("keydown", e => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (state.deepBusy) { cancelDeep(); return; }
      if (state.historyOpen) { showHistory(false); return; }
      if (state.query) {
        state.query = ""; if (state.searchNode) state.searchNode.value = "";
        state.deepFiles = []; state.deepQuery = "";
        render(); return;
      }
      goUp();
    });
    document.body.append(wrap);
    state.node = wrap;
    applySkin(skinId, {});
    syncSortPicker();
    syncKindPicker();
    return wrap;
  }

  /* スキンのボタン（自作スキンを登録したら作り直す） */
  function renderSkinButtons() {
    if (!state.skinSeg) return;
    state.skinSeg.textContent = "";
    for (const s of allSkins()) {
      const b = el("button", "trkBrowseChip", s.name);
      b.type = "button";
      b.dataset.skin = s.id;
      b.addEventListener("click", () => applySkin(s.id, { announce: true }));
      state.skinSeg.append(b);
    }
    syncSkinPicker();
  }

  function setSort(spec) {
    state.sort = parseSort(spec).key + "-" + parseSort(spec).dir;
    writeLS(K_SORT, state.sort);
    render();
  }
  function syncSortPicker() {
    const { key, dir } = parseSort(state.sort);
    try {
      if (state.sortSeg) {
        for (const b of state.sortSeg.querySelectorAll(".trkBrowseChip")) {
          const on = b.dataset.sort === key;
          b.classList.toggle("selected", on);
          b.setAttribute("aria-pressed", String(on));
        }
      }
      const d = state.sortSeg && state.sortSeg.querySelector(".trkBrowseDirBtn");
      if (d) { d.textContent = dir === "asc" ? "↑" : "↓"; d.title = dir === "asc" ? "昇順（小さい順）" : "降順（大きい順）"; }
    } catch (_) { /* noop */ }
  }
  function syncKindPicker() {
    try {
      if (!state.kindSeg) return;
      for (const b of state.kindSeg.querySelectorAll(".trkBrowseChip")) {
        const on = b.dataset.kind === state.kind;
        b.classList.toggle("selected", on);
        b.setAttribute("aria-pressed", String(on));
      }
    } catch (_) { /* noop */ }
  }
  function syncSkinPicker() {
    try {
      if (!state.skinSeg) return;
      for (const b of state.skinSeg.querySelectorAll(".trkBrowseChip")) {
        const on = b.dataset.skin === skinId;
        b.classList.toggle("selected", on);
        b.setAttribute("aria-pressed", String(on));
      }
    } catch (_) { /* noop */ }
  }

  /* ---------------- 下の階層まで検索 ----------------
     「開いているフォルダーの中だけ」では足りないとき（Download に散らばった曲など）に、
     下のフォルダーを順に辿って名前で探す。数が多いと時間がかかるので、
     ・結果はキャンセル可能（state.deepToken が変わったら止める）
     ・進捗（探索したフォルダー数と見つけた件数）を出す
     ・最大 8 階層 / 3000 ファイル まで（ネイティブ側と同じ上限） */
  const DEEP_MAX_FILES = 3000;
  const DEEP_MAX_DIRS = 400;

  /* ---------------- 下の階層検索のキャッシュ ----------------
     同じフォルダーをもう一度「下も探す」すると、毎回 400 フォルダーを舐め直していた。
     探索した一覧（フォルダー → 中身の名前）を覚えておき、次のときはネイティブを呼ばずに
     同じ答えを出す。古くならないよう、次のどれかで捨てる／確かめ直す：
       ・一定時間（CACHE_TTL）を過ぎたら使わない
       ・フォルダーの更新日時（listDir の dirs[].modified）が変わっていたら、その枝だけ捨てる
       ・「新しく作られたフォルダー」を見落とさないよう、一定時間ごとに一度は舐め直す
     保存は APK 専用の localStorage（上流の設定には触れない）。容量を食いすぎないよう
     フォルダー数と件数に上限を置き、超えたら古いものから捨てる。 */
  const CACHE_TTL = 10 * 60 * 1000;      /* 10 分 */
  const CACHE_MAX_DIRS = 600;            /* 覚えておくフォルダー数 */
  const CACHE_MAX_CHARS = 900 * 1024;    /* JSON のおおよその上限（localStorage を圧迫しない） */
  const cache = { at: 0, root: "", dirs: {} };   /* dirs[path] = { at, files: [name...], subdirs: [{path,name,modified}] } */
  let cacheDirty = false;

  function loadCache() {
    try {
      const obj = JSON.parse(readLS(K_CACHE, "{}"));
      if (obj && typeof obj === "object" && obj.dirs && typeof obj.dirs === "object") {
        cache.at = Number(obj.at) || 0;
        cache.root = String(obj.root || "");
        cache.dirs = obj.dirs;
      }
    } catch (_) { /* 壊れていたら捨てる */ }
    return cache;
  }

  function saveCache() {
    if (!cacheDirty) return;
    try {
      const keys = Object.keys(cache.dirs);
      /* 古い（使っていない）ものから落として上限に収める */
      if (keys.length > CACHE_MAX_DIRS) {
        keys.sort((a, b) => (cache.dirs[a].at || 0) - (cache.dirs[b].at || 0));
        for (const k of keys.slice(0, keys.length - CACHE_MAX_DIRS)) delete cache.dirs[k];
      }
      let text = JSON.stringify(cache);
      while (text.length > CACHE_MAX_CHARS) {
        const ks = Object.keys(cache.dirs).sort((a, b) => (cache.dirs[a].at || 0) - (cache.dirs[b].at || 0));
        if (!ks.length) break;
        /* 一度に 1 割ずつ捨てる（何度も JSON 化しない） */
        for (const k of ks.slice(0, Math.max(1, Math.ceil(ks.length / 10)))) delete cache.dirs[k];
        text = JSON.stringify(cache);
      }
      writeLS(K_CACHE, text);
      cacheDirty = false;
    } catch (_) { /* 入らなければ諦める（検索は動く） */ }
  }

  const cacheFresh = () => !!cache.at && (Date.now() - cache.at) < CACHE_TTL;

  /**
   * フォルダーを開いたとき（＝いまの中身が確かなとき）に、覚えている内容と突き合わせる。
   * 増えた・減った・更新日時が変わった枝だけ捨てる（全部捨てない）。
   * これをしないと「増やしたはずのフォルダーが出てこない」＝キャッシュが嘘をつく。
   */
  function revalidateCache(path, res) {
    if (!path || !cache.dirs[path]) return false;
    const rec = cache.dirs[path];
    const now = (res.dirs || []).map(d => `${d.name}:${d.modified || 0}`).sort().join("|");
    const old = (rec.subdirs || []).map(d => `${d.name}:${d.modified || 0}`).sort().join("|");
    const nowFiles = (res.files || []).length;
    const oldFiles = (rec.files || []).length;
    if (now === old && nowFiles === oldFiles) return false;
    /* 中身が変わった：この階層は捨てる。下の階層も、消えた／変わった枝だけ捨てる。 */
    delete cache.dirs[path];
    const fresh = new Map((res.dirs || []).map(d => [d.path, d.modified || 0]));
    for (const k of Object.keys(cache.dirs)) {
      if (!k.startsWith(path.replace(/\/+$/, "") + "/")) continue;
      if (!fresh.has(k)) { delete cache.dirs[k]; continue; }
    }
    for (const [p2, mod] of fresh) {
      const c = cache.dirs[p2];
      if (c && c.modified != null && Number(c.modified) !== Number(mod)) delete cache.dirs[p2];
    }
    cacheDirty = true;
    saveCache();
    return true;
  }

  function clearSearchCache() {
    cache.at = 0; cache.root = ""; cache.dirs = {};
    cacheDirty = false;
    try { localStorage.removeItem(K_CACHE); } catch (_) { /* noop */ }
  }

  async function runSearch(query, opts) {
    const word = String(query || "").trim();
    if (!word) { state.query = ""; showHistory(true); render(); return; }
    if (state.home) {
      /* ホームで打ち始めたら、端末のルートから探せるようにする（空のホームで「見つかりません」にしない） */
      state.home = false;
      state.pathStack = [];
      state.entries = [];
      state.path = "";
      if (state.titleNode) state.titleNode.textContent = "ファイルを見る";
      if (state.pathNode) state.pathNode.textContent = "端末のフォルダーから探します";
    }
    state.query = word;
    if (state.searchNode && state.searchNode.value !== word) state.searchNode.value = word;
    rememberQuery(word);
    showHistory(false);
    if (!(opts && opts.deep)) { state.deepFiles = []; state.deepQuery = ""; render(); return; }

    const lib = library();
    if (!lib || typeof lib.listDir !== "function") { render(); return; }
    const token = (state.deepToken || 0) + 1;
    state.deepToken = token;
    state.deepBusy = true; state.deepFiles = []; state.deepQuery = word;
    state.deepScanned = 0; state.deepTotal = 0; state.deepDir = "";
    state.deepCached = 0;
    render();
    const lower = word.toLowerCase();
    const found = [];
    let dirs = 0;
    let fromCache = 0;

    /* キャッシュから 1 フォルダー分を引き当てる。更新日時が変わっていたら「古い」と判断する。 */
    const cachedListing = path => {
      if (!cacheFresh()) return null;
      const rec = cache.dirs[path];
      if (!rec || !Array.isArray(rec.files)) return null;
      return rec;
    };

    /* 結果の行に必要な情報（uri・大きさ・日時）は名前だけでは足りない。
       キャッシュには「名前・大きさ・更新日時」を残し、当たったときはネイティブを呼ばずに組み立てる。 */
    const rebuildFile = (entry, dir) => ({
      kind: "file",
      name: entry.name,
      uri: entry.uri || `${dir}/${entry.name}`,
      size: entry.size || 0,
      modified: entry.modified || 0,
      mime: entry.mime || "",
      dir
    });

    const remember = (path, res) => {
      const rec = cache.dirs[path] || {};
      rec.at = Date.now();
      rec.modified = Number(res.modified) || 0;
      rec.files = (res.files || []).slice(0, 2000).map(f => ({ name: f.name, uri: f.uri, size: f.size, modified: f.modified, mime: f.mime }));
      rec.subdirs = (res.dirs || []).slice(0, 2000).map(d => ({ path: d.path, name: d.name, modified: d.modified || 0, count: d.count }));
      cache.dirs[path] = rec;
      cacheDirty = true;
    };

    const walk = async path => {
      if (token !== state.deepToken) return;                    /* 新しい検索が始まった */
      if (dirs >= DEEP_MAX_DIRS || found.length >= DEEP_MAX_FILES) return;
      const hit = cachedListing(path);
      let listing = null;
      if (hit) {
        listing = { files: hit.files || [], dirs: hit.subdirs || [] };
        fromCache++;
        state.deepCached = fromCache;
        state.deepScanned = dirs;
      } else {
        let res;
        try { res = await callListDir(lib, path); } catch (_) { return; }
        remember(path, res);
        listing = { files: res.files || [], dirs: res.dirs || [] };
      }
      dirs++;
      state.deepScanned = dirs; state.deepDir = path;
      for (const f of listing.files) {
        if (!String(f.name || "").toLowerCase().includes(lower)) continue;
        if (state.kind !== "all" && kindOf(f.name) !== state.kind) continue;
        found.push(rebuildFile(f, path));
        if (found.length >= DEEP_MAX_FILES) break;
      }
      renderDeepProgress();
      for (const d of listing.dirs) {
        if (token !== state.deepToken) return;
        await walk(d.path);
      }
    };
    if (!cache.at) cache.at = Date.now();
    cache.root = state.path;
    await walk(state.path);
    if (token !== state.deepToken) return;
    saveCache();
    state.deepBusy = false;
    state.deepFiles = found.sort((a, b) => compareName(a.name, b.name));
    state.deepCached = fromCache;
    render();
    if (!found.length) toast(`🔽 下の階層には「${word}」が見つかりませんでした${fromCache ? "（覚えていた範囲で）" : ""}`);
    else toast(`🔽 下の階層で ${found.length}件 見つかりました${fromCache ? "（すぐ出ました）" : ""}`);
  }

  function cancelDeep() {
    if (!state.deepBusy) return false;
    state.deepToken = (state.deepToken || 0) + 1;    /* walk は次のフォルダーで止まる */
    state.deepBusy = false;
    render();
    return true;
  }

  function renderDeepProgress() {
    if (!state.deepBusy) return;
    /* 一覧は描き直さず、進捗の 1 行だけ更新する（スクロール位置が飛ばない） */
    setStatus(`🔽 ${state.deepScanned}フォルダーを探しました（${(state.deepDir || "").split("/").pop() || "…"}）`);
  }

  /* ---------------- 検索履歴の表示 ---------------- */
  function showHistory(on) {
    state.historyOpen = !!on;
    if (!state.historyWrap) return;
    state.historyWrap.hidden = !on || !history.length;
    if (on) renderHistory();
  }

  function renderHistory() {
    const wrap = state.historyWrap;
    if (!wrap) return;
    wrap.textContent = "";
    if (!history.length) { wrap.hidden = true; return; }
    wrap.hidden = !state.historyOpen;
    const head = el("div", "trkBrowseHistoryHead");
    head.append(el("span", "trkBrowseHistoryTitle", "🕘 最近の検索"));
    const clearBtn = el("button", "trkBrowseHistoryClear", "消す");
    clearBtn.type = "button";
    clearBtn.addEventListener("click", () => { clearHistory(); toast("検索履歴を消しました"); });
    head.append(clearBtn);
    wrap.append(head);
    for (const word of history) {
      const row = el("div", "trkBrowseHistoryRow");
      const b = el("button", "trkBrowseHistoryItem", word);
      b.type = "button";
      b.addEventListener("click", () => { runSearch(word, { deep: state.deep }); });
      const del = el("button", "trkBrowseHistoryDel", "✕");
      del.type = "button";
      del.setAttribute("aria-label", `「${word}」を履歴から消す`);
      del.addEventListener("click", () => { forgetQuery(word); });
      row.append(b, del);
      wrap.append(row);
    }
  }

  function syncDeepPicker() {
    try {
      const b = document.getElementById("trkBrowseDeepBtn");
      if (!b) return;
      b.classList.toggle("selected", state.deep);
      b.setAttribute("aria-pressed", String(state.deep));
      b.textContent = state.deep ? "🔽 下も探す" : "🔽 下も";
    } catch (_) { /* noop */ }
  }

  /* ---------------- ホーム（お気に入り・最近の場所） ----------------
     ブラウズ画面を開いたときの入口。「どこから始めるか」を毎回フォルダーで辿らせない。
     ・お気に入り：☆ で追加、★ で解除、↑↓ で並べ替え、横スワイプで削除
     ・最近の場所：直近 8 か所（お気に入りに入っているものは省く） */
  function showHome() {
    state.home = true;
    state.path = "";
    state.stack = []; state.pathStack = [];
    state.entries = [];
    state.query = ""; if (state.searchNode) state.searchNode.value = "";
    state.deepFiles = []; state.deepQuery = ""; state.deepBusy = false;
    state.deepToken = (state.deepToken || 0) + 1;
    showHistory(false);
    if (state.titleNode) state.titleNode.textContent = "お気に入りの場所";
    if (state.pathNode) state.pathNode.textContent = favs.length ? `${favs.length} 件のお気に入り` : "★ でフォルダーを登録できます";
    syncFavButton();
    renderHome();
  }

  function renderHome() {
    if (!state.node) return;
    const list = state.listNode;
    if (!list) return;
    list.textContent = "";
    state.loading = false;
    syncFavButton();

    /* 見出し（お気に入り／件数／並べ替え・編集） */
    const q = String(state.query || "").trim().toLowerCase();
    const allFavs = sortedFavs();
    const favList = q
      ? allFavs.filter(f => String(f.name || "").toLowerCase().includes(q) || String(f.path).toLowerCase().includes(q))
      : allFavs;
    const head = el("div", "trkBrowseHomeHead");
    head.append(el("span", "trkBrowseHomeHeadText", "⭐ お気に入り"));
    if (favList.length) head.append(el("span", "trkBrowseHomeHeadCount", `${favList.length}`));
    const headTools = el("div", "trkBrowseHomeHeadTools");
    if (favList.length > 1) {
      const orderBtn = el("button", "trkBrowseHomeMini", favState.order === "recent" ? "🕒 最近使った順" : "☰ 自分で決めた順");
      orderBtn.type = "button";
      orderBtn.setAttribute("aria-label", "並び順を切り替える");
      orderBtn.addEventListener("click", () => {
        setFavOrder(favState.order === "recent" ? "manual" : "recent");
        toast(favState.order === "recent" ? "🕒 最近使った順にしました" : "☰ 自分で決めた順にしました");
      });
      headTools.append(orderBtn);
    }
    if (favList.length) {
      const editBtn = el("button", "trkBrowseHomeMini" + (state.homeEdit ? " selected" : ""), state.homeEdit ? "完了" : "編集");
      editBtn.type = "button";
      editBtn.setAttribute("aria-pressed", String(state.homeEdit));
      editBtn.addEventListener("click", () => { state.homeEdit = !state.homeEdit; renderHome(); });
      headTools.append(editBtn);
    }
    if (headTools.children.length) head.append(headTools);
    list.append(head);

    /* お気に入りを絞り込んでいる間は、件数と「端末から探す」を出す */
    if (q) {
      if (!favList.length) list.append(el("div", "trkBrowseNote", `「${state.query}」に合うお気に入りはありません`));
      const deepRow = el("button", "trkBrowseRow trkBrowseHomeSearch");
      deepRow.type = "button";
      deepRow.append(el("span", "trkBrowseIcon", "🔎"),
        el("span", "trkBrowseName", `端末のフォルダーから「${state.query}」を探す`),
        el("span", "trkBrowseMeta", ""));
      deepRow.addEventListener("click", () => { runSearch(state.query, { deep: true }); });
      list.append(deepRow);
    }

    /* お気に入り（既定は使う頻度が高い順に 8 件。編集モードでは全部出す） */
    if (!favList.length && !q) {
      list.append(el("div", "trkBrowseNote",
        "まだありません。フォルダーを開いて右上の ☆ を押すと、ここに並びます（2 回以上開いた場所は自動でも残ります）。"));
    }
    const limit = state.homeEdit || q ? favList.length : Math.min(favList.length, FAV_SHOW);
    for (let i = 0; i < limit; i++) list.append(favCard(favList[i], i, limit));
    if (!state.homeEdit && !q && favList.length > limit) {
      const more = el("button", "trkBrowseHomeMore", `ほか ${favList.length - limit} 件を見る`);
      more.type = "button";
      more.addEventListener("click", () => { state.homeEdit = true; renderHome(); });
      list.append(more);
    }

    /* 最近開いた場所（お気に入りに入っているものは出さない＝同じものが 2 回出ない） */
    const recents = q ? [] : recentDirs.filter(r => !isFav(r.path)).slice(0, state.homeEdit ? RECENT_DIR_MAX : 4);
    if (recents.length) {
      list.append(el("div", "trkBrowseHomeHead", "🕘 最近開いた場所"));
      for (const r of recents) list.append(favCard({ path: r.path, name: r.name, auto: false }, -1, 0, { recent: true }));
    }

    /* 端末のフォルダーへ */
    list.append(el("div", "trkBrowseHomeHead", "📂 端末"));
    const rootsBtn = el("button", "trkBrowseRow trkBrowseHomeRoots");
    rootsBtn.type = "button";
    rootsBtn.append(el("span", "trkBrowseIcon", "💾"), el("span", "trkBrowseName", "内部メモリ／SD カード"), el("span", "trkBrowseMeta", ""));
    rootsBtn.addEventListener("click", () => { openRoots(); });
    list.append(rootsBtn);

    setStatus(favList.length
      ? `⭐ ${favList.length}件${state.homeEdit ? "（↑↓ で並べ替え・★ で外す）" : "・長押しで並べ替え"}`
      : "☆ でフォルダーを登録できます");
  }

  /**
   * お気に入りの 1 枚。
   * ・tap：そのフォルダーを開く
   * ・横スワイプ（左）：削除（誤爆しないよう 96px 以上・横優勢）
   * ・★：解除／↑↓：並べ替え（手動のときだけ出す）
   */
  function favCard(fav, index, total, opts) {
    const isRecent = !!(opts && opts.recent);
    const edit = !!state.homeEdit;
    const card = el("div", "trkBrowseHomeCard");
    card.dataset.path = fav.path;
    if (fav.auto) card.classList.add("auto");
    if (edit) card.classList.add("editing");

    const main = el("button", "trkBrowseHomeOpen");
    main.type = "button";
    main.append(el("span", "trkBrowseHomeIcon", isRecent ? "🕘" : (fav.auto ? "🕘" : "⭐")));
    const textWrap = el("span", "trkBrowseHomeText");
    textWrap.append(el("span", "trkBrowseHomeName", fav.name || fav.path.split("/").pop() || fav.path));
    textWrap.append(el("span", "trkBrowseHomePath", shortenPath(fav.path)));
    main.append(textWrap);
    const n = Number(visits[fav.path]) || 0;
    if (isRecent) main.append(el("span", "trkBrowseHomeBadge", "最近"));
    else if (fav.auto && n > 1) main.append(el("span", "trkBrowseHomeBadge", `${n}回`));
    else if (fav.auto) main.append(el("span", "trkBrowseHomeBadge", "自動"));
    main.addEventListener("click", () => {
      if (card.dataset.swiped === "1") { card.dataset.swiped = ""; return; }   /* スワイプ直後の誤タップを無視 */
      if (card.dataset.longpressed === "1") { card.dataset.longpressed = ""; return; } /* 長押しの直後も無視 */
      const cameFromHome = state.home;
      openDir({ path: fav.path, name: fav.name }, { fromHome: cameFromHome });
    });
    /* 長押しで編集モード（↑↓・★ を出す）。押しっぱなしで並べ替えに入れる。 */
    let lpTimer = null;
    const downAt = { x: 0, y: 0 };
    main.addEventListener("pointerdown", e => {
      downAt.x = e && e.clientX || 0; downAt.y = e && e.clientY || 0;
      if (edit) return;
      lpTimer = setTimeout(() => {
        lpTimer = null;
        card.dataset.longpressed = "1";
        setTimeout(() => { card.dataset.longpressed = ""; }, 500);
        if (!isRecent) { state.homeEdit = true; renderHome(); }
      }, 520);
    });
    const cancelLP = () => { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } };
    main.addEventListener("pointerup", cancelLP);
    main.addEventListener("pointercancel", cancelLP);
    main.addEventListener("pointermove", e => {
      if (!lpTimer) return;
      /* 指が動いたら長押しではない（スワイプやスクロールを邪魔しない） */
      if (Math.abs(e.clientX - (downAt.x || 0)) > 8 || Math.abs(e.clientY - (downAt.y || 0)) > 8) cancelLP();
    });
    card.append(main);

    if (!isRecent && edit) {
      const tools = el("div", "trkBrowseHomeTools");
      const star = el("button", "trkBrowseHomeTool", "★");
      star.type = "button";
      star.setAttribute("aria-label", "お気に入りから外す");
      star.addEventListener("click", () => {
        removeFav(fav.path);
        toast(`★ をお気に入りから外しました: ${fav.name}`);
        renderHome();
      });
      tools.append(star);
      if (favState.order === "manual") {
        const up = el("button", "trkBrowseHomeTool", "↑");
        up.type = "button";
        up.disabled = index <= 0;
        up.setAttribute("aria-label", "上へ");
        up.addEventListener("click", () => { if (moveFav(fav.path, -1)) renderHome(); });
        const down = el("button", "trkBrowseHomeTool", "↓");
        down.type = "button";
        down.disabled = index >= total - 1;
        down.setAttribute("aria-label", "下へ");
        down.addEventListener("click", () => { if (moveFav(fav.path, 1)) renderHome(); });
        tools.append(up, down);
      }
      card.append(tools);
    }

    if (!isRecent) attachSwipeRemove(card, main, fav);
    return card;
  }

  /** 左スワイプで削除（行の横移動だけ・縦スクロールは邪魔しない） */
  function attachSwipeRemove(card, main, fav) {
    let start = null, moved = false;
    const reset = () => {
      start = null;
      card.classList.remove("swiping");
      main.style.transform = "";
      main.style.opacity = "";
    };
    main.addEventListener("pointerdown", e => {
      if (e.pointerType === "mouse") return;               /* マウスはボタンで消す */
      start = { id: e.pointerId, x: e.clientX, y: e.clientY, t: Date.now() };
      moved = false;
    });
    main.addEventListener("pointermove", e => {
      if (!start || e.pointerId !== start.id) return;
      const dx = e.clientX - start.x, dy = e.clientY - start.y;
      if (!moved) {
        if (Math.abs(dy) > Math.abs(dx)) { start = null; return; }   /* 縦スクロールに譲る */
        if (dx > -12) return;
        moved = true;
        card.classList.add("swiping");
        try { main.setPointerCapture(e.pointerId); } catch (_) { /* noop */ }
      }
      const shift = Math.max(-140, Math.min(0, dx));
      main.style.transform = `translateX(${shift}px)`;
      main.style.opacity = String(Math.max(0.35, 1 + shift / 160));
    });
    const finish = e => {
      if (!start || (e && e.pointerId !== start.id)) return;
      const dx = e ? e.clientX - start.x : 0;
      const wasMoved = moved;
      reset();
      if (!wasMoved) return;
      card.dataset.swiped = "1";
      setTimeout(() => { card.dataset.swiped = ""; }, 400);
      if (dx <= -96) {
        card.classList.add("removed");
        removeFav(fav.path);
        toast(`★ をお気に入りから外しました: ${fav.name}`);
        setTimeout(() => { renderHome(); }, 160);
      }
    };
    main.addEventListener("pointerup", finish);
    main.addEventListener("pointercancel", finish);
  }

  function shortenPath(path) {
    return String(path || "").replace(/^\/storage\/emulated\/0/, "内部メモリ");
  }

  function syncFavButton() {
    const btn = state.favBtn;
    if (!btn) return;
    const on = !!(state.path && isFav(state.path));
    btn.textContent = on ? "★" : "☆";
    if (btn.classList && typeof btn.classList.toggle === "function") btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", String(on));
    btn.disabled = !state.path;
    btn.setAttribute("aria-label", on ? "いまのフォルダーをお気に入りから外す" : "いまのフォルダーをお気に入りにする");
  }

  function toggleCurrentFav() {
    if (!state.path) { toast("先にフォルダーを開いてください"); return; }
    const name = state.title || state.path.split("/").pop() || state.path;
    if (isFav(state.path)) {
      removeFav(state.path);
      toast(`★ を外しました: ${name}`);
    } else {
      if (!addFav({ path: state.path, name }, { auto: false })) {
        toast("お気に入りがいっぱいです。いらないものを外してください");
      } else {
        const f = favOf(state.path);
        if (f) f.auto = false;            /* 手動で入れたものは「自動」ではない */
        saveFavs();
        toast(`⭐ お気に入りに追加しました: ${name}`);
      }
    }
    syncFavButton();
    pushHome = renderHomeIfHome;
  }

  function renderHomeIfHome() { if (state.home) renderHome(); }
  pushHome = renderHomeIfHome;      /* お気に入りが変わったら、ホームを出しているときだけ描き直す */

  /* ---------------- 一覧の描画 ---------------- */
  function render() {
    if (!state.listNode) return;
    syncSortPicker();
    syncKindPicker();
    syncSkinPicker();
    if (state.selectBtn) {
      state.selectBtn.textContent = state.selectMode ? "☑ やめる" : "☑ 選ぶ";
      state.selectBtn.classList.toggle("selected", state.selectMode);
      state.selectBtn.setAttribute("aria-pressed", String(state.selectMode));
    }
    if (state.loadBtn) {
      state.loadBtn.hidden = !state.selectMode;
      state.loadBtn.textContent = state.selected.length ? `✅ 選んだ ${state.selected.length}件を読み込む` : "✅ 選んだものを読み込む";
      state.loadBtn.disabled = !state.selected.length;
    }
    state.listNode.textContent = "";
    syncDeepPicker();
    if (state.searchNode) {
      state.searchNode.placeholder = state.home ? "お気に入りを絞り込む…" : "このフォルダーで検索";
    }
    const list2 = state.listNode;              /* 描画の途中で作り直されても、同じ一覧へ足す */
    const append = (...nodes) => { for (const n of nodes) list2.append(n); };

    if (state.loading) { append(el("div", "trkBrowseNote", "📂 読み込み中…")); return; }
    if (!state.entries.length && !state.deepBusy && !state.deepFiles.length) {
      append(el("div", "trkBrowseNote", state.query ? "見つかりませんでした" : "このフォルダーは空です"));
      setStatus("");
      return;
    }
    const view = applyView(state.entries, { query: state.query, sort: state.sort, kind: state.kind });
    if (!view.dirs.length && !view.files.length && !state.deepBusy && !state.deepFiles.length) {
      append(el("div", "trkBrowseNote", state.query ? "見つかりませんでした" : "この種類のファイルはありません"));
    }
    for (const d of view.dirs) append(rowFor(d));
    for (const f of view.files) append(rowFor(f));

    /* 下の階層まで検索した結果（このフォルダーで見つかった分とは別に、まとめて出す） */
    if (state.deepBusy || state.deepFiles.length) {
      const head = el("div", "trkBrowseDeepHead");
      head.append(el("span", "trkBrowseDeepTitle",
        state.deepBusy
          ? `🔽 下の階層を探しています…（${state.deepScanned}フォルダー）`
          : `🔽 下の階層の結果（${state.deepFiles.length}件）${state.deepCached ? "・すぐ" : ""}`));
      if (state.deepBusy) {
        const stop = el("button", "trkBrowseDeepStop", "やめる");
        stop.type = "button";
        stop.addEventListener("click", () => { cancelDeep(); });
        head.append(stop);
      } else if (state.deepCached) {
        /* 覚えていた結果を出しているとき：今の状態で探し直せるようにする */
        const again = el("button", "trkBrowseDeepStop", "探し直す");
        again.type = "button";
        again.setAttribute("aria-label", "もう一度、今のフォルダーの中を探す");
        again.addEventListener("click", () => {
          clearSearchCache();
          runSearch(state.query, { deep: true });
        });
        head.append(again);
      }
      append(head);
      /* 下の階層の結果も「同じ並べ替え・絞り込み」で見せる（フォルダーは出さない） */
      const deepView = applyView(state.deepFiles.map(f => ({ kind: "file", ...f })),
        { sort: state.sort, kind: state.kind });
      for (const f of deepView.files) {
        const original = state.deepFiles.find(x => x.uri === f.uri) || f;
        append(rowFor({ ...f, dir: original.dir }, { showDir: true }));
      }
      if (state.deepBusy && !deepView.files.length) {
        append(el("div", "trkBrowseNote", "まだ見つかっていません（探し続けています）"));
      }
    }

    const bits = [];
    bits.push(`📁 ${view.dirs.length}／📄 ${view.files.length}`);
    if (view.hidden) bits.push(`（絞り込みで ${view.hidden}件 非表示）`);
    if (state.deepFiles.length) bits.push(`🔽 下に ${state.deepFiles.length}件${state.deepCached ? "（覚えていた分）" : ""}`);
    if (state.truncated) bits.push("・多すぎるため途中まで");
    setStatus(bits.join(" "));
  }
  function setStatus(text) { if (state.statusNode) state.statusNode.textContent = text || ""; }

  function rowFor(entry, opts) {
    const isDir = entry.kind === "dir";
    const row = el("button", "trkBrowseRow");
    row.type = "button";
    row.setAttribute("role", "listitem");
    row.dataset.kind = isDir ? "dir" : kindOf(entry.name);
    if (entry.uri && state.selected.includes(entry.uri)) row.classList.add("selected");

    const icon = el("span", "trkBrowseIcon", isDir ? "📁" : iconOf(entry.name));
    const name = el("span", "trkBrowseName", entry.name);
    const metaText = opts && opts.showDir && entry.dir
      ? entry.dir.replace(/^.*\/(storage\/emulated\/0|storage\/[^/]+)\//, "") || entry.dir
      : "";
    const meta = el("span", "trkBrowseMeta", isDir
      ? (entry.count === "" || entry.count == null ? "" : `${entry.count} 項目`)
      : [fmtSize(entry.size), extOf(entry.name).toUpperCase(), metaText].filter(Boolean).join(" · "));
    row.append(icon, name, meta);

    if (opts && opts.showDir && entry.dir) {
      /* 下の階層の結果：まず「その場所」を開けるようにする（見つけた場所を確かめたい） */
      row.title = `📁 ${entry.dir}`;
    }
    if (state.selectMode && entry.uri) {
      const box = el("span", "trkBrowseCheck", state.selected.includes(entry.uri) ? "☑" : "☐");
      row.append(box);
      row.addEventListener("click", () => {
        const i = state.selected.indexOf(entry.uri);
        if (i >= 0) state.selected.splice(i, 1); else state.selected.push(entry.uri);
        render();
      });
    } else {
      row.addEventListener("click", () => {
        if (isDir) openDir(entry);
        else addFiles([entry]);
      });
    }
    return row;
  }

  /* ---------------- 開く・戻る ---------------- */
  async function open(opts) {
    const lib = library();
    if (!lib || typeof lib.listRoots !== "function") { toast("この画面は APK でだけ使えます"); return false; }
    ensureNode();
    if (!state.node) return false;
    state.node.hidden = false;
    document.body.classList.add("trkBrowseOpen");
    /* 開き直しでは、前回の一時状態（検索語・下の階層の結果・選択）を必ず捨てる */
    state.selected = [];
    state.historyOpen = false;
    state.entries = [];
    state.loading = false;
    state.deepToken = (state.deepToken || 0) + 1;
    state.deepFiles = []; state.deepQuery = ""; state.deepBusy = false;
    applySkin(skinId, {});
    syncDeepPicker();
    showHistory(false);
    if ((opts && opts.search) && state.searchNode) state.searchNode.focus();

    /* 🏠 お気に入りがあるときは、ホームから始める（毎回フォルダーを辿らせない）。
       「前回の場所から始めたい」人は opts.resume / 設定で切り替えられる。 */
    state.autoFav = !(opts && opts.autoFav === false);
    /* home:true = 必ずホーム／home:false = ホームを出さない（前回の場所から）／未指定 = お気に入りがあればホーム */
    const wantHome = opts && opts.home === true ? true
      : opts && opts.home === false ? false
        : (!(opts && opts.resume) && favs.length > 0);
    if (wantHome) { showHome(); return true; }

    /* ホームを出さない設定のときは、これまでどおり「前回の場所」→「端末のルート」 */
    const remember = opts && opts.remember ? String(opts.remember) : readLS(K_DIR, "");
    if (remember) {
      const ok = await openDir({ path: remember, name: "" }, { restoring: true });
      if (ok) return true;
    }
    return openRoots();
  }

  async function openRoots() {
    const nav = (state.navToken = (state.navToken || 0) + 1);
    const lib = library();
    state.loading = true;
    state.stack = []; state.pathStack = []; state.path = ""; state.title = "ファイルを見る"; state.entries = []; state.selected = [];
    state.home = false;
    if (state.titleNode) state.titleNode.textContent = state.title;
    if (state.pathNode) state.pathNode.textContent = state.rootAll === false
      ? "全ファイルアクセスが許可されていません（設定 → 全ファイルアクセス）"
      : "内部メモリ・SD カード";
    render();
    try {
      const res = await callListRoots(lib);
      if (nav !== state.navToken) return false;          /* もう別の場所へ移っている */
      state.roots = (res && res.roots) || [];
      state.rootAll = !(res && res.allFiles === false);
      state.entries = state.roots.map(r => ({ kind: "dir", name: r.name, path: r.path, uri: r.uri, count: "" }));
    } catch (e) {
      console.error(e);
      state.entries = [];
      setStatus("フォルダーを読めませんでした（全ファイルアクセスの許可を確認してください）");
    }
    state.loading = false;
    render();
    if (state.rootAll === false) toast("全ファイルアクセスを許可すると、端末のフォルダーが読めます");
    return true;
  }

  async function openDir(entry, opts) {
    const nav = (state.navToken = (state.navToken || 0) + 1);
    const lib = library();
    if (!lib || typeof lib.listDir !== "function") return false;
    state.loading = true;
    state.query = ""; if (state.searchNode) state.searchNode.value = "";
    state.deepFiles = []; state.deepQuery = ""; state.deepBusy = false;
    state.deepToken = (state.deepToken || 0) + 1;      /* 走っている検索は止める */
    showHistory(false);
    if (state.pathNode) state.pathNode.textContent = entry.path || "";
    render();
    try {
      const res = await callListDir(lib, entry.path);
      if (nav !== state.navToken) return false;          /* 素早く別の場所を押されたら、古い結果は捨てる */
      state.path = res.path || entry.path;
      state.title = res.name || entry.name || "";
      state.truncated = !!res.truncated;
      state.entries = [];
      for (const d of (res.dirs || [])) state.entries.push({ kind: "dir", ...d });
      for (const f of (res.files || [])) state.entries.push({ kind: "file", ...f });
      if (state.titleNode) state.titleNode.textContent = state.title;
      if (state.pathNode) state.pathNode.textContent = shortenPath(state.path);
      if (!(opts && opts.restoring)) {
        state.stack.push({ path: state.path, name: state.title });
        state.pathStack.push({ path: state.path, name: state.title });
      }
      state.home = false;
      state.cameHome = !!(opts && opts.fromHome);
      revalidateCache(state.path, res);
      syncFavButton();
      writeLS(K_DIR, state.path);
      rememberRecentDir({ path: state.path, name: state.title });
      /* 「くわしい設定」を考えずに済むよう、よく使う場所は自動でお気に入りに残す。
         ただし 1 回開いただけの場所は並べない（ノイズになる）。2 回以上開いたら残す。
         自動ぶんは★を外すか、いっぱいになれば古いものから消える（手動の☆は残る）。 */
      if (state.autoFav && state.path) {
        const n = noteVisit({ path: state.path, name: state.title });
        if (n >= VISIT_AUTO) {
          addFav({ path: state.path, name: state.title }, { auto: true });
        }
      }
      pushHome();
      state.selected = [];
      state.loading = false;
      render();
      return true;
    } catch (e) {
      console.error(e);
      if (nav !== state.navToken) return false;
      state.loading = false;
      if (opts && opts.restoring) return false;   /* 記憶した場所が消えていたらルートへ */
      state.entries = [];
      render();
      setStatus("開けませんでした（権限が無いフォルダーかもしれません）");
      /* ホームのカードから来たのに開けない＝フォルダーが消えた／名前が変わった。
         同じカードを残すと毎回失敗するので、片付けて知らせる。 */
      if (opts && opts.fromHome) {
        removeFav(String(entry.path || ""), { remember: false });
        toast(`この場所は開けませんでした（消えた可能性）: ${entry.name || entry.path}`);
        showHome();
        return false;
      }
      return false;
    }
  }

  function goUp() {
    if (state.deepBusy) { cancelDeep(); return; }
    if (state.historyOpen) { showHistory(false); return; }
    if (state.query) {                       /* 検索中なら、まず検索を消す（誤爆で閉じない） */
      state.query = ""; if (state.searchNode) state.searchNode.value = "";
      state.deepFiles = []; state.deepQuery = "";
      render();
      return;
    }
    /* ホームから来たなら、まずホームへ戻る（迷子にならない） */
    if (state.home) { close(); return; }
    /* ホームのカードから入ったなら、← でホームへ戻る（ルート一覧へ飛ばさない＝来た道を戻る） */
    if (state.cameHome) { state.cameHome = false; showHome(); return; }
    if (!state.pathStack.length) { openRoots(); return; }
    state.pathStack.pop();
    const prev = state.pathStack[state.pathStack.length - 1];
    state.stack = state.pathStack.slice();
    if (!prev) { openRoots(); return; }
    /* 戻るときは履歴へ積み直さない（openDir の restoring で回避） */
    void openDir({ path: prev.path, name: prev.name }, { restoring: true });
  }

  function close() {
    if (!state.node) return;
    state.node.hidden = true;
    try { document.body.classList.remove("trkBrowseOpen"); } catch (_) { /* noop */ }
  }

  /* ---------------- まとめて読み込む（下の階層まで） ---------------- */
  async function collectDeep(path, onProgress) {
    const lib = library();
    const files = [];
    let dirs = 0;
    const walk = async (p, depth) => {
      if (depth > 8 || files.length > 3000) return;
      let res;
      try { res = await callListDir(lib, p); } catch (_) { return; }
      for (const f of (res.files || [])) {
        const k = kindOf(f.name);
        if (k === "audio" || k === "video") files.push(f);
      }
      if (onProgress && !(files.length % 25)) onProgress(files.length);
      for (const d of (res.dirs || [])) { dirs++; await walk(d.path, depth + 1); }
    };
    await walk(path, 0);
    return { files, dirs };
  }

  async function addFolderToLibrary() {
    if (!state.path) { toast("先にフォルダーを開いてください"); return; }
    const lib = library();
    if (!lib || typeof lib.listDir !== "function") return;
    const btn = state.footBtn;
    if (btn) { btn.disabled = true; btn.textContent = "📂 読み込んでいます…"; }
    let out;
    try {
      out = await collectDeep(state.path, n => { if (btn) btn.textContent = `📂 ${n}件 見つけました…`; });
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = "🎵 このフォルダーの曲をまとめて読み込む"; }
    }
    if (!out.files.length) { toast("このフォルダーには曲・動画がありません"); return; }
    toast(`📂 ${out.files.length}件（${out.dirs}フォルダー）を読み込みます…`);
    await addFiles(out.files);
  }

  /* ---------------- 曲一覧へ ---------------- */
  function nativeFileOf(f) {
    return {
      name: String(f.name || ""),
      size: Math.max(0, Number(f.size) || 0),
      type: String(f.mime || ""),
      lastModified: Math.max(0, Number(f.modified) || Date.now()),
      __trkNativeFile: String(f.uri || "")
    };
  }

  async function addFiles(entries) {
    const L = window.Trk && window.Trk.library;
    if (!L) { toast("曲一覧に追加できませんでした"); return 0; }
    const audio = [], video = [];
    let skipped = 0;
    for (const f of (entries || [])) {
      if (!f || !f.uri) continue;
      const k = kindOf(f.name);
      /* 音として読み込むのは、上流の addSongFiles が受け取れる（＝鳴らせる）形式だけ。
         .mka/.ape などは中身が読めないことが多いので、映像と同じ「下調べつき」の道へ回す。 */
      if (k === "audio" && ["mp3", "m4a", "m4b", "aac", "flac", "ogg", "oga", "opus", "wav"].includes(extOf(f.name))) audio.push(nativeFileOf(f));
      else if (k === "video" || k === "audio") video.push(nativeFileOf(f));
      else skipped++;
    }
    let added = 0;
    try {
      if (audio.length && typeof L.addSongFiles === "function") { await L.addSongFiles(audio); added += audio.length; }
      if (video.length && typeof L.addVideoFiles === "function") { await L.addVideoFiles(video); added += video.length; }
    } catch (e) { console.error(e); }
    if (!added) toast(skipped ? "この種類のファイルは曲として読み込めません" : "曲一覧に追加できませんでした");
    else toast(`🎵 ${added}件を曲一覧に追加しました${skipped ? `（${skipped}件は曲ではないので飛ばしました）` : ""}`);
    if (added) { state.selected = []; state.selectMode = false; close(); }
    return added;
  }

  /* ---------------- 公開 ---------------- */
  window.TrkBrowse = Object.freeze({
    version: 1,
    open,
    close,
    isOpen: () => !!(state.node && !state.node.hidden),
    /* 画面（テスト・診断用） */
    state: () => ({
      path: state.path, title: state.title, query: state.query, sort: state.sort, kind: state.kind, deep: state.deep,
      home: state.home, selectMode: state.selectMode, selected: state.selected.slice()
    }),
    /* 見た目 */
    skins: () => allSkins().map(s => ({ id: s.id, name: s.name })),
    registerSkin,
    skin: () => skinId,
    applySkin,
    onSkinChange(fn) { if (typeof fn === "function") { skinWatchers.add(fn); return () => skinWatchers.delete(fn); } return () => {}; },
    /* 中身 */
    setQuery(q) {
      state.query = String(q || "");
      if (state.searchNode) state.searchNode.value = state.query;
      if (state.home) { renderHome(); return; }
      render();
    },
    /* 下の階層まで検索 */
    search: (q, opts) => runSearch(q, opts),
    setDeep(on) { state.deep = !!on; writeLS(K_DEEP, state.deep ? "1" : "0"); syncDeepPicker(); },
    deepInfo: () => ({
      busy: state.deepBusy, scanned: state.deepScanned, files: state.deepFiles.length,
      query: state.deepQuery, cached: state.deepCached || 0
    }),
    /* 覚えた検索結果を捨てる（次の 1 回は舐め直す） */
    clearCache: () => { clearSearchCache(); return true; },
    cacheInfo: () => ({
      fresh: cacheFresh(), dirs: Object.keys(cache.dirs).length,
      at: cache.at, root: cache.root
    }),
    nav: () => ({ ...nav }),
    /* お気に入り・最近の場所 */
    favs: () => sortedFavs().map(f => ({ path: f.path, name: f.name, auto: !!f.auto, at: f.at || 0, seq: f.seq || 0 })),
    addFav, removeFav, moveFav, setFavOrder, isFav,
    favOrder: () => favState.order,
    recents: () => recentDirs.slice(),
    home: showHome,
    toggleCurrentFav,
    /* 検索履歴 */
    history: () => history.slice(),
    rememberQuery, forgetQuery, clearHistory,
    setSort,
    setKind(k) { state.kind = k; writeLS(K_KIND, k); render(); },
    setSelectMode(on) { state.selectMode = !!on; if (!on) state.selected = []; render(); },
    /* 純粋な関数（テストから直接） */
    applyView,
    parseSort,
    sortSpec,
    kindOf,
    deep: (path, cb) => collectDeep(path, cb)
  });
})();
