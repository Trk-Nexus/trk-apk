# trk-apk 引き継ぎ — モバイルUX不具合修正（2026-12-17）

## 今回の対応

- 選曲画面ヘッダーの設定ボタンに ⚙ を明示。翻訳用の aria-label だけでなく、画面上にもアイコンを描画する。
- スマホ型画面のカードを `border-box` にし、内側余白が画面幅に加算されて横にはみ出す問題を防止。
- スマホ設定カードは最大幅 760px に制限し、大画面でも行が長くなりすぎないよう中央配置。
- メディアプレイヤー表示中は選曲画面が hidden でも下部ナビを維持する。ナビはプレイヤーダイアログ内へ移動する設計を保ち、選曲画面の hidden 状態だけを理由に隠さない。
- `npm run test:mobile-shell-ux` を追加し、設定アイコン・幅とプレイヤー内ナビの回帰条件を確認。

## UXの見直し（音楽プレイヤーの一般的な期待との照合）

Spotify / YouTube Music 等の個別バージョンを実機比較したものではなく、一般的な音楽アプリの基本導線を基準にした静的レビュー。

| 期待される導線 | trk-apkの現状 | 判断 |
|---|---|---|
| 再生中も再生・ライブラリ等へ戻れる明確なナビ | モバイルシェルに下部ナビあり。今回の条件分岐を修正 | 今回の回帰修正。実機確認が必要 |
| 再生/一時停止、前後曲、シーク、キュー | プレイヤーに実装済み | 既存機能。端末上で押しやすさ・表示状態を確認 |
| 現在曲と再生状態がわかる | プレイヤー表示・メディアセッションあり | ロック画面/通知との同期は別途実機確認 |
| 設定への一貫した到達点 | 選曲画面の設定アイコン | ⚙ を明示し、設定カード幅も調整 |
| 片手操作・文字拡大・スクリーンリーダー | 44px以上の操作部品等は一部あり | 全画面/200%文字/TalkBackの体系的検証は未完了 |
| ミニプレイヤーからフルプレイヤーへ戻る | 上流にプレイヤーバー機能あり | APK画面状態との連携・表示条件を実機で確認する |

## 検証状況と残作業

実行済み（2026-12-17）：

- `npm run test:mobile-shell-ux`、`npm run test:bridge`、`npm run cap:sync` 成功。
- `npm audit`: 0 vulnerabilities。
- Chromium 141（`@sparticuz/chromium@141`）と puppeteer-core 24 を `/tmp` に取得・展開。共有ライブラリを `LD_LIBRARY_PATH` へ指定して実行。
- `smoke:upstream`、`smoke:mobile`、`smoke:playback`、`smoke:mobile-shell-ux`、`smoke:buttons`、`smoke:stability`、`smoke:presets` はすべて成功。
- `smoke:mobile-shell-ux` は390×844の実ブラウザー画面で⚙表示、設定カードの画面幅内配置、プレイヤー中の下部ナビ表示、ダイアログ幅を確認。調査時にモーダル判定がプレイヤー自身のオーバーレイを遮蔽物として扱う点も見つけ、APK用ステージング修正とsmokeで確認した。

残作業：

1. Android実機で縦・横、狭い画面、設定表示、プレイヤー表示、下部ナビ、プレイヤーバー、戻る操作、画面回転を確認。
2. 実機で「下のバー」がモバイル下部ナビではなく上流のミニプレイヤーバーを指す場合、再現条件（通常画面/プレイヤーを開いた状態/再生中/バー位置設定）を記録し、その状態を追加確認する。
3. 設定アイコンは選曲画面の⚙を対象に修正。別の設定内アイコンを指していた場合は、画面・項目を特定して追補する。

ブラウザーsmokeは Chromium / Android WebView / Android OS統合を完全には代替しない。通知、Bluetooth、ロック画面、画面オフ、MediaSession、および実機のタッチ感・レイアウトは実機受け入れで判定する。

## Chromium smoke 環境の構築と再実行

この環境では `google-chrome` / `chromium` は初期導入されていなかった。Chromiumをリポジトリへ入れず、npm registryから `/tmp` に取得して実行した。

### 取得したもの

- `@sparticuz/chromium@141`：Chromium 141.0.7390.0 の圧縮実行ファイルと Amazon Linux 2023共有ライブラリtarball。
- `puppeteer-core@24`：Chromiumを自動ダウンロードしないPuppeteerクライアント。
- アプリ側のsmokeは既存devDependency `puppeteer-core@25.19.0` を使う。取得した@sparticuzパッケージはChromium本体の供給用。
- これらはすべて `/tmp/browser`、`/tmp/al2023x` に展開。`package.json` / `package-lock.json` にChromium依存を追加していない。

### 再取得・展開

