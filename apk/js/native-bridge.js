// SPDX-License-Identifier: GPL-3.0-or-later
/*
 * trk-apk ネイティブブリッジ（M2）— 上流は一切書き換えず、このファイルだけを追加する。
 *
 * やること：
 * 1. showDirectoryPicker をネイティブ（SAF）実装で定義する。
 *    → library.js の「📤 ミュージックフォルダを共有」が WebView でも同じ道を通る。
 *    → pickFolder は takePersistableUriPermission で**永続化**するので、
 *      2回目以降の起動は queryPermission === "granted" ＝ 確認なしでスキャン再開する（M2 の受け入れ条件）。
 * 2. ハンドル／File を「データだけのプレーンオブジェクト」＋ Object.prototype への
 *    マーカー付きゲットで実装する。IndexedDB に保存しても復元後も動く（関数は保存されないが、
 *    マーカー（文字列）は残るため）。
 * 3. URL.createObjectURL を包み、ネイティブ File の代わりに
 *    https://<origin>/trk-file?u=... を返す（再生は同オリジン・Range 対応＝TrkFileServer）。
 *
 * 注意：このスクリプトは js/shared-folders.js より前に読み込まれる必要がある
 * （library.js の canPickDir 判定が load 時の showDirectoryPicker の有無に依存するため）。
 */
