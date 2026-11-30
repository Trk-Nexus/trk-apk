# 開発・検証の再実行ガイド

更新日: 2026-11-30。trk-apk の別の開発セッションでも、Web ガイダンスの参照、smoke、Java テスト、APK ビルドを再現するための手順。手順とワークフローが食い違う場合は、対象コミットの `package.json` と `.github/workflows/` を正本として確認する。

## 0. 準備と対象の記録

Git、Node.js 22.12 以上、npm、Chrome/Chromium を用意。CI を操作する場合は GitHub のアクセス権と `gh` が必要。Java テストをローカルで行う場合は JDK 21 が必要。APK のローカルビルドにはさらに Android SDK と FFmpeg 拡張の準備が必要（下記）。

```sh
git clone --recurse-submodules https://github.com/Trk-Nexus/trk-apk.git
cd trk-apk
git submodule update --init --recursive
node --version
git rev-parse HEAD
git submodule status
npm ci
```

既存の作業ツリーなら clone は不要。実行するコミット、サブモジュール SHA、OS、Node/ブラウザーのバージョン、結果を記録する。サブモジュールはそのコミットに固定し、`--remote` で勝手に更新しない。APK の JS は `mobile-web/` へ生成されるコピーで、上流 `trk/` は変更しない。

## 1. Modern Web Guidance の使い方

