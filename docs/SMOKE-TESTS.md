# ブラウザー smoke 検証

上流 trk の `tools/smoke-browser.mjs --compare` と、APK の `mobile-web/`（上流 + オーバーレイ）の両方を検証する。上流の [smoke 手順](../trk/tools/smoke/README.md) と CI (`trk/.github/workflows/check.yml`) に Chromium / Puppeteer を使う環境がある。参照された [trk-PWA](https://github.com/Trk-Nexus/trk-PWA) にも同じ smoke の仕組みがあるが、本リポジトリではサブモジュールで固定した trk を正本とし、上流を変更しない。

## 実行

Node.js 22.12 以上、Chrome または Chromium を用意する。ブラウザーは npm 依存としてダウンロードしない。

```sh
git submodule update --init --recursive
npm ci
npm run prepare:mobile
npm run test:bridge
export SMOKE_CHROME=/path/to/chromium
# 必要な環境のみ: export SMOKE_CHROME_ARGS='["--no-sandbox", "--disable-dev-shm-usage"]'
npm run smoke:upstream
npm run smoke:mobile
npm run smoke:playback
npm run smoke:mobile-shell-ux
npm run smoke:buttons
npm run smoke:stability
npm run smoke:presets
```

`--no-sandbox` はサンドボックス内の CI 等で必要な場合のみ使う。`smoke:upstream` は pin した上流の基準値と比較し、基準値を書き換えない。`smoke:mobile` は実 Chromium でステージング済み画面を開き、スクリプト注入順、起動、メディア状態・操作のブリッジ、スキンを確認する。ネイティブプラグインはテスト用の偽物で、通知権限の要求も模擬している。`smoke:playback`（2026-11-30）は無音の WAV を実際に再生し、ボタン（`TrkMediaDispatch`）での一時停止・再開、上流 `audio-keep.js` との組み合わせ、裏での立て直し、再開時に頭から鳴り出したときの位置の戻しを確認する。自動再生の制限を外す `--autoplay-policy=no-user-gesture-required` を自分で足す。

GitHub Actions の `browser-smoke` は Ubuntu ランナーの `/usr/bin/google-chrome` を使用し、push / PR / 手動実行で上記を実施する。APK ビルドとは独立したジョブ。

## この環境での実行結果（2026-11-30）

上流の手順に倣い、一時領域に `@sparticuz/chromium@141` を展開し、`al2023.tar.br` の共有ライブラリを `LD_LIBRARY_PATH` に指定した。リポジトリにはブラウザー本体を保存していない。

- 上流比較: 成功。起動エラー 0、未解決名 0、譜面 10、実音声解析 10、モバイル寸法とオフライン安全性も成功。
- APK 側ブラウザー smoke: 成功。ブリッジに渡す再生/一時停止、メタデータ、シークと模擬通知要求を確認。
- ブリッジ単体テスト: 成功（テスト中に意図した ENOENT のログあり）。`npm audit`: 0 vulnerabilities。

**対象外:** Chrome のモバイル表示は Android WebView や実機ではない。実際の音声再生の継続、PiP、通知・ロック画面、Bluetooth、スリープ、フォアグラウンドサービス、権限、タスク削除、電池消費は検証できない。[UX レビュー](UX-REVIEW-MODERN-WEB-GUIDANCE.md) の実機マトリクスを別途実施する。Android SDK / エミュレーターが必要な検証は未実施。
