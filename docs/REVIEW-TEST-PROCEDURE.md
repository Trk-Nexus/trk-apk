# trk-apk UX・smoke 検証手順書（レビュー用）

作成日: 2026-11-30  
対象: [Trk-Nexus/trk-apk](https://github.com/Trk-Nexus/trk-apk)、固定済み上流 trk `d43b89a`  
目的: 今回追加したブラウザー smoke の再現と、未検証の Android 再生 UX の確認。

## 1. 現在の状態

- 上流 smoke と APK 側のブラウザー smoke、ブリッジ単体テストは作業環境で成功。ブラウザー smoke の Android プラグインは模擬であり、実機 OS 統合を検証したものではない。
- 画面オフ・バックグラウンド・通知・Bluetooth は既存の実装があるが、今回の実機確認は未実施。履歴スワイプ後の再生継続は保証できない。
- 上流には動画の Web PiP UI があるが、Android WebView での動作は未確認。今回 PiP やバックグラウンド再生の機能実装は追加していない。

## 2. PC で自動検証

### 準備

Git、Node.js 22.12 以上、npm、Chrome または Chromium を用意する。Linux/macOS のシェルで次を実行する。`SMOKE_CHROME` は各自のブラウザーの実行ファイルに変更する。

```sh
git clone --recurse-submodules https://github.com/Trk-Nexus/trk-apk.git
cd trk-apk
npm ci
npm run prepare:mobile
npm run test:bridge
export SMOKE_CHROME=/path/to/chromium
npm run smoke:upstream
npm run smoke:mobile
```

CI 等で必要な場合に限り `export SMOKE_CHROME_ARGS='["--no-sandbox", "--disable-dev-shm-usage"]'` を設定する。通常のローカル環境ではブラウザーのサンドボックスを維持する。`npm ci` はブラウザー本体をインストールしない。

### 期待結果

- `test:bridge`: `all tests passed`。存在しないフォルダーを模擬するテストの `ENOENT` ログは想定内。
- `smoke:upstream`: 基準との差分がなく `OK` で終了。起動・譜面・画面サイズ・オフライン安全性等を確認する。
- `smoke:mobile`: `OK: staged mobile-web boot, bridge injection, simulated media state/actions and skins` と表示され終了コード 0。APK 用スクリプトの注入順と模擬プラグインへの状態・操作を確認する。
- GitHub Actions の `browser-smoke` でも両 smoke とブリッジテストを実行する。結果は PR の Checks で確認する。

どのテストも Android WebView、実際の通知、実際の音声再生や PiP の成功を保証しない。

## 3. Android 実機検証（未実施）

### 準備・記録

1. テスト対象の debug APK を GitHub Actions のビルド成果物または手元の Android Studio ビルドから用意し、バージョン・コミットを記録する。
2. 端末名、Android バージョン、Android System WebView バージョン、電池の最適化設定を記録する。可能なら異なる OS・メーカーで繰り返す。
3. 再生可能なローカル音声、共有フォルダー内の音声、字幕付き動画、Bluetooth ヘッドセットを用意する。初回のファイル・通知権限を許可した場合と、通知を拒否した場合を分けて記録する。
4. 通常の Web 再生、変換が必要な曲、設定で選ぶネイティブ再生を区別する。破壊的な強制停止や設定変更を行う前に必要なデータを保存する。

### 手順と確認項目

| 番号 | 操作 | 確認・期待する挙動 |
| --- | --- | --- |
| 1 | 曲を再生し、ホームに移動。画面を消してロックしたまま10分以上待ち、曲送りを試す | 音が途切れず、曲送り後も続く。曲の途中と曲の切り替わりの両方を記録。 |
| 2 | 通知・ロック画面・Bluetooth で再生/一時停止、前後、可能ならシーク | 操作と実音・画面表示・曲名・アートが一致する。通知を拒否した場合も、OS の表示と操作可能範囲を記録する。 |
| 3 | 他の音楽アプリ、着信、ナビ音声、イヤホン切断をそれぞれ試す | 競合時の停止/再開を記録。中断中にユーザーが手動停止した場合、勝手に再開しないか確認する。 |
| 4 | ホーム移動、履歴からスワイプ削除、OS によるプロセス終了、設定から強制停止を別々に試す | 音の継続、通知の残存と操作、再起動後のキュー/位置を記録。強制停止後の継続は期待しない。スワイプ後の継続は未確定のため実際の結果を報告。 |
| 5 | 動画を再生し、画中画の入口があれば押す。ホーム移動、復帰、閉じる、画面回転を試す | PiP の可否、字幕、操作、閉じた後の音声と復帰状態を記録。非対応の場合は通常再生に戻れるか確認する。 |
| 6 | 文字サイズを大きくし、TalkBack を有効にして再生、シーク、前後、キュー、設定を操作 | 文字や操作が隠れず、操作名・状態を読み上げられるか確認する。 |
| 7 | 通常再生と画面オフ中の電池・発熱を観察 | 端末と設定を記録し、異常な発熱や電池消費がないか確認する。 |

## 4. 報告テンプレート

```text
検証日 / 担当:
APK のコミット / ビルド種別:
端末 / Android / WebView:
電池設定 / 通知権限:
再生経路（Web・変換・ネイティブ）/ ファイル形式:
手順番号と操作:
期待結果:
実際の結果:
再現率:
ログ・スクリーンショット（個人情報を除去）:
```

詳細な優先順位と設計上の注意: [UX レビュー](https://github.com/Trk-Nexus/trk-apk/blob/main/docs/UX-REVIEW-MODERN-WEB-GUIDANCE.md)。ブラウザーの補足手順: [SMOKE-TESTS.md](https://github.com/Trk-Nexus/trk-apk/blob/main/docs/SMOKE-TESTS.md)。
