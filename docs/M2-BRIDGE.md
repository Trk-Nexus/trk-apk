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
| `slice()` は同期で中身を切れない | 実呼び出しは `NotSupportedError`（画像表示は createObjectURL パッチが先に返るので影響なし） |
| 全ファイルアクセス時の「ピッカー無し自動ルート」（VLC 風 Music 自動検出） | **M2-2**（API 実装済・UI/文言は上流依存） |
| 通知（M3 のメディア通知） | API 実装済・呼び出しは未（M3） |

## 5. 触ったファイル

| ファイル | 内容 |
| --- | --- |
| `android/.../TrkFilesPlugin.java`・`TrkFileWebViewClient.java`・`TrkFileServer.java`・`MainActivity.java` | ネイティブ |
| `apk/js/native-bridge.js` | JS ブリッジ（オーバーレイ） |
| `tools/prepare-mobile-web.mjs` | staged `index.html` への script 注入 |
| `docs/M2-BRIDGE.md`（本ファイル）・`docs/ROADMAP.md`・`docs/PERMISSIONS.md` | 記録 |
