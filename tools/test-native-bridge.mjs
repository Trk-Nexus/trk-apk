#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * apk/js/native-bridge.js のロジック検証（Node 上で最小ブラウザスタブして読み込み）。
 *
 * 検証するもの（M2.5 の修正と回帰）：
 *   1. normalizeMime：空/汎用 MIME を拡張子から補完すること（withMimeHint 化けの防止）
 *   2. playbackUrl：同オリジンの /trk-file URL を組み立てること
 *   3. 遅延 slice：__trkSliceStart を持ち、ネスト・負数・空レンジの Blob 仕様に従うこと
 *   4. arrayBuffer：スライスのオフセットから実際に読むこと（ブリッジ経由）
 *   5. createObjectURL / revokeObjectURL パッチ
 *   6. ping（ネイティブ配信クライアントの状態確認）
 *
 * 実行：node tools/test-native-bridge.mjs （CI の build前に走る）
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/* ---------- 最小ブラウザスタブ ---------- */
globalThis.window = globalThis;
globalThis.document = { documentElement: { dataset: {} } };
globalThis.sessionStorage = { getItem: () => null, setItem: () => {} };
/* M3-P2.2: 再生形式（localStorage 保存の検証用） */
const __ls = new Map();
globalThis.localStorage = {
  getItem: (k) => (__ls.has(k) ? __ls.get(k) : null),
  setItem: (k, v) => { __ls.set(k, String(v)); },
  removeItem: (k) => { __ls.delete(k); }
};
globalThis.location = {
  origin: "https://localhost",
  hostname: "localhost",
  reload() {}
};
Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true }); /* serviceWorker なし → evict はスキップ */
globalThis.__RealURL = URL; /* M2.6: fetch スタブが本物の URL 構築子を使う（ブリッジのラップ対象にしない） */
/* Node の URL クラスは undici の fetch が使うので壊さず、static だけ足す
   （ブリッジが createObjectURL をラップする対象になる） */
globalThis.URL.createObjectURL = () => "blob:stub";
globalThis.URL.revokeObjectURL = () => {};
globalThis.atob = (s) => Buffer.from(s, "base64").toString("binary");
globalThis.btoa = (s) => Buffer.from(s, "binary").toString("base64");
globalThis.TextDecoder = class {
  decode(buf) { return Buffer.from(buf).toString("utf8"); }
};

/* ブリッジ readFile スタブ：content://fake に 16 バイトのデータ */
const DATA = Buffer.from("0123456789abcdef", "utf8");
globalThis.Capacitor = {
  Plugins: {
    TrkFiles: {
      async readFile({ offset = 0, length = 1024 }) {
        const slice = DATA.subarray(offset, offset + length);
        return {
          data: slice.toString("base64"),
          bytes: slice.length,
          eof: offset + slice.length >= DATA.length
        };
      },
      async ping() { return { ok: true, server: true, resolver: true }; },
      async installFileServer() { return { ok: true, server: true }; },
      async requestNotificationPermission() { return { granted: true }; }
    },
    TrkPlayer: {
      calls: [],
      stateCb: null,
      async load({ uri, mime }) { this.calls.push(["load", uri, mime || ""]); },
      async play() { this.calls.push(["play"]); },
      async pause() { this.calls.push(["pause"]); },
      async seek({ seconds }) { this.calls.push(["seek", seconds]); },
      async stop() { this.calls.push(["stop"]); },
      async setVolume({ volume }) { this.calls.push(["volume", volume]); },
      async setPlaybackRate({ rate }) { this.calls.push(["rate", rate]); },
      async setDecoderMode({ mode }) { this.calls.push(["setDecoderMode", mode]); return { ok: true, decoderMode: mode }; },
      async addListener(name, cb) { this.calls.push(["addListener", name]); if (name === "transcode") this.transcodeCb = cb; else this.stateCb = cb; return { remove() {} }; },
      /* 2026-11-28：鳴らない曲の PCM 変換（b） */
      transcodeMode: "ok",
      async transcode({ uri, mime }) {
        this.calls.push(["transcode", uri, mime || ""]);
        if (this.transcodeCb) this.transcodeCb({ uri, percent: 50 });
        if (this.transcodeMode === "too_long") { const e = new Error("duration"); e.code = "too_long"; throw e; }
        if (this.transcodeMode === "fail") { const e = new Error("decode"); e.code = "decode"; throw e; }
        return { uri: "file:///data/cache/trk-pcm/abc.wav", durationMs: 1000, cached: false };
      },
      async cancelTranscode() { this.calls.push(["cancelTranscode"]); return { ok: true }; },
      async clearTranscodeCache() { return { freed: 0 }; }
    },
    /* 2026-11-28 決定1・2：MediaStore と「アプリで開く」 */
    TrkLibrary: {
      granted: true,
      async checkMediaAccess() { return { granted: this.granted, asked: true, canAsk: !this.granted }; },
      async requestMediaAccess() { return { granted: this.granted, asked: true, canAsk: false }; },
      async openAppSettings() {},
      async consumeRendererGone() { return { gone: false }; },
      async addListener() { return { remove() {} }; },
      async scanMediaStore({ name }) {
        return { name, skipped: 0, files: [
          { rel: name + "/Music/Album/a.flac", name: "a.flac", size: 16, mime: "audio/flac", uri: "content://media/external/audio/media/1" },
          { rel: name + "/Download/b.m4a", name: "b.m4a", size: 16, mime: "audio/mp4", uri: "content://media/external/audio/media/2" }
        ] };
      }
    }
  }
};

/* M2.6: /trk-file 配信（TrkFileServer）の fetch スタブ。Range（単一）に 206 で応える。
   fetchMode="fail" で落ちている配信、"norange" で Range を無視する配信を再現する。
   /trk-file 以外（data: のアートワーク等）は本物の fetch へ素通しする。 */
let fetchMode = "ok";
let fetchCalls = 0;
const BIG = 50 * 1024 * 1024;            /* 32MB（ブリッジ上限）を超える曲 */
const __realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const s = String(url);
  if (!s.includes("/trk-file?")) return __realFetch(url, init);
  fetchCalls++;
  if (fetchMode === "fail") throw new TypeError("Failed to fetch");
  /* 2026-12-17：共有の許可切れ（TrkFileServer が 403）・ファイルなし（404） */
  if (fetchMode === "forbidden") return { status: 403, async arrayBuffer() { return new ArrayBuffer(0); } };
  if (fetchMode === "missing") return { status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
  const u = new globalThis.__RealURL(s);
  const target = u.searchParams.get("u");
  const body = target === "content://x/big.flac" ? Buffer.alloc(BIG, 7) : DATA;
  const range = (init.headers || {}).Range;
  let status = 200, out = body;
  const m = range && fetchMode !== "norange" ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
  if (m) {
    const a = Number(m[1]), b = m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
    status = 206; out = body.subarray(a, b + 1);
  }
  return { status, async arrayBuffer() { return out.buffer.slice(out.byteOffset, out.byteOffset + out.length); } };
};

/* Node の undici（fetch の初回呼び出しで Response 等を mixin する）が
   ブリッジの Object.prototype ゲッターと衝突しないよう、先に fetch を温めておく。
   （ブラウザでは fetch はネイティブ実装なのでこの問題自体が起きない） */
try {
  await fetch("data:text/plain,preload");
} catch (_) { /* noop */ }

const src = readFileSync(join(root, "apk", "js", "native-bridge.js"), "utf8");
(0, eval)(src); /* IIFE をグローバルスコープで実行 */

let failed = 0;
const assert = (cond, msg) => {
  if (cond) {
    console.log("  ok   -", msg);
  } else {
    failed++;
    console.error("  FAIL -", msg);
  }
};

const T = globalThis.TrkNative;
assert(!!T && T.available === true, "TrkNative を公開し available=true");

/* 1) MIME 補完 */
const noExt = decodeURIComponent(T.playbackUrl("content://media/external/audio/media/1", ""));
assert(noExt.includes("m=application/octet-stream"), "拡張子なし → application/octet-stream");
const generic = decodeURIComponent(T.playbackUrl("content://x/foo/bar.flac", "application/octet-stream"));
assert(generic.includes("m=audio/flac"), "汎用 MIME → 拡張子から audio/flac");
const explicit = decodeURIComponent(T.playbackUrl("content://x/foo/bar.m4a", "audio/mp4"));
assert(explicit.includes("m=audio/mp4"), "明示 MIME はそのまま");

/* 2) playbackUrl は同オリジンの /trk-file */
const url = T.playbackUrl("content://x/foo/bar.flac", "");
assert(url.startsWith("https://localhost/trk-file?u="), "同オリジン /trk-file URL: " + url.slice(0, 48));

/* 3) 遅延 slice */
const f = { name: "bar.flac", size: 16, type: "audio/flac", __trkNativeFile: "content://x/foo/bar.flac" };
const s1 = f.slice(4, 10);
assert(s1 && s1.size === 6, "slice(4,10).size === 6");
assert(s1.__trkSliceStart === 4, "slice の開始オフセットを保持");
const s2 = s1.slice(2);
assert(s2.__trkSliceStart === 6 && s2.size === 4, "ネスト slice はオフセットを加算");
const tail = f.slice(-4);
assert(tail.__trkSliceStart === 12 && tail.size === 4, "負の start（末尾から）を Blob 仕様どおり");
const emptyRange = f.slice(8, 8);
assert(emptyRange.size === 0, "空レンジ → size 0");
assert(typeof f.slice === "function", "studyIsBlob ゲート（slice 存在）を満たす");

/* 4) arrayBuffer がスライス位置から読む */
const slicedBytes = Buffer.from(await s1.arrayBuffer());
assert(slicedBytes.toString() === "456789", `slice.arrayBuffer() = ${JSON.stringify(slicedBytes.toString())}（期待 "456789"）`);
const fullBytes = Buffer.from(await f.arrayBuffer());
assert(fullBytes.toString() === "0123456789abcdef", "全文 arrayBuffer が 16 バイト");

/* 空ファイル */
const emptyFile = { name: "e.txt", size: 0, type: "text/plain", __trkNativeFile: "content://e" };
const emptyBuf = await emptyFile.arrayBuffer();
assert(emptyBuf.byteLength === 0, "空ファイル → 0 バイト");

/* text() もスライス位置から */
const text = await s1.text();
assert(text === "456789", `slice.text() = ${JSON.stringify(text)}`);

/* 5) createObjectURL / revoke パッチ */
const patched = URL.createObjectURL(f);
assert(patched.startsWith("https://localhost/trk-file?"), "createObjectURL → /trk-file");
assert(URL.revokeObjectURL(patched) === undefined, "revoke(/trk-file) は no-op");

/* 6) ping */
const pong = await T.ping();
assert(pong.ok === true && pong.server === true, "ping → server installed");

/* 7) Service Worker 無効化パッチが入っていること（ソース上の宣言確認） */
assert(/service worker disabled/.test(src), "register を reject するパッチが存在");
assert(/evictServiceWorker/.test(src), "起動時 evict（unregister+リロード）が存在");

/* 8) M2.6: fetch 経由の読み取り（Range・無視された Range・落ちた配信） */
fetchCalls = 0;
assert(Buffer.from(await s1.arrayBuffer()).toString() === "456789" && fetchCalls === 1, "slice は /trk-file を Range 付き fetch で読む");
fetchMode = "norange";
assert(Buffer.from(await s1.arrayBuffer()).toString() === "456789", "Range を無視した 200 応答でも同じ範囲を返す");
fetchMode = "fail";
assert(Buffer.from(await s1.arrayBuffer()).toString() === "456789", "配信が落ちていたら base64 ブリッジで読む");
fetchMode = "ok";
const big = { name: "big.flac", size: BIG, type: "audio/flac", __trkNativeFile: "content://x/big.flac" };
const bigBuf = await big.arrayBuffer();
assert(bigBuf.byteLength === BIG, "32MB を超える曲も読める（解析・逆再生が止まらない）");

/* 9) M2.6: new File([遅延]) が "[object Object]" にならない */
const wrapped = new File([f], "renamed.flac", { type: "audio/flac" });
assert(T.isLazyFile(wrapped) && wrapped.size === 16 && wrapped.name === "renamed.flac", "new File([遅延]) は遅延ファイルのまま（中身を壊さない）");
assert(URL.createObjectURL(wrapped).startsWith("https://localhost/trk-file?"), "包み直した遅延ファイルも /trk-file で再生");
const wrappedSlice = new File([s1], "x");
assert(wrappedSlice.__trkSliceStart === 4 && wrappedSlice.size === 6, "slice の開始位置も引き継ぐ");
const real = new File(["abc"], "a.txt");
assert(real instanceof File && real.size === 3 && !T.isLazyFile(real), "普通の File はそのまま作れる");
assert(!(f instanceof File), "遅延ファイルは instanceof File ではない（上流の判定を変えない）");
assert(new Blob(["x"]) instanceof Blob, "Blob は触らない");

