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
import { readFileSync } from "node:fs";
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
      async addListener(name, cb) { this.calls.push(["addListener", name]); this.stateCb = cb; return { remove() {} }; }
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

console.log(failed ? `\n${failed} test(s) FAILED` : "\nall tests passed");
process.exit(failed ? 1 : 0);
