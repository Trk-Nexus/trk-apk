<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# M2 技術記録 — ネイティブブリッジと「再起動時の確認を消す」

- 日付：2026-11-28
- 状態：**実装済み（PR 済）・実機確認待ち**
- 権限の正本：[`PERMISSIONS.md`](PERMISSIONS.md)／計画：[`ROADMAP.md`](ROADMAP.md)

## 1. 課題

Web 版のフォルダ共有は File System Access API（`showDirectoryPicker` / `queryPermission`）。
Capacitor の WebView には `showDirectoryPicker` が無く、上流は `<input type=file>`（今回のみ）に
退化する。許可が切れると起動ごとに「1回タップ」の確認が返ってくる。

## 2. スパイク：WebView からローカル音源を読む経路（結論つき）

| 案 | 結果 |
| --- | --- |
| (a) blob に全件読み込み | ✗ 大容量でメモリが積む（100MB 曲を全件保持） |
| (b) ローカル HTTP サーバ | △ ページは `https://localhost` → `http://127.0.0.1` は混合コンテンツ。`allowMixedContent` 依存＋オリジンが違い WebAudio（MediaElementSource）が無音になる恐れ |
| **(c) 同オリジンの `shouldInterceptRequest` 配信（採用）** | ✓ Capacitor が公式に `Bridge.setWebViewClient()` を公開。`BridgeWebViewClient` を継承して `/trk-file` だけ自前配信すれば、**CORS・混合コンテンツ・オリジン問題が全部消える**。Range 対応でシークも可 |

### 採用構成

```
<audio src="https://localhost/trk-file?u=<encodeURIComponent(content://…/track.mp3)>&m=audio/mpeg">
        │
        ▼
TrkFileWebViewClient.shouldInterceptRequest（Capacitor のクライアントを継承）
        │ /trk-file なら自前、それ以外は super（アプリ資産の配信）へ委譲
        ▼
TrkFileServer：ContentResolver / FileInputStream から Range（206）付きでストリーム配信
```

- `shouldInterceptRequest` はバックグラウンドスレッド → 同期 I/O 可
- アプリと同じオリジン → `createMediaElementSource`（エフェクト・スペクトラム）もそのまま動く

## 3. 実装したもの

### ネイティブ（`android/app/src/main/java/com/trk/agrg/`）

| ファイル | 内容 |
| --- | --- |
| `TrkFilesPlugin.java` | `TrkFiles` プラグイン。全ファイルアクセス（確認/要求＝設定画面へ1回）、通知（確認/要求＝初回1回）、SAF フォルダ選択＋`takePersistableUriPermission`（永続化）、ツリー走査（上限 深さ8・3000件＝上流の walk と同じ規約で `rel` を返す）、ブリッジ読み取り（2MB 刻み・1回上限4MB） |
| `TrkFileWebViewClient.java` | Capacitor のクライアントを継承し `/trk-file` だけ横取り |
| `TrkFileServer.java` | Range（単一レンジ）対応のストリーム配信・MIME 推定・HEAD 対応 |
| `MainActivity.java` | `registerPlugin(TrkFilesPlugin.class)` |

### JS（`apk/js/native-bridge.js` — 上流は一切書き換えずオーバーレイ＋script 注入のみ）

1. **`window.showDirectoryPicker` をネイティブ実装で定義**
   （`tools/prepare-mobile-web.mjs` が `js/shared-folders.js` の**前**へ script を注入。
   `library.js` の `canPickDir` は load 時の有無に依存するため）
2. **ハンドル／File＝データだけのプレーンオブジェクト＋マーカー付き `Object.prototype` ゲット**
   - マーカーは `__trkNativeDir` / `__trkNativeFileEntry` / `__trkNativeFile`（自分のプロパティ＝**structured clone を生き延びる**）
   - メソッド（`values`・`queryPermission`・`getFile`・`arrayBuffer` …）はゲットから供給
   - → IndexedDB に保存されたフォルダ登録簿も**復元後そのまま動く**（関数は保存されないが文字列マーカーは残る）
3. **`URL.createObjectURL` をパッチ**：`__trkNativeFile` を見たら `/trk-file` URL を返す
   （`media.js` の `core.mediaURL = URL.createObjectURL(playbackFile)` がこれに乗る）