/* 10) M2.6b: APK では「💾 端末に残す」を強制OFF（設定が true でも実体化しない・UI を隠す） */
globalThis.core = { settings: { libKeepShared: true } };
T.lockKeepShared();
assert(core.settings.libKeepShared === false, "core.settings.libKeepShared を false に固定（復元・保存・チェックボックスの全経路を塞ぐ）");
core.settings.libKeepShared = true;
assert(core.settings.libKeepShared === false, "代入しても getter が false を返す（隠した設定を書き換えられても無効）");
const entrySmall = { kind: "file", name: "s.flac", __trkNativeFileEntry: { uri: "content://x/s.flac", size: 16, mime: "audio/flac" } };
const mat = await entrySmall.getFile();
assert(T.isLazyFile(mat) && mat.size === 16 && mat.name === "s.flac", "設定がオンでも APK は実体化しない（遅延のまま返す＝走査も止まらない）");
assert(/libKeepSharedChk/.test(src) && /libKeepSharedHint/.test(src), "設定UIのチェックボックスとヒントを隠すコードがブリッジにある");
assert(/shadow_taiko_preferences_v2/.test(src) && /KEEP_SHARED_DISABLED/.test(src), "起動時に prefs を false へ書き換える強制OFFがブリッジにある");
delete globalThis.core;

/* 11) M3: navigator.mediaSession → TrkMedia プラグインのシム */
const mediaCalls = [];
Capacitor.Plugins.TrkMedia = {
  async setState(o) { mediaCalls.push(o.state || {}); }
};
const msShim = globalThis.navigator.mediaSession;
assert(!!msShim && globalThis.__trkMediaShim && globalThis.__trkMediaShim.installed === true,
  "mediaSession シムが navigator に設置");

let playHits = 0;
let pauseHits = 0;
let seekData = null;
msShim.setActionHandler("play", () => { playHits++; });
msShim.setActionHandler("pause", () => { pauseHits++; });
msShim.setActionHandler("seekto", (d) => { seekData = d; });
assert(globalThis.__trkMediaShim.actionList.includes("seekto"), "setActionHandler が登録を記録");