(() => {
  "use strict";

  /* ================= 2026-12-17：音の安定を優先（Web Audio の出力バッファ） =================
   * エフェクト・アンプ・スペクトラム・平準化を使うと、曲の音は Web Audio（AudioContext）を通る。
   * AudioContext の既定（latencyHint "interactive"）は出力バッファが小さく、画面オフで CPU が
   * 落ちると読み出しが間に合わず、音が飛ぶことがある。設定で "playback" を選んだときだけ、
   * 上流が作る AudioContext の既定を大きいバッファにする（遅延は増える＝ゲームのタイミング補正に影響）。
   * AudioContext は作り直せないので、上流のスクリプトより前（ここ）で包み、次の起動から効く。 */
  const AUDIO_LATENCY_KEY = "trk_apk_audio_latency";
  (function installAudioLatencyPref() {
    let hint = "";
    try { hint = localStorage.getItem(AUDIO_LATENCY_KEY) || ""; } catch (_) { /* noop */ }
    if (hint !== "playback" && hint !== "balanced") return;
    for (const name of ["AudioContext", "webkitAudioContext"]) {
      const C = window[name];
      if (typeof C !== "function" || C.__trkLatency) continue;
      const Wrapped = function AudioContext(options) {
        const o = Object.assign({}, options || {});
        if (o.latencyHint === undefined) o.latencyHint = hint;
        return new C(o);
      };
      Wrapped.prototype = C.prototype;
      Wrapped.__trkLatency = hint;
      try { Object.setPrototypeOf(Wrapped, C); } catch (_) { /* noop */ }
      window[name] = Wrapped;
    }
  })();

  const MAX_MATERIALIZE = 96 * 1024 * 1024;   /* 「💾 端末に残す」ON 時に実体化する上限 */
  const MAX_BRIDGE_READ = 32 * 1024 * 1024;   /* base64 ブリッジで読む上限（fetch が使えないときの予備） */
  const MAX_FETCH_READ = 256 * 1024 * 1024;   /* M2.6: /trk-file を fetch で読む上限（解析・逆再生など全体読み） */
  const CHUNK = 2 * 1024 * 1024;              /* ネイティブ橋渡しの刻み */
  const TREE_TTL = 10000;                     /* 走査結果のキャッシュ（連続 walk の間だけ生きる） */

  function trkNative() {
    try {
      const c = window.Capacitor;
      if (!c || !c.Plugins) return null;
      return c.Plugins.TrkFiles || null;
    } catch (_) {
      return null;
    }
  }

  const available = !!trkNative();
  try {
    document.documentElement.dataset.trkNative = available ? "on" : "off";
  } catch (_) {}

  /* APK-only interaction preferences. Available before the upstream UI scripts. */
  const uiPrefKeys = { holdSeek: "trk_apk_media_hold_seek", effectsNow: "trk_apk_effects_now", compactEffects: "trk_apk_compact_effects", noAutoGameFromHw: "trk_apk_no_auto_game_from_hw", holdSeekOutside: "trk_apk_hold_seek_outside" };
  const uiPrefs = { holdSeek: false, effectsNow: true, compactEffects: false, noAutoGameFromHw: true, holdSeekOutside: false };
  for (const key of Object.keys(uiPrefs)) {
    try {
      const value = localStorage.getItem(uiPrefKeys[key]);
      if (value === "1" || value === "0") uiPrefs[key] = value === "1";
    } catch (_) { /* defaults */ }
  }
  window.TrkApkUiPrefs = Object.freeze({
    get holdSeek() { return uiPrefs.holdSeek; },
    get effectsNow() { return uiPrefs.effectsNow; },
    get compactEffects() { return uiPrefs.compactEffects; },
    get noAutoGameFromHw() { return uiPrefs.noAutoGameFromHw; },
    get holdSeekOutside() { return uiPrefs.holdSeekOutside; },
    set(key, value) {
      if (!Object.prototype.hasOwnProperty.call(uiPrefs, key)) return;
      uiPrefs[key] = !!value;
      try { localStorage.setItem(uiPrefKeys[key], value ? "1" : "0"); } catch (_) { /* noop */ }
      try { window.dispatchEvent(new Event("trk-apk-ui-prefs")); } catch (_) { /* noop */ }
    }
  });

  /* ================= 裏での再生の設定（APK だけ。どれも既定 ON） =================
   * 2026-11-30 改：1つだった設定を3つに分けた。
   *   background … 裏画面（ホーム・他のアプリ）でも鳴らし続ける（従来のキーをそのまま使う）
   *   screenOff  … 画面が消えても（自動スリープ・電源ボタン）鳴らし続ける
   *   outside    … プレイヤー画面を閉じて流している曲（タイトル画面の続き再生・プレビュー）にも当てる
   * ゲーム中（タイトル以外）は従来どおり止まる（記録のため）。
   * 隠れた理由（裏画面か画面オフか）は TrkDisplay の画面状態で見分ける。visibilitychange の時点では
   * 画面オフの知らせがまだ届いていないことがあるので、どちらかが ON なら一旦止めず、
   * 画面状態を問い合わせてから、許されていない方なら一時停止する（自動では再開しない）。 */
  const BG_KEYS = Object.freeze({
    background: "trk_apk_background_playback",
    screenOff: "trk_apk_screenoff_playback",
    outside: "trk_apk_background_outside_player"
  });
  const bgPrefs = { background: true, screenOff: true, outside: true };
  for (const k of Object.keys(BG_KEYS)) {
    try { bgPrefs[k] = localStorage.getItem(BG_KEYS[k]) !== "pause"; } catch (_) { /* noop */ }
  }
  let screenOn = true;
  let screenCheck = 0;
  let screenCheckPending = false;
  function displayPlugin() {
    try { const c = window.Capacitor; return (c && c.Plugins && c.Plugins.TrkDisplay) || null; } catch (_) { return null; }
  }
  function coreNow() {
    try { return (window.Trk && window.Trk.core) || null; } catch (_) { return null; }
  }
  /* 対象の場面か：プレイヤー画面が開いている／（outside が ON で）タイトル画面で曲が読み込まれている・鳴っている */
  function bgInScope() {
    if (window._trkMediaPlayerMode === true) return true;
    if (!bgPrefs.outside) return false;
    const c = coreNow();
    if (!c || c.phase !== "title" || !c.video) return false;
    try { return !!(c.videoReady || !c.video.paused); } catch (_) { return false; }
  }
  function bgAllowed(isScreenOff) { return isScreenOff ? bgPrefs.screenOff : bgPrefs.background; }
  /* 上流の「隠れたら止める」を飛ばしてよいか（ステージングで差し込んだ条件から同期で呼ばれる） */
  function bgKeepPlaying() {
    if (!available || !bgInScope()) return false;
    if (typeof document !== "undefined" && document.hidden) {
      return displayPlugin() ? (bgPrefs.background || bgPrefs.screenOff) : bgAllowed(!screenOn);
    }
    return bgPrefs.background || bgPrefs.screenOff;
  }
  function bgPauseNow(why) {
    try {
      const c = coreNow();
      const video = c && c.video;
      if (video && !video.paused) {
        console.info("[trk-media] background setting pauses playback (" + why + ")");
        video.pause();
      }
    } catch (_) { /* noop */ }
  }
  /* 隠れている間に、許されていない理由（裏画面／画面オフ）なら止める */
  function bgEnforce() {
    if (!available || typeof document === "undefined" || !document.hidden || !bgInScope()) return;
    if (!bgPrefs.background && !bgPrefs.screenOff) {
      screenCheck++; screenCheckPending = false;
      bgPauseNow("both off"); return;
    }
    const d = displayPlugin();
    if (!d || typeof d.getScreenState !== "function") {
      screenCheck++; screenCheckPending = false;
      if (!bgAllowed(!screenOn)) bgPauseNow(screenOn ? "background off" : "screen-off off");
      return;
    }
    const check = ++screenCheck;
    screenCheckPending = true;
    const failed = () => {
      if (check !== screenCheck) return;
      screenCheckPending = false;
      // If the reason is unknown, do not silently bypass an explicit opt-out.
      if (document.hidden && bgInScope() && (!bgPrefs.background || !bgPrefs.screenOff)) bgPauseNow("screen state unavailable");
    };
    try {
      Promise.resolve(d.getScreenState()).then(st => {
        if (check !== screenCheck) return;
        if (!st || typeof st.interactive !== "boolean") { failed(); return; }
        screenCheckPending = false;
        screenOn = st.interactive;
        if (document.hidden && bgInScope() && !bgAllowed(!screenOn)) bgPauseNow(screenOn ? "background off" : "screen-off off");
      }).catch(failed);
    } catch (_) { failed(); }
  }
  window.TrkApkBackground = Object.freeze({
    /* 互換：従来の1つの設定＝裏画面 */
    get enabled() { return bgPrefs.background; },
    setEnabled(enabled) { this.set("background", enabled); },
    get prefs() { return Object.assign({}, bgPrefs); },
    set(name, enabled) {
      if (!Object.prototype.hasOwnProperty.call(BG_KEYS, name)) return;
      bgPrefs[name] = !!enabled;
      try { localStorage.setItem(BG_KEYS[name], bgPrefs[name] ? "continue" : "pause"); } catch (_) { /* noop */ }
    },
    get screenOn() { return screenOn; },
    keepPlaying: bgKeepPlaying,
    enforce: bgEnforce
  });
  if (available && typeof document.addEventListener === "function") {
    /* capture＝上流 fx-dock のアンテナ（後続を止めることがある）より先に受ける */
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) bgEnforce();
      else { screenCheck++; screenCheckPending = false; }
    }, true);
    try {
      const d = displayPlugin();
      if (d && typeof d.addListener === "function") {
        Promise.resolve(d.addListener("screen", st => {
          if (!st || typeof st.interactive !== "boolean") return;
          // A broadcast supersedes any older in-flight getScreenState result.
          screenCheck++; screenCheckPending = false;
          screenOn = st.interactive;
          try { healthAdd("screen", screenOn ? "on" : "off"); } catch (_) { /* noop */ }
          if (document.hidden && bgInScope() && !bgAllowed(!screenOn)) bgPauseNow(screenOn ? "background off" : "screen-off off");
        })).catch(() => {});
      }
    } catch (_) { /* noop */ }
  }

  /* ================= M2.5: Service Worker の無効化 =================
   * ページの sw.js は fetch を自前で respondWith し、Capacitor の
   * resolveServiceWorkerRequests（既定 true）経由で WebViewLocalServer へ流すため、
   * /trk-file が TrkFileServer（自前の配信）に届かず
   * 「この曲を再生できませんでした」になる（2026-11-28 実機報告の主因）。
   * APK のアセットは Capacitor がローカル配信するので SW は不要 → 登録を止め、
   * 既存の登録は起動時に消す（sw-update.js は .catch(() => {}) で拾うので reject は安全）。 */
  (function disableServiceWorker() {
    try {
      if ("serviceWorker" in navigator && typeof navigator.serviceWorker.register === "function") {
        navigator.serviceWorker.register = function () {
          return Promise.reject(new Error("trk-apk: service worker disabled"));
        };
      }
    } catch (_) { /* noop */ }
  })();

  async function evictServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      if (!regs.length) return;
      for (const r of regs) {
        try { await r.unregister(); } catch (_) { /* noop */ }
      }
      /* 制御中のページは unregister 後も当面コントローラが残るので1回だけリロードして外す。
         リロード後は登録が消えているので二度目は走らない（ループしない）。 */
      try {
        if (!sessionStorage.getItem("trkSwEvicted")) {
          sessionStorage.setItem("trkSwEvicted", "1");
          location.reload();
        }
      } catch (_) { /* noop */ }
    } catch (_) { /* noop */ }
  }
  evictServiceWorker();

  /* M2.5: 起動時に自前の配信クライアント（TrkFileWebViewClient）を念のため再設置。
     Capacitor の任意のタイミングの上書きに負けない保険（ping で確認できる）。 */
  if (available) {
    try {
      const n = trkNative();
      if (n && typeof n.installFileServer === "function") n.installFileServer();
    } catch (_) { /* noop */ }
  }

  /* ================= M3: navigator.mediaSession → ネイティブ =================
   * Android WebView の navigator.mediaSession は OS（通知・ロック画面・Bluetooth）と
   * 連携しない。上流はここに metadata / playbackState / setPositionState / setActionHandler
   * を流し込んでいるので（fx-dock.js は load 時にキャプチャする＝このファイルが
   * それより前に読み込まれる必要がある）、その全部を自前のシムに集めて
   * TrkMedia プラグイン経由でネイティブの MediaSession・通知へ渡す。
   * ネイティブ→JS の操作（通知/ロック画面/BT のボタン）は TrkMediaDispatch が
   * 登録済みハンドラを呼ぶ（上流と同じ関数を呼ぶので UI と必ず同期する）。 */
  (function installMediaSessionBridge() {
    const handlers = new Map();
    let metaObj = null;
    let playbackState = "none";
    let positionState = null;
    let notifyAsked = false;
    let metaSeq = 0;

    function mediaPlugin() {
      try {
        const c = window.Capacitor;
        return (c && c.Plugins && c.Plugins.TrkMedia) || null;
      } catch (_) {
        return null;
      }
    }

    function callState(patch) {
      const p = mediaPlugin();
      if (!p) return;
      try {
        p.setState({ state: patch });
      } catch (_) { /* noop */ }
    }

    function maybeRequestNotify() {
      if (notifyAsked) return;
      notifyAsked = true;
      try {
        const c = window.Capacitor;
        const files = c && c.Plugins && c.Plugins.TrkFiles;
        if (files && typeof files.requestNotificationPermission === "function") {
          files.requestNotificationPermission().catch(() => {});
        }
      } catch (_) { /* noop */ }
    }

    async function loadArtwork(src) {
      try {
        let blob;
        if (/^data:/i.test(src)) {
          const res = await fetch(src);
          blob = await res.blob();
        } else {
          const res = await fetch(src, { cache: "force-cache" });
          if (!res.ok) return null;
          blob = await res.blob();
        }
        if (!blob || !blob.size) return null;
        if (blob.size > 400 * 1024 && typeof createImageBitmap === "function") {
          try {
            const bmp = await createImageBitmap(blob);
            const sc = Math.min(1, 512 / Math.max(bmp.width, bmp.height));
            const w = Math.max(1, Math.round(bmp.width * sc));
            const h = Math.max(1, Math.round(bmp.height * sc));
            const cv = document.createElement("canvas");
            cv.width = w;
            cv.height = h;
            cv.getContext("2d").drawImage(bmp, 0, 0, w, h);
            const resized = await new Promise((r) => cv.toBlob(r, "image/png"));
            if (resized) blob = resized;
          } catch (_) { /* 縮小できなければ元のまま */ }
        }
        if (blob.size > 1500 * 1024) return null;
        const buf = new Uint8Array(await blob.arrayBuffer());
        let bin = "";
        for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
        return { b64: btoa(bin), mime: blob.type || "image/png" };
      } catch (_) {
        return null;
      }
    }

    async function pushMeta(v) {
      const seq = ++metaSeq;
      const pkg = {
        title: String((v && v.title) || ""),
        artist: String((v && v.artist) || ""),
        album: String((v && v.album) || "")
      };
      try {
        const list = v && v.artwork ? Array.from(v.artwork) : [];
        const pick = list.find((a) => a && /512/.test(String(a.sizes || ""))) || list[list.length - 1];
        if (pick && pick.src) {
          const art = await loadArtwork(String(pick.src));
          if (seq !== metaSeq) return; /* 古い更新は捨てる */
          if (art) {
            pkg.artworkB64 = art.b64;
            pkg.artworkMime = art.mime;
          }
        } else {
          pkg.artworkClear = true;
        }
      } catch (_) { /* アートが無くても曲名は出す */ }
      if (seq !== metaSeq) return;
      callState(pkg);
    }

    const shim = {};
    Object.defineProperty(shim, "metadata", {
      configurable: true,
      get() { return metaObj; },
      set(v) { metaObj = v; pushMeta(v); }
    });
    Object.defineProperty(shim, "playbackState", {
      configurable: true,
      get() { return playbackState; },
      set(v) {
        const s = String(v || "none");
        if (s === playbackState) return;
        playbackState = s;
        if (s === "playing") maybeRequestNotify();
        callState({ playbackState: s });
      }
    });
    shim.setActionHandler = function (action, fn) {
      try {
        if (typeof action !== "string" || !action) return;
        if (fn == null) handlers.delete(action);
        else handlers.set(action, fn);
      } catch (_) { /* noop */ }
      callState({ actions: Array.from(handlers.keys()) });
    };
    shim.setPositionState = function (s) {
      positionState = s || null;
      callState({
        position: s
          ? {
              duration: Number(s.duration) || 0,
              position: Number(s.position) || 0,
              playbackRate: Number(s.playbackRate) || 1
            }
          : null
      });
    };

    /* navigator.mediaSession を自前のシムに差し替える（既存の WebView 実装は
       OS 非連携で無意味なので捨ててよい。「in navigator」は真のまま）。 */
    let installed = false;
    try {
      Object.defineProperty(navigator, "mediaSession", { value: shim, configurable: true, writable: true });
      installed = true;
    } catch (_) { /* noop */ }
    if (!installed) {
      try {
        Object.defineProperty(Object.getPrototypeOf(navigator), "mediaSession", {
          value: shim, configurable: true, writable: true
        });
        installed = true;
      } catch (_) { /* noop */ }
    }
    if (!installed) {
      try { navigator.mediaSession = shim; installed = true; } catch (_) { /* noop */ }
    }

    /* MediaMetadata が無い WebView 用の最小実装（上流は typeof で判定して使う） */
    if (typeof window.MediaMetadata === "undefined") {
      window.MediaMetadata = class MediaMetadata {
        constructor(d) {
          d = d || {};
          this.title = String(d.title || "");
          this.artist = String(d.artist || "");
          this.album = String(d.album || "");
          this.artwork = Array.isArray(d.artwork) ? d.artwork.slice() : [];
        }
      };
    }

    /* ================= 2026-12-17：イヤホンの物理ボタンの割り当て =================
     * ネイティブは物理ボタン（Bluetooth・有線イヤホン）を「どのキーが押されたか」だけ送る（hwkey）。
     * 何をするかはここで決める。既定は Shokz OpenRun Pro 2 を基準にした割り当て：
     *   多機能ボタン 1 回 … 本体は PLAY／PAUSE（または PLAY_PAUSE）を送る → いまの状態を見て切り替え
     *                       （本体が覚えている再生状態がずれていても、押すたびに必ず逆になる）
     *   多機能ボタン 2 回 … NEXT     → 次の曲
     *   多機能ボタン 3 回 … PREVIOUS → 前の曲
     *   音量＋／− … 本体と Android が端末の音量として扱う（AVRCP の絶対音量）。アプリにはキーとして届かない。
     *   多機能ボタン長押し … 本体が音声アシスタントを呼ぶ（アプリには届かない）。
     * 「標準（キーどおり）」は PLAY＝再生、PAUSE＝一時停止のまま。「カスタム」は キーごとに選べる。 */
    const BUTTON_KEYS = Object.freeze(["playpause", "play", "pause", "next", "previous", "ff", "rew"]);
    const BUTTON_ACTIONS = Object.freeze(["toggle", "play", "pause", "nexttrack", "previoustrack", "restartorprevious", "seekforward", "seekbackward", "none"]);
    const BUTTON_PROFILES = Object.freeze({
      "shokz-orp2": Object.freeze({ playpause: "toggle", play: "toggle", pause: "toggle", next: "nexttrack", previous: "previoustrack", ff: "seekforward", rew: "seekbackward" }),
      standard: Object.freeze({ playpause: "toggle", play: "play", pause: "pause", next: "nexttrack", previous: "previoustrack", ff: "seekforward", rew: "seekbackward" })
    });
    const BUTTON_STORE = "trk_apk_buttons";
    const buttonLog = [];
    function readButtonPrefs() {
      let raw = null;
      try { raw = JSON.parse(localStorage.getItem(BUTTON_STORE) || "null"); } catch (_) { raw = null; }
      const profile = raw && (raw.profile === "custom" || BUTTON_PROFILES[raw.profile]) ? raw.profile : "shokz-orp2";
      const custom = Object.assign({}, BUTTON_PROFILES["shokz-orp2"]);
      if (raw && raw.custom && typeof raw.custom === "object") {
        for (const k of BUTTON_KEYS) if (BUTTON_ACTIONS.includes(raw.custom[k])) custom[k] = raw.custom[k];
      }
      return { profile, custom };
    }
    let buttonPrefs = readButtonPrefs();
    function buttonMap() { return buttonPrefs.profile === "custom" ? buttonPrefs.custom : BUTTON_PROFILES[buttonPrefs.profile]; }
    function saveButtonPrefs() {
      try { localStorage.setItem(BUTTON_STORE, JSON.stringify(buttonPrefs)); } catch (_) { /* noop */ }
      try { window.dispatchEvent(new Event("trk-apk-buttons")); } catch (_) { /* noop */ }
    }
    function hwAction(key) {
      const action = BUTTON_KEYS.includes(key) ? buttonMap()[key] : "";
      if (action !== "restartorprevious") return action || "none";
      try {
        const v = document.getElementById("video");
        return v && (Number(v.currentTime) || 0) > 3 ? "restart" : "previoustrack";
      } catch (_) { return "previoustrack"; }
    }
    window.TrkApkButtons = Object.freeze({
      keys: BUTTON_KEYS, actions: BUTTON_ACTIONS, profiles: Object.keys(BUTTON_PROFILES).concat("custom"),
      get profile() { return buttonPrefs.profile; },
      map: () => Object.assign({}, buttonMap()),
      setProfile(name) {
        if (name !== "custom" && !BUTTON_PROFILES[name]) return false;
        if (name === "custom" && buttonPrefs.profile !== "custom") buttonPrefs.custom = Object.assign({}, buttonMap());
        buttonPrefs.profile = name; saveButtonPrefs(); return true;
      },
      assign(key, action) {
        if (!BUTTON_KEYS.includes(key) || !BUTTON_ACTIONS.includes(action)) return false;
        if (buttonPrefs.profile !== "custom") buttonPrefs.custom = Object.assign({}, buttonMap());
        buttonPrefs.profile = "custom"; buttonPrefs.custom[key] = action; saveButtonPrefs(); return true;
      },
      resolve: hwAction,
      log: () => buttonLog.slice()
    });

    /* ネイティブ→JS（通知・ロック画面・Bluetooth の操作の受け口）。
       2026-12-17：上流 media-player-mode.js（trk330）が window.TrkMediaDispatch を上書きしていた。
       上流の関数は toggle／play／pause 以外を「toggle」に読み替えるため、イヤホンの 2 回押し（次の曲）・
       3 回押し（前の曲）・通知やロック画面の次／前・シークが、どれも再生／一時停止の切り替えになっていた。
       ここでは window.TrkMediaDispatch を APK の受け口に固定し、上流が入れた関数は再生／一時停止の
       判断（ゲーム中はプレイ側へ・自動再開の取り消し）にだけ使う。 */
    let upstreamDispatch = null;
    const apkDispatch = function (action, data) {
      if (action === "hwkey") {
        const key = String((data && data.key) || "");
        const resolved = hwAction(key);
        buttonLog.push({ at: Date.now(), key, code: data && data.code, action: resolved, profile: buttonPrefs.profile });
        if (buttonLog.length > 50) buttonLog.splice(0, buttonLog.length - 50);
        try { healthAdd("button", key + " → " + resolved); } catch (_) { /* noop */ }
        console.info("[trk-btn]", key, "(" + (data && data.code) + ") →", resolved, "[" + buttonPrefs.profile + "]");
        if (resolved === "none") return;
        if (resolved === "restart") {
          try { const v = document.getElementById("video"); if (v) v.currentTime = 0; } catch (_) { /* noop */ }
          return;
        }
        action = resolved; data = {};
      }
      if ((action === "toggle" || action === "play" || action === "pause") && typeof upstreamDispatch === "function") {
        try { console.info("[trk-media] dispatch", action, "(upstream)"); upstreamDispatch(action); } catch (e) { console.warn("[trk-media] upstream dispatch failed", action, e); }
        return;
      }
      return legacyDispatch(action, data);
    };
    try {
      Object.defineProperty(window, "TrkMediaDispatch", {
        configurable: true, enumerable: true,
        get() { return apkDispatch; },
        set(fn) { if (typeof fn === "function" && fn !== apkDispatch) upstreamDispatch = fn; }
      });
    } catch (_) { window.TrkMediaDispatch = apkDispatch; }
    const legacyDispatch = function (action, data) {
      if (action === "toggle") {
        // A headset toggle arrives asynchronously: use the live player state,
        // rather than the potentially stale native MediaSession snapshot.
        const core = window.Trk && window.Trk.core;
        const video = core && core.video;
        if (!video) { console.info("[trk-media] toggle ignored (no player)"); return; }
        action = core.phase === "paused" || video.paused || video.ended ? "play" : "pause";
      }
      // Outside the player, the shared title/preview element owns playback even
      // when the player overlay's Media Session handlers have not been installed
      // (or have been replaced). Do not route these commands through overlay UI.
      // Game phases and the player itself still use upstream handlers.
      const core = coreNow();
      const video = core && core.video;
      if ((action === "play" || action === "pause") && core && core.phase === "title"
          && window._trkMediaPlayerMode !== true && video) {
        try {
          console.info("[trk-media] dispatch", action, "(shared title player)");
          if (action === "pause") video.pause();
          else {
            wakeAudioContexts();
            Promise.resolve(video.play()).catch(e => console.warn("[trk-media] play failed", e && e.name));
          }
        } catch (e) { console.warn("[trk-media] title action failed", action, e); }
        return;
      }
      const fn = handlers.get(action);
      /* 2026-11-30：実機の切り分け用（adb logcat の chromium タグに出る）。1操作1行。 */
      try {
        const v = document.getElementById && document.getElementById("video");
        console.info("[trk-media] dispatch", action, v ? (v.paused ? "paused" : "playing") + " t=" + (Number(v.currentTime) || 0).toFixed(1) : "-", fn ? "" : "(no handler)");
      } catch (_) { /* noop */ }
      if (!fn) return;
      try {
        fn(data || {});
      } catch (e) {
        try { console.warn("[trk] media action failed:", action, e); } catch (_) { /* noop */ }
      }
    };

    /* 2026-11-30：OS 側（通知・ロック画面・Bluetooth）へ渡す再生状態と位置は、
       #video 要素そのものの出来事から決める。ブラウザーは要素を見て自分でそうしているが、
       このシムは上流が書いた値しか知らない。上流がそれを書くのはプレイヤー画面が開いている間の
       renderMedia() だけなので、プレイヤーを閉じて鳴らしている曲・ゲーム・ネイティブ再生では
       位置が古いまま（多くは 0 秒）になり、一時停止した瞬間にロック画面のバーが曲の頭へ戻って見えた。
       位置は状態より先に送る（ネイティブは状態が変わったときの位置で PlaybackState を作る）。 */
    function attachElementTruth(v) {
      if (!v || v.__trkTruth || typeof v.addEventListener !== "function") return false;
      v.__trkTruth = true;
      const pushPos = () => {
        try {
          const d = Number(v.duration);
          if (!(d > 0) || !isFinite(d)) return;
          const rate = Number(v.playbackRate) || 1;
          const p = Math.max(0, Math.min(d, Number(v.currentTime) || 0));
          positionState = { duration: d, position: p, playbackRate: rate };
          callState({ position: { duration: d, position: p, playbackRate: rate } });
        } catch (_) { /* noop */ }
      };
      const setState = st => { try { shim.playbackState = st; } catch (_) { /* noop */ } };
      v.addEventListener("play", () => { pushPos(); setState("playing"); });
      v.addEventListener("playing", () => { pushPos(); setState("playing"); });
      v.addEventListener("pause", () => { pushPos(); setState("paused"); });
      v.addEventListener("ended", () => { pushPos(); setState("paused"); });
      for (const t of ["seeked", "ratechange", "durationchange", "loadedmetadata"]) v.addEventListener(t, pushPos);
      return true;
    }
    function attachElementTruthNow() {
      try { return attachElementTruth(document.getElementById && document.getElementById("video")); } catch (_) { return false; }
    }
    if (typeof document !== "undefined" && document && !attachElementTruthNow() && typeof document.addEventListener === "function") {
      document.addEventListener("DOMContentLoaded", attachElementTruthNow, { once: true });
    }

    /* 診断・テスト用の覗き見口 */
    window.__trkMediaShim = {
      installed,
      get playbackState() { return playbackState; },
      get actionList() { return Array.from(handlers.keys()); },
      get positionState() { return positionState; },
      mediaPlugin: mediaPlugin
    };
  })();

  /* ---- M2.5: MIME 必須補完（空/汎用値だと withMimeHint が new File([plainObject]) を作る） ---- */
  const GENERIC_MIME = /^(application\/octet-stream|binary\/octet-stream)?$/i;
  const MIME_BY_EXT = {
    mp3: "audio/mpeg", flac: "audio/flac", m4a: "audio/mp4", mp4: "audio/mp4",
    aac: "audio/aac", oga: "audio/ogg", ogg: "audio/ogg", opus: "audio/ogg",
    wav: "audio/wav", weba: "audio/webm", webm: "audio/webm", mkv: "audio/webm",
    wma: "audio/x-ms-wma", mid: "audio/midi", midi: "audio/midi", mka: "audio/x-matroska",
    txt: "text/plain", lrc: "text/plain", srt: "text/plain", vtt: "text/plain",
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp",
    m4v: "video/mp4", avi: "video/x-msvideo", mpg: "video/mpeg", mpeg: "video/mpeg"
  };
  function normalizeMime(name, mime) {
    if (mime && !GENERIC_MIME.test(String(mime))) return String(mime);
    const base = String(name || "").split("/").pop().split("?")[0];
    const m = /\.([a-z0-9]+)$/i.exec(base);
    if (m && MIME_BY_EXT[m[1].toLowerCase()]) return MIME_BY_EXT[m[1].toLowerCase()];
    return "application/octet-stream";
  }

  /* ================= 共通：ブリッジ越しのファイル読み取り ================= */

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /* M2.6: 中身は /trk-file（TrkFileServer）から fetch で読む。
     base64 ブリッジ（2MB 刻み・32MB 上限）より速く、メモリも 1/3 で済む。
     Range が効かない応答（200 全文）でも、ここで切り出して同じ結果にする。 */
  async function fetchBytes(uri, sizeHint, byteOffset) {
    if (typeof fetch !== "function") throw new Error("fetch unavailable");
    const start = byteOffset > 0 ? byteOffset : 0;
    const want = sizeHint > 0 ? sizeHint : 0;
    if (want > MAX_FETCH_READ) throw new Error("file too large to read");
    const headers = {};
    if (start > 0 || want > 0) headers.Range = `bytes=${start}-${want > 0 ? start + want - 1 : ""}`;
    const res = await fetch(playbackUrl(uri, ""), { headers, cache: "no-store" });
    if (!res || (res.status !== 200 && res.status !== 206)) throw new Error("trk-file status " + (res && res.status));
    let bytes = new Uint8Array(await res.arrayBuffer());
    if (res.status === 200 && start > 0) bytes = bytes.subarray(start);   /* Range を無視された */
    if (want > 0 && bytes.length > want) bytes = bytes.subarray(0, want);
    if (bytes.byteOffset || bytes.byteLength !== bytes.buffer.byteLength) bytes = bytes.slice();
    return bytes;
  }

  async function readAllBytes(uri, sizeHint, byteOffset) {
    if (sizeHint === 0) return new Uint8Array(0);
    try {
      return await fetchBytes(uri, sizeHint, byteOffset);
    } catch (e) {
      if (sizeHint > MAX_FETCH_READ) throw e;
      /* fetch が使えない／配信が落ちている → 従来の base64 ブリッジへ */
    }
    return readViaBridge(uri, sizeHint, byteOffset);
  }

  async function readViaBridge(uri, sizeHint, byteOffset) {
    const native = trkNative();
    if (!native) throw new Error("TrkFiles unavailable");
    const want = sizeHint > 0 ? sizeHint : 0;
    if (want === 0 && sizeHint === 0) return new Uint8Array(0);
    const parts = [];
    let pos = byteOffset > 0 ? byteOffset : 0;
    let got = 0;
    for (;;) {
      const length = want > 0 ? Math.min(CHUNK, want - got) : CHUNK;
      const res = await native.readFile({ uri, offset: pos, length });
      const chunk = b64ToBytes(res.data || "");
      parts.push(chunk);
      pos += chunk.length;
      got += chunk.length;
      if (res.eof || chunk.length === 0) break;
      if (want > 0 && got >= want) break;
      if (got > MAX_BRIDGE_READ) throw new Error("file too large for bridge read");
    }
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let pos2 = 0;
    for (const p of parts) {
      out.set(p, pos2);
      pos2 += p.length;
    }
    return out;
  }

  function playbackUrl(uri, mime) {
    /* MIME は必ず実体の拡張子で補完（空だと withMimeHint が中身を化かす） */
    const name = String(uri || "").split("/").pop();
    const m = normalizeMime(name, mime || "");
    return `${location.origin}/trk-file?u=${encodeURIComponent(uri)}&m=${encodeURIComponent(m)}`;
  }

  /* ================= 走査キャッシュ ================= */

  const treeCache = new Map();
  const DEVICE_MUSIC_PREFIX = "trk-media:";
  const DEVICE_MUSIC_URI = "trk-media:audio";
  const DEVICE_MUSIC_NAME = "端末の曲";
  function trkLibrary() {
    try { return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.TrkLibrary) || null; } catch (_) { return null; }
  }
  function isDeviceMusicDir(self) { return String((self && self.__trkNativeDir) || "").indexOf(DEVICE_MUSIC_PREFIX) === 0; }

  async function getTree(treeUri) {
    const hit = treeCache.get(treeUri);
    const now = Date.now();
    if (hit && now - hit.at < TREE_TTL) return hit.tree;
    let tree;
    if (String(treeUri).indexOf(DEVICE_MUSIC_PREFIX) === 0) {
      /* 2026-11-28 決定1：「端末の曲」（MediaStore の Music・Download）＝仮想フォルダー */
      const lib = trkLibrary();
      if (!lib) throw new Error("TrkLibrary unavailable");
      tree = await lib.scanMediaStore({ name: DEVICE_MUSIC_NAME });
    } else {
      const native = trkNative();
      if (!native) throw new Error("TrkFiles unavailable");
      tree = await native.scanFolder({ uri: treeUri });
    }
    treeCache.set(treeUri, { at: now, tree });
    return tree;
  }

  function dirPathOf(self) {
    const p = self.__trkNativePath;
    if (typeof p === "string" && p) return p;
    return self.name || "";
  }

  /* ================= ディレクトリハンドル（マーカー: __trkNativeDir） ================= */

  async function* dirValues(self) {
    const treeUri = self.__trkNativeDir;
    const tree = await getTree(treeUri);
    const base = dirPathOf(self);
    const prefix = base + "/";
    const seenDir = new Set();
    const seenFile = new Set();
    for (const f of tree.files || []) {
      const rel = String(f.rel || "");
      if (!rel.startsWith(prefix)) continue;
      const rest = rel.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash === -1) {
        if (seenFile.has(rest)) continue;
        seenFile.add(rest);
        yield {
          kind: "file",
          name: f.name || rest,
          __trkNativeFileEntry: { uri: f.uri, size: Math.max(0, Number(f.size) || 0), mime: f.mime || "" }
        };
      } else {
        const dirName = rest.slice(0, slash);
        if (seenDir.has(dirName)) continue;
        seenDir.add(dirName);
        yield {
          kind: "directory",
          name: dirName,
          __trkNativeDir: treeUri,
          __trkNativePath: base + "/" + dirName
        };
      }
    }
  }

  async function dirGetFileHandle(self, name) {
    const tree = await getTree(self.__trkNativeDir);
    const target = dirPathOf(self) + "/" + String(name || "");
    const f = (tree.files || []).find((x) => x.rel === target);
    if (!f) {
      const e = new Error("file not found: " + name);
      e.name = "NotFoundError";
      throw e;
    }
    return {
      kind: "file",
      name: f.name || name,
      __trkNativeFileEntry: { uri: f.uri, size: Math.max(0, Number(f.size) || 0), mime: f.mime || "" }
    };
  }

  async function dirGetDirectoryHandle(self, name) {
    const tree = await getTree(self.__trkNativeDir);
    const target = dirPathOf(self) + "/" + String(name || "");
    const found = (tree.files || []).some((x) => String(x.rel || "").startsWith(target + "/"));
    if (!found) {
      const e = new Error("directory not found: " + name);
      e.name = "NotFoundError";
      throw e;
    }
    return { kind: "directory", name: String(name), __trkNativeDir: self.__trkNativeDir, __trkNativePath: target };
  }

  function defineMarkerMethod(marker, name, fn) {
    Object.defineProperty(Object.prototype, name, {
      configurable: true,
      enumerable: false,
      get() {
        if (this[marker] === undefined || this[marker] === null) return undefined;
        const self = this;
        return function (...args) {
          return fn(self, ...args);
        };
      },
      /* 代入は黙って無視（strict なライブラルの Object.assign 等が
         getter-only で TypeError にならないようにする対策）。
         本物の File/Blob は自前のプロトタイプに定義があるのでここには届かない。 */
      set() { /* noop */ }
    });
  }

  /* ================= ファイル（遅延＝再生は URL 直行／保存 ON は実体化） ================= */

  function keepSharedOn() {
    /* M2.6b: APK は「💾 端末に残す」を無効化した（永続許可で実体化は不要・レビュー指摘の文言問題も解消）。
       KEEP_SHARED_DISABLED を false にすれば旧挙動（ON 時は実体化）に戻せる。 */
    if (KEEP_SHARED_DISABLED) return false;
    try {
      /* core.js はグローバル lexical 実装。読み込み直後ではなく「使われるとき」に読む。 */
      return !!(typeof core !== "undefined" && core.settings && core.settings.libKeepShared);
    } catch (_) {
      return false;
    }
  }

  async function fileGetFile(self) {
    const entry = self.__trkNativeFileEntry;
    if (!entry) {
      const e = new Error("not a native file entry");
      e.name = "NotAllowedError";
      throw e;
    }
    const size = Math.max(0, Number(entry.size) || 0);
    const name = String(self.name || "file");
    const type = normalizeMime(name, entry.mime || "");
    if (keepSharedOn() && size > 0 && size <= MAX_MATERIALIZE) {
      /* M2.6: 実体化に失敗しても throw しない。上流の scanHandle は getFile の例外で
         フォルダー全体の走査を止めてしまう（32〜96MB の曲が1つあるだけで0曲になっていた）。 */
      try {
        const bytes = await readAllBytes(entry.uri, size);
        if (bytes.length === size) return new OrigFile([bytes], name, { type, lastModified: Date.now() });
      } catch (_) { /* 遅延のまま返す */ }
    }
    /* 既定：中身は読まない。name/size/type と URI だけを持つ（保存もここだけ保存される） */
    return { name, size, type, lastModified: Date.now(), __trkNativeFile: entry.uri };
  }

  async function fileArrayBuffer(self) {
    const size = Math.max(0, Number(self.size) || 0);
    if (size > MAX_FETCH_READ) throw new Error("file too large to read");
    if (size === 0) return new ArrayBuffer(0);
    const off = typeof self.__trkSliceStart === "number" && self.__trkSliceStart > 0 ? self.__trkSliceStart : 0;
    const bytes = await readAllBytes(self.__trkNativeFile, size, off);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  async function fileText(self) {
    const buf = await fileArrayBuffer(self);
    return new TextDecoder().decode(buf);
  }

  async function fileStream(self) {
    const buf = await fileArrayBuffer(self);
    return new Blob([buf]).stream();
  }

  /* Blob.slice 相当（M2.5 で全面書き換え）。
     中身は切らず「開始オフセット __trkSliceStart を持つ遅延オブジェクト」を返す。
     → 先頭バイト読み取り（loadMedia の失敗理由診断・解析キャッシュ鍵・タグ抽出）が
       ネイティブ橋渡しで実際に動く。空レンジは size:0 のままで安全。
     実体化済みの真の File（keepShared ON）には Object.prototype のゲットは
       自プロパティの slice に負けないので本物の Blob.slice が使われる。 */
  function fileSlice(self, start, end, type) {
    const size = Math.max(0, Number(self.size) || 0);
    let s = start === undefined || start === null ? 0 : Number(start);
    let e = end === undefined || end === null ? size : Number(end);
    if (!Number.isFinite(s)) s = 0;
    if (!Number.isFinite(e)) e = size;
    if (s < 0) s = Math.max(size + s, 0);   /* Blob 仕様：負は末尾から */
    if (e < 0) e = Math.max(size + e, 0);
    s = Math.max(0, Math.min(size, s));
    e = Math.max(0, Math.min(size, e));
    if (e < s) e = s;
    const base = typeof self.__trkSliceStart === "number" ? self.__trkSliceStart : 0;
    return {
      name: self.name,
      size: e - s,
      type: type || self.type || "",
      lastModified: self.lastModified,
      __trkNativeFile: self.__trkNativeFile,
      __trkSliceStart: base + s
    };
  }

  /* ================= Object.prototype への配線（保存→復元後も動くように） ================= */
  /* マーカーは自分のプロパティ（文字列）なので IndexedDB の structured clone を生き延びる。
     関数は保存されないので、復元オブジェクトはここからメソッドをもらう。 */

  /* ディレクトリ */
  defineMarkerMethod("__trkNativeDir", "values", dirValues);
  defineMarkerMethod("__trkNativeDir", "entries", dirValues);
  defineMarkerMethod("__trkNativeDir", "keys", dirValues);
  defineMarkerMethod("__trkNativeDir", "getDirectoryHandle", dirGetDirectoryHandle);
  defineMarkerMethod("__trkNativeDir", "getFileHandle", dirGetFileHandle);
  /* SAF のフォルダーは永続許可なので常に granted。「端末の曲」だけは OS の許可（READ_MEDIA_AUDIO 等）に従う
     （設定で許可を外されたら "prompt" を返し、上流の「🔓 共有をつづける」で1回だけ聞き直せる） */
  defineMarkerMethod("__trkNativeDir", "queryPermission", async (self) => {
    if (!isDeviceMusicDir(self)) return "granted";
    const lib = trkLibrary();
    if (!lib) return "denied";
    try { const st = await lib.checkMediaAccess(); return st && st.granted ? "granted" : (st && st.canAsk === false && st.asked ? "denied" : "prompt"); }
    catch (_) { return "denied"; }
  });
  defineMarkerMethod("__trkNativeDir", "requestPermission", async (self) => {
    if (!isDeviceMusicDir(self)) return "granted";
    const lib = trkLibrary();
    if (!lib) return "denied";
    try { const st = await lib.requestMediaAccess(); return st && st.granted ? "granted" : "denied"; }
    catch (_) { return "denied"; }
  });
  defineMarkerMethod("__trkNativeDir", "isSameEntry", async (self, other) =>
    !!(other && other.__trkNativeDir === self.__trkNativeDir && dirPathOf(other) === dirPathOf(self))
  );

  /* ファイルエントリ（フォルダ内の FileHandle 相当） */
  defineMarkerMethod("__trkNativeFileEntry", "getFile", fileGetFile);

  /* ファイル本体（遅延 File） */
  defineMarkerMethod("__trkNativeFile", "arrayBuffer", fileArrayBuffer);
  defineMarkerMethod("__trkNativeFile", "text", fileText);
  defineMarkerMethod("__trkNativeFile", "stream", fileStream);
  defineMarkerMethod("__trkNativeFile", "slice", fileSlice);
  /* size / name / type / lastModified はデータ（自分のプロパティ）として持つので触らない */

  /* ================= M2.6: new File([遅延ファイル]) を壊さない =================
   * 上流は「File でなければ new File([x], name) で包む」書き方をする
   * （library.js の sharedItem／reloadSavedMedia、media.js の withMimeHint）。
   * 遅延ファイル（データだけのプレーンオブジェクト）を包むと中身が "[object Object]"（15バイト）になり、
   * 「💾 端末に残す」をオンにした共有曲などが「この曲を再生できませんでした」になっていた。
   * 唯一の部品が遅延ファイルのときだけ、名前と MIME を差し替えた遅延ファイルを返す（中身は URI のまま）。
   * instanceof File の結果は元の File と同じに保つ。 */
  function isLazyFile(v) {
    return !!(v && typeof v === "object" && typeof v.__trkNativeFile === "string" &&
      !(typeof Blob === "function" && v instanceof Blob));
  }
  function lazyRename(src, name, opts) {
    const o = opts || {};
    const out = {
      name: name === undefined ? src.name : String(name),
      size: Math.max(0, Number(src.size) || 0),
      type: o.type !== undefined ? String(o.type) : (src.type || ""),
      lastModified: Number(o.lastModified) || Number(src.lastModified) || Date.now(),
      __trkNativeFile: src.__trkNativeFile
    };
    if (typeof src.__trkSliceStart === "number") out.__trkSliceStart = src.__trkSliceStart;
    return out;
  }
  const OrigFile = typeof File === "function" ? File : null;
  if (OrigFile) {
    try {
      class TrkCompatFile extends OrigFile {
        constructor(parts, name, opts) {
          if (Array.isArray(parts) && parts.length === 1 && isLazyFile(parts[0])) {
            return lazyRename(parts[0], name, opts);   /* 派生クラスはオブジェクトを返せば super 不要 */
          }
          super(parts, name, opts);
        }
        static [Symbol.hasInstance](v) {
          return v instanceof OrigFile;
        }
      }
      window.File = TrkCompatFile;
    } catch (_) { /* noop：古い WebView では包まない */ }
  }

  /* ================= M2.6b: APK では「💾 端末に残す」を無効化（設定ごと隠す） =================
   * 決定（2026-11-28・外部レビューの反映）：APK は MANAGE_EXTERNAL_STORAGE ＋ 永続許可で
   * 常時読めるため、共有曲を端末へ実体化する機能は不要（レビュー指摘の
   * 「端末に残す」が事実と違う文言の問題も、そもそも設定を出さなければ発生しない）。
   * 1) core.js より前に prefs（localStorage）の libKeepShared を false へ書き換える
   *    （注入位置が最初の script より前なので core.js の読むより先に届く＝競合なし）。
   * 2) core.settings が出たら getter を false に固定（チェックボックス・復元・保存の全経路を塞ぐ）。
   * 3) 設定画面のチェックボックスとヒントを隠す（#libKeepSharedChk / #libKeepSharedHint）。
   * 4) keepSharedOn() は常時 false（ブリッジの実体化経路を即時停止）。 */
  const KEEP_SHARED_DISABLED = true;
  const KEEP_SHARED_PREFS_KEYS = ["shadow_taiko_preferences_v2", "shadow_taiko_preferences_v1"];

  function forceKeepSharedPrefsOff() {
    try {
      if (typeof localStorage === "undefined" || !localStorage) return;
      for (const key of KEEP_SHARED_PREFS_KEYS) {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const obj = JSON.parse(raw);
        if (obj && obj.libKeepShared) { obj.libKeepShared = false; localStorage.setItem(key, JSON.stringify(obj)); }
      }
    } catch (_) { /* noop */ }
  }

  let keepSharedLocked = false;
  function lockKeepSharedSetting() {
    if (keepSharedLocked) return;
    try {
      if (typeof core === "undefined" || !core || !core.settings) return;
      Object.defineProperty(core.settings, "libKeepShared", { get: () => false, set: () => {}, configurable: true, enumerable: true });
      keepSharedLocked = true;
    } catch (_) { /* noop：settings が再構築されたら次回の呼び出しで再試行 */ }
  }

  function hideKeepSharedUi() {
    try {
      if (typeof document === "undefined" || !document) return;
      const chk = document.getElementById("libKeepSharedChk");
      if (chk) {
        chk.checked = false;
        chk.disabled = true;
        const label = chk.closest ? chk.closest("label") : null;
        if (label) label.style.display = "none"; else chk.style.display = "none";
      }
      const hint = document.getElementById("libKeepSharedHint");
      if (hint) hint.style.display = "none";
    } catch (_) { /* noop */ }
  }

  forceKeepSharedPrefsOff();
  lockKeepSharedSetting();
  (function pollKeepSharedLock() {
    let tries = 0;
    const iv = setInterval(() => {
      lockKeepSharedSetting();
      if (keepSharedLocked || ++tries > 250) clearInterval(iv);   /* core.js の読込完了まで待つ（最大約5秒） */
    }, 20);
  })();
  if (typeof document !== "undefined" && document) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => { forceKeepSharedPrefsOff(); lockKeepSharedSetting(); hideKeepSharedUi(); }, { once: true });
    } else {
      forceKeepSharedPrefsOff();
      hideKeepSharedUi();
    }
  }

  /* ================= M3-P1/P2: メディアプレーラーのバックエンド選択（既定 web） =================
   * 設計: docs/MEDIA3-MIGRATION.md。プレイヤーモードの音声出力を
   * web（<video id=video> で再生＝既定・現状維持）と native（ExoPlayer/TrkPlayerPlugin）で選ぶ。
   * P2 から core.video へのインプレース・フェアシードで実際に native へ切り替わる
   * （条件: playerBackend==="native" かつ プレイヤーモード _trkMediaPlayerMode 中のみ＝
   *   ゲーム・選曲プレビュー・動画は従来どおり WebView）。選択は localStorage に残る。 */
  const TRK_BACKEND_KEY = "trk_player_backend";
  let playerBackend = "web";
  try {
    if (typeof localStorage !== "undefined" && localStorage && localStorage.getItem(TRK_BACKEND_KEY) === "native") playerBackend = "native";
  } catch (_) { /* noop */ }
  function setPlayerBackend(mode) {
    playerBackend = (mode === "native") ? "native" : "web";
    try { if (typeof localStorage !== "undefined" && localStorage) localStorage.setItem(TRK_BACKEND_KEY, playerBackend); } catch (_) { /* noop */ }
    syncDecoderPicker();
    /* 再生形式の選択を Java 側へ確実に揃える（localStorage と SharedPreferences の二重保存の齟齬防止） */
    if (playerBackend === "native") setPlayerDecoder(playerDecoder);
    return playerBackend;
  }

  /* ================= M3-P2.2: 再生形式（設定「オプション」の「再生形式」欄） =================
   * exoplayer … 端末 MediaCodec のみ（軽量）
   * ffmpeg     … FFmpeg ソフトデコード優先
   * ffmpeg_ext … 端末優先＋FFmpeg フォールバック（＝Media3 FFmpeg 拡張・既定）
   * 保存先は localStorage。Java 側は SharedPreferences（setDecoderMode が両方書く）。 */
  const TRK_DECODER_KEY = "trk_player_decoder";
  const TRK_DECODER_MODES = ["exoplayer", "ffmpeg", "ffmpeg_ext"];
  let playerDecoder = "ffmpeg_ext";
  try {
    if (typeof localStorage !== "undefined" && localStorage) {
      const v = localStorage.getItem(TRK_DECODER_KEY);
      if (v && TRK_DECODER_MODES.indexOf(v) >= 0) playerDecoder = v;
    }
  } catch (_) { /* noop */ }

  function setPlayerDecoder(mode) {
    if (TRK_DECODER_MODES.indexOf(mode) < 0) throw new Error("invalid decoder mode: " + mode);
    playerDecoder = mode;
    try { if (typeof localStorage !== "undefined" && localStorage) localStorage.setItem(TRK_DECODER_KEY, mode); } catch (_) { /* noop */ }
    syncDecoderPicker();
    const p = trkPlayerPlugin();
    if (p && typeof p.setDecoderMode === "function") {
      Promise.resolve(p.setDecoderMode({ mode })).catch(() => { /* noop */ });
    }
    return playerDecoder;
  }

  /* ---- P2: src 文字列 → content:// URI（/trk-file URL の逆変換） ---- */
  function srcToNativeUri(src) {
    try {
      const s = String(src || "");
      if (!/^https?:\/\/[^/]+\/trk-file\?/.test(s)) return null;
      const u = new URL(s);
      const inner = u.searchParams.get("u");
      return inner && inner.indexOf("content://") === 0 ? inner : null;
    } catch (_) { return null; }
  }
  /* M3-P2.1: /trk-file の m= パラメータを MIME ヒントとして native へ渡す
     （抽出器・レンダラ選択の安定化。汎用値はヒントにしない） */
  function srcMimeOf(src) {
    try {
      const m = new URL(String(src || "")).searchParams.get("m");
      return m && m !== "application/octet-stream" ? m : "";
    } catch (_) { return ""; }
  }

  /* ---- P2: core.video（<video id=video>）のインプレース・フェアシード ----
   * 要素そのものは上流の参照に残したまま、インスタンスへ accessor/メソッドを
   * 定義して native 経路へ迂回する。native 中の未対応ソース（blob: 等）は
   * オリジナルへ素通し（＝毎曲のフォールバック）。native 失敗時は error イベントを
   * 発して web へ戻る（上流の explainLoadFailure／自動スキップがそのまま効く）。 */
  let nativeStateListenerOn = false;
  let nativeLoadTimer = 0;
  const fac = { active: false, src: "", pos: 0, dur: NaN, playing: false, ended: false, error: null, ready: 0, volume: 1, muted: false, rate: 1 };

  function trkPlayerPlugin() {
    try { return (typeof Capacitor !== "undefined" && Capacitor.Plugins && Capacitor.Plugins.TrkPlayer) || null; } catch (_) { return null; }
  }
  function nativeModeNow() {
    return playerBackend === "native" && typeof globalThis !== "undefined" && globalThis._trkMediaPlayerMode === true;
  }
  function fire(el, type) {
    try { el.dispatchEvent(new Event(type)); } catch (_) { /* noop */ }
  }
  function pushNativeVolume() {
    const p = trkPlayerPlugin();
    if (!p || !fac.active) return;
    try { Promise.resolve(p.setVolume({ volume: fac.muted ? 0 : Math.max(0, Math.min(1, fac.volume)) })).catch(() => {}); } catch (_) { /* noop */ }
  }
  function nativeToWebFallback(el) {
    fac.active = false;
    const o = el.__trkOrig;
    try { if (o && o.src && o.src.set) o.src.set.call(el, fac.src); } catch (_) { /* noop */ }
  }

  function onNativeState(el, st) {
    if (!fac.active || !st) return;
    const wasPlaying = fac.playing;
    if (typeof st.position === "number" && st.position >= 0) fac.pos = st.position / 1000;
    if (typeof st.duration === "number" && st.duration > 0) fac.dur = st.duration / 1000;
    fac.playing = !!st.playing;
    if (st.error) {
      if (fac.error) return;
      fac.error = String(st.error);
      if (nativeLoadTimer) { clearTimeout(nativeLoadTimer); nativeLoadTimer = 0; }
      nativeToWebFallback(el);
      fire(el, "error");
      return;
    }
    if (fac.dur > 0 && fac.ready < 1) {
      fac.ready = 4;
      if (nativeLoadTimer) { clearTimeout(nativeLoadTimer); nativeLoadTimer = 0; }
      fire(el, "loadedmetadata");   /* media.js の読み込み待ち promise がここで解決する */
      fire(el, "canplay");
    }
    if (fac.playing && !wasPlaying) { fire(el, "play"); fire(el, "playing"); }
    if (!fac.playing && wasPlaying) fire(el, "pause");
    if (st.playbackState === 4 && !fac.ended) { fac.ended = true; fac.playing = false; fire(el, "ended"); }
    if (fac.playing) fire(el, "timeupdate");
  }

  function beginNativeLoad(el, uri) {
    const p = trkPlayerPlugin();
    fac.active = true;
    fac.pos = 0; fac.dur = NaN; fac.playing = false; fac.ended = false; fac.error = null; fac.ready = 0;
    if (!p) { nativeToWebFallback(el); fire(el, "error"); return; }
    if (!nativeStateListenerOn) {
      nativeStateListenerOn = true;
      try { Promise.resolve(p.addListener("state", st => onNativeState(el, st))).catch(() => { nativeStateListenerOn = false; }); }
      catch (_) { nativeStateListenerOn = false; }
    }
    if (nativeLoadTimer) clearTimeout(nativeLoadTimer);
    nativeLoadTimer = setTimeout(() => {          /* 読み込み不能は8秒で error（web ブラウザのタイムアウト相当） */
      nativeLoadTimer = 0;
      if (fac.active && fac.ready < 1) { nativeToWebFallback(el); fire(el, "error"); }
    }, 8000);
    Promise.resolve(p.load({ uri, mime: srcMimeOf(fac.src) })).then(() => {}).catch(() => {
      if (nativeLoadTimer) { clearTimeout(nativeLoadTimer); nativeLoadTimer = 0; }
      if (fac.active && fac.ready < 1) { nativeToWebFallback(el); fire(el, "error"); }
    });
  }

  function installVideoFacadeOn(v) {
    if (!v || v.__trkFacade) return false;
    const proto = (typeof HTMLMediaElement !== "undefined") ? HTMLMediaElement.prototype : null;
    const o = {};
    if (proto) {
      for (const k of ["src", "currentTime", "duration", "paused", "ended", "readyState", "error", "currentSrc", "muted", "volume", "playbackRate"]) {
        o[k] = Object.getOwnPropertyDescriptor(proto, k);
      }
      o.play = proto.play; o.pause = proto.pause; o.load = proto.load;
    }
    v.__trkFacade = true;
    v.__trkOrig = o;
    const rw = (key, get, set) => { try { Object.defineProperty(v, key, { configurable: true, get, set }); } catch (_) { /* noop */ } };
    const origSet = (key, val) => { try { if (o[key] && o[key].set) o[key].set.call(v, val); } catch (_) { /* noop */ } };

    rw("src",
      () => (fac.active ? fac.src : (o.src && o.src.get ? o.src.get.call(v) : fac.src)),
      (val) => {
        fac.src = val == null ? "" : String(val);
        noteNewSrc(fac.src);   /* 2026-11-28：鳴らない曲の代わりの再生（変換／ネイティブ）を曲ごとにやり直す */
        const uri = nativeModeNow() ? srcToNativeUri(fac.src) : null;
        if (uri) { beginNativeLoad(v, uri); return; }
        if (fac.active) {
          fac.active = false;
          try { const p = trkPlayerPlugin(); p && Promise.resolve(p.stop({})).catch(() => {}); } catch (_) { /* noop */ }
        }
        origSet("src", fac.src);
      });

    /* 2026-11-28：&lt;audio&gt; が形式の問題で失敗したら、上流へ error を渡す前に代わりの再生を試す。
       capture＝この要素の他のリスナー（上流の読み込み待ち・自動スキップ）より先に呼ばれる。 */
    try { v.addEventListener("error", e => onWebMediaError(v, e), true); } catch (_) { /* noop */ }

    v.load = function () {
      if (fac.active) return;                     /* native は prepare 済み。retry（active 解除後）は orig へ */
      if (o.load) return o.load.call(v);
    };
    v.play = function () {
      if (fac.active) {
        const p = trkPlayerPlugin();
        if (!p) { nativeToWebFallback(v); return o.play ? o.play.call(v) : Promise.resolve(); }
        return Promise.resolve(p.play({})).then(() => undefined);
      }
      /* 2026-11-28（上流 Patch C 追従）：形式非対応で変換中（b）は、変換後の WAV を
         鳴らす Promise を返す。ここで素の play() を呼ぶと、まだ元ファイルが入っている
         <audio> が NotSupportedError を返し、上流の stepMedia が「再生できない曲」と
         みなして変換の完了前に次の曲へ飛んでしまう（最大10曲のスキップ）。 */
      if (fb.converting && fb.waitPlay) return fb.waitPlay();
      return o.play ? o.play.call(v) : Promise.resolve();
    };
    v.pause = function () {
      bgKeep.askedAt = Date.now();               /* 2026-11-30：アプリが頼んだ一時停止（裏の見張りは手を出さない） */
      if (fac.active) {
        fac.playing = false;
        try { const p = trkPlayerPlugin(); p && Promise.resolve(p.pause({})).catch(() => {}); } catch (_) { /* noop */ }
        fire(v, "pause");
        return;
      }
      if (o.pause) o.pause.call(v);
    };

    rw("currentTime",
      () => (fac.active ? fac.pos : (o.currentTime && o.currentTime.get ? o.currentTime.get.call(v) : 0)),
      (val) => {
        const t = Math.max(0, Number(val) || 0);
        bgKeep.userSeekAt = Date.now();            /* 2026-11-30：アプリのシーク（頭へ戻す・続きから）は位置の見張りの対象外 */
        if (t < 1) bgKeep.pausePos = 0;
        if (fac.active) {
          fac.pos = t; fac.ended = false;
          try { const p = trkPlayerPlugin(); p && Promise.resolve(p.seek({ seconds: t })).catch(() => {}); } catch (_) { /* noop */ }
          fire(v, "timeupdate"); fire(v, "seeked");
        } else origSet("currentTime", t);
      });
    rw("duration", () => (fac.active ? (isFinite(fac.dur) && fac.dur > 0 ? fac.dur : NaN) : (o.duration && o.duration.get ? o.duration.get.call(v) : NaN)), undefined);
    rw("paused", () => (fac.active ? !fac.playing : (o.paused && o.paused.get ? o.paused.get.call(v) : true)), undefined);
    rw("ended", () => (fac.active ? fac.ended : (o.ended && o.ended.get ? o.ended.get.call(v) : false)), undefined);
    rw("readyState", () => (fac.active ? fac.ready : (o.readyState && o.readyState.get ? o.readyState.get.call(v) : 0)), undefined);
    rw("error", () => (fac.active ? (fac.error ? { code: 2, message: fac.error } : null) : (o.error && o.error.get ? o.error.get.call(v) : null)), undefined);
    rw("currentSrc", () => (fac.active ? fac.src : (o.currentSrc && o.currentSrc.get ? o.currentSrc.get.call(v) : "")), undefined);
    rw("muted",
      () => (fac.active ? fac.muted : (o.muted && o.muted.get ? o.muted.get.call(v) : false)),
      (val) => { fac.muted = !!val; if (fac.active) pushNativeVolume(); else origSet("muted", !!val); });
    rw("volume",
      () => (fac.active ? fac.volume : (o.volume && o.volume.get ? o.volume.get.call(v) : 1)),
      (val) => { fac.volume = Math.max(0, Math.min(1, Number(val) || 0)); if (fac.active) pushNativeVolume(); else origSet("volume", fac.volume); });
    rw("playbackRate",
      () => (fac.active ? fac.rate : (o.playbackRate && o.playbackRate.get ? o.playbackRate.get.call(v) : 1)),
      (val) => {
        fac.rate = Math.max(0.05, Math.min(8, Number(val) || 1));
        if (fac.active) {
          try { const p = trkPlayerPlugin(); p && Promise.resolve(p.setPlaybackRate({ rate: fac.rate })).catch(() => {}); } catch (_) { /* noop */ }
        } else origSet("playbackRate", fac.rate);
      });
    return true;
  }

  function installVideoFacade() {
    if (typeof document === "undefined" || !document) return false;
    try {
      const el = document.getElementById("video");
      if (!el) return false;
      return installVideoFacadeOn(el);
    } catch (_) { return false; }
  }
  /* ================= 2026-11-30：裏での再生の見張り・位置の見張り =================
   * askedAt   … アプリ（上流）が pause() を呼んだ時刻。これ以外の一時停止は「アプリが頼んでいない」。
   * pausePos  … 一時停止した位置。再開したのに要素が頭（1秒未満）から鳴り出したら、ここへ戻す。
   *             WebView は裏で止まっている再生を内部で解放し、再開時に読み直すことがある。
   *             そのとき位置を失うと、利用者には「一時停止で曲が最初に戻った」と見える。
   *             アプリ自身のシーク（頭から・続きから・巻き戻し）は currentTime の setter で分かるので除く。
   * tries     … 裏での再開を試した時刻（60秒に3回まで）。 */
  const bgKeep = { askedAt: -1e9, userSeekAt: -1e9, pausePos: 0, pauseSrc: "", tries: [] };
  const BG_KEEP = Object.freeze({ askedMs: 600, retryMs: 300, windowMs: 60000, maxTries: 3, restoreMinSec: 2, seekGraceMs: 1500 });

  function bgKeepWanted() {
    try {
      return !!(window.TrkApkBackground && window.TrkApkBackground.keepPlaying()
        && !screenCheckPending && bgAllowed(!screenOn));
    } catch (_) { return false; }
  }
  function audioContexts() {
    const out = [];
    try { const ac = window.Trk && window.Trk.media && window.Trk.media.audioCtx; if (ac) out.push(ac); } catch (_) { /* noop */ }
    try { const fx = window.TrkFX; if (fx && typeof fx.context === "function") { const ac = fx.context(); if (ac && out.indexOf(ac) < 0) out.push(ac); } } catch (_) { /* noop */ }
    return out;
  }
  function wakeAudioContexts() {
    for (const ac of audioContexts()) {
      try { if (ac.state === "suspended" && typeof ac.resume === "function") Promise.resolve(ac.resume()).catch(() => {}); } catch (_) { /* noop */ }
    }
  }
  /* 上流 audio-keep.js は「画面が隠れているときは再開しない」。APK で裏でも鳴らす設定のときだけ、
     アプリが頼んでいない一時停止をここで1回ずつ立て直す（利用者・着信・イヤホン切断の停止は
     どれも pause() を通るので askedAt が立ち、ここでは触らない）。 */
  function onElementPauseForKeep(v) {
    try {
      if (v.ended) { bgKeep.pausePos = 0; return; }
      const t = Number(v.currentTime) || 0;
      if (t >= BG_KEEP.restoreMinSec) { bgKeep.pausePos = t; bgKeep.pauseSrc = String(v.currentSrc || v.src || ""); }
      if (Date.now() - bgKeep.askedAt < BG_KEEP.askedMs) return;
      if (!document.hidden || !bgKeepWanted()) return;
      const now = Date.now();
      bgKeep.tries = bgKeep.tries.filter(x => now - x < BG_KEEP.windowMs);
      if (bgKeep.tries.length >= BG_KEEP.maxTries) { console.info("[trk-media] unexpected pause while hidden; retry budget used"); return; }
      bgKeep.tries.push(now);
      console.info("[trk-media] unexpected pause while hidden; resuming at t=" + t.toFixed(1));
      try { healthAdd("resume(auto)", "after unasked pause while hidden"); } catch (_) { /* noop */ }
      setTimeout(() => {
        if (!document.hidden || !v.paused || v.ended || Date.now() - bgKeep.askedAt < BG_KEEP.askedMs || !bgKeepWanted()) return;
        wakeAudioContexts();
        try { Promise.resolve(v.play()).catch(e => console.info("[trk-media] resume while hidden failed", e && e.name)); } catch (_) { /* noop */ }
      }, BG_KEEP.retryMs);
    } catch (_) { /* noop */ }
  }
  function onElementPlayingForKeep(v) {
    try {
      const saved = bgKeep.pausePos;
      bgKeep.pausePos = 0;
      if (!(saved >= BG_KEEP.restoreMinSec)) return;
      if (Date.now() - bgKeep.userSeekAt < BG_KEEP.seekGraceMs) return;
      if (String(v.currentSrc || v.src || "") !== bgKeep.pauseSrc) return;
      const t = Number(v.currentTime) || 0;
      if (t >= 1) return;
      console.info("[trk-media] playback restarted from the top after pause; restoring t=" + saved.toFixed(1));
      try { healthAdd("restore", "restarted from top; back to " + saved.toFixed(1)); } catch (_) { /* noop */ }
      v.currentTime = saved;
    } catch (_) { /* noop */ }
  }
  function attachKeep(v) {
    if (!v || v.__trkKeep || typeof v.addEventListener !== "function") return false;
    v.__trkKeep = true;
    v.addEventListener("pause", () => onElementPauseForKeep(v));
    v.addEventListener("playing", () => onElementPlayingForKeep(v));
    v.addEventListener("ended", () => { bgKeep.pausePos = 0; });
    v.addEventListener("loadstart", () => { bgKeep.pausePos = 0; });   /* 曲の入れ替え・読み直しはアプリの操作 */
    return true;
  }
  if (typeof document !== "undefined" && document && typeof document.addEventListener === "function") {
    /* 裏で鳴らす設定のとき、隠れた瞬間に Web Audio（エフェクト）の出口が眠っていたら起こす */
    document.addEventListener("visibilitychange", () => { if (document.hidden && bgKeepWanted()) wakeAudioContexts(); });
  }

  /* 2026-11-30：#video はこのスクリプトより前にあるので、すぐに付ける。
     以前は DOMContentLoaded まで待っていたため、後から読み込まれる上流 audio-keep.js が包んだ
     play()/pause() をこの外装が上書きしていた。すると audio-keep は「アプリが頼んだ一時停止」を
     見分けられず、画面に出ている間は一時停止を 0.25 秒後に勝手に再開し、裏で一時停止した曲も
     画面に戻ったとたんに鳴り出していた。先に付ければ audio-keep が外装ごと包む（順番：audio-keep → 外装）。 */
  /* ================= 2026-12-17：再生の健康記録（音が速い・飛ぶ、の切り分け用） =================
   * 実機で「音が速くなる」「飛ぶ」が起きたとき、何が起きていたかを残す（端末の中だけ。最新 200 件）。
   * ・drift … 再生位置の進み方が、時計×再生速度から 15% 以上ずれた（＝実際に速い／遅い）
   * ・jump  … アプリのシーク以外で位置が 1.5 秒以上跳んだ（＝飛んだ）
   * ・waiting / stalled … 読み込みが間に合わず止まった
   * ・pause(unasked) … アプリが頼んでいない一時停止（裏で WebView が止めた等）
   * ・ac … AudioContext の状態の変化、vis … 画面の表示・非表示、rate … 再生速度の変化
   * CLI の bugcheck playback で読める。window.TrkPlaybackHealth.log() でも取れる。 */
  const health = { list: [], last: null, counts: {} };
  function healthAdd(kind, detail) {
    try {
      const v = document.getElementById && document.getElementById("video");
      const row = {
        at: Date.now(), kind, detail: detail || "",
        t: v ? Math.round((Number(v.currentTime) || 0) * 100) / 100 : null,
        rate: v ? Number(v.playbackRate) || 1 : null,
        hidden: !!(typeof document !== "undefined" && document.hidden),
        screenOn,
        ac: audioContexts().map(ac => ac.state + (ac.baseLatency ? "/" + Math.round(ac.baseLatency * 1000) + "ms" : "")).join(",")
      };
      health.list.push(row);
      if (health.list.length > 200) health.list.splice(0, health.list.length - 200);
      health.counts[kind] = (health.counts[kind] || 0) + 1;
    } catch (_) { /* noop */ }
  }
  function attachHealth(v) {
    if (!v || v.__trkHealth || typeof v.addEventListener !== "function") return false;
    v.__trkHealth = true;
    const reset = () => { health.last = null; };
    v.addEventListener("timeupdate", () => {
      try {
        if (v.paused || v.seeking) { reset(); return; }
        const now = performance.now(), t = Number(v.currentTime) || 0, rate = Number(v.playbackRate) || 1;
        const last = health.last;
        if (!last || last.rate !== rate) { health.last = { now, t, rate }; return; }
        const wall = (now - last.now) / 1000;
        if (wall < 2) return;
        const moved = t - last.t, expect = wall * rate;
        if (Date.now() - bgKeep.userSeekAt > BG_KEEP.seekGraceMs) {
          if (Math.abs(moved - expect) >= 1.5) healthAdd("jump", "moved " + moved.toFixed(2) + "s in " + wall.toFixed(2) + "s");
          else if (wall <= 8 && (moved / expect > 1.15 || moved / expect < 0.85)) healthAdd("drift", "x" + (moved / wall).toFixed(2) + " (rate " + rate + ")");
        }
        health.last = { now, t, rate };
      } catch (_) { /* noop */ }
    });
    for (const t of ["waiting", "stalled", "seeking", "emptied", "loadstart", "ended"]) v.addEventListener(t, () => { reset(); if (t === "waiting" || t === "stalled") healthAdd(t); });
    v.addEventListener("ratechange", () => { reset(); healthAdd("rate", "→ " + v.playbackRate); });
    v.addEventListener("play", () => { reset(); healthAdd("play"); });
    v.addEventListener("pause", () => { reset(); healthAdd(Date.now() - bgKeep.askedAt < BG_KEEP.askedMs ? "pause" : "pause(unasked)"); });
    return true;
  }
  const watchedAc = typeof WeakSet === "function" ? new WeakSet() : null;
  function watchHealthContexts() {
    for (const ac of audioContexts()) {
      if (!watchedAc || watchedAc.has(ac) || typeof ac.addEventListener !== "function") continue;
      watchedAc.add(ac);
      healthAdd("ac", "found " + ac.state + " latencyHint=" + (window.AudioContext && window.AudioContext.__trkLatency || "interactive"));
      try { ac.addEventListener("statechange", () => healthAdd("ac", ac.state)); } catch (_) { /* noop */ }
    }
  }
  if (typeof setInterval === "function") setInterval(watchHealthContexts, 3000);
  if (typeof document !== "undefined" && document && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => healthAdd("vis", document.hidden ? "hidden" : "visible"));
  }
  window.TrkPlaybackHealth = Object.freeze({
    log: () => health.list.slice(),
    counts: () => Object.assign({}, health.counts),
    clear: () => { health.list.length = 0; for (const k of Object.keys(health.counts)) delete health.counts[k]; },
    latency: () => { try { return localStorage.getItem(AUDIO_LATENCY_KEY) || "interactive"; } catch (_) { return "interactive"; } },
    setLatency: hint => { try { if (hint === "playback" || hint === "balanced") localStorage.setItem(AUDIO_LATENCY_KEY, hint); else localStorage.removeItem(AUDIO_LATENCY_KEY); } catch (_) { /* noop */ } }
  });

  function installVideoFacadeAndKeep() {
    const ok = installVideoFacade();
    try { attachKeep(document.getElementById("video")); } catch (_) { /* noop */ }
    try { attachHealth(document.getElementById("video")); } catch (_) { /* noop */ }
    return ok;
  }
  if (typeof document !== "undefined" && document) {
    if (!installVideoFacadeAndKeep() && typeof document.addEventListener === "function") {
      document.addEventListener("DOMContentLoaded", installVideoFacadeAndKeep, { once: true });
    }
  }

  /* ================= URL.createObjectURL / revokeObjectURL のパッチ ================= */

  const origCreate = URL.createObjectURL.bind(URL);
  URL.createObjectURL = function (obj) {
    try {
      if (obj && typeof obj === "object" && typeof obj.__trkNativeFile === "string") {
        return playbackUrl(obj.__trkNativeFile, obj.type || "");
      }
    } catch (_) {}
    return origCreate(obj);
  };

  const origRevoke = URL.revokeObjectURL.bind(URL);
  URL.revokeObjectURL = function (url) {
    try {
      if (typeof url === "string" && url.includes("/trk-file?")) return; /* 自前のURLは revoke 不要 */
    } catch (_) {}
    return origRevoke(url);
  };

  /* ================= showDirectoryPicker（SAF 実装） ================= */

  if (available) {
    window.showDirectoryPicker = async function (options) {
      const native = trkNative();
      if (!native) {
        const e = new Error("TrkFiles unavailable");
        e.name = "NotSupportedError";
        throw e;
      }
      const res = await native.pickFolder(options && options.startIn ? { startIn: String(options.startIn) } : {});
      if (!res || res.canceled) {
        const e = new Error("canceled");
        e.name = "AbortError";
        throw e;
      }
      if (!res.uri) {
        const e = new Error("no folder returned");
        e.name = "NotAllowedError";
        throw e;
      }
      treeCache.delete(res.uri);
      const name = String(res.name || "Folder");
      return { kind: "directory", name, __trkNativeDir: res.uri, __trkNativePath: name };
    };
  }

  /* ================= M3-P2.2: 設定UI・Download追加・🎬動画フラグ補完 ================= */
  const TRK_MV_EXTRA_EXT = ["mp4", "webm", "mov"];   /* 上流 VIDEO_ONLY_EXT に無い動画コンテナ */
  const TRK_DECODER_HINTS = {
    exoplayer: "端末の MediaCodec だけを使う軽量モード。再生できるコーデックは端末側に限られます。",
    ffmpeg: "FFmpeg のソフトデコードを優先して使います（対応コーデックが広く、端末の不調に強い）。",
    ffmpeg_ext: "端末の MediaCodec を優先し、対応外のコーデックを FFmpeg が受けます（推奨・既定＝Media3 FFmpeg 拡張）。"
  };

  function markMvSongs() {
    /* library.js の folderSongs（グローバル let）の video フラグを補完する。
       上流は .mkv/.mpg 等の VIDEO_ONLY_EXT だけ 🎬 を付けるので、music フォルダの
       .mp4/.webm/.mov の「動画付きの曲」（MV 等）が素通しになっていた → ここで判別できるようにする。
       video=true にすると上流の 🎬 行表示・字幕読み込み（subsAllowed）・動画扱いが有効になる。 */
    try {
      if (typeof folderSongs === "undefined" || !folderSongs) return false;
      let ch = false;
      for (const it of folderSongs) {
        if (!it || it.video) continue;
        const name = String((it.file && it.file.name) || it.base || it.title || "");
        const dot = name.lastIndexOf(".");
        const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
        if (TRK_MV_EXTRA_EXT.indexOf(ext) >= 0) { it.video = true; ch = true; }
      }
      if (ch && typeof renderLib === "function") renderLib();
      return ch;
    } catch (_) { return false; }
  }

  function wrapIngestFolder() {
    /* 上流 ingestFolder（関数宣言＝window に生じる）を差し替え、スキャンのたびに動画フラグを補完。 */
    try {
      if (typeof window.ingestFolder !== "function" || window.__trkIngestWrapped) return;
      const orig = window.ingestFolder;
      window.ingestFolder = function () {
        const r = orig.apply(this, arguments);
        try { markMvSongs(); } catch (_) { /* noop */ }
        return r;
      };
      window.__trkIngestWrapped = true;
    } catch (_) { /* noop */ }
  }

  function syncDecoderPicker() {
    try {
      if (typeof document === "undefined" || !document || typeof document.getElementById !== "function") return;
      const seg = document.getElementById("trkDecoderPicker");
      if (seg && typeof seg.querySelectorAll === "function") {
        for (const b of seg.querySelectorAll("button[data-decoder]")) {
          const on = b.dataset.decoder === playerDecoder;
          b.classList.toggle("selected", on);
          b.setAttribute("aria-pressed", String(on));
        }
      }
      const hint = document.getElementById("trkDecoderHint");
      if (hint) {
        hint.textContent = (TRK_DECODER_HINTS[playerDecoder] || "") + (playerBackend === "web"
          ? " ※ふだんはアプリ内のブラウザーで再生します（エフェクト可）。ここで選ぶのは、鳴らない曲を変換・ネイティブ再生するときのデコーダーです。"
          : "");
      }
    } catch (_) { /* noop */ }
  }

  function injectDecoderPicker() {
    /* 設定「オプション」（secOptions パネル）の先頭に「再生形式」欄を足す（上流は無改修）。 */
    try {
      if (!document || typeof document.querySelector !== "function" || typeof document.createElement !== "function") return;
      if (typeof document.getElementById === "function" && document.getElementById("trkDecoderPicker")) return;
      const summary = document.querySelector('#settingsScreen details.panel summary[data-i18n="secOptions"]');
      const panel = summary && summary.parentElement;
      if (!panel || typeof panel.insertBefore !== "function") return;
      const labels = { exoplayer: "ExoPlayer", ffmpeg: "FFmpeg", ffmpeg_ext: "Media3 FFmpeg 拡張" };
      const box = document.createElement("div");
      box.id = "trkDecoderBox";
      const h = document.createElement("h3");
      h.textContent = "再生形式";
      const seg = document.createElement("div");
      seg.className = "seg";
      seg.id = "trkDecoderPicker";
      seg.setAttribute("role", "group");
      seg.setAttribute("aria-label", "再生形式");
      for (const m of TRK_DECODER_MODES) {
        const b = document.createElement("button");
        b.type = "button";
        b.dataset.decoder = m;
        b.textContent = labels[m];
        b.addEventListener("click", () => {
          try { setPlayerDecoder(m); } catch (_) { /* noop */ }
          syncDecoderPicker();
        });
        seg.append(b);
      }
      const hint = document.createElement("div");
      hint.className = "hint";
      hint.id = "trkDecoderHint";
      box.append(h, seg, hint);
      panel.insertBefore(box, panel.children[1] || null);
      syncDecoderPicker();
    } catch (_) { /* noop */ }
  }

  /* 2026-11-28 決定1：「🎵 端末の曲（Music・Download）」。許可（READ_MEDIA_AUDIO 等）を1回だけ求め、
     MediaStore の仮想フォルダー（trk-media:audio）を上流の共有フォルダー一覧へ登録する
     （IndexedDB に残り、次回起動から無確認で読み込まれる）。
     旧「📥 Download を追加」は Android 11 以上で動かないため置き換えた（ACTION_OPEN_DOCUMENT_TREE は Download を選べない）。 */
  function setShareStatus(key, vars) {
    try { if (typeof core !== "undefined" && core) core.setStatus("libShareStatus", key, vars || {}); } catch (_) { /* noop */ }
  }
  function deviceMusicRegistered() {
    try {
      return typeof sharedFolders !== "undefined" && Array.isArray(sharedFolders) &&
        sharedFolders.some(f => f && f.handle && isDeviceMusicDir(f.handle));
    } catch (_) { return false; }
  }
  async function registerDeviceMusic() {
    if (typeof sharedFolders === "undefined" || !Array.isArray(sharedFolders)) return false;
    if (deviceMusicRegistered()) { try { await readSharedFolders(); } catch (_) { /* noop */ } return true; }
    if (sharedFolders.length >= FOLDER_KIND_MAX) { setShareStatus("libShareFolderMax", { max: FOLDER_KIND_MAX }); return false; }
    treeCache.delete(DEVICE_MUSIC_URI);
    const handle = { kind: "directory", name: DEVICE_MUSIC_NAME, __trkNativeDir: DEVICE_MUSIC_URI, __trkNativePath: DEVICE_MUSIC_NAME };
    sharedFolders.push({ id: `music:${DEVICE_MUSIC_NAME}:${Date.now().toString(36)}`, name: DEVICE_MUSIC_NAME, kind: "music", handle, addedAt: Date.now(), label: "" });
    sharedLabels = sharedFolders.map((f, i) => sharedFolderLabel(f, i));
    shareRemembered = true;
    await saveSharedFolders();
    await readSharedFolders();
    setShareStatus("libShareAdded", { name: DEVICE_MUSIC_NAME, folders: sharedFolders.length });
    try { localStorage.setItem("trk_device_music_added", "1"); } catch (_) { /* noop */ }
    return true;
  }
  async function addDeviceMusicFlow() {
    const lib = trkLibrary();
    if (!lib) return false;
    try {
      let st = await lib.checkMediaAccess();
      if (!st.granted && st.canAsk) st = await lib.requestMediaAccess();
      if (!st.granted) {
        if (st.canAsk === false) {
          notify("🔓 端末の曲を読むには、アプリの設定で「音楽とオーディオ」を許可してください。");
          try { await lib.openAppSettings(); } catch (_) { /* noop */ }
        } else setShareStatus("libShareDenied");
        return false;
      }
      hideOnboard();
      return await registerDeviceMusic();
    } catch (e) {
      console.error(e);
      setShareStatus("libShareDenied");
      return false;
    }
  }

  function injectDeviceMusicButton() {
    try {
      if (!document || typeof document.getElementById !== "function" || typeof document.createElement !== "function") return;
      if (document.getElementById("trkDeviceMusicBtn")) return;
      const anchor = document.getElementById("libShareVideoBtn") || document.getElementById("libShareSettingsBtn");
      if (!anchor || typeof anchor.insertAdjacentElement !== "function") return;
      const b = document.createElement("button");
      b.id = "trkDeviceMusicBtn";
      b.type = "button";
      b.textContent = "🎵 端末の曲（Music・Download）";
      b.title = "端末の Music・Download の曲をまとめて読み込みます（許可は1回だけ）";
      b.addEventListener("click", () => { addDeviceMusicFlow(); });
      anchor.insertAdjacentElement("afterend", b);
    } catch (_) { /* noop */ }
  }

  /* 初回だけ出す小さな案内（「🎵 端末の曲を読み込む」／「あとで」）。押したらもう出さない */
  const ONBOARD_KEY = "trk_device_music_onboard";
  function hideOnboard() {
    try { const el = document.getElementById("trkOnboard"); if (el && el.remove) el.remove(); } catch (_) { /* noop */ }
  }
  async function maybeOnboardDeviceMusic() {
    const lib = trkLibrary();
    if (!lib || !document || !document.body || typeof document.createElement !== "function") return;
    let st;
    try { st = await lib.checkMediaAccess(); } catch (_) { return; }
    let added = false;
    try { added = localStorage.getItem("trk_device_music_added") === "1"; } catch (_) { /* noop */ }
    if (st.granted) {
      /* 設定アプリ側で先に許可された場合：一度だけ自動で登録する（利用者が外したら再登録しない） */
      if (!added && !deviceMusicRegistered()) { try { await registerDeviceMusic(); } catch (_) { /* noop */ } }
      return;
    }
    let seen = false;
    try { seen = localStorage.getItem(ONBOARD_KEY) === "1"; } catch (_) { /* noop */ }
    if (seen || st.asked) return;
    const box = document.createElement("div");
    box.id = "trkOnboard";
    box.setAttribute("role", "dialog");
    box.style.cssText = "position:fixed;left:12px;right:12px;bottom:calc(84px + env(safe-area-inset-bottom));z-index:9999;" +
      "background:rgba(20,20,28,.96);color:#fff;border-radius:14px;padding:14px 16px;box-shadow:0 6px 24px rgba(0,0,0,.4);font-size:15px;line-height:1.5";
    const msg = document.createElement("div");
    msg.textContent = "🎵 端末の曲（Music・Download）を読み込みますか？ 許可は1回だけで、曲は端末の外へ送りません。";
    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:10px;justify-content:flex-end;margin-top:10px";
    const later = document.createElement("button");
    later.type = "button"; later.textContent = "あとで";
    later.style.cssText = "min-height:44px;padding:0 16px";
    const go = document.createElement("button");
    go.type = "button"; go.textContent = "🎵 読み込む";
    go.style.cssText = "min-height:44px;padding:0 18px;font-weight:bold";
    const done = () => { try { localStorage.setItem(ONBOARD_KEY, "1"); } catch (_) { /* noop */ } hideOnboard(); };
    later.addEventListener("click", done);
    go.addEventListener("click", () => { done(); addDeviceMusicFlow(); });
    row.append(later, go);
    box.append(msg, row);
    document.body.append(box);
  }

  /* ================= 2026-11-28 決定：鳴らない曲の代わりの再生 =================
   * ふだんの再生は WebView の <audio>（trk のエフェクト・スペクトラム・ギャップレス・逆再生が効く）。
   * <audio> が形式の問題（MediaError 3/4）で失敗した曲だけ、設定で選んだ方法で鳴らす。
   *   "convert"（b・既定）… ExoPlayer＋FFmpeg で PCM（WAV）に変換して cache に置き、<audio> で再生。エフェクトも効く。
   *   "native" （a）      … プレイヤーモードでは ExoPlayer がそのまま鳴らす（その曲はエフェクトなし）。
   *                         ゲーム中は譜面の同期が要るので、a を選んでいても b で鳴らす。
   * どちらも失敗したら、上流へ error を渡す（理由の表示と自動スキップは上流のまま）。 */
  const TRK_UNPLAYABLE_KEY = "trk_unplayable_mode";
  let unplayableMode = "convert";
  try {
    if (typeof localStorage !== "undefined" && localStorage && localStorage.getItem(TRK_UNPLAYABLE_KEY) === "native") unplayableMode = "native";
  } catch (_) { /* noop */ }
  function setUnplayableMode(mode) {
    unplayableMode = mode === "native" ? "native" : "convert";
    try { if (typeof localStorage !== "undefined" && localStorage) localStorage.setItem(TRK_UNPLAYABLE_KEY, unplayableMode); } catch (_) { /* noop */ }
    syncUnplayablePicker();
    return unplayableMode;
  }

  function notify(text) {
    if (!text) return;
    try {
      if (window.Trk && window.Trk.play && typeof window.Trk.play.showToast === "function") { window.Trk.play.showToast(text); return; }
    } catch (_) { /* noop */ }
    try { console.info("[trk-apk]", text); } catch (_) { /* noop */ }
  }

  const fb = { src: "", tried: false, token: 0, converting: false, waitPlay: null, waitResolve: null };
  function noteNewSrc(src) {
    /* 同じ曲をもう一度読み込むときも「新しい読み込み」（2回目は変換済みの一時保存がすぐ使われる） */
    fb.src = src;
    fb.tried = false;
    fb.token++;
    clearWaitPlay();
    if (fb.converting) {
      fb.converting = false;
      hideConvert();
      try { const p = trkPlayerPlugin(); p && typeof p.cancelTranscode === "function" && Promise.resolve(p.cancelTranscode({})).catch(() => {}); } catch (_) { /* noop */ }
    }
  }

  /* 変換待ちの play() を解く（成功＝resolve／失敗＝上流の error に任せるので resolve）。
     どちらも「曲のせいで失敗した」扱いにはしない（Patch C の NotAllowedError/AbortError と同じ扱い）。 */
  function setWaitPlay() {
    clearWaitPlay();
    fb.waitPlay = () => new Promise(resolve => { fb.waitResolve = resolve; });
  }
  function clearWaitPlay() {
    fb.waitPlay = null;
    const r = fb.waitResolve;
    fb.waitResolve = null;
    if (r) { try { r(); } catch (_) { /* noop */ } }
  }

  function onWebMediaError(v, e) {
    if (fac.active) return;                 /* native 経路が自分で出した error は素通し */
    const src = fb.src;
    const uri = srcToNativeUri(src);
    if (!uri || fb.tried) return;           /* 端末の曲以外／もう一度試した後は上流へ */
    let code = 0;
    try { const err = v.error; code = err && err.code ? err.code : 0; } catch (_) { code = 0; }
    if (code === 1 || code === 2) return;   /* 中断・読み込みの失敗は形式の問題ではない */
    fb.tried = true;
    try { e.stopImmediatePropagation(); } catch (_) { /* noop */ }
    const token = fb.token;
    const playerMode = typeof globalThis !== "undefined" && globalThis._trkMediaPlayerMode === true;
    /* 2026-12-17：WebView の「形式に対応していない」（code 4）は、ファイルを読めなかったとき
       （共有の許可切れ・移動・削除で /trk-file が 403/404）にも出る。変換やネイティブへ回す前に
       1 バイトだけ読んで確かめ、読めなければ理由を出して上流へ返す（変換しても読めないので）。
       確かめている間の play() は「曲の失敗」にしない（上流 Patch C の自動スキップ対策）。 */
    fb.converting = true;
    setWaitPlay();
    probeReadable(src).then(status => {
      if (token !== fb.token || fb.src !== src) return;   /* 確かめている間に別の曲へ移った */
      if (status === 403 || status === 404) {
        fb.converting = false;
        clearWaitPlay();
        console.warn("[trk-media] trk-file not readable (" + status + "); not converting uri=", uri);
        notify(unreadableMessage(status === 403 ? "no_permission" : "not_found"));
        fire(v, "error");                                 /* 上流が理由を出し、プレイヤーは自動で次へ */
        return;
      }
      if (unplayableMode === "native" && playerMode && trkPlayerPlugin()) {
        fb.converting = false;
        const waited = !!fb.waitPlay;
        clearWaitPlay();
        startNativeFallback(v, src, uri);
        if (waited) { try { v.play(); } catch (_) { /* noop */ } }
      } else {
        startConvert(v, src, uri, token, playerMode);
      }
    });
  }

  /* /trk-file を 1 バイトだけ読む。返り値は HTTP の状態（読めない環境・通信の失敗は 0＝「確かめられない」→ 従来どおり進める） */
  function probeReadable(src) {
    if (typeof fetch !== "function") return Promise.resolve(0);
    let done = false;
    return new Promise(resolve => {
      const finish = st => { if (!done) { done = true; resolve(st); } };
      setTimeout(() => finish(0), 3000);
      try {
        fetch(src, { headers: { Range: "bytes=0-0" }, cache: "no-store" })
          .then(res => {
            try { if (res.body && typeof res.body.cancel === "function") res.body.cancel().catch(() => {}); } catch (_) { /* noop */ }
            finish(res ? res.status : 0);
          })
          .catch(() => finish(0));
      } catch (_) { finish(0); }
    });
  }
  function unreadableMessage(code) {
    return code === "no_permission"
      ? "🔒 この曲を読めません（共有の許可が切れたようです）。「📤 ミュージックフォルダを共有」で、そのフォルダを選び直してください"
      : "🔒 この曲のファイルが見つかりません（移動・削除された可能性があります）。↻ 再スキャンしてください";
  }

  function startNativeFallback(v, src, uri) {
    notify("🎧 この曲はネイティブで再生します（この曲だけエフェクトなし）");
    fac.src = src;
    beginNativeLoad(v, uri);
    clearFalseWarning(fb.token);
  }

  /* 上流は読み込み後に元のファイルの先頭を見て「音が出ない見込み（AC3 など）」を出す。
     変換・ネイティブで鳴らしている曲ではそれが誤りなので、出たら取り消す（数秒だけ見張る）。 */
  function clearFalseWarning(token) {
    let n = 0;
    const tick = () => {
      if (token !== fb.token || n++ > 20) return;
      try {
        if (typeof core !== "undefined" && core && core.mediaLoadWarning && core.mediaLoadWarning.key === "loadAudioUnsupported") {
          core.mediaLoadWarning = null;
          core.setStatus("loadStatus", "loaded");
          return;
        }
      } catch (_) { return; }
      setTimeout(tick, 250);
    };
    setTimeout(tick, 250);
  }

  let transcodeListenerOn = false;
  function startConvert(v, src, uri, token, playerMode) {
    const p = trkPlayerPlugin();
    if (!p || typeof p.transcode !== "function") {
      console.error("[trk-media] transcode not available, firing error");
      fire(v, "error");
      return;
    }
    if (!transcodeListenerOn && typeof p.addListener === "function") {
      transcodeListenerOn = true;
      try {
        Promise.resolve(p.addListener("transcode", ev => {
          console.info("[trk-media] transcode progress", ev && ev.percent, "uri=", ev && ev.uri);
          if (fb.converting && ev) showConvert(ev.percent);
        }))
          .catch(e => { console.error("[trk-media] addListener failed", e); transcodeListenerOn = false; });
      } catch (_) { transcodeListenerOn = false; }
    }
    fb.converting = true;
    setWaitPlay();          /* 変換中の play() は完了まで“曲の失敗”にしない（上流 Patch C の自動スキップ対策） */
    showConvert(0);
    console.info("[trk-media] calling transcode uri=", uri, "mime=", srcMimeOf(src));
    Promise.resolve(p.transcode({ uri, mime: srcMimeOf(src) })).then(res => {
      console.info("[trk-media] transcode done", res && res.uri, "cached=", res && res.cached);
      if (token !== fb.token || fb.src !== src) return;   /* 変換中に別の曲へ移った */
      fb.converting = false;
      hideConvert();
      const wav = playbackUrl(String((res && res.uri) || ""), "audio/wav");
      const o = v.__trkOrig || {};
      try { if (o.src && o.src.set) o.src.set.call(v, wav); } catch (_) { /* noop */ }
      try { if (o.load) o.load.call(v); } catch (_) { /* noop */ }
      if (!(res && res.cached)) notify("🔄 この形式は変換して再生しています（エフェクトも使えます）");
      clearFalseWarning(token);
      clearWaitPlay();
    }).catch(err => {
      console.error("[trk-media] transcode failed", err && err.code, err && err.message);
      if (token !== fb.token || fb.src !== src) return;
      fb.converting = false;
      hideConvert();
      const waited = !!fb.waitPlay;       /* 変換中の play() を待っているか（ネイティブへ切り替えるなら鳴らし直す） */
      clearWaitPlay();
      const code = err && (err.code || err.message);
      if (code === "superseded") return;
      if (code === "no_permission" || code === "not_found") notify(unreadableMessage(code));
      else if (code === "stalled" || code === "timeout") notify("⚠️ 変換が進まなかったため、この曲を飛ばします");
      if (playerMode && (code === "too_long" || code === "too_large") && trkPlayerPlugin()) {
        notify("⏱ 長い曲なので、ネイティブで再生します（この曲だけエフェクトなし）");
        startNativeFallback(v, src, uri);
        if (waited) { try { v.play(); } catch (_) { /* noop */ } }
        return;
      }
      fire(v, "error");                                   /* 上流が理由を出し、プレイヤーは自動で次へ */
    });
  }

  function showConvert(percent) {
    try {
      if (!document || !document.body || typeof document.createElement !== "function") return;
      let el = document.getElementById("trkConvertPill");
      if (!el) {
        el = document.createElement("div");
        el.id = "trkConvertPill";
        el.setAttribute("role", "status");
        el.style.cssText = "position:fixed;left:50%;transform:translateX(-50%);top:calc(12px + env(safe-area-inset-top));z-index:9999;" +
          "background:rgba(20,20,28,.92);color:#fff;border-radius:999px;padding:6px 14px;font-size:14px;pointer-events:none";
        document.body.append(el);
      }
      const n = Math.max(0, Math.min(99, Number(percent) || 0));
      el.textContent = `🔄 再生できる形に変換中… ${n}%`;
    } catch (_) { /* noop */ }
  }
  function hideConvert() {
    try { const el = document.getElementById("trkConvertPill"); if (el && el.remove) el.remove(); } catch (_) { /* noop */ }
  }

  /* 設定「オプション」の再生形式の下に「鳴らない形式の曲」欄を足す */
  const TRK_UNPLAYABLE_HINTS = {
    convert: "再生できる形（WAV）に変換してから鳴らします。エフェクト・スペクトラムも使えます。初回だけ数秒〜数十秒かかり、変換した曲は端末に一時保存します（最大1GB・古い順に消えます）。",
    native: "プレイヤーでは端末のネイティブ再生でそのまま鳴らします（すぐ始まりますが、その曲はエフェクトなし）。ゲーム中は変換して鳴らします。"
  };
  function syncUnplayablePicker() {
    try {
      if (!document || typeof document.getElementById !== "function") return;
      const seg = document.getElementById("trkUnplayablePicker");
      if (seg && typeof seg.querySelectorAll === "function") {
        for (const b of seg.querySelectorAll("button[data-unplayable]")) {
          const on = b.dataset.unplayable === unplayableMode;
          b.classList.toggle("selected", on);
          b.setAttribute("aria-pressed", String(on));
        }
      }
      const hint = document.getElementById("trkUnplayableHint");
      if (hint) hint.textContent = TRK_UNPLAYABLE_HINTS[unplayableMode] || "";
    } catch (_) { /* noop */ }
  }
  function injectUnplayablePicker() {
    try {
      if (!document || typeof document.getElementById !== "function" || typeof document.createElement !== "function") return;
      if (document.getElementById("trkUnplayablePicker")) return;
      const box = document.getElementById("trkDecoderBox");
      if (!box || typeof box.insertAdjacentElement !== "function") return;
      const wrap = document.createElement("div");
      wrap.id = "trkUnplayableBox";
      const h = document.createElement("h3");
      h.textContent = "鳴らない形式の曲（ALAC・AC3 など）";
      const seg = document.createElement("div");
      seg.className = "seg";
      seg.id = "trkUnplayablePicker";
      seg.setAttribute("role", "group");
      seg.setAttribute("aria-label", h.textContent);
      const labels = { convert: "変換して再生（エフェクト可）", native: "ネイティブで再生" };
      for (const m of ["convert", "native"]) {
        const b = document.createElement("button");
        b.type = "button";
        b.dataset.unplayable = m;
        b.textContent = labels[m];
        b.addEventListener("click", () => setUnplayableMode(m));
        seg.append(b);
      }
      const hint = document.createElement("div");
      hint.className = "hint";
      hint.id = "trkUnplayableHint";
      const clear = document.createElement("button");
      clear.type = "button";
      clear.id = "trkClearConvertBtn";
      clear.textContent = "🧹 変換した曲の一時保存を消す";
      clear.addEventListener("click", async () => {
        const p = trkPlayerPlugin();
        if (!p || typeof p.clearTranscodeCache !== "function") return;
        try {
          const r = await p.clearTranscodeCache({});
          notify(`🧹 ${Math.round(((r && r.freed) || 0) / 1048576)}MB 空けました`);
        } catch (_) { /* noop */ }
      });
      wrap.append(h, seg, hint, clear);
      box.insertAdjacentElement("afterend", wrap);
      syncUnplayablePicker();
    } catch (_) { /* noop */ }
  }

  /* ================= 2026-11-28：戻るボタン（MainActivity から呼ばれる） =================
   * 開いているものを1つだけ閉じて true。閉じるものが無ければ false（ネイティブがアプリを後ろへ回し、再生は続く）。 */
  function sendKey(key) {
    try {
      const target = (document && document.activeElement) || document;
      const init = { key, code: key, bubbles: true, cancelable: true };
      target.dispatchEvent(new KeyboardEvent("keydown", init));
      target.dispatchEvent(new KeyboardEvent("keyup", init));
    } catch (_) { /* noop */ }
  }
  function overlayOpen() {
    try { return !!(window.Trk && window.Trk.overlay && window.Trk.overlay.any()); } catch (_) { return false; }
  }
  function trkNativeBack() {
    const c = typeof core !== "undefined" ? core : null;
    try {
      const pop = document.querySelector && document.querySelector(":popover-open");
      if (pop && typeof pop.hidePopover === "function") { pop.hidePopover(); return true; }
    } catch (_) { /* noop */ }
    try {
      const dlgs = document.querySelectorAll ? document.querySelectorAll("dialog[open]") : [];
      if (dlgs && dlgs.length) { dlgs[dlgs.length - 1].close(); return true; }
    } catch (_) { /* noop */ }
    if (document.getElementById && document.getElementById("trkOnboard")) { hideOnboard(); return true; }
    /* ゲーム中は一時停止（上流のリモコン「戻る」と同じ）。一時停止中に押したら後ろへ回す（勝手に再開しない） */
    if (c && c.phase === "playing") { sendKey("GoBack"); return true; }
    if (c && c.phase === "paused") return false;
    if (overlayOpen()) {
      const mp = window.TrkMediaPlayer;
      if (mp && typeof mp.isOpen === "function" && mp.isOpen()) {
        const playing = !!(c && c.video && !c.video.paused);
        if (playing) return false;                       /* 再生中のプレイヤーは閉じずに後ろへ（音楽アプリと同じ） */
        if (typeof mp.close === "function") { mp.close(); return true; }
      }
      sendKey("Escape");                                 /* 書斎・シンス・ターミナルなどは Esc で閉じる */
      return !overlayOpen() ? true : false;
    }
    if (c && c.screen === "settings" && typeof c.closeSettings === "function") { c.closeSettings(); return true; }
    return false;
  }
  window.TrkNativeBack = trkNativeBack;

  /* ================= 2026-11-28 決定2：「アプリで開く」／共有で受けた曲＝保存しない一時の曲 ================= */
  async function handleOpenWith(items) {
    const list = Array.isArray(items) ? items : [];
    const files = [];
    for (const it of list) {
      if (!it || !it.uri) continue;
      const base = String(it.name || "song");
      const name = "🕘 " + base;     /* 一時の曲の印（アプリを閉じると消える） */
      files.push({ name, size: Math.max(0, Number(it.size) || 0), type: normalizeMime(base, it.mime || ""),
        lastModified: Date.now(), __trkNativeFile: String(it.uri) });
    }
    if (!files.length) return 0;
    const lib = window.Trk && window.Trk.library;
    if (!lib || typeof lib.addSongFiles !== "function") return 0;
    try { await lib.addSongFiles(files); } catch (e) { console.error(e); return 0; }
    notify(files.length > 1
      ? `🕘 ${files.length}曲を一時の曲として追加しました（アプリを閉じると一覧から消えます）`
      : "🕘 一時の曲として再生します（アプリを閉じると一覧から消えます）");
    /* プレイヤーで1曲目をすぐ鳴らす（キューの残りは触らない） */
    try {
      const mp = window.TrkMediaPlayer;
      const first = typeof addedSongs !== "undefined" && Array.isArray(addedSongs)
        ? addedSongs.find(x => x && x.file === files[0]) : null;
      if (mp && first) {
        if (typeof mp.isOpen === "function" && !mp.isOpen() && typeof mp.open === "function") mp.open();
        if (typeof mp.play === "function") await mp.play(first, true);
      }
    } catch (_) { /* noop */ }
    return files.length;
  }
  let openWithOn = false;
  function installOpenWith() {
    if (openWithOn) return;
    const lib = trkLibrary();
    if (!lib || typeof lib.addListener !== "function") return;
    openWithOn = true;
    try {
      Promise.resolve(lib.addListener("openWith", ev => { handleOpenWith(ev && ev.items); })).catch(() => { openWithOn = false; });
    } catch (_) { openWithOn = false; }
  }

  /* WebView の描画プロセスが落ちて作り直した直後のひとこと（TrkFileWebViewClient.onRenderProcessGone） */
  function noticeRendererGone() {
    const lib = trkLibrary();
    if (!lib || typeof lib.consumeRendererGone !== "function") return;
    Promise.resolve(lib.consumeRendererGone()).then(r => {
      if (r && r.gone) setTimeout(() => notify("⚠ 画面が止まったため作り直しました。曲は止まっています（続きから再生できます）"), 1500);
    }).catch(() => {});
  }

  function installApkOptionUi() {
    try { wrapIngestFolder(); } catch (_) { /* noop */ }
    try { markMvSongs(); } catch (_) { /* noop */ }
    try { injectDecoderPicker(); } catch (_) { /* noop */ }
    try { injectDeviceMusicButton(); } catch (_) { /* noop */ }
    try { injectUnplayablePicker(); } catch (_) { /* noop */ }
    try { Promise.resolve(maybeOnboardDeviceMusic()).catch(() => {}); } catch (_) { /* noop */ }
    try { installOpenWith(); } catch (_) { /* noop */ }
    try { noticeRendererGone(); } catch (_) { /* noop */ }
    try { syncDecoderPicker(); } catch (_) { /* noop */ }
    /* localStorage と Java SharedPreferences の二重保存を揃える */
    try { setPlayerDecoder(playerDecoder); } catch (_) { /* noop */ }
  }
  if (typeof document !== "undefined" && document) {
    if (document.readyState === "loading" && typeof document.addEventListener === "function") {
      document.addEventListener("DOMContentLoaded", installApkOptionUi, { once: true });
    } else {
      installApkOptionUi();
    }
  }

  /* ================= 外部へ出す API ================= */

  window.TrkNative = {
    available,
    playbackUrl,
    invalidateScan(uri) {
      if (uri) treeCache.delete(uri);
    },
    async status() {
      const native = trkNative();
      if (!native) return { available: false };
      const out = { available: true };
      try {
        out.allFiles = await native.checkAllFilesAccess();
      } catch (_) {
        out.allFiles = { supported: false, granted: false };
      }
      try {
        out.notifications = await native.checkNotificationPermission();
      } catch (_) {
        out.notifications = { supported: false, granted: false };
      }
      try {
        out.folders = (await native.getFolders()).folders || [];
      } catch (_) {
        out.folders = [];
      }
      return out;
    },
    checkAllFilesAccess() {
      const n = trkNative();
      return n ? n.checkAllFilesAccess() : Promise.resolve({ supported: false, granted: false });
    },
    requestAllFilesAccess() {
      const n = trkNative();
      return n ? n.requestAllFilesAccess() : Promise.reject(new Error("TrkFiles unavailable"));
    },
    checkNotificationPermission() {
      const n = trkNative();
      return n ? n.checkNotificationPermission() : Promise.resolve({ supported: false, granted: false });
    },
    requestNotificationPermission() {
      const n = trkNative();
      return n ? n.requestNotificationPermission() : Promise.reject(new Error("TrkFiles unavailable"));
    },
    pickFolder() {
      const n = trkNative();
      return n ? n.pickFolder() : Promise.reject(new Error("TrkFiles unavailable"));
    },
    getFolders() {
      const n = trkNative();
      return n ? n.getFolders() : Promise.resolve({ folders: [] });
    },
    removeFolder(uri) {
      const n = trkNative();
      if (!n) return Promise.resolve({ ok: false });
      treeCache.delete(uri);
      return n.removeFolder({ uri });
    },
    /* 低レベル：譜面・歌詞・字幕などの中身を読む（遅延 File の arrayBuffer/text 経由でも呼ばれる） */
    readFile(uri, offset, length) {
      const n = trkNative();
      if (!n) return Promise.reject(new Error("TrkFiles unavailable"));
      return n.readFile({ uri, offset: offset || 0, length: length || undefined });
    },
    /* ---- M2.5 診断（実機でログオフなしに原因を切り出す） ---- */
    ping() {
      const n = trkNative();
      return n && typeof n.ping === "function"
        ? n.ping()
        : Promise.resolve({ ok: false, server: false, resolver: false });
    },
    installFileServer() {
      const n = trkNative();
      return n && typeof n.installFileServer === "function"
        ? n.installFileServer()
        : Promise.resolve({ ok: false });
    },
    /* 実機自己診断：SWコントローラの有無 → 共有フォルダ → 最初の音源1曲を
       /trk-file から実際に fetch してバイト数と Content-Type を返す。
       ブラウザのコンソール（chrome://inspect）で `await TrkNative.selfTest()` と打てば
       「配信が届いているか」をその場で判定できる。 */
    isLazyFile,
    lockKeepShared: lockKeepSharedSetting,   /* M2.6b: テストから core.settings.libKeepShared を固定できる */
    /* M3-P1/P2: "web"（既定）/ "native"（ExoPlayer・プレイヤーモード中のみ切替） */
    get playerBackend() { return playerBackend; },
    setPlayerBackend,
    /* M3-P2.2: 再生形式（exoplayer / ffmpeg / ffmpeg_ext＝既定） */
    get playerDecoder() { return playerDecoder; },
    setPlayerDecoder,
    /* 2026-11-28 決定1：端末の曲（MediaStore・許可1回）＋動画フラグ補完 */
    addDeviceMusic: addDeviceMusicFlow,
    /* 2026-11-28：鳴らない曲の扱い "convert"（b・既定：PCM に変換して <audio>）／"native"（a：プレイヤーで ExoPlayer） */
    get unplayableMode() { return unplayableMode; },
    setUnplayableMode,
    handleOpenWith,
    markMvSongs,
    srcToNativeUri,               /* P2: /trk-file URL → content:// URI（テスト用に公開） */
    installVideoFacadeOn,         /* P2: core.video へのフェアシード設置（テスト用に公開） */
    async selfTest() {
      const out = {
        available,
        swDisabled: true,
        swController: !!(navigator.serviceWorker && navigator.serviceWorker.controller)
      };
      try {
        out.ping = await window.TrkNative.ping();
      } catch (e) {
        out.pingErr = String(e);
      }
      try {
        const st = await window.TrkNative.status();
        out.allFiles = st.allFiles;
        out.folders = (st.folders || []).length;
        const first = (st.folders || [])[0];
        if (first && first.uri) {
          const tree = await getTree(first.uri);
          const audio = (tree.files || []).find((f) =>
            /\.(mp3|flac|m4a|ogg|oga|opus|wav|webm|weba|mp4|m4v|mkv)$/i.test(String(f.name || ""))
          );
          if (audio) {
            out.file = { name: audio.name, mime: audio.mime || "", size: audio.size };
            const url = playbackUrl(audio.uri, audio.mime || "");
            const res = await fetch(url, { cache: "no-store" });
            out.status = res.status;
            out.ctype = res.headers.get("content-type");
            const reader = res.body && typeof res.body.getReader === "function" ? res.body.getReader() : null;
            if (reader) {
              const { value } = await reader.read();
              out.headBytes = value ? value.length : 0;
              try { await reader.cancel(); } catch (_) { /* noop */ }
            }
          } else {
            out.file = null;
          }
        }
      } catch (e) {
        out.testErr = String(e);
      }
      return out;
    }
  };
})();

// Error tracking for bugcheck command
(() => {
  if (!window.__trkRecentErrors) {
    window.__trkRecentErrors = [];
    const originalError = console.error;
    console.error = function(...args) {
      const msg = args.map(a => typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ');
      window.__trkRecentErrors.push(`[${new Date().toISOString()}] ${msg}`);
      if (window.__trkRecentErrors.length > 20) {
        window.__trkRecentErrors.shift();
      }
      originalError.apply(console, args);
    };
  }
})();