[GoogleChrome/modern-web-guidance-src](https://github.com/GoogleChrome/modern-web-guidance-src) はスキルのソース、配布 CLI は `modern-web-guidance`。ブラウザー機能・アクセシビリティの調査資料であり、Android WebView や OS の動作保証、smoke テストの代替ではない。

```sh
# Node.js 22 以上、npm registry へのアクセスが必要
npx --yes modern-web-guidance@latest --version
npx --yes modern-web-guidance@latest search 'picture in picture media player controls'
# 検索結果の id を指定する（例）
npx --yes modern-web-guidance@latest retrieve lazy-load-video-and-audio
# 必要なら対象を絞って既存パターンを調査
npx --yes modern-web-guidance@latest legacy-scan apk
```

長い出力は `/tmp/mwg-guide-…md` に保存されることがあるので、CLI が表示するパスの全文を読む。`@latest` の内容は更新されるため、レビューでは CLI のバージョン、検索語、ガイド ID、参照 URL／ソースコミットと日付を残す。2026-11-30 時点の調査例は [UX レビュー](https://github.com/Trk-Nexus/trk-apk/blob/main/docs/UX-REVIEW-MODERN-WEB-GUIDANCE.md)。ソースにあるガイド ID が配布 CLI の現在版に必ず存在するとは限らない。見つからなければ検索結果かソースを確認し、非対応端末とフォールバックを検討する。

継続利用する環境では公式 README に従い `npx modern-web-guidance@latest install` で対話式セットアップできる。インストールにより作業ファイルが変わる場合があるので、変更内容を確認してから採用する。上記の search / retrieve はインストールなしで使える。

## 2. smoke とブリッジテスト

Chrome/Chromium を別途用意する（`puppeteer-core` はブラウザーを同梱しない）。Linux/macOS シェルで実行:

```sh
npm run prepare:mobile
npm run test:bridge
export SMOKE_CHROME=/path/to/chromium  # 実行可能ファイルの絶対パス
npm run smoke:upstream
npm run smoke:mobile
```

必要なサンドボックス環境のみ `export SMOKE_CHROME_ARGS='["--no-sandbox","--disable-dev-shm-usage"]'` を設定する。通常は sandbox を無効化しない。

- `test:bridge`: `all tests passed`。模擬の存在しないフォルダーの ENOENT は想定内。
- `smoke:upstream`: pin された trk の baseline と比較。`OK` と終了コード 0 が成功。window の名前の増減は情報表示。変更を通すため安易に `--write` で基準を更新しない。
- `smoke:mobile`: ステージングした APK overlay の起動、注入順、模擬 MediaSession ブリッジとスキンを実 Chromium で確認。`OK` と終了コード 0 が成功。
- `browser-smoke` workflow は push、PR、手動で実行し、Ubuntu runner の `/usr/bin/google-chrome` を使う。

### サンドボックスで Chrome がない場合（Linux x86_64 の例）

trk 上流の `trk/tools/smoke/README.md` にある一時環境を使える。npm のバージョンやライブラリの対応は環境依存。下記は 2026-11-30 に試した例で、リポジトリや lockfile にブラウザーを追加しない。

```sh
mkdir -p /tmp/trk-browser /tmp/trk-browser-libs
npm install --prefix /tmp/trk-browser --no-save @sparticuz/chromium@141
node -e 'const fs=require("fs"),z=require("zlib");fs.writeFileSync("/tmp/trk-browser-libs/al.tar",z.brotliDecompressSync(fs.readFileSync("/tmp/trk-browser/node_modules/@sparticuz/chromium/bin/al2023.tar.br")))'
tar -xf /tmp/trk-browser-libs/al.tar -C /tmp/trk-browser-libs
node -e 'require("/tmp/trk-browser/node_modules/@sparticuz/chromium").executablePath().then(console.log)'
export LD_LIBRARY_PATH=/tmp/trk-browser-libs/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}
export SMOKE_CHROME=/tmp/chromium   # 直前のコマンドが表示したパス
export SMOKE_CHROME_ARGS='["--no-sandbox","--disable-dev-shm-usage"]'
npm run smoke:upstream
npm run smoke:mobile
```

一時領域は消える場合がある。共有ライブラリ不足ならブラウザーが要求するライブラリを導入する。`--no-sandbox` は隔離環境に限定する。フォント不足による表示と Android 実機の表示は同一ではない。

## 3. Java テスト

純粋 JVM のフォーカス復帰ポリシーを JDK 21 で実行する。Android SDK・Gradle は不要。

```sh
mkdir -p /tmp/trk-focus-test
javac -d /tmp/trk-focus-test \
  android/app/src/main/java/com/trk/agrg/TrkFocusResume.java \
  android/app/src/test/java/com/trk/agrg/TrkFocusResumeTest.java
java -cp /tmp/trk-focus-test com.trk.agrg.TrkFocusResumeTest
```

`TrkFocusResume tests passed` が成功。これは状態遷移の単体テストであり、Android の実際のフォーカス・サービス寿命のテストではない。`build-apk` workflow でも `Focus interruption regression tests (plain JVM)` として実行する。

## 4. GitHub Actions で APK を作る

`.github/workflows/build-apk.yml` は `main` の push、`v*` タグ、PR、手動実行で起動。feature branch の単純 push では APK workflow は動かない。ワークフローの定義が GitHub 上に存在することと対象 ref に目的のコミットが push 済みであることを確認し、手動実行する例:

```sh
# 現在の作業ブランチを使用（未コミット変更は CI に入らない）
git status --short
git rev-parse HEAD
gh workflow run build-apk.yml --ref "$(git branch --show-current)"
gh run list --workflow build-apk.yml --branch "$(git branch --show-current)" --limit 5
# 上記で確認した実行 ID を指定
gh run watch RUN_ID --exit-status
gh run view RUN_ID --json headSha,status,conclusion,url
```

Actions の UI でも workflow → Run workflow → 対象 branch を選べる。`headSha` を目的のコミットと照合し、`success` と各ステップを確認する。設定や必要な権限はリポジトリ管理者に確認し、認証情報を文書・ログに貼らない。

主な処理: サブモジュール checkout → Node 22 / JDK 21 → 上記 Java テスト → `npm ci` → `npm run cap:sync` → ブリッジテスト → NDK 26.1.10909125 / CMake 3.22.1 と FFmpeg 6.0 の拡張ビルドまたはキャッシュ → `./gradlew assembleDebug` → `trk-debug-apk` artifact。失敗時は Actions の該当ステップと `gradle-debug-log`（生成されている場合）を確認。CI でビルド成功しても実機での動作を保証しない。

### APK の取得と識別

成功した実行のページ → Artifacts → `trk-debug-apk` をダウンロード、または:

```sh
mkdir -p /tmp/trk-apk-artifact
gh run download RUN_ID --name trk-debug-apk --dir /tmp/trk-apk-artifact
sha256sum /tmp/trk-apk-artifact/*.apk
```

RUN_ID と head SHA、APK の SHA-256、取得日を一緒に記録。artifact は保持期間後に消える。debug APK はデバッグ署名であり、正式リリース版ではない。既存インストールと署名が異なると更新できない場合がある。配布時はインストール先・署名・データを確認する。

この環境で artifact 配信先へ接続できない場合、main / タグの成功ビルドは `apk-distribution` に APK と `BUILD_SHA` を公開する既存の仕組みがある。**共有の配布ブランチは後続ビルドで上書きされる**ため、必ず `BUILD_SHA` と対象 run の `headSha` を照合し、合わなければ使用しない。PR・feature branch のビルドは artifact のみで配布ブランチへは書き込まない。タグの release APK / AAB は署名設計が別途必要。

ローカル APK ビルドは `npm run apk:debug`（JDK 21 と Android SDK が必要）。FFmpeg 拡張のネイティブライブラリを CI と同じ条件で事前に準備する必要があり、SDK だけでは成功しない。詳細は対象コミットの workflow の `Build FFmpeg static libs` と `android/media3-ffmpeg` を参照。既定は arm64-v8a / armeabi-v7a。エミュレーター向け ABI はプロジェクトの Gradle 設定を参照。

## 5. 実機検証と報告

ブラウザー smoke の Capacitor プラグインは模擬。スリープ中の継続再生、PiP、通知、ロック画面、Bluetooth、権限、電池消費は Android 実機で別途確認する。[レビュー用実機手順](https://github.com/Trk-Nexus/trk-apk/blob/main/docs/REVIEW-TEST-PROCEDURE.md) のマトリクスを使い、端末・Android / WebView・再生経路・対象コミット・手順・期待/実際・再現率を報告する。成功した自動テストと未実施の実機項目を混同しない。
