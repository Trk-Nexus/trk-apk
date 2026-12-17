# bugcheck CLIコマンド

実機でトランスコードや再生の問題を診断するためのAPK固有のCLIコマンドです。

## 使い方

1. 設定画面を開く
2. 「⌨ CLI」をタップ
3. `bugcheck` コマンドを入力

## コマンド一覧

### `bugcheck` (または `bugcheck all`)

システムの全体的な状態を表示します：

- 現在の曲の情報
- プレイヤーモードとフェーズ
- Video要素の状態（src, paused, readyState, エラー）
- メディアシムの状態
- ネイティブプレイヤーの状態
- APK固有の設定
- バックグラウンド再生の設定

### `bugcheck uri`

現在の曲のURI詳細を表示します：

- 曲のファイル名
- Video要素のsrc
- /trk-file URLの解析結果
- content:// URI
- MIME type
- ネイティブURI変換結果

### `bugcheck transcode`

トランスコードの状態を表示します：

- TrkPlayerプラグインの利用可否
- トランスコード状態（利用可能な場合）
- logcatでのリアルタイムログ確認ガイド

### `bugcheck cache`

トランスコードキャッシュの情報を表示します：

- キャッシュの場所
- キャッシュの統計（ファイル数、サイズ）
- キャッシュクリアのガイド

### `bugcheck permissions`

URI権限をチェックします：

- content:// URIの解析
- URIのschemeとauthority
- 権限問題のガイド

### `bugcheck logs`

最近のデバッグログを表示します：

- 最近のJavaScriptエラー（最大20件）
- logcatでのネイティブログ確認ガイド

## 変換0%問題の診断手順

1. 問題の曲を再生して0%で止まるのを確認
2. CLIを開いて `bugcheck uri` を実行
3. content:// URIとMIME typeを確認
4. `bugcheck transcode` を実行
5. logcatでリアルタイムログを確認：
   ```bash
   adb logcat | grep -E "TrkPcm:|trk-media"
   ```
6. 表示されるログ：
   - `[trk-media] calling transcode uri=... mime=...`
   - `TrkPcm: starting transcode uri=... mime=...`
   - `TrkPcm: calling prepare()`
   - `TrkPcm: playback state=...`
   - エラー時のログ

## 考えられる原因

1. **content:// URIの権限が切れている**
   - フォルダーを再共有する必要がある
   - `bugcheck permissions` でURIを確認

2. **ExoPlayerがURIにアクセスできない**
   - URIの形式が正しくない
   - `bugcheck uri` でURIの詳細を確認

3. **MIMEタイプが正しくない**
   - 拡張子と実際の形式が一致していない
   - `bugcheck uri` でMIME typeを確認

4. **デコーダが初期化できない**
   - FFmpeg拡張が正しくビルドされていない
   - logcatで `TrkPcm: player error` を確認

## 関連ドキュメント

- [BACKGROUND-PLAYBACK.md](BACKGROUND-PLAYBACK.md)
- [MEDIA3-MIGRATION.md](MEDIA3-MIGRATION.md)
- [HEADSET-GAME-MODE.md](HEADSET-GAME-MODE.md)