msShim.playbackState = "playing";
msShim.metadata = new globalThis.MediaMetadata({
  title: "T1", artist: "A1", album: "AL1",
  artwork: [{ src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", sizes: "512x512", type: "image/png" }]
});
msShim.setPositionState({ duration: 10, playbackRate: 1, position: 2.5 });
await new Promise((r) => setTimeout(r, 80)); /* アート読み込み（fetch）の待ち */

const statePushes = mediaCalls.filter((c) => c.playbackState || c.title);
assert(mediaCalls.some((c) => c.playbackState === "playing"), "playbackState=playing を TrkMedia へ送る");
const metaPush = mediaCalls.find((c) => c.title === "T1");
assert(!!metaPush && metaPush.artist === "A1" && metaPush.album === "AL1", "メタデータ（曲名・歌手）を送る");
assert(!!metaPush && typeof metaPush.artworkB64 === "string" && metaPush.artworkB64.length > 0,
  "アート（dataURL→base64）を変換して送る");
assert(mediaCalls.some((c) => c.position && c.position.duration === 10 && c.position.position === 2.5),
  "setPositionState を送る");
void statePushes;

globalThis.TrkMediaDispatch("play", {});
assert(playHits === 1, "ネイティブ→JS の play ディスパッチがハンドラを呼ぶ");
globalThis.TrkMediaDispatch("seekto", { seekTime: 3.5 });
assert(seekData && seekData.seekTime === 3.5, "seekto のデータがハンドラへ届く");
globalThis.TrkMediaDispatch("pause", {});
assert(pauseHits === 1, "pause ディスパッチ");
assert(globalThis.__trkMediaShim.playbackState === "playing", "playbackState の現在値を保持");

/* 12) 注入順序（staged index.html が在るとき）: native-bridge が fx-dock より前 */
try {
  const staged = readFileSync(join(root, "mobile-web", "index.html"), "utf8");
  const iBridge = staged.indexOf("js/native-bridge.js");
  const iFxDock = staged.indexOf("js/fx-dock.js");
  assert(iBridge !== -1 && iFxDock !== -1 && iBridge < iFxDock,
    "native-bridge が fx-dock.js より前に注入されている（load 時 mediaSession キャプチャ対策）");
} catch (_) {
  console.log("  skip - mobile-web/index.html 未生成（prepare 後に再実行してください）");
}

/* 13) M3-P1: プレイヤーバックエンドの選択と native 土台の存在 */
assert(T.playerBackend === "web", "playerBackend の既定は web（現状の <audio> 再生を維持）");
assert(T.setPlayerBackend("native") === "native" && T.playerBackend === "native", "native（ExoPlayer）へ切り替えられる");
assert(T.setPlayerBackend("bogus") === "web" && T.playerBackend === "web", "不正値は web にフォールバック");
T.setPlayerBackend("web");
const gradleSrc = readFileSync(join(root, "android", "app", "build.gradle"), "utf8");
assert(/media3-exoplayer/.test(gradleSrc), "build.gradle に media3-exoplayer が宣言されている");
const playerSrc = readFileSync(join(root, "android", "app", "src", "main", "java", "com", "trk", "agrg", "TrkPlayerPlugin.java"), "utf8");
assert(/CapacitorPlugin\(name = "TrkPlayer"\)/.test(playerSrc) && /ExoPlayer\.Builder/.test(playerSrc), "TrkPlayerPlugin が ExoPlayer をビルドする");
const mainSrc = readFileSync(join(root, "android", "app", "src", "main", "java", "com", "trk", "agrg", "MainActivity.java"), "utf8");
assert(/registerPlugin\(TrkPlayerPlugin\.class\)/.test(mainSrc), "MainActivity が TrkPlayerPlugin を登録");

/* 14) M3-P2: core.video のインプレース・フェアシード（native 経路とフォールバック） */
assert(T.srcToNativeUri("https://localhost/trk-file?u=" + encodeURIComponent("content://x/foo.flac")) === "content://x/foo.flac", "trk-file URL → content:// URI");
assert(T.srcToNativeUri("blob:https://localhost/xyz") === null, "blob: は native 対象外");
assert(T.srcToNativeUri("https://example.com/other?u=content://x") === null, "trk-file 以外は対象外");

const TP = Capacitor.Plugins.TrkPlayer;
TP.calls.length = 0; TP.stateCb = null;
const fakeVideo = new EventTarget();
const evLog = [];
for (const t of ["loadedmetadata", "canplay", "play", "playing", "pause", "timeupdate", "ended", "error", "seeked"]) {
  fakeVideo.addEventListener(t, () => evLog.push(t));
}
assert(T.installVideoFacadeOn(fakeVideo) === true, "フェアシードを設置");
assert(T.installVideoFacadeOn(fakeVideo) === false, "二重設置はしない");
const trkUrl = "https://localhost/trk-file?u=" + encodeURIComponent("content://x/foo.flac") + "&m=" + encodeURIComponent("audio/flac");

/* web バックエンド（既定）では native に触れない */
fakeVideo.src = trkUrl;
assert(TP.calls.length === 0 && fakeVideo.src === trkUrl, "web バックエンドでは素通し");

/* native ＋ プレイヤーモード中のみ切り替わる */
T.setPlayerBackend("native");
globalThis._trkMediaPlayerMode = true;
TP.calls.length = 0;
fakeVideo.src = trkUrl;
await new Promise(r => setTimeout(r, 0));
assert(TP.calls.some(c => c[0] === "load" && c[1] === "content://x/foo.flac"), "native load へ content:// を渡す");
assert(TP.calls.some(c => c[0] === "load" && c[2] === "audio/flac"), "m= パラメータを MIME ヒントとして渡す");
assert(TP.calls.some(c => c[0] === "addListener"), "state リスナを登録");
assert(fakeVideo.src === trkUrl, "src ゲッタは URL を返す");
assert(Number.isNaN(fakeVideo.duration), "読込前 duration は NaN");
assert(fakeVideo.paused === true && fakeVideo.readyState === 0, "読込前は paused / readyState0");

/* duration 付き state → loadedmetadata（media.js の読み込み待ちが解決する） */
TP.stateCb({ position: 0, duration: 125000, playing: false, playbackState: 2 });
assert(evLog.includes("loadedmetadata") && evLog.includes("canplay"), "loadedmetadata/canplay を擬似発火");
assert(fakeVideo.duration === 125 && fakeVideo.readyState === 4, "duration/readyState を native から");

await fakeVideo.play();
assert(TP.calls.some(c => c[0] === "play"), "play() を native へ");
TP.stateCb({ position: 1000, duration: 125000, playing: true, playbackState: 3 });
assert(evLog.includes("play") && evLog.includes("playing") && evLog.includes("timeupdate"), "play/playing/timeupdate 擬似発火");
assert(fakeVideo.paused === false, "再生中は paused=false");

fakeVideo.pause();
assert(TP.calls.some(c => c[0] === "pause"), "pause() を native へ");
assert(fakeVideo.paused === true && evLog.includes("pause"), "pause() は即座に paused=true");

fakeVideo.currentTime = 30;
assert(TP.calls.some(c => c[0] === "seek" && c[1] === 30), "currentTime セット → seek");
assert(fakeVideo.currentTime === 30 && evLog.includes("seeked"), "currentTime 即時反映＋seeked");

fakeVideo.volume = 0.5; fakeVideo.muted = true; fakeVideo.playbackRate = 1.5;
assert(TP.calls.some(c => c[0] === "volume" && c[1] === 0), "muted → volume 0");
assert(TP.calls.some(c => c[0] === "rate" && c[1] === 1.5), "playbackRate → native");
fakeVideo.muted = false;
assert(TP.calls.some(c => c[0] === "volume" && c[1] === 0.5), "unmute → volume 復帰");

TP.stateCb({ position: 125000, duration: 125000, playing: false, playbackState: 4 });
assert(evLog.includes("ended"), "ENDED → ended 擬似発火");
assert(fakeVideo.ended === true, "ended 状態を保持");

/* native 失敗 → webフォールバック＋error イベント（上流の理由表示・自動スキップが効く） */
evLog.length = 0;
fakeVideo.src = trkUrl;
await new Promise(r => setTimeout(r, 0));
TP.stateCb({ position: 0, duration: -1, playing: false, playbackState: 1, error: "boom" });
assert(evLog.includes("error"), "native エラーで error イベント");
assert(fakeVideo.src === trkUrl, "フォールバック後も src は保持（web が接手）");

/* プレイヤーモード外（ゲーム・選曲プレビュー）では native にしない */
globalThis._trkMediaPlayerMode = false;
TP.calls.length = 0;
fakeVideo.src = trkUrl;
await new Promise(r => setTimeout(r, 0));
assert(!TP.calls.some(c => c[0] === "load"), "プレイヤーモード外では native load しない");
T.setPlayerBackend("web");
delete globalThis._trkMediaPlayerMode;

/* ============ section15: 再生形式（P2.2）・Download 追加・🎬動画フラグ ============ */
assert(T.playerDecoder === "ffmpeg_ext", "再生形式の既定は ffmpeg_ext（Media3 FFmpeg 拡張）");
TP.calls.length = 0;
assert(T.setPlayerDecoder("exoplayer") === "exoplayer", "setPlayerDecoder が値を返す");
await new Promise(r => setTimeout(r, 0));
assert(__ls.get("trk_player_decoder") === "exoplayer", "再生形式を localStorage に保存");
assert(TP.calls.some(c => c[0] === "setDecoderMode" && c[1] === "exoplayer"), "Java へ setDecoderMode を送る");
assert(T.setPlayerDecoder("ffmpeg") === "ffmpeg", "ffmpeg（FFmpeg 優先）へ切替");
assert(T.playerDecoder === "ffmpeg", "playerDecoder getter が追従");
let threw = false;
try { T.setPlayerDecoder("vorbis-only"); } catch (_) { threw = true; }
assert(threw, "未知の再生形式はスロー");
assert(T.setPlayerDecoder("ffmpeg_ext") === "ffmpeg_ext", "ffmpeg_ext へ戻す");

/* setPlayerBackend(\"native\") は選択中の再生形式を Java へ再送する（二重保存の齟齬防止） */
TP.calls.length = 0;
T.setPlayerBackend("native");
await new Promise(r => setTimeout(r, 0));
assert(TP.calls.some(c => c[0] === "setDecoderMode" && c[1] === "ffmpeg_ext"), "backend 切替時に再生形式を同期");
T.setPlayerBackend("web");

/* markMvSongs: music フォルダの .mp4/.webm/.mov に 🎬 を付ける（上流 VIDEO_ONLY_EXT の不足を補完）。
   Node スタブでは folderSongs が無いため安全に false を返すだけ。 */
assert(T.markMvSongs() === false, "folderSongs 無しでは markMvSongs は安全に false");

/* ============ 2026-11-28：鳴らない曲（b＝変換が既定／a＝ネイティブ）・戻る・端末の曲・アプリで開く ============ */
{
  const tick = () => new Promise(r => setTimeout(r, 0));
  assert(T.unplayableMode === "convert", "鳴らない曲の既定は「変換して再生」（b）");
  assert(T.setUnplayableMode("native") === "native" && __ls.get("trk_unplayable_mode") === "native", "「ネイティブで再生」（a）を選べて保存される");
  assert(T.setUnplayableMode("bogus") === "convert", "不正値は既定（変換）");
  assert(T.playerBackend === "web", "ふだんの再生は web（エフェクト可）のまま");

  const mkVideo = () => {
    const v = new EventTarget();
    T.installVideoFacadeOn(v);
    const rec = { src: [], loads: 0 };
    v.__trkOrig.src = { set(x) { rec.src.push(x); }, get() { return rec.src.at(-1) || ""; } };
    v.__trkOrig.load = () => { rec.loads++; };
    let upstreamErrors = 0;
    v.addEventListener("error", () => { upstreamErrors++; });
    return { v, rec, up: () => upstreamErrors };
  };
  const alac = "https://localhost/trk-file?u=" + encodeURIComponent("content://x/alac.m4a") + "&m=" + encodeURIComponent("audio/mp4");

  /* b：変換 → WAV を <audio> に入れ直す。上流には error を見せない */
  TP.calls.length = 0; TP.transcodeMode = "ok";
  let t = mkVideo();
  t.v.src = alac;
  t.v.dispatchEvent(new Event("error"));
  await tick(); await tick();
  assert(TP.calls.some(c => c[0] === "transcode" && c[1] === "content://x/alac.m4a" && c[2] === "audio/mp4"), "b：鳴らない曲を ExoPlayer＋FFmpeg で変換する");
  assert(t.up() === 0, "b：上流の error（失敗表示・自動スキップ）は出さない");
  const wavSrc = t.rec.src.at(-1) || "";
  assert(wavSrc.includes("/trk-file?u=") && decodeURIComponent(wavSrc).includes("file:///data/cache/trk-pcm/abc.wav") && decodeURIComponent(wavSrc).includes("m=audio/wav"), "b：変換した WAV を /trk-file 経由で <audio> へ（エフェクトが効く）");
  assert(t.rec.loads === 1, "b：<audio> を読み込み直す");
  t.v.dispatchEvent(new Event("error"));
  assert(t.up() === 1, "2度目の失敗は上流へ（理由表示・自動スキップ）");

  /* b の失敗 → 上流へ */
  TP.transcodeMode = "fail";
  t = mkVideo(); t.v.src = alac; t.v.dispatchEvent(new Event("error"));
  await tick(); await tick();
  assert(t.up() === 1, "b：変換できなければ上流へ error（自動スキップ）");

  /* b：長すぎる曲はプレイヤーではネイティブへ */
  TP.transcodeMode = "too_long"; TP.calls.length = 0;
  globalThis._trkMediaPlayerMode = true;
  t = mkVideo(); t.v.src = alac; t.v.dispatchEvent(new Event("error"));
  await tick(); await tick();
  assert(TP.calls.some(c => c[0] === "load" && c[1] === "content://x/alac.m4a"), "b：30分を超える曲はプレイヤーではネイティブで鳴らす");

  /* a：プレイヤーではネイティブで直接 */
  T.setUnplayableMode("native"); TP.calls.length = 0; TP.transcodeMode = "ok";
  t = mkVideo(); t.v.src = alac; t.v.dispatchEvent(new Event("error"));
  await tick();
  assert(TP.calls.some(c => c[0] === "load") && !TP.calls.some(c => c[0] === "transcode"), "a：プレイヤーでは変換せずネイティブで再生");
  /* a でもゲーム中（プレイヤー外）は変換 */
  globalThis._trkMediaPlayerMode = false; TP.calls.length = 0;
  t = mkVideo(); t.v.src = alac; t.v.dispatchEvent(new Event("error"));
  await tick();
  assert(TP.calls.some(c => c[0] === "transcode"), "a を選んでもゲーム中は変換（譜面の同期のため）");
  T.setUnplayableMode("convert");
  delete globalThis._trkMediaPlayerMode;

  /* 変換中に別の曲へ → 取り消し */
  TP.calls.length = 0;
  let slowResolve;
  const origTranscode = TP.transcode;
  TP.transcode = function (a) { this.calls.push(["transcode", a.uri]); return new Promise(r => { slowResolve = r; }); };
  t = mkVideo(); t.v.src = alac; t.v.dispatchEvent(new Event("error"));
  await tick();
  t.v.src = "https://localhost/trk-file?u=" + encodeURIComponent("content://x/ok.mp3");
  assert(TP.calls.some(c => c[0] === "cancelTranscode"), "変換中に曲が変わったら変換を取り消す");
  slowResolve({ uri: "file:///late.wav" }); await tick();
  assert(!t.rec.src.some(x => String(x).includes("late.wav")), "遅れて届いた変換結果は使わない");
  TP.transcode = origTranscode;

  /* ===== 上流 Patch C（NotSupportedError だけ次の曲へスキップ）との順序の回帰 =====
     変換中は「まだ元ファイルが入っている <audio>」の play() が NotSupportedError を返し得る。
     それを返すと上流の stepMedia が変換完了前に次の曲へ飛ぶ（最大10曲）ので、
     変換待ちの Promise を返し、WAV を入れ直したあとに解決しなければならない。 */
  {
    let slow;
    TP.transcode = function (a) { this.calls.push(["transcode", a.uri]); return new Promise(r => { slow = r; }); };
    t = mkVideo();
    /* o.play は「変換前の元ファイル」を鳴らそうとして NotSupportedError を返す状態を再現 */
    t.v.__trkOrig.play = () => { const e = new Error("unsupported"); e.name = "NotSupportedError"; return Promise.reject(e); };
    t.v.src = alac; t.v.dispatchEvent(new Event("error"));
    await tick();
    let settled = false;
    const p = t.v.play().then(() => { settled = true; }, () => { settled = "rejected"; });
    await tick();
    assert(settled === false, "Patch C 追従：変換中の play() は NotSupportedError を返さない（上流が曲を飛ばさない）");
    slow({ uri: "file:///data/cache/trk-pcm/wait.wav", cached: false });
    await p; await tick();
    assert(settled === true, "Patch C 追従：変換が終わったら play() の Promise を解決する");
    assert(decodeURIComponent(t.rec.src.at(-1) || "").includes("wait.wav"), "Patch C 追従：変換後の WAV が <audio> に入っている");

    /* 変換が失敗したときも、待っている play() は解決して上流の理由表示・自動スキップへ渡す */
    let slowFail;
    TP.transcode = function (a) { this.calls.push(["transcode", a.uri]); return new Promise((_, rej) => { slowFail = rej; }); };
    t = mkVideo();
    t.v.__trkOrig.play = () => { const e = new Error("unsupported"); e.name = "NotSupportedError"; return Promise.reject(e); };
    t.v.src = alac; t.v.dispatchEvent(new Event("error"));
    await tick();
    let s2 = null;
    const p2 = t.v.play().then(() => { s2 = "resolved"; }, () => { s2 = "rejected"; });
    await tick(); await tick();
    assert(s2 === null, "変換が終わるまで play() は保留（曲のせいにしない）");
    slowFail(Object.assign(new Error("decode"), { code: "decode" }));
    await p2; await tick();
    assert(s2 === "resolved", "変換に失敗しても待っている play() は解決（失敗は上流の error 経由で1回だけ）");
    assert(t.up() === 1, "変換できなかったことは上流へ error で1回だけ伝える");
    TP.transcodeMode = "ok";
    TP.transcode = origTranscode;
  }

  /* 2026-12-17：/trk-file が読めない（403＝許可切れ／404＝ファイルなし）ときは変換へ回さず、理由を出して上流へ */
  for (const [mode, label] of [["forbidden", "403（共有の許可切れ）"], ["missing", "404（ファイルなし）"]]) {
    fetchMode = mode; TP.calls.length = 0;
    const toasts = [];
    const prevPlay = globalThis.Trk;
    globalThis.Trk = Object.assign({}, prevPlay || {}, { play: Object.assign({}, (prevPlay && prevPlay.play) || {}, { showToast: m => toasts.push(m) }) });
    t = mkVideo(); t.v.src = alac; t.v.dispatchEvent(new Event("error"));
    let s3 = null;
    const p3 = t.v.play().then(() => { s3 = "resolved"; }, () => { s3 = "rejected"; });
    for (let i = 0; i < 6; i++) await tick();
    await p3;
    assert(!TP.calls.some(c => c[0] === "transcode"), label + "：変換を始めない（0% のまま待たせない）");
    assert(t.up() === 1, label + "：上流へ error を1回だけ渡す（理由表示・自動スキップ）");
    assert(s3 === "resolved", label + "：確かめている間の play() は保留し、そのあと解決（曲のせいにしない）");
    assert(toasts.some(m => m.includes("🔒")), label + "：読めない理由を知らせる");
    assert(!document.getElementById || !document.getElementById("trkConvertPill"), label + "：「変換中」の表示を出さない");
    globalThis.Trk = prevPlay;
  }
  fetchMode = "ok";

  /* 2026-12-17：ネイティブ側が「進まない／許可なし」で失敗したときも、上流へ1回だけ返す */
  for (const code of ["stalled", "no_permission"]) {
    TP.calls.length = 0;
    TP.transcode = function (a) { this.calls.push(["transcode", a.uri]); return Promise.reject(Object.assign(new Error(code), { code })); };
    t = mkVideo(); t.v.src = alac; t.v.dispatchEvent(new Event("error"));
    for (let i = 0; i < 6; i++) await tick();
    assert(TP.calls.some(c => c[0] === "transcode") && t.up() === 1, "変換の失敗（" + code + "）は上流へ error で1回だけ");
  }
  TP.transcode = origTranscode;

  /* 2026-12-17：Media3 1.11.1（1.8 より後）はレンダラーの準備を AudioSink.hasPendingData() だけで決める。
     変換用の CaptureSink がここで false を返すと BUFFERING のまま 0% で止まる（回帰防止の静的確認） */
  {
    const pcm = readFileSync(join(root, "android", "app", "src", "main", "java", "com", "trk", "agrg", "TrkPcmTranscoder.java"), "utf8");
    assert(/hasPendingData\(\)\s*\{\s*return out != null && !ended;\s*\}/.test(pcm), "変換の AudioSink は書いている間「未再生のデータあり」と答える（READY に進む）");
    assert(/STALL_MS/.test(pcm) && /"stalled"/.test(pcm), "変換が進まないときは 20 秒でエラーにする（0% のまま待たせない）");
  }

  /* 端末の曲以外（blob:）・読み込み失敗（code 2）は触らない */
  t = mkVideo(); t.v.src = "blob:https://localhost/x"; t.v.dispatchEvent(new Event("error"));
  assert(t.up() === 1, "端末の曲以外は上流へそのまま");

  /* 戻るボタン */
  assert(typeof globalThis.TrkNativeBack === "function", "TrkNativeBack を公開（MainActivity が呼ぶ）");
  assert(globalThis.TrkNativeBack() === false, "閉じるものが無ければ false（アプリを後ろへ・再生継続）");
  globalThis.core = { phase: "playing" };
  assert(globalThis.TrkNativeBack() === true, "ゲーム中は一時停止して true");
  globalThis.core = { phase: "paused" };
  assert(globalThis.TrkNativeBack() === false, "一時停止中は勝手に再開せず後ろへ");
  let closed = 0;
  globalThis.core = { phase: "title", screen: "settings", closeSettings() { closed++; } };
  assert(globalThis.TrkNativeBack() === true && closed === 1, "設定画面は閉じる");
  delete globalThis.core;

  /* 端末の曲（MediaStore の仮想フォルダー） */
  const dev = { kind: "directory", name: "端末の曲", __trkNativeDir: "trk-media:audio", __trkNativePath: "端末の曲" };
  const names = [];
  for await (const e of dev.values()) names.push(e.kind + ":" + e.name);
  assert(names.includes("directory:Music") && names.includes("directory:Download"), "端末の曲の下に Music・Download");
  const dl = await dev.getDirectoryHandle("Download");
  const dlFiles = [];
  for await (const e of dl.values()) dlFiles.push(e);
  assert(dlFiles.length === 1 && dlFiles[0].__trkNativeFileEntry.uri === "content://media/external/audio/media/2", "Download の曲が content://media の URI で出る");
  assert(await dev.queryPermission({ mode: "read" }) === "granted", "許可済みなら granted（再起動後も無確認で読む）");
  Capacitor.Plugins.TrkLibrary.granted = false;
  assert(await dev.queryPermission({ mode: "read" }) !== "granted", "許可を外されたら granted を返さない（再案内へ）");
  Capacitor.Plugins.TrkLibrary.granted = true;
  const saf = { kind: "directory", name: "X", __trkNativeDir: "content://tree/x", __trkNativePath: "X" };
  assert(await saf.queryPermission({ mode: "read" }) === "granted", "SAF のフォルダーは従来どおり granted");
  assert(typeof T.addDeviceMusic === "function" && !("addDownloadFolder" in T), "「Download を追加」は「端末の曲」へ置き換え");

  /* アプリで開く＝一時の曲 */
  const got = [];
  globalThis.window.Trk = Object.assign(globalThis.window.Trk || {}, { library: { async addSongFiles(list) { got.push(...list); } } });
  const n = await T.handleOpenWith([{ uri: "content://com.android.providers.downloads.documents/document/9", name: "c.flac", size: 16, mime: "", persistent: false }]);
  assert(n === 1 && got[0].name === "🕘 c.flac" && got[0].__trkNativeFile.startsWith("content://") && got[0].type === "audio/flac", "アプリで開く：🕘 付きの一時の曲として追加（MIME は拡張子で補完）");
  assert(URL.createObjectURL(got[0]).includes("/trk-file?"), "一時の曲も /trk-file で再生");

  /* ネイティブ側（ソース確認） */
  const jdir = join(root, "android", "app", "src", "main", "java", "com", "trk", "agrg");
  const mainJ = readFileSync(join(jdir, "MainActivity.java"), "utf8");
  assert(/OnBackPressedCallback/.test(mainJ) && /moveTaskToBack\(true\)/.test(mainJ) && /TrkNativeBack/.test(mainJ), "戻る：JS で1つ閉じ、無ければ後ろへ");
  assert(/FLAG_DEBUGGABLE/.test(mainJ) && !/setWebContentsDebuggingEnabled\(true\)/.test(mainJ), "WebView のデバッグは debug ビルドだけ");
  assert(/registerPlugin\(TrkLibraryPlugin\.class\)/.test(mainJ), "TrkLibraryPlugin を登録");
  const clientJ = readFileSync(join(jdir, "TrkFileWebViewClient.java"), "utf8");
  assert(/onRenderProcessGone[\s\S]*recreate\(\)[\s\S]*return true/.test(clientJ), "描画プロセス落ち：WebView を外して作り直す（アプリは落とさない）");
  const svcJ = readFileSync(join(jdir, "TrkMediaService.java"), "utf8");
  assert(/ACTION_AUDIO_BECOMING_NOISY/.test(svcJ) && /unregisterReceiver\(noisyReceiver\)/.test(svcJ), "イヤホンが外れたら一時停止");
  const pcmJ = readFileSync(join(jdir, "TrkPcmTranscoder.java"), "utf8");
  assert(/implements AudioSink/.test(pcmJ) && /buildAudioSink/.test(pcmJ) && /MAX_DURATION_MS = 30L/.test(pcmJ), "PCM 変換：AudioSink を差し替えて実時間より速く WAV へ");
  const manifest = readFileSync(join(root, "android", "app", "src", "main", "AndroidManifest.xml"), "utf8");
  assert(/android.intent.action.VIEW/.test(manifest) && /android.intent.action.SEND_MULTIPLE/.test(manifest), "manifest：アプリで開く・共有の intent-filter");
  assert(/allowBackup="false"/.test(manifest) && /dataExtractionRules/.test(manifest), "manifest：バックアップ・端末間移行で外へ出さない");
  const filesJ = readFileSync(join(jdir, "TrkFilesPlugin.java"), "utf8");
  assert(!/public void addDownloadFolder/.test(filesJ), "動かない addDownloadFolder は削除");
}



/* ============ 2026-11-28（M4）: 画面まわり（向き・フリック・全ファイルのブラウズ） ============
   apk/js/apk-ux.js は「ブラウザーの画面」を前提に書いているが、判定の芯（向きの決定・
   スワイプの向き判定）は純粋な関数なので、最小のスタブで読み込んで確かめる。 */
{
  const uxSrc = readFileSync(join(root, "apk", "js", "apk-ux.js"), "utf8");
  const calls = [];
  globalThis.Capacitor.Plugins.TrkDisplay = {
    async setOrientation({ mode }) { calls.push(["orient", mode]); return { ok: true, mode }; },
    async setKeepScreenOn({ on }) { calls.push(["keep", on]); return { ok: true, on }; }
  };
  let maxOpen = false;
  globalThis.window.TrkVideoMax = {
    isOpen: () => maxOpen,
    onChange: () => () => {},
    close: () => { maxOpen = false; }
  };
  globalThis.window.Trk = globalThis.window.Trk || {};
  globalThis.Trk.core = { phase: "title", on: () => {} };
  globalThis.Trk.play = { showToast: () => {} };
  globalThis.Trk.library = { async addSongFiles(list) { calls.push(["add", list.length]); } };
  (0, eval)(uxSrc);
  const U = globalThis.TrkApkUx;
  assert(!!U && U.version === 1, "apk-ux.js が TrkApkUx を公開");

  /* 向き：既定は「動画＝横・ゲーム＝横」 */
  assert(U.orientVideo === true && U.orientGame === true, "横画面の固定は既定で両方ON（ask の回答どおり）");
  assert(U.orientation === "auto", "タイトル画面では自動（端末の回転に任せる）");
  maxOpen = true;
  assert(U.orientation === "landscape", "全画面の動画では横画面");
  maxOpen = false;
  globalThis.Trk.core.phase = "playing";
  assert(U.orientation === "landscape", "ゲーム中は横画面");
  globalThis.Trk.core.phase = "paused";
  assert(U.orientation === "landscape", "一時停止中も横画面のまま");
  globalThis.Trk.core.phase = "title";
  assert(U.orientation === "auto", "タイトルへ戻ったら自動へ");
  U.orientGame = false; globalThis.Trk.core.phase = "playing";
  assert(U.orientation === "auto", "ゲーム中の固定をOFFにできる");
  U.orientGame = true; globalThis.Trk.core.phase = "title";

  /* フリック：既定は下だけ */
  assert(U.swipeMode === "down", "戻るフリックの既定は下スワイプ");
  assert(U.swipeDecision(10, 120, 200) === "down", "下へ 120px・縦優勢 → 閉じる");
  assert(U.swipeDecision(120, 10, 200) === "", "既定の下スワイプでは右は閉じない");
  assert(U.swipeDecision(4, 20, 200) === "", "小さな動きでは閉じない（タップ・わずかな指のぶれ）");
  assert(U.swipeDecision(90, 90, 200) === "", "斜め（縦横が近い）は閉じない");
  assert(U.swipeDecision(10, 200, 2000) === "", "ゆっくり動いたら閉じない（移動・拡大の操作）");
  U.setSwipe("right");
  assert(U.swipeMode === "right" && U.swipeDecision(120, 10, 200) === "right", "右スワイプに変えられる");
  U.setSwipe("both");
  assert(U.swipeDecision(10, 120, 200) === "down" && U.swipeDecision(120, 10, 200) === "right", "両方なら下も右も効く");
  U.setSwipe("off");
  assert(U.swipeDecision(10, 400, 100) === "", "「使わない」なら閉じない");
  U.setSwipe("down");
  let threwSwipe = false;
  try { U.setSwipe("diagonal"); } catch (_) { threwSwipe = true; }
  assert(!threwSwipe && U.swipeMode === "down", "未知の値は無視して今のまま（落ちない）");

  /* 向きの適用（プラグインが無い環境でも落ちない） */
  U.syncOrientation();
  await new Promise(r => setTimeout(r, 0));
  assert(calls.some(c => c[0] === "orient" && c[1] === "auto"), "プラグインへ auto を送る");
  maxOpen = true;
  U.syncOrientation();
  await new Promise(r => setTimeout(r, 0));
  assert(calls.some(c => c[0] === "orient" && c[1] === "landscape"), "プラグインへ landscape を送る");
  assert(calls.some(c => c[0] === "keep" && c[1] === true), "横向きの動画の間は画面を消さない");
  maxOpen = false;
  U.syncOrientation();
  await new Promise(r => setTimeout(r, 0));
  assert(calls.some(c => c[0] === "keep" && c[1] === false), "閉じたら常時点灯を戻す");
  delete globalThis.Capacitor.Plugins.TrkDisplay;
  assert(U.syncOrientation() === "auto", "プラグインが無くても落ちない（ブラウザー）");

  /* 全ファイルのブラウズ：ネイティブの一覧 → 曲一覧へ */
  const listed = [];
  globalThis.Capacitor.Plugins.TrkLibrary = {
    async listRoots() {
      listed.push(["roots"]);
      return { allFiles: true, roots: [{ id: "primary", name: "内部メモリ", path: "/storage/emulated/0", uri: "file:///storage/emulated/0" }] };
    },
    async listDir({ path }) {
      listed.push(["dir", path]);
      if (path.endsWith("Download")) {
        return { path, name: "Download", dirs: [{ name: "Music", path: path + "/Music", count: 3 }],
          files: [
            { name: "song.flac", path: path + "/song.flac", uri: "file://" + path + "/song.flac", size: 100, mime: "audio/flac" },
            { name: "movie.mkv", path: path + "/movie.mkv", uri: "file://" + path + "/movie.mkv", size: 200, mime: "video/x-matroska" },
            { name: "notes.pdf", path: path + "/notes.pdf", uri: "file://" + path + "/notes.pdf", size: 300, mime: "application/pdf" }
          ] };
      }
      return { path, name: "内部メモリ", dirs: [{ name: "Download", path: path + "/Download", count: 3 }], files: [] };
    }
  };
  const rootRes = await globalThis.Capacitor.Plugins.TrkLibrary.listRoots();
  assert(rootRes.roots.length === 1 && rootRes.allFiles === true, "ネイティブの入口（内部メモリ）を返す");
}

/* ネイティブ側（ソース確認）：向きのプラグイン・全ファイルの一覧・登録 */
{
  const jdir = join(root, "android", "app", "src", "main", "java", "com", "trk", "agrg");
  const disp = readFileSync(join(jdir, "TrkDisplayPlugin.java"), "utf8");
  assert(/setRequestedOrientation/.test(disp) && /SCREEN_ORIENTATION_SENSOR_LANDSCAPE/.test(disp),
    "TrkDisplayPlugin：横画面へ固定できる");
  assert(/SCREEN_ORIENTATION_UNSPECIFIED/.test(disp), "auto は端末の自動回転へ戻す（UNSPECIFIED）");
  assert(/setKeepScreenOn/.test(disp), "全画面の動画では画面を消さない");
  assert(/registerPlugin\(TrkDisplayPlugin\.class\)/.test(readFileSync(join(jdir, "MainActivity.java"), "utf8")),
    "MainActivity が TrkDisplayPlugin を登録");
  const libJ = readFileSync(join(jdir, "TrkLibraryPlugin.java"), "utf8");
  assert(/public void listRoots\(/.test(libJ) && /public void listDir\(/.test(libJ),
    "TrkLibrary：全ファイルのブラウズ（listRoots / listDir）");
  assert(/safeDir\(/.test(libJ) && /contains\("\.\."\)/.test(libJ), "listDir は .. で外へ出られない");
  assert(/MAX_BROWSE_ENTRIES/.test(libJ), "1フォルダーの件数に上限（固まらない）");
}



/* ============ 2026-11-28（M3.6）: ブラウズの検索・並べ替え・選択・スキン ============
   apk/js/apk-browse.js は本物の DOM を触るので、最小の「本物っぽい」document を用意して
   実際に画面を組み立て、検索・並べ替え・絞り込み・選択が効くことを確かめる。 */
{
  /* ---- 超小型 DOM（createElement / append / classList / querySelectorAll だけ） ---- */
  class FakeClassList {
    constructor(node) { this.node = node; this.set = new Set(); }
    add(...c) { for (const x of c) this.set.add(x); this.node._syncClass(); }
    remove(...c) { for (const x of c) this.set.delete(x); this.node._syncClass(); }
    toggle(c, on) { if (on === undefined) on = !this.set.has(c); if (on) this.set.add(c); else this.set.delete(c); this.node._syncClass(); return on; }
    contains(c) { return this.set.has(c); }
  }
  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase(); this.children = []; this.parent = null;
      this._text = ""; this._className = ""; this.dataset = {}; this.style = { setProperty(k, v) { this[k] = v; } };
      this.attrs = {}; this.listeners = {}; this.hidden = false; this.disabled = false; this.id = ""; this.value = "";
      this.classList = new FakeClassList(this);
      this._className = "";
    }
    /* 実物と同じく className と classList は同じものを指す */
    set className(v) { this._className = String(v || ""); this.classList.set = new Set(this._className.split(/\s+/).filter(Boolean)); }
    get className() { return this._className; }
    _syncClass() { this._className = [...this.classList.set].join(" "); }
    set textContent(v) { this._text = String(v == null ? "" : v); this.children = []; }
    get textContent() { return this._text + this.children.map(c => c.textContent).join(""); }
    append(...nodes) { for (const n of nodes) { if (n) { n.parent = this; this.children.push(n); } } }
    insertAdjacentElement(_pos, n) { n.parent = this.parent; this.parent && this.parent.children.push(n); return n; }
    insertBefore(n, ref) {
      const i = this.children.indexOf(ref);
      n.parent = this;
      if (i < 0) this.children.push(n); else this.children.splice(i, 0, n);
      return n;
    }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === "id") this.id = String(v); }
    getAttribute(k) { return this.attrs[k] == null ? null : this.attrs[k]; }
    removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    removeEventListener() {}
    click() { for (const fn of (this.listeners.click || [])) fn({ preventDefault() {}, stopPropagation() {}, target: this }); }
    focus() {}
    querySelectorAll(sel) {
      const out = [];
      if (sel === "*") { const walkAll = n => { for (const c of n.children) { out.push(c); walkAll(c); } }; walkAll(this); return out; }
      /* "button[data-sort]" と ".trkBrowseChip[data-sort]" の 2 種類だけ対応 */
      const want = /^([.\w]*?)(?:\[data-([\w-]+)(?:="([^"]*)")?\])?$/.exec(sel.trim());
      const cls = want && want[1] && want[1].startsWith(".") ? want[1].slice(1) : "";
      const tag = want && want[1] && !want[1].startsWith(".") ? want[1] : "";
      const walk = n => {
        for (const c of n.children) {
          const tagOk = !tag || c.tagName === tag.toUpperCase();
          const clsOk = !cls || c.className.split(" ").includes(cls);
          const attrOk = !(want && want[2]) || (want[3] === undefined ? c.dataset[want[2]] !== undefined : String(c.dataset[want[2]]) === want[3]);
          if (tagOk && clsOk && attrOk) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }
  const body = new FakeNode("body");
  body.classList = new FakeClassList(body);
  const created = [];                                   /* 作った要素（id 引き・全走査用） */
  globalThis.document = {
    body,
    documentElement: { dataset: {} },
    createElement(t) { const n = new FakeNode(t); created.push(n); return n; },
    getElementById: id => created.find(n => n.id === id) || null,
    querySelectorAll(sel) { if (sel === "*") return created.slice(); return body.querySelectorAll(sel); },
    addEventListener() {}
  };
  globalThis.window.addEventListener = globalThis.window.addEventListener || (() => {});
  delete globalThis.TrkBrowse;

  const browseSrc = readFileSync(join(root, "apk", "js", "apk-browse.js"), "utf8");
  (0, eval)(browseSrc);
  let B = globalThis.TrkBrowse;
  assert(!!B && B.version === 1, "apk-browse.js が TrkBrowse を公開");

  /* ---- 種類の判定 ---- */
  assert(B.kindOf("song.flac") === "audio" && B.kindOf("MV.MKV") === "video", "拡張子から曲／動画を判定（大文字も）");
  assert(B.kindOf("lyrics.lrc") === "sub" && B.kindOf("jacket.jpg") === "image", "字幕・画像も判定");
  assert(B.kindOf("README") === "other", "拡張子なしはその他");

  /* ---- 並べ替え（純粋な関数） ---- */
  const files = [
    { kind: "file", name: "曲10.mp3", size: 300, modified: 1000 },
    { kind: "file", name: "曲2.mp3", size: 100, modified: 3000 },
    { kind: "dir", name: "ZZZ" },
    { kind: "file", name: "Movie.mp4", size: 200, modified: 2000 },
    { kind: "dir", name: "AAA" }
  ];
  const nameAsc = B.applyView(files, { sort: "name-asc" });
  assert(nameAsc.dirs.map(d => d.name).join(",") === "AAA,ZZZ", "フォルダーは常に先頭（名前順）");
  assert(nameAsc.files.map(f => f.name).join(",") === "Movie.mp4,曲2.mp3,曲10.mp3", "名前は数字を自然に並べる（曲2 < 曲10）");
  const sizeDesc = B.applyView(files, { sort: "size-desc" });
  assert(sizeDesc.files.map(f => f.name).join(",") === "曲10.mp3,Movie.mp4,曲2.mp3", "大きさの降順");
  const dateAsc = B.applyView(files, { sort: "date-asc" });
  assert(dateAsc.files.map(f => f.name).join(",") === "曲10.mp3,Movie.mp4,曲2.mp3", "更新日時の昇順");
  const kindSort = B.applyView(files, { sort: "kind-asc" });
  assert(kindSort.files.map(f => f.name).join(",") === "曲2.mp3,曲10.mp3,Movie.mp4", "種類の順（曲→動画→…。同じ種類の中は名前順）");
  assert(B.parseSort("size-desc").key === "size" && B.parseSort("size-desc").dir === "desc", "保存する文字列を分解できる");
  assert(B.parseSort("こわれた値").key === "name", "壊れた保存値は名前順に倒す");
  assert(B.sortSpec("date", "desc") === "date-desc", "並べ替えの文字列を作れる");

  /* ---- 検索・絞り込み ---- */
  const q = B.applyView(files, { query: "曲", sort: "name-asc" });
  assert(q.files.length === 2 && q.matched === 2, "検索はファイル名の部分一致（日本語も）");
  assert(B.applyView(files, { query: "MP4" }).files.length === 1, "検索は大文字・小文字を区別しない");
  const onlyAudio = B.applyView(files, { kind: "audio" });
  assert(onlyAudio.files.length === 2 && onlyAudio.dirs.length === 2, "種類の絞り込みはフォルダーを残す");
  assert(B.applyView(files, { query: "無い名前" }).files.length === 0, "見つからないときは 0 件");
  const hidden = B.applyView(files, { kind: "video" });
  assert(hidden.hidden === 2, "絞り込みで隠れた件数が分かる（曲2件が隠れる）");

  /* ---- 画面を組み立てて、入力・ボタンが実際に効く ---- */
  const opened = await B.open({});
  assert(opened === true, "画面を開ける（ルート一覧）");
  let overlay = document.getElementById("trkBrowse");
  assert(!!overlay && overlay.hidden === false, "オーバーレイが表示される");
  assert(overlay.dataset.skin === "night", "既定のスキンは夜");

  /* スキン：data-skin が変わる／保存される／一覧が返る */
  const skins = B.skins();
  assert(skins.length >= 7 && skins.some(s => s.id === "paper"), "スキン集が 7 種類以上ある");
  B.applySkin("paper");
  assert(B.skin() === "paper" && overlay.dataset.skin === "paper", "スキンを切り替えると data-skin が変わる");
  assert(localStorage.getItem("trk_apk_browse_skin") === "paper", "選んだスキンを覚える");
  B.applySkin("存在しないスキン");
  assert(B.skin() === "paper", "知らないスキンは無視する");
  assert(B.registerSkin({ id: "custom", name: "自作", vars: { "--trk-browse-accent": "#f0f" } }) === true, "自作スキンを登録できる");
  assert(B.registerSkin({ id: "custom", name: "重複" }) === false, "同じ id は二重登録しない");
  B.applySkin("custom");
  assert(overlay.style["--trk-browse-accent"] === "#f0f", "自作スキンは変数を直接当てる");
  B.applySkin("night");

  /* 検索：入力イベントで一覧が絞られる */
  const input = overlay.querySelector(".trkBrowseSearchInput");
  assert(!!input, "検索の入力欄がある");
  input.value = "ぴか";
  for (const fn of (input.listeners.input || [])) fn({ target: input });
  assert(B.state().query === "ぴか", "検索語が state に入る");
  input.value = "";
  for (const fn of (input.listeners.input || [])) fn({ target: input });

  /* 並べ替え：ボタンを押すと昇順→降順→別の列は昇順から */
  const sortBtns = overlay.querySelectorAll(".trkBrowseChip[data-sort]");
  /* 昇順・降順の切り替えボタンは chip ではないので、ここには 4 つだけ入る */
  assert(sortBtns.length === 4, "並べ替えは 4 種類（名前・更新日時・大きさ・種類）");
  sortBtns.find(b => b.dataset.sort === "size").click();
  assert(B.state().sort === "size-asc", "押した列の昇順になる");
  sortBtns.find(b => b.dataset.sort === "size").click();
  assert(B.state().sort === "size-desc", "同じ列をもう一度押すと降順");
  sortBtns.find(b => b.dataset.sort === "name").click();
  assert(B.state().sort === "name-asc", "別の列は昇順から");
  assert(localStorage.getItem("trk_apk_browse_sort") === "name-asc", "並べ替えを覚える");

  const kindBtns = overlay.querySelectorAll(".trkBrowseChip[data-kind]");
  assert(kindBtns.length === 5, "絞り込みは 5 種類（すべて＋4分類）");
  kindBtns.find(b => b.dataset.kind === "video").click();
  assert(B.state().kind === "video", "絞り込みが効く");
  kindBtns.find(b => b.dataset.kind === "all").click();

  const skinBtns = overlay.querySelectorAll(".trkBrowseChip[data-skin]");
  assert(skinBtns.length === B.skins().length, "見た目のボタンは登録済みスキンの数だけ並ぶ（自作スキンも並ぶ）");
  assert(skinBtns.some(b => b.dataset.skin === "custom"), "自作スキンがボタンとして出る");
  skinBtns.find(b => b.dataset.skin === "forest").click();
  assert(B.skin() === "forest" && overlay.dataset.skin === "forest", "画面のボタンからスキンを変えられる");
  B.applySkin("night");

  /* 見た目の開閉（既定は畳む） */
  const skinToggle = document.getElementById("trkBrowseSkinToggle");
  const skinRow = overlay.children.find(c => c.className.includes("trkBrowseSkinRow"));
  assert(skinToggle && skinRow && skinRow.hidden === true, "スキンの列は既定で畳んである（一覧を圧迫しない）");
  skinToggle.click();
  assert(skinRow.hidden === false, "🎨 で開ける");
  skinToggle.click();
  assert(skinRow.hidden === true, "もう一度押すと閉じる");

  /* 戻る：検索中はまず検索を消す（1回目の戻るで閉じてしまわない） */
  B.setQuery("曲");
  for (const fn of (overlay.listeners.keydown || [])) fn({ key: "Escape", preventDefault() {} });
  assert(B.state().query === "" && B.isOpen(), "検索中の戻るは、まず検索を消す");
  B.close();

  /* 選択モード */
  B.setSelectMode(true);
  assert(B.state().selectMode === true, "選択モードに入れる");
  B.setSelectMode(false);
  assert(B.state().selectMode === false && B.state().selected.length === 0, "抜けると選択は消える");

  B.close();
  assert(B.isOpen() === false, "閉じられる");

  /* ---- 検索履歴（M3.7） ---- */
  B.clearHistory();
  assert(B.history().length === 0, "履歴を空にできる");
  B.rememberQuery("a");                     /* 英字 1 文字は覚えない（誤爆） */
  assert(B.history().length === 0, "英字 1 文字の検索は履歴に残さない");
  B.rememberQuery("曲");
  assert(B.history().join(",") === "曲", "日本語は 1 文字でも履歴に残す（「曲」で探す人がいる）");
  B.clearHistory();
  B.rememberQuery("movie");
  assert(B.history().join(",") === "movie", "英字も 2 文字以上なら残る");
  B.rememberQuery("映画");
  assert(B.history().join(",") === "映画,movie", "新しい検索が先頭に来る");
  B.rememberQuery("movie");
  assert(B.history().join(",") === "movie,映画", "同じ語は重複せず先頭へ移動する");
  B.rememberQuery("映画");
  assert(JSON.parse(localStorage.getItem("trk_apk_browse_history")).length === 2, "履歴は localStorage に残る");
  B.forgetQuery("movie");
  assert(B.history().join(",") === "映画", "1件だけ消せる");
  for (let i = 0; i < 20; i++) B.rememberQuery("検索" + i);
  assert(B.history().length === 12, "履歴は 12 件まで（古いものから消える）");
  assert(B.history()[0] === "検索19", "いちばん新しいものが先頭");

  /* ---- 履歴の表示・タップ ---- */
  await B.open({});
  const hist = document.getElementById("trkBrowseHistory");
  assert(!!hist, "履歴の入れ物がある");
  const nInput = overlay.querySelector(".trkBrowseSearchInput");
  for (const fn of (nInput.listeners.focus || [])) fn({ target: nInput });
  assert(B.state().historyOpen !== false && hist.hidden === false, "検索欄を触ると履歴が出る");
  const items = hist.querySelectorAll(".trkBrowseHistoryItem");
  assert(items.length === 12, "履歴が 12 件 並ぶ");
  const histClear = hist.querySelectorAll(".trkBrowseHistoryClear")[0];
  B.clearHistory();
  assert(hist.hidden === true, "全部消すと履歴の箱が隠れる");

  /* ---- 🏠 お気に入り（M3.9） ---- */
  /* 保存を消して、まっさらから */
  localStorage.removeItem("trk_apk_browse_favs");
  localStorage.removeItem("trk_apk_browse_recentdirs");
  localStorage.removeItem("trk_apk_browse_fav_order");
  B.close();
  for (const n of document.querySelectorAll("*")) {
    if (!n.id) continue;
    n.textContent = "";
    n.hidden = true;
    n.id = "";                       /* 作り直すので、古い画面の id を外す */
  }
  delete globalThis.TrkBrowse;
  (0, eval)(readFileSync(join(root, "apk", "js", "apk-browse.js"), "utf8"));
  const B2 = globalThis.TrkBrowse;
  overlay = document.getElementById("trkBrowse");
  assert(B2.favs().length === 0, "最初はお気に入りが空");

  B2.addFav({ path: "/storage/emulated/0/Download", name: "Download" });
  B2.addFav({ path: "/storage/emulated/0/Music", name: "Music" });
  assert(B2.favs().length === 2, "お気に入りに追加できる");
  assert(B2.isFav("/storage/emulated/0/Download") === true, "登録済みか判定できる");
  assert(B2.addFav({ path: "/storage/emulated/0/Download", name: "Download" }) === false, "同じフォルダーは二重に追加しない");
  assert(JSON.parse(localStorage.getItem("trk_apk_browse_favs")).length === 2, "お気に入りは保存される");

  /* 並べ替え（↑↓） */
  const before = B2.favs().map(f => f.name).join(",");
  B2.moveFav("/storage/emulated/0/Music", -1);
  assert(B2.favs().map(f => f.name).join(",") === "Music,Download", `↑ で 1 つ上へ: ${before} → ${B2.favs().map(f => f.name).join(",")}`);
  assert(B2.moveFav("/storage/emulated/0/Music", -1) === false, "先頭より上へは動かせない（落ちない）");
  B2.moveFav("/storage/emulated/0/Music", 1);
  assert(B2.favs().map(f => f.name).join(",") === "Download,Music", "↓ で戻せる");

  /* 最近使った順 */
  B2.addFav({ path: "/storage/emulated/0/Movies", name: "Movies" });
  B2.moveFav("/storage/emulated/0/Movies", -2);
  assert(B2.favOrder() === "manual", "並べ替えると手動の順になる");
  B2.setFavOrder("recent");
  assert(B2.favOrder() === "recent", "最近使った順に切り替えられる");
  assert(localStorage.getItem("trk_apk_browse_fav_order") === "recent", "並び順も覚える");
  B2.setFavOrder("manual");

  /* 上限：自動（auto）は押し出されるが、手動（☆）は残る */
  B2.removeFav("/storage/emulated/0/Music");
  B2.removeFav("/storage/emulated/0/Movies");
  for (let i = 0; i < 30; i++) B2.addFav({ path: `/sdcard/auto${i}`, name: `auto${i}` }, { auto: true });
  assert(B2.favs().length === 24, `お気に入りは 24 件まで: ${B2.favs().length}`);
  assert(B2.isFav("/storage/emulated/0/Download"), "手動の☆は押し出されない");
  assert(!B2.isFav("/sdcard/auto0"), "いちばん古い自動ぶんから消える");
  assert(B2.isFav("/sdcard/auto29"), "新しい自動ぶんは残る");

  /* 自動で覚えるのは「2 回以上開いた場所」だけ（1 回だけでホームが埋まらない） */
  B2.removeFav("/sdcard/auto29");
  localStorage.removeItem("trk_apk_browse_visits");
  B2.favs().filter(f => f.auto).forEach(f => B2.removeFav(f.path));
  B2.removeFav("/storage/emulated/0/Download", { remember: false });
  const libFav = globalThis.Capacitor.Plugins.TrkLibrary;
  libFav.listDir = async ({ path }) => ({ path, name: path.split("/").pop(), dirs: [], files: [] });
  B2.addFav({ path: "/storage/emulated/0/Download", name: "Download" });   /* 手動の 1 件だけ */
  await B2.open({ home: false });
  const openPath = async p => {
    B2.home();
    const l = document.getElementById("trkBrowseList");
    const card = l.children.filter(c => c.dataset && c.dataset.path === p)[0];
    if (!card) return false;
    card.children.find(c => String(c.className).includes("trkBrowseHomeOpen")).click();
    await new Promise(r => setTimeout(r, 0));
    return true;
  };
  void openPath;
  const openDirect = async p => { await B2.open({ home: false, remember: p, autoFav: true }); };
  await openDirect("/storage/emulated/0/Download");
  /* 上の open(remember) は autoFav 対象なので、行を直接開いたのと同じ扱い */
  const visitsOf = p => JSON.parse(localStorage.getItem("trk_apk_browse_visits") || "{}")[p] || 0;
  assert(visitsOf("/storage/emulated/0/Download") >= 1, `開いた回数を数える: ${visitsOf("/storage/emulated/0/Download")}`);

  /* 1 回だけ開いた場所は自動では入らない／2 回目で入る */
  localStorage.removeItem("trk_apk_browse_favs");
  localStorage.removeItem("trk_apk_browse_visits");
  localStorage.removeItem("trk_apk_browse_fav_off");
  delete globalThis.TrkBrowse;
  (0, eval)(readFileSync(join(root, "apk", "js", "apk-browse.js"), "utf8"));
  const B2b = globalThis.TrkBrowse;
  const openOnce = async p => {
    await B2b.open({ home: false, remember: p });
    await new Promise(r => setTimeout(r, 0));
  };
  await openOnce("/storage/emulated/0/Movies");
  assert(!B2b.isFav("/storage/emulated/0/Movies"), "1 回開いただけではホームに並べない");
  await openOnce("/storage/emulated/0/Movies");
  assert(B2b.isFav("/storage/emulated/0/Movies"), "2 回開くと自動でお気に入りに入る");
  const autoItem = B2b.favs().find(f => f.path === "/storage/emulated/0/Movies");
  assert(autoItem && autoItem.auto === true, "自動で入ったものは「自動」と分かる");

  /* 自分で外した場所は、その後いくら開いても自動では戻らない */
  B2b.removeFav("/storage/emulated/0/Movies");
  assert(!B2b.isFav("/storage/emulated/0/Movies"), "外せる");
  await openOnce("/storage/emulated/0/Movies");
  await openOnce("/storage/emulated/0/Movies");
  assert(!B2b.isFav("/storage/emulated/0/Movies"), "自分で外した場所は自動で戻さない（お気に入りが信用できる）");
  /* 手動で☆を押せば戻せる（そしてもう自動ではない） */
  B2b.addFav({ path: "/storage/emulated/0/Movies", name: "Movies" });
  assert(B2b.isFav("/storage/emulated/0/Movies"), "☆ を押せば戻せる");
  B2b.removeFav("/storage/emulated/0/Movies", { remember: false });

  /* ここから先（ホームの見た目）は、また作り直して 24 件そろえる */
  for (const n of document.querySelectorAll("*")) { if (n.id) { n.textContent = ""; n.hidden = true; n.id = ""; } }
  localStorage.removeItem("trk_apk_browse_favs");
  localStorage.removeItem("trk_apk_browse_fav_off");
  localStorage.removeItem("trk_apk_browse_visits");
  delete globalThis.TrkBrowse;
  (0, eval)(readFileSync(join(root, "apk", "js", "apk-browse.js"), "utf8"));
  const B2c = globalThis.TrkBrowse;
  B2c.addFav({ path: "/storage/emulated/0/Download", name: "Download" });
  for (let i = 0; i < 30; i++) B2c.addFav({ path: `/sdcard/auto${i}`, name: `auto${i}` }, { auto: true });

  /* ホーム画面 */
  const home = await B2c.open({});
  assert(home === true && B2c.state().path === "", "開くとホームから始まる（お気に入りがあるとき）");
  const list3 = document.getElementById("trkBrowseList");
  const heads = list3.children.filter(c => String(c.className).includes("trkBrowseHomeHead"));
  assert(heads.length >= 2, `ホームに見出しが並ぶ（お気に入り／端末）: ${heads.length}`);
  const favPaths = new Set(B2c.favs().map(f => f.path));
  const cards = list3.children.filter(c => String(c.className).includes("trkBrowseHomeCard") && favPaths.has(c.dataset.path));
  assert(cards.length === 8, `ホームはよく使う 8 件だけ出す（長すぎない）: ${cards.length}`);
  const more = list3.children.filter(c => String(c.className).includes("trkBrowseHomeMore"));
  assert(more.length === 1 && /ほか 16 件/.test(more[0].textContent), `残りは「ほか N 件を見る」に畳む: ${more[0] && more[0].textContent}`);
  const headTools = () => heads[0].children.filter(c => String(c.className).includes("trkBrowseHomeHeadTools"))[0];
  const orderMini = headTools().children.filter(c => String(c.className).includes("trkBrowseHomeMini"));
  assert(orderMini.length >= 1, "並び順の切り替えが出る");
  /* 編集モードで全部＋↑↓が出る */
  more[0].click();
  const editCards = list3.children.filter(c => String(c.className).includes("trkBrowseHomeCard") && favPaths.has(c.dataset.path));
  assert(editCards.length >= 24, `編集モードでは全部出る: ${editCards.length}`);
  const toolsRow = editCards[0].children.find(c => String(c.className).includes("trkBrowseHomeTools"));
  assert(!!toolsRow && toolsRow.children.length >= 3, "編集モードで ★ と ↑↓ が出る");
  /* 編集モードを抜けて、1 枚目から開く */
  const doneBtn = headTools().children.filter(c => String(c.className).includes("trkBrowseHomeMini"))[1];
  doneBtn.click();
  const cards2 = list3.children.filter(c => String(c.className).includes("trkBrowseHomeCard") && favPaths.has(c.dataset.path));
  assert(cards2.length === 8, "「完了」で元の件数に戻る");

  /* ホームで検索欄に打つと、その場でお気に入りを絞り込める（＋端末から探す行） */
  B2c.setQuery("auto7");
  const filt = list3.children.filter(c => String(c.className).includes("trkBrowseHomeCard") && c.dataset.path && c.dataset.path.includes("auto7"));
  /* auto2 / auto20〜auto24 = 6 件だけ（8 件の上限より少なく、確かに絞られている） */
  assert(filt.length === 1, `ホームで絞り込める: ${filt.length}`);
  assert(filt[0].dataset.path === "/sdcard/auto7", "絞り込みに合わないものは出さない");
  const deskRow = list3.children.filter(c => String(c.className).includes("trkBrowseHomeSearch"));
  assert(deskRow.length === 1, "絞り込み中は「端末から探す」も出す");
  B2c.setQuery("");
  assert(list3.children.filter(c => String(c.className).includes("trkBrowseHomeSearch")).length === 0,
    "検索語を消すと元のホームに戻る");

  /* カードを押すと、そのフォルダーへ移る（async を待つ） */
  const firstCard = cards2[0];
  const firstPath = firstCard.dataset.path;
  const openBtn = firstCard.children.find(c => String(c.className).includes("trkBrowseHomeOpen"));
  openBtn.click();
  await new Promise(r => setTimeout(r, 0));
  assert(B2c.state().path === firstPath, `カードからフォルダーを開ける: ${B2c.state().path}`);
  assert(B2c.isOpen(), "開いたあとも画面は出たまま");

  /* ★ ボタンで、いまのフォルダーをお気に入りから外す／戻す */
  const favBtn = document.getElementById("trkBrowseFavBtn");
  assert(favBtn && favBtn.textContent === "★", "いまのフォルダーはお気に入り（★）");
  favBtn.click();
  assert(!B2c.isFav(firstPath) && favBtn.textContent === "☆", "★ で外せる");
  favBtn.click();
  assert(B2c.isFav(firstPath) && favBtn.textContent === "★", "☆ で戻せる");

  /* 消えたフォルダーのカードは、押したときに片付ける（毎回失敗させない） */
  B2c.addFav({ path: "/gone/nowhere", name: "消えた場所" });
  B2c.home();
  const goneCard = document.getElementById("trkBrowseList").children
    .filter(c => String(c.className).includes("trkBrowseHomeCard") && c.dataset.path === "/gone/nowhere")[0];
  assert(!!goneCard, "消えた場所のカードがある（前提）");
  globalThis.Capacitor.Plugins.TrkLibrary.listDir = async ({ path }) => {
    if (path === "/gone/nowhere") throw new Error("ENOENT");
    return { path, name: "x", dirs: [], files: [] };
  };
  goneCard.children.find(c => String(c.className).includes("trkBrowseHomeOpen")).click();
  await new Promise(r => setTimeout(r, 0));
  assert(!B2c.isFav("/gone/nowhere"), "開けない場所はお気に入りから外れる");
  assert(B2c.state().home === true, "そのままホームに戻る");

  /* ← でホームへ戻る（ルート一覧へ飛ばない） */
  B2c.home();
  const hCard = document.getElementById("trkBrowseList").children
    .filter(c => String(c.className).includes("trkBrowseHomeCard") && c.dataset.path)[0];
  hCard.children.find(c => String(c.className).includes("trkBrowseHomeOpen")).click();
  await new Promise(r => setTimeout(r, 0));
  assert(B2c.state().path === hCard.dataset.path, "ホームのカードから開ける");
  document.getElementById("trkBrowseBack").click();
  await new Promise(r => setTimeout(r, 0));
  assert(B2c.state().home === true && B2c.isOpen(), `← でホームへ戻る（閉じない）: ${JSON.stringify(B2c.state())}`);

  /* 戻る：ホームから来たときは、まずホームへ（閉じない） */
  document.getElementById("trkBrowseHomeBtn").click();
  assert(B2c.state().path === "" && B2c.isOpen(), "🏠 でホームへ戻れる");

  /* スワイプで削除（左へ 120px） */
  const card2 = document.getElementById("trkBrowseList").children
    .filter(c => String(c.className).includes("trkBrowseHomeCard"))[3];
  const path2 = card2.dataset.path;
  const open2 = card2.children.find(c => String(c.className).includes("trkBrowseHomeOpen"));
  const fire = (type, x, y, id) => { for (const fn of (open2.listeners[type] || [])) fn({ pointerId: id || 1, pointerType: "touch", clientX: x, clientY: y }); };
  fire("pointerdown", 300, 100);
  fire("pointermove", 280, 102);
  fire("pointermove", 170, 104);
  fire("pointerup", 170, 104);
  assert(!B2c.isFav(path2), `横スワイプでお気に入りから外れる: ${path2}`);

  /* 縦スワイプでは消えない（スクロールを邪魔しない） */
  const card3 = document.getElementById("trkBrowseList").children
    .filter(c => String(c.className).includes("trkBrowseHomeCard"))[2];
  const path3 = card3.dataset.path;
  const open3 = card3.children.find(c => String(c.className).includes("trkBrowseHomeOpen"));
  const fire3 = (type, x, y) => { for (const fn of (open3.listeners[type] || [])) fn({ pointerId: 2, pointerType: "touch", clientX: x, clientY: y }); };
  fire3("pointerdown", 300, 100);
  fire3("pointermove", 298, 40);
  fire3("pointerup", 298, 40);
  assert(B2c.isFav(path3), "縦に動かしたときは消さない（スクロール優先）");
  B2c.close();

  /* ここから先のテスト（下の階層の検索）は、作り直したまっさらな状態で続ける */
  for (const n of document.querySelectorAll("*")) {
    if (!n.id) continue;
    n.textContent = ""; n.hidden = true; n.id = "";
  }
  localStorage.removeItem("trk_apk_browse_favs");
  delete globalThis.TrkBrowse;
  (0, eval)(readFileSync(join(root, "apk", "js", "apk-browse.js"), "utf8"));
  B = globalThis.TrkBrowse;

  /* ---- 下の階層まで検索 ---- */
  const deepCalls = [];
  const tree = {
    "/0/Download": {
      files: [
        { name: "曲A.mp3", uri: "u:/0/Download/曲A.mp3", size: 10, mime: "audio/mpeg" },
        { name: "readme.txt", uri: "u:/0/Download/readme.txt", size: 1 }
      ],
      dirs: [{ name: "sub", path: "/0/Download/sub", uri: "u:/0/Download/sub", count: 2 }]
    },
    "/0/Download/sub": {
      files: [
        { name: "曲B.flac", uri: "u:/0/Download/sub/曲B.flac", size: 20, mime: "audio/flac" },
        { name: "曲C.mkv", uri: "u:/0/Download/sub/曲C.mkv", size: 30, mime: "video/x-matroska" }
      ],
      dirs: [{ name: "deep", path: "/0/Download/sub/deep", uri: "u:/0/Download/sub/deep", count: 1 }]
    },
    "/0/Download/sub/deep": {
      files: [{ name: "曲D.mp3", uri: "u:/0/Download/sub/deep/曲D.mp3", size: 40, mime: "audio/mpeg" }],
      dirs: []
    }
  };
  globalThis.Capacitor.Plugins.TrkLibrary.listDir = async ({ path }) => {
    deepCalls.push(path);
    return Object.assign({ path, name: path.split("/").pop(), dirs: [], files: [] }, tree[path] || {});
  };
  await B.open({});
  await B.search("曲", { deep: false });      /* まずはフォルダー内だけ（ルートなので 0 件） */
  assert(B.state().query === "曲" && B.history()[0] === "曲", "検索すると履歴に入る");

  /* フォルダーを開いてから、下の階層まで検索 */
  const lib2 = globalThis.Capacitor.Plugins.TrkLibrary;
  lib2.listRoots = async () => ({ allFiles: true, roots: [{ id: "primary", name: "内部メモリ", path: "/0", uri: "u:/0" }] });
  localStorage.removeItem("trk_apk_browse_dir");     /* 「前回のフォルダー」は今回のテストでは使わない */
  B.setQuery("");                              /* 前のテストの検索語を消す（ルート一覧は空に見えないように） */
  /* お気に入りがいっぱいだとホームから始まる。このテストは「端末のルート」から始めたい。
     ホーム経由の「端末」行から内部メモリを開く（利用者と同じ道）。 */
  await B.open({ home: false });
  B.home();                                    /* ホーム（お気に入り）から「端末」へ入る＝利用者と同じ道 */
  document.getElementById("trkBrowseList").children
    .filter(c => String(c.className).includes("trkBrowseHomeRoots"))[0].click();
  await new Promise(r => setTimeout(r, 0));
  const rows = document.getElementById("trkBrowseList").children.filter(c => c.className.includes("trkBrowseRow") && !c.className.includes("HomeRoots"));
  assert(rows.length === 1, `ルート一覧に 1 行（内部メモリ）: ${rows.length}`);
  rows[0].click();
                            /* 内部メモリを開く → 中の一覧（空） */
  await new Promise(r => setTimeout(r, 0));    /* openDir は async（click は待てないので 1 tick 待つ） */
  assert(B.state().path === "/0", "フォルダーを開ける");

  /* 既定は「前回の設定」— このテストでは localStorage が空なので既定オフ */
  assert(B.state().deep === false, `「下も探す」は既定オフ: ${B.state().deep}`);
  document.getElementById("trkBrowseDeepBtn").click();
  assert(B.state().deep === true, "ボタンで「下も探す」をオンにできる");
  const t = tree;
  lib2.listDir = async ({ path }) => {
    deepCalls.push(path);
    if (path === "/0") return { path, name: "内部メモリ", dirs: [{ name: "Download", path: "/0/Download", uri: "u:/0/Download", count: 2 }], files: [] };
    return Object.assign({ path, name: path.split("/").pop(), dirs: [], files: [] }, t[path] || {});
  };
  await B.search("曲", { deep: true });
  const info = B.deepInfo();
  assert(info.busy === false, "下の階層の検索が終わる");
  assert(info.query === "曲", `下の階層の結果が検索語に紐づく: ${info.query}`);
  assert(info.files === 4, `下の階層で「曲」に当たる 4 件（曲A〜D。readme は名前が違う）: ${info.files}`);
  assert(deepCalls.includes("/0/Download/sub/deep"), "さらに下の階層まで辿る");
  assert(B.state().deep === true, "「下も探す」がオン");

  /* 絞り込み（動画）と組み合わせても効く */
  B.setKind("video");
  await B.search("曲", { deep: true });
  assert(B.deepInfo().files === 1, "種類の絞り込みは下の階層の結果にも効く");
  B.setKind("all");

  await B.search("曲", { deep: true });   /* 種類を all に戻したので、もう一度 */
  /* 結果の行は「場所」を持っていて、押せばそのフォルダーへ移れる */
  const deepRows = document.getElementById("trkBrowseList").children
    .filter(c => String(c.id || "") === "" && String(c.className || "").includes("trkBrowseRow"));
  assert(deepRows.length >= 3, `下の階層の結果が一覧に出る: ${deepRows.length}`);
  const withPath = deepRows.filter(r => String(r.title || "").includes("/0/Download"));
  assert(withPath.length >= 3, `結果の行にフォルダーの場所が入っている: ${withPath.length} / ${deepRows.length}`);

  /* ---- 検索結果のキャッシュ（2 回目を速く・M4.0） ---- */
  B.clearCache();
  const calls1 = [];
  const rootListing = { path: "/0", name: "内部メモリ", dirs: [{ name: "Download", path: "/0/Download", uri: "u:/0/Download", count: 2 }], files: [] };
  lib2.listDir = async ({ path }) => {
    calls1.push(path);
    if (path === "/0") return rootListing;
    return Object.assign({ path, name: path.split("/").pop(), dirs: [], files: [] }, tree[path] || {});
  };
  const n1 = B.nav().listDir;
  await B.search("曲", { deep: true });
  const firstCallCount = B.nav().listDir - n1;
  assert(firstCallCount > 0 && !B.deepInfo().cached, `1 回目は実際に舐める: ${firstCallCount}`);
  const info1 = B.deepInfo();
  assert(info1.files === 4, `1 回目の結果: ${info1.files}`);
  assert(JSON.parse(localStorage.getItem("trk_apk_browse_cache") || "{}").dirs, "探した内容を覚える");

  /* 2 回目：ネイティブを呼ばずに同じ答え */
  calls1.length = 0;
  await B.search("曲", { deep: true });
  const info2 = B.deepInfo();
  assert(calls1.length === 0, `2 回目はネイティブを呼ばない: ${calls1.length}`);
  assert(info2.files === 4 && info2.cached > 0, `2 回目も同じ答えをすぐ返す: ${info2.files} / 覚えていた ${info2.cached}`);
  assert(B.cacheInfo().dirs >= 3, `覚えているフォルダー数: ${B.cacheInfo().dirs}`);
  /* 絞り込みは、覚えた結果にも効く */
  B.setKind("video");
  await B.search("曲", { deep: true });
  assert(B.deepInfo().files === 1, `2 回目も絞り込みが効く: ${B.deepInfo().files}`);
  B.setKind("all");

  /* 中身が変わったら（更新日時が変わったら）覚え直す＝増えたファイルが出る */
  tree["/0/Download"].files.push({ name: "曲E.mp3", uri: "u:/0/Download/曲E.mp3", size: 50, mime: "audio/mpeg" });
  tree["/0/Download"].modified = 999;
  /* フォルダーを開き直すと気づく（更新日時を見ている） */
  lib2.listDir = async ({ path }) => {
    if (path === "/0") return rootListing;
    return Object.assign({ path, name: path.split("/").pop(), dirs: [], files: [] }, tree[path] || {});
  };
  await B.open({ home: false, remember: "/0/Download" });
  await new Promise(r => setTimeout(r, 0));
  await B.search("曲", { deep: true });
  assert(B.deepInfo().files === 5, `増えたファイルも出る（覚え直す）: ${B.deepInfo().files}`);

  /* 期限切れ（10 分）は使わない */
  const rawCache = JSON.parse(localStorage.getItem("trk_apk_browse_cache") || "{}");
  rawCache.at = Date.now() - 11 * 60 * 1000;
  localStorage.setItem("trk_apk_browse_cache", JSON.stringify(rawCache));
  B.clearCache();
  assert(B.cacheInfo().fresh === false && B.cacheInfo().dirs === 0, "捨てられる");
  let calledAfterClear = 0;
  lib2.listDir = async ({ path }) => {
    calledAfterClear++;
    if (path === "/0") return rootListing;
    return Object.assign({ path, name: "x", dirs: [], files: [] }, tree[path] || {});
  };
  await B.search("曲", { deep: true });
  assert(calledAfterClear > 0, "捨てたあとは舐め直す");

  /* やめる（キャンセル）が効く：次のフォルダーで止まる（覚えている分は捨てて、素の状態で試す） */
  B.clearCache();
  let slowCalls = 0;
  lib2.listDir = async ({ path }) => {
    slowCalls++;
    await new Promise(r => setTimeout(r, 5));
    return { path, name: "x", dirs: [{ name: "n" + slowCalls, path: path + "/n" + slowCalls, uri: "u" + slowCalls, count: 1 }], files: [] };
  };
  const running = B.search("無い", { deep: true });
  await new Promise(r => setTimeout(r, 20));
  const beforeCancel = B.deepInfo().scanned;
  overlay = document.getElementById("trkBrowse");
  const over2 = overlay.children.find(c => c.className.includes("trkBrowseList"));
  for (const c of over2.children) {
    if (c.className.includes("trkBrowseDeepHead")) {
      const stop = c.querySelector(".trkBrowseDeepStop");
      if (stop) stop.click();
    }
  }
  await running;
  assert(B.deepInfo().busy === false, "「やめる」で下の階層の検索を止められる");
  assert(slowCalls >= 2, "止めるまでは探している");
  B.close();
}

/* スキン CSS の実在と、JS のスキン一覧の一致（片方だけ足して「出ない」を防ぐ） */
{
  const cssDir = join(root, "apk", "skins");
  const cssFiles = readdirSync(cssDir).filter(f => f.endsWith(".css")).map(f => f.replace(/\.css$/, ""));
  const js = readFileSync(join(root, "apk", "js", "apk-browse.js"), "utf8");
  const ids = [...js.matchAll(/id:\s*"([a-z]+)",\s*name:/g)].map(m => m[1]);
  assert(cssFiles.length >= 7, "apk/skins に 7 種類以上のスキンがある");
  for (const id of ids) assert(cssFiles.includes(id), `内蔵スキン ${id} の CSS がある`);
  for (const f of cssFiles) assert(ids.includes(f), `スキン ${f}.css が JS の一覧にある（選べる）`);
  assert(readFileSync(join(cssDir, "hacker.css"), "utf8").includes("--trk-browse-font"), "等幅スキンは書体も変える");
  const stage = readFileSync(join(root, "tools", "prepare-mobile-web.mjs"), "utf8");
  assert(/skins\/\$\{f\}/.test(stage) && /Injected \$\{missing.length\} skin/.test(stage),
    "staging がスキンの CSS を index.html に読み込ませる");
  assert(stage.includes("apk-browse.js"), "staging が apk-browse.js を読み込ませる（apk-ux より先）");
}



/* ============ 2026-11-28（M3.8）: スキンをアプリ全体へ ============ */
{
  const docEl = { dataset: {}, style: { props: {}, setProperty(k, v) { this.props[k] = v; }, getPropertyValue(k) { return this.props[k] || ""; }, removeProperty(k) { delete this.props[k]; } } };
  globalThis.document.documentElement = docEl;
  delete globalThis.TrkSkin;
  const skinSrc = readFileSync(join(root, "apk", "js", "apk-skin.js"), "utf8");
  (0, eval)(skinSrc);
  const S = globalThis.TrkSkin;
  assert(!!S && S.version === 1, "apk-skin.js が TrkSkin を公開");
  assert(S.themes().length === 7, "7 種類のスキンを全体にも当てられる");
  assert(S.current() === "off", "既定は上流の見た目のまま（勝手に変えない）");

  S.apply("paper");
  assert(S.current() === "paper", "全体のスキンを選べる");
  const a = S.applied();
  assert(a.skin === "paper" && a.bg === "#f6f1e6", `上流の --ui-bg を実際に上書きする: ${a.bg}`);
  assert(docEl.style.props["--ui-text"] === "#241f19", "文字色も上流の変数で差し替える");
  assert(localStorage.getItem("trk_apk_skin_all") === "paper", "選んだスキンを覚える");

  S.apply("hacker");
  assert(docEl.style.props["--font"].includes("monospace"), "端末スキンは書体も等幅にする");
  S.apply("night");
  assert(!docEl.style.props["--font"], "別のスキンにすると書体の上書きは消える");

  S.apply("off");
  assert(S.current() === "off" && !docEl.dataset.trkSkin, "「元の見た目」で上流の変数を外す");
  assert(!docEl.style.props["--ui-bg"], "上書きした変数を消す（上流の CSS に戻る）");

  /* ブラウズ画面のスキンを全体に広げる */
  if (globalThis.TrkBrowse) {
    globalThis.TrkBrowse.applySkin("forest");
    S.useBrowseSkinEverywhere();
    assert(S.current() === "forest", "ブラウズのスキンを全体に広げられる");
    assert(globalThis.TrkBrowse.skin() === "forest", "ブラウズ画面も同じスキンのまま");
    S.apply("off");
    globalThis.TrkBrowse.applySkin("night");
  }

  /* スキンの CSS と JS の食い違いが無いこと（全体用の themes と skins/*.css） */
  const cssFiles = readdirSync(join(root, "apk", "skins")).filter(f => f.endsWith(".css")).map(f => f.replace(/\.css$/, "")).sort();
  assert(cssFiles.join(",") === S.themes().slice().sort().join(","),
    `skins/*.css と TrkSkin.themes() が同じ: ${cssFiles.join(",")} / ${S.themes().join(",")}`);
  const stageJs = readFileSync(join(root, "tools", "prepare-mobile-web.mjs"), "utf8");
  assert(stageJs.includes("apk-skin.js"), "staging が apk-skin.js を読み込ませる");
}

/* ============ 2026-12-17: イヤホン操作のゲーム開始防止・長押しシークの外制限 ============ */
{
  /* TrkApkUiPrefs に新しいキーがある */
  const P = globalThis.TrkApkUiPrefs;
  assert(P && typeof P.noAutoGameFromHw === "boolean", "noAutoGameFromHw が TrkApkUiPrefs にある");
  assert(P && typeof P.holdSeekOutside === "boolean", "holdSeekOutside が TrkApkUiPrefs にある");
  assert(P.noAutoGameFromHw === true, "noAutoGameFromHw の既定は true（ゲームを始めない）");
  assert(P.holdSeekOutside === false, "holdSeekOutside の既定は false（プレイヤー外では長押しシークを使わない）");

  /* 設定の保存・読み込み */
  P.set("noAutoGameFromHw", false);
  assert(localStorage.getItem("trk_apk_no_auto_game_from_hw") === "0", "noAutoGameFromHw を OFF で保存");
  P.set("noAutoGameFromHw", true);
  assert(localStorage.getItem("trk_apk_no_auto_game_from_hw") === "1", "noAutoGameFromHw を ON で保存");
  P.set("holdSeekOutside", true);
  assert(localStorage.getItem("trk_apk_hold_seek_outside") === "1", "holdSeekOutside を ON で保存");
  P.set("holdSeekOutside", false);
  assert(localStorage.getItem("trk_apk_hold_seek_outside") === "0", "holdSeekOutside を OFF で保存");

  /* ステージング後のファイルに新しい関数がある */
  const playerStaged = readFileSync(join(root, "mobile-web", "js", "media-player-mode.js"), "utf8");
  assert(playerStaged.includes("apkSessionSongNoAuto"), "media-player-mode.js に apkSessionSongNoAuto がある");
  assert(playerStaged.includes("noAutoGameFromHw"), "media-player-mode.js が noAutoGameFromHw を参照");
  assert(playerStaged.includes("apkSessionSongNoAuto(-1)"), "previoustrack が apkSessionSongNoAuto を使う");
  assert(playerStaged.includes("apkSessionSongNoAuto(1)"), "nexttrack が apkSessionSongNoAuto を使う");
  /* autoPlay を呼ばないことを確認（コメントは除く） */
  const noAutoBody = playerStaged.match(/async function apkSessionSongNoAuto\(dir\)[\s\S]*?\n\}/);
  assert(noAutoBody && !noAutoBody[0].includes("startGame"), "apkSessionSongNoAuto は startGame を呼ばない");
  assert(noAutoBody && !noAutoBody[0].includes("core.settings.autoPlay"), "apkSessionSongNoAuto は autoPlay 設定を参照しない");

  const dockStaged = readFileSync(join(root, "mobile-web", "js", "fx-dock.js"), "utf8");
  assert(dockStaged.includes("apkGoNextNoAuto"), "fx-dock.js に apkGoNextNoAuto がある");
  assert(dockStaged.includes("noAutoGameFromHw"), "fx-dock.js が noAutoGameFromHw を参照");

  const videoMaxStaged = readFileSync(join(root, "mobile-web", "js", "video-max.js"), "utf8");
  assert(videoMaxStaged.includes("holdSeekOutside"), "video-max.js が holdSeekOutside を参照");
  /* holdSeekAllowed（trk330 の上流の関数を APK の設定へつなぎ替えたもの）を実際に評価する：
     プレイヤー内は holdSeek、プレイヤー外は holdSeekOutside だけで決まる */
  const holdLine = videoMaxStaged.match(/const holdSeekAllowed = \(\) => [^\n]+;/);
  assert(holdLine && holdLine[0].includes("TrkApkUiPrefs"), "holdSeekAllowed が TrkApkUiPrefs を見る");
  if (holdLine) {
    const evalHold = (inPlayer, holdSeek, holdSeekOutside) => {
      const fakeWindow = { _trkMediaPlayerMode: inPlayer, TrkApkUiPrefs: { holdSeek, holdSeekOutside } };
      const core = { settings: { videoMaxHoldSeek: true } };   /* 上流の設定は効かないこと */
      return new Function("window", "core", `${holdLine[0]}\nreturn holdSeekAllowed();`)(fakeWindow, core);
    };
    assert(evalHold(true, false, true) === false, "プレイヤー内：holdSeek OFF なら長押し不可（上流の設定や Outside には左右されない）");
    assert(evalHold(true, true, false) === true, "プレイヤー内：holdSeek ON なら長押し可");
    assert(evalHold(false, true, false) === false, "プレイヤー外：holdSeekOutside OFF（既定）なら長押し不可");
    assert(evalHold(false, false, true) === true, "プレイヤー外：holdSeekOutside ON なら長押し可");
  }
  /* 上流の同じ意味の欄（trk330）は staged copy から外れていること（欄が 2 つ並ばない） */
  const stagedIndex = readFileSync(join(root, "mobile-web", "index.html"), "utf8");
  assert(stagedIndex.includes('<select id="libSort"'), "上流のライブラリ並べ替え欄が staged HTML にある");
  assert(stagedIndex.includes('data-i18n="sortAdded"') && stagedIndex.includes('data-i18n="sortDuration"'), "追加日・長さ順の選択肢が staged HTML にある");
  assert((stagedIndex.match(/id="libSortOrderBtn"/g) || []).length === 1, "昇順・降順ボタンは 1 つだけ");
  const fontsSummary = '<summary data-i18n="secFontsLogos"></summary>';
  assert(stagedIndex.split(fontsSummary).length === 2, "書体と題字パネルは 1 つだけ");
  const fontsAt = stagedIndex.indexOf(fontsSummary);
  const fontsPanelStart = fontsAt < 0 ? -1 : stagedIndex.lastIndexOf("<details", fontsAt);
  const fontsPanelEnd = fontsAt < 0 ? -1 : stagedIndex.indexOf("</details>", fontsAt);
  assert(fontsPanelStart >= 0 && fontsPanelEnd > fontsAt && stagedIndex.slice(fontsPanelStart, fontsPanelEnd).includes('id="typoPairing"'), "書体コントロールは書体と題字パネル内にある");
  const stagedRegistry = join(root, "mobile-web", "data", "re-modern-registry.json");
  assert(existsSync(stagedRegistry), "re-modern 登録簿が mobile staging にある");
  JSON.parse(readFileSync(stagedRegistry, "utf8"));
  for (const id of ["effectsNow", "videoMaxHoldSeek", "playerExitEffects"]) {
    assert(!stagedIndex.includes(`id="${id}"`), `上流の ${id} 欄は APK では出さない`);
  }
  assert((stagedIndex.match(/id="trkApkCompactEffects"/g) || []).length === 1, "簡略操作の欄は 1 つだけ");
  const shellStaged = readFileSync(join(root, "mobile-web", "js", "mobile-shell.js"), "utf8");
  assert(shellStaged.includes("!(window.TrkApkUiPrefs && window.TrkApkUiPrefs.compactEffects)"), "エフェクトへの移動は compactEffects で切り替える");
  assert(shellStaged.includes("!!(window.TrkApkUiPrefs && window.TrkApkUiPrefs.effectsNow)"), "通常タブの曲名・再生は effectsNow で切り替える");
  assert(!shellStaged.includes("core.settings.playerExitEffects !== false"), "上流の playerExitEffects はもう見ない");

  /* apk-ux.js に新しい設定の UI がある */
  const uxSrc = readFileSync(join(root, "apk", "js", "apk-ux.js"), "utf8");
  assert(uxSrc.includes("noAutoGameFromHw"), "apk-ux.js に noAutoGameFromHw の UI がある");
  assert(uxSrc.includes("holdSeekOutside"), "apk-ux.js に holdSeekOutside の UI がある");
}

/* ============ 2026-12-17: bugcheck コマンド ============ */
{
  const presetsSrc = readFileSync(join(root, "apk", "js", "apk-presets.js"), "utf8");
  assert(presetsSrc.includes("function bugcheck"), "apk-presets.js に bugcheck 関数がある");
  assert(presetsSrc.includes("bugcheck uri"), "bugcheck uri コマンドがある");
  assert(presetsSrc.includes("bugcheck transcode"), "bugcheck transcode コマンドがある");
  assert(presetsSrc.includes("bugcheck cache"), "bugcheck cache コマンドがある");
  assert(presetsSrc.includes("bugcheck permissions"), "bugcheck permissions コマンドがある");
  assert(presetsSrc.includes("bugcheck logs"), "bugcheck logs コマンドがある");

  const bridgeSrc = readFileSync(join(root, "apk", "js", "native-bridge.js"), "utf8");
  assert(bridgeSrc.includes("__trkRecentErrors"), "native-bridge.js にエラー追跡がある");
}

console.log(failed ? `\n${failed} test(s) FAILED` : "\nall tests passed");
process.exit(failed ? 1 : 0);