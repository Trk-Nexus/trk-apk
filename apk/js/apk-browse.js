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
    selected: [], selectMode: false, loading: false, deep: false
  };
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
    back.setAttribute("aria-label", "上のフォルダーへ");
    back.addEventListener("click", goUp);
    state.titleNode = el("strong", "trkBrowseTitle", "ファイルを見る");
    const close = el("button", "trkBrowseClose", "✕");
    close.type = "button";
    close.setAttribute("aria-label", "閉じる");
    close.addEventListener("click", close);
    head.append(back, state.titleNode, close);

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
    state.searchNode.addEventListener("input", () => { state.query = state.searchNode.value || ""; render(); });
    searchWrap.append(state.searchNode);
    const clearBtn = el("button", "trkBrowseSearchClear", "✕");
    clearBtn.type = "button";
    clearBtn.setAttribute("aria-label", "検索を消す");
    clearBtn.addEventListener("click", () => { state.query = ""; state.searchNode.value = ""; render(); });
    searchWrap.append(clearBtn);
    tools.append(searchWrap);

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
      if (state.query) { state.query = ""; if (state.searchNode) state.searchNode.value = ""; render(); return; }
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

    if (state.loading) { state.listNode.append(el("div", "trkBrowseNote", "📂 読み込み中…")); return; }
    if (!state.entries.length) {
      state.listNode.append(el("div", "trkBrowseNote", state.query ? "見つかりませんでした" : "このフォルダーは空です"));
      setStatus("");
      return;
    }
    const view = applyView(state.entries, { query: state.query, sort: state.sort, kind: state.kind });
    if (!view.dirs.length && !view.files.length) {
      state.listNode.append(el("div", "trkBrowseNote", state.query ? "見つかりませんでした" : "この種類のファイルはありません"));
    }
    for (const d of view.dirs) state.listNode.append(rowFor(d));
    for (const f of view.files) state.listNode.append(rowFor(f));
    const bits = [];
    bits.push(`📁 ${view.dirs.length}／📄 ${view.files.length}`);
    if (view.hidden) bits.push(`（絞り込みで ${view.hidden}件 非表示）`);
    if (state.truncated) bits.push("・多すぎるため途中まで");
    setStatus(bits.join(" "));
  }
  function setStatus(text) { if (state.statusNode) state.statusNode.textContent = text || ""; }

  function rowFor(entry) {
    const isDir = entry.kind === "dir";
    const row = el("button", "trkBrowseRow");
    row.type = "button";
    row.setAttribute("role", "listitem");
    row.dataset.kind = isDir ? "dir" : kindOf(entry.name);
    if (entry.uri && state.selected.includes(entry.uri)) row.classList.add("selected");

    const icon = el("span", "trkBrowseIcon", isDir ? "📁" : iconOf(entry.name));
    const name = el("span", "trkBrowseName", entry.name);
    const meta = el("span", "trkBrowseMeta", isDir
      ? (entry.count === "" || entry.count == null ? "" : `${entry.count} 項目`)
      : [fmtSize(entry.size), extOf(entry.name).toUpperCase()].filter(Boolean).join(" · "));
    row.append(icon, name, meta);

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
    applySkin(skinId, {});
    if ((opts && opts.search) && state.searchNode) { state.searchNode.focus(); }

    /* 前回開いていたフォルダーがあれば、そこから開き直す（設定で覚える） */
    const remember = opts && opts.remember ? String(opts.remember) : readLS(K_DIR, "");
    if (remember) {
      const ok = await openDir({ path: remember, name: "" }, { restoring: true });
      if (ok) return true;
    }
    return openRoots();
  }

  async function openRoots() {
    const lib = library();
    state.loading = true;
    state.stack = []; state.path = ""; state.title = "ファイルを見る"; state.entries = []; state.selected = [];
    if (state.titleNode) state.titleNode.textContent = state.title;
    if (state.pathNode) state.pathNode.textContent = state.rootAll === false
      ? "全ファイルアクセスが許可されていません（設定 → 全ファイルアクセス）"
      : "内部メモリ・SD カード";
    render();
    try {
      const res = await lib.listRoots({});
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
    const lib = library();
    if (!lib || typeof lib.listDir !== "function") return false;
    state.loading = true;
    state.query = ""; if (state.searchNode) state.searchNode.value = "";
    if (state.pathNode) state.pathNode.textContent = entry.path || "";
    render();
    try {
      const res = await lib.listDir({ path: entry.path });
      state.path = res.path || entry.path;
      state.title = res.name || entry.name || "";
      state.truncated = !!res.truncated;
      state.entries = [];
      for (const d of (res.dirs || [])) state.entries.push({ kind: "dir", ...d });
      for (const f of (res.files || [])) state.entries.push({ kind: "file", ...f });
      if (state.titleNode) state.titleNode.textContent = state.title;
      if (state.pathNode) state.pathNode.textContent = state.path;
      if (!(opts && opts.restoring)) state.stack.push({ path: state.path, name: state.title });
      writeLS(K_DIR, state.path);
      state.selected = [];
      state.loading = false;
      render();
      return true;
    } catch (e) {
      console.error(e);
      state.loading = false;
      if (opts && opts.restoring) return false;   /* 記憶した場所が消えていたらルートへ */
      state.entries = [];
      render();
      setStatus("開けませんでした（権限が無いフォルダーかもしれません）");
      return false;
    }
  }

  function goUp() {
    if (state.query) {                       /* 検索中なら、まず検索を消す（誤爆で閉じない） */
      state.query = ""; if (state.searchNode) state.searchNode.value = "";
      render();
      return;
    }
    if (!state.stack.length) { close(); return; }
    state.stack.pop();
    const prev = state.stack[state.stack.length - 1];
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
      try { res = await lib.listDir({ path: p }); } catch (_) { return; }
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
      path: state.path, title: state.title, query: state.query, sort: state.sort, kind: state.kind,
      selectMode: state.selectMode, selected: state.selected.slice()
    }),
    /* 見た目 */
    skins: () => allSkins().map(s => ({ id: s.id, name: s.name })),
    registerSkin,
    skin: () => skinId,
    applySkin,
    /* 中身 */
    setQuery(q) { state.query = String(q || ""); if (state.searchNode) state.searchNode.value = state.query; render(); },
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