4. `window.TrkNative`：`status()`（全ファイル/通知/登録フォルダの黙っての確認）、各 API のファサード
5. **遅延 File の方針**：既定は中身を読まない（name/size/type/uri のみ）＝スキャンが軽い。
   「💾 端末に残す（`libKeepShared`）」ON のときだけ getFile で実体化（保存元の仕様がそう要求するため）

### 再起動フロー（受け入れ条件そのもの）

```
初回：共有タップ → SAF ピッカー（システム確認1回）→ takePersistableUriPermission → IDB に登録
再起動：restoreSharedFolders → folderPermissionOf(h) === "granted"（ネイティブは即 granted）
        → plan === "scan" → 値取り・曲リスト復元 ＝ **確認ダイアログゼロ**
```

## 4. 既知の制限（次の作業で潰す／許容）

| 項目 | 状態 |
| --- | --- |
| 実機での初回〜再起動の確認 | **未検証**（[Issue #2](https://github.com/Trk-Nexus/trk-apk/issues/2)） |
| 「共有をやめる」で OS 側の永続許可を手放すか | JS 側の登録簿消去のみ（OS grant は残る）。必要なら `TrkNative.removeFolder` を呼ぶUIを上流に相談 |
| 「💾 端末に残す」＋ 96MB 超の曲 | 実体化せず遅延のまま → 保存時の内容が壊れる恐れ（上限は上流の SHARED_MB と合わせて再検討） |
| `slice()` | **M2.5 で解消**：開始オフセットを持つ遅延オブジェクトを返し、`arrayBuffer()` がそこから読む（プローブ・解析キャッシュ鍵・タグ抽出が動く） |
| 全ファイルアクセス時の「ピッカー無し自動ルート」（VLC 風 Music 自動検出） | **M2-2**（API 実装済・UI/文言は上流依存） |
| 通知（M3 のメディア通知） | API 実装済・呼び出しは未（M3） |

## 5. 触ったファイル

| ファイル | 内容 |
| --- | --- |
| `android/.../TrkFilesPlugin.java`・`TrkFileWebViewClient.java`・`TrkFileServer.java`・`MainActivity.java` | ネイティブ |
| `apk/js/native-bridge.js` | JS ブリッジ（オーバーレイ） |
| `tools/prepare-mobile-web.mjs` | staged `index.html` への script 注入 |
| `docs/M2-BRIDGE.md`（本ファイル）・`docs/ROADMAP.md`・`docs/PERMISSIONS.md` | 記録 |

## 6. M2.5 不具合（2026-11-28 実機報告）：共有曲だけ再生できない

**症状**：「ミュージックフォルダを共有」で登録した曲をメディアプレーヤーモードで開くと
「この曲を再生できませんでした（形式かファイルを確認してください）」。
「曲ファイルを追加」の曲は再生できる（＝ `content://` の読み取り自体は動く）。

**主因 — Service Worker による吸い込み**：

1. 上流 `sw.js` の fetch ハンドラは、オリジンとパスが scope 内のあらゆる GET を `respondWith` で拾う。
2. ページ（`https://localhost`）は SW に制御されており、`/trk-file` はその scope（ルート）に含まれる。
3. SW 内部の `fetch()` は Capacitor の `ServiceWorkerClient`（`resolveServiceWorkerRequests` 既定 **true**、
   `Bridge.java` の `loadWebView()`）に流れ、**`WebViewLocalServer`（アプリ資産の配信）に到達**する。
4. すると `/trk-file` は自前の `TrkFileWebViewClient` → `TrkFileServer` に**一切届かない** →
   ローカルサーバは未知パスを応答できず、メディアは読み込み失敗になる。

**対策（`apk/js/native-bridge.js`）**：

- `navigator.serviceWorker.register` を起動時に `Promise.reject` へ差し替え
  （`sw-update.js` は `.catch(() => {})` で拾うので安全）。
- 既存の登録を `unregister` し、制御中のページはリロード1回でコントローラを外す
  （`sessionStorage.trkSwEvicted` でループ防止）。リロード後は登録が無いので二度目は走らない。
- APK のアセットは Capacitor がローカル配信するので SW は不要。オフライン・
  share-target も APK では未使用（将来の共有受け取りは Android インテント側で実装する）。

**副因（併併発しうる別バグ）と対策**：

- **MIME 空**：スキャン由来の `mime` が空/汎用値だと上流 `withMimeHint` が
  `new File([plainObject])` を作って中身が化ける → `normalizeMime()` で拡張子から必ず補完
  （`fileGetFile` と `playbackUrl` の両方）。
- **`slice()` が throw**：先頭バイト読み取り（`loadMedia` の失敗理由診断・解析キャッシュ鍵・
  タグ抽出）が全滅 → 遅延 slice（`__trkSliceStart`）に全面置換、`arrayBuffer()` が
  `readAllBytes(uri, size, offset)` でその位置から読む。

**診断の足し上げ（実機で原因を切り出す）**：

- `TrkNative.ping()` → ネイティブ：配信クライアント（`TrkFileWebViewClient`）が
  `Bridge` に載っているか・Resolver の有無。
- `TrkNative.installFileServer()` → 起動時にクライアントを（再）設置する保険。
- `TrkNative.selfTest()` → 共有フォルダから音源1曲を取り、`/trk-file` を実際に `fetch` して
  `status` / `content-type` / 先頭バイト数を返す（`chrome://inspect` のコンソールから実行）。
- `TrkFileServer` は失敗時に `Logger.warn` に理由を残す（404 の内訳・例外）。
- `MainActivity` で `WebView.setWebContentsDebuggingEnabled(true)`（**M5 のリリース前に無効化**）。
- `TrkFileServer` は応答に CORS ヘッダ（`Access-Control-Allow-Origin: *` 等）と
  `OPTIONS` 204 を追加（将来の CORS モード fetch / WebAudio 対策。同オリジン運用では未使用）。

## 7. M2.6 追補（2026-11-28 外部レビュー反映）

外部レビュー（`2026-11-28-trk-apk-m2-6-shared-playback.patch`）の trk-apk 側。

- **全体読みは fetch 優先**：`arrayBuffer()/text()/getFile()` の実体化は `/trk-file` を
  Range 付き `fetch` で読む（256MB 上限・メモリ約1/3）。fetch が使えない／配信が落ちている
  場合のみ従来の base64 ブリッジへフォールバック（32MB 上限の予備）。
- **遅延ファイルは `new File([x])` でも壊さない**：`TrkCompatFile`（`window.File` 差し替え）が
  単一部品に遅延ファイルを受け取ったら、名前/MIME を差し替えた遅延ファイルを返す。
  "[object Object]"（15バイト）化と保存後の再生不能・`15|曲名` の重複キーを防止。
  `instanceof File` は元の File と同一の挙動（上流の判定を変えない）。
- **💾ON の実体化は throw しない**：読み切りに失敗しても遅延のまま返し、
  上流 `scanHandle` のフォルダー走査全体を止めない（32〜96MB の曲が1つあるだけで0曲になっていた対策）。
- **走査のゴム除去（native）**：`TrkFilesPlugin.isJunk()` が Thumbs.db / desktop.ini /
  AlbumArt_{…}.jpg / `__MACOSX` / `$RECYCLE.BIN` / `System Volume Information` / `LOST.DIR` 等を
  候補・件数の双方から除外。上限 3000→**6000**（上流の走査6000件に一致）、結果に `truncated` を追加。
- テスト：31→**46**（fetch の Range／200無視／配信停止フォールバック／50MB 読込、
  `new File([遅延])` の互換、💾強制OFF の固定・非実体化・UI隠しを追加）。
  その後 M3・Patch C 追従を経て現在 **135 件**。

### 7.1 APK では「💾 端末に残す」を無効化（2026-11-28 決定）

APK は `MANAGE_EXTERNAL_STORAGE` ＋ 永続 SAF 許可で常時読めるため実体化は不要
（レビューの「実質不要・文言も事実と違う」指摘に対し、設定ごと出さない方針）。

- `KEEP_SHARED_DISABLED = true`：`keepSharedOn()` が常時 false → `fileGetFile` は実体化しない（遅延のまま）
- 起動時（core.js より前＝注入位置が先）に `shadow_taiko_preferences_v2`（と v1）の `libKeepShared` を false へ書き換え
- `core.settings` 出現後に `Object.defineProperty` で getter=false / setter=noop に固定（復元・保存・チェックボックスの全経路）
- 設定画面の `#libKeepSharedChk`（ラベルごと）と `#libKeepSharedHint` を非表示・無効化
- 旧挙動に戻す場合は `KEEP_SHARED_DISABLED` を false にするだけ（コードは残置）