```sh
mkdir -p /tmp/browser /tmp/al2023x
npm install --prefix /tmp/browser --no-save --silent @sparticuz/chromium@141 puppeteer-core@24
node -e 'const fs=require("fs"),z=require("zlib");const b="/tmp/browser/node_modules/@sparticuz/chromium/bin";fs.writeFileSync("/tmp/chromium",z.brotliDecompressSync(fs.readFileSync(`${b}/chromium.br`)));fs.chmodSync("/tmp/chromium",0o755);fs.writeFileSync("/tmp/al2023x/al2023.tar",z.brotliDecompressSync(fs.readFileSync(`${b}/al2023.tar.br`)))'
tar -xf /tmp/al2023x/al2023.tar -C /tmp/al2023x
LD_LIBRARY_PATH=/tmp/al2023x/lib:/tmp /tmp/chromium --version
```

成功時のバージョン表示：`Chromium 141.0.7390.0`。`/tmp/al2023x/lib` を `LD_LIBRARY_PATH` に含めないと `libnspr4.so` 等の共有ライブラリ不足で起動しないことがある。

### 全smokeの実行

リポジトリルートで、Chromium用の環境変数を設定してから実行する。CI/コンテナではsandbox/dev-shm指定を使用する。

```sh
export LD_LIBRARY_PATH=/tmp/al2023x/lib:/tmp
export SMOKE_CHROME=/tmp/chromium
export SMOKE_CHROME_ARGS='["--no-sandbox","--disable-dev-shm-usage"]'
npm ci
npm run cap:sync
npm run test:bridge
npm run test:mobile-shell-ux
npm run smoke:upstream
npm run smoke:mobile
npm run smoke:playback
npm run smoke:mobile-shell-ux
npm run smoke:buttons
npm run smoke:stability
npm run smoke:presets
npm audit
```

`smoke:mobile-shell-ux` は390×844のモバイルviewportを実Chromiumで開き、設定ギアの可視性、設定カードの左右はみ出し、メディアプレイヤー内ナビの表示とレイアウト、プレイヤーダイアログの幅、ページ例外なしをassertする。初回ウェルカムモーダルはsmokeの準備として閉じる。ネイティブCapacitor pluginはテスト用stubであり、Androidプラットフォーム統合は動かさない。

### 今回の結果

- Chromium 141 / puppeteer-core 25.19.0（アプリsmoke）で上記7 smokeが成功。
- `smoke:upstream`: `boot=0`, `unresolved=0`, `decodeErrors=0`, `clickErrors=0`, `mobileStage=true`, `safeOffline=true`。
- `smoke:mobile-shell-ux`: `gearVisible=true`, `settingsFits=true`, 幅390px、`navVisible=true`, `navPosition=static`, `dialogFits=true`, 幅390px。
- `smoke:playback`: 実音声要素での再生・一時停止、バックグラウンド方針、再生位置保護を確認（Chromium上の実再生。OS連携ではない）。
- `smoke:buttons`: OpenRun Pro 2 / standard / custom割り当て、通知next、bugcheckを確認。
- `test:bridge`: `all tests passed`。途中の意図的なENOENT診断ログはテストfixtureによるもの。
- `cap:sync`: 成功。`npm audit`: 0 vulnerabilities。`git diff --check`: 成功。

## 実機・レビュー用受け入れチェック

実機では、テストAPKと以下の環境情報を記録する。

```text
APK SHA-256:
端末 / Android:
WebViewバージョン:
画面サイズ・表示倍率 / 文字サイズ:
APKビルドのcommit / debug or release:
```

1. 選曲画面右上に⚙が見え、押すと設定が開く。狭い画面・大きな文字でも横スクロールせず、閉じる操作へ戻れる。
2. プレイヤーを開くと下部ナビがプレイヤーダイアログ内に見える。ライブラリ/エフェクト/再生/書斎/ゲームの各導線が期待どおり動き、画面下のシステムジェスチャー領域と重ならない。
3. プレイヤーを閉じた状態で、再生中のミニプレイヤーバーが見えるか、タップでプレイヤーに復帰できるか、設定したバー位置と整合するかを確認する。
4. 縦向き・横向き・画面回転後、バーと操作部が重ならない。戻る操作でプレイヤー/設定を閉じる順序と音楽の継続が妥当。
5. 縦画面で設定 → プレイヤー → 下部ナビ → 設定/戻るを反復し、表示が消えたままにならないか確認。
6. 可能ならTalkBack、200%文字、片手操作でも主要操作名・タッチ領域・フォーカスが保たれることを確認。

ChromiumではAVRCP/Bluetooth、Android通知・ロック画面MediaSession、実機のsafe-area/IME、実際のミニプレイヤーの操作感を評価していない。実機の症状が下部ナビでなくミニプレイヤーバーを指す場合、再生状態・画面/タブ・バー位置設定を必ず記録し、別の再現条件として切り分ける。
