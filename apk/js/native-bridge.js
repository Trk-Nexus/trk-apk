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

  const MAX_MATERIALIZE = 96 * 1024 * 1024;   /* 「💾 端末に残す」ON 時に実体化する上限 */
  const MAX_BRIDGE_READ = 32 * 1024 * 1024;   /* arrayBuffer/text の1回上限 */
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

  /* ================= 共通：ブリッジ越しのファイル読み取り ================= */

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function readAllBytes(uri, sizeHint) {
    const native = trkNative();
    if (!native) throw new Error("TrkFiles unavailable");
    const parts = [];
    let offset = 0;
    for (;;) {
      const res = await native.readFile({ uri, offset, length: CHUNK });
      const chunk = b64ToBytes(res.data || "");
      parts.push(chunk);
      offset += chunk.length;
      if (res.eof || chunk.length === 0) break;
      if (sizeHint > 0 && offset >= sizeHint) break;
      if (offset > MAX_BRIDGE_READ) throw new Error("file too large for bridge read");
    }
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let pos = 0;
    for (const p of parts) {
      out.set(p, pos);
      pos += p.length;
    }
    return out;
  }

  function playbackUrl(uri, mime) {
    return `${location.origin}/trk-file?u=${encodeURIComponent(uri)}&m=${encodeURIComponent(mime || "")}`;
  }

  /* ================= 走査キャッシュ ================= */

  const treeCache = new Map();

  async function getTree(treeUri) {
    const hit = treeCache.get(treeUri);
    const now = Date.now();
    if (hit && now - hit.at < TREE_TTL) return hit.tree;
    const native = trkNative();
    if (!native) throw new Error("TrkFiles unavailable");
    const tree = await native.scanFolder({ uri: treeUri });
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
      }
    });
  }

  /* ================= ファイル（遅延＝再生は URL 直行／保存 ON は実体化） ================= */

  function keepSharedOn() {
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
    const type = entry.mime || "";
    if (keepSharedOn() && size > 0 && size <= MAX_MATERIALIZE) {
      const bytes = await readAllBytes(entry.uri, size);
      return new File([bytes], name, { type, lastModified: Date.now() });
    }
    /* 既定：中身は読まない。name/size/type と URI だけを持つ（保存もここだけ保存される） */
    return { name, size, type, lastModified: Date.now(), __trkNativeFile: entry.uri };
  }

  async function fileArrayBuffer(self) {
    const size = Math.max(0, Number(self.size) || 0);
    if (size > MAX_BRIDGE_READ) throw new Error("file too large for bridge read");
    const bytes = await readAllBytes(self.__trkNativeFile, size || 0);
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

  /* Blob.slice 相当。studyIsBlob など「存在チェック」は通しつつ、
     実際に中身を切る要求は（遅延 File には中身が無いため）明示的に拒否する。
     画像表示は URL.createObjectURL パッチが先に返るので slice は呼ばれない。 */
  function fileSlice(self, start, end, type) {
    const size = Math.max(0, Number(self.size) || 0);
    const s = Math.max(0, Math.min(size, Number(start) || 0));
    const e = end === undefined || end === null ? size : Math.max(s, Math.min(size, Number(end)));
    if (e <= s) return { size: 0, type: type || self.type || "", __trkNativeFile: null };
    const err = new Error("slice() of a native-backed file is not supported (read via arrayBuffer()/text())");
    err.name = "NotSupportedError";
    throw err;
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
  defineMarkerMethod("__trkNativeDir", "queryPermission", async () => "granted");
  defineMarkerMethod("__trkNativeDir", "requestPermission", async () => "granted");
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
    window.showDirectoryPicker = async function () {
      const native = trkNative();
      if (!native) {
        const e = new Error("TrkFiles unavailable");
        e.name = "NotSupportedError";
        throw e;
      }
      const res = await native.pickFolder();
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
    }
  };
})();
