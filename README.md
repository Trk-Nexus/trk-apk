# trk-apk

**trk!（[Trk-Nexus/trk](https://github.com/Trk-Nexus/trk)・安定版 trk328）を Android アプリ（APK / AAB）にするための Capacitor ラッパーです。**

Web 正本は上流リポジトリのまま、ここでは「Android プロジェクト・権限設計・CI ビルド・配布」だけを扱います。
上流のコードは **git submodule** でコミット固定し、上流を書き換えることはありません。

- 📱 目的：インストール時に許可を持ち、**再起動時の確認を省く**（`docs/PERMISSIONS.md`）
- 🎧 プレイヤーUX：VLC / Spotify 風の OS 統合（通知・ロック画面・バックグラウンド再生）
- 📦 配布：GitHub Releases（APK）＋ 将来の Google Play（AAB）を見据えた構成

## 構成

| パス | 役割 |
| --- | --- |
| `trk/` | 上流 Web 版（submodule・コミットで pin） |
| `mobile-web/` | 上流のステージング結果をルートへミラー（**Git 管理外**） |
| `apk/` | APK 固有のオーバーレイ（ネイティブブリッジ用 JS など・上流を触らない） |
| `android/` | Capacitor が生成した Android プロジェクト（Git 管理） |
| `tools/prepare-mobile-web.mjs` | 上流ステージング → ミラー → オーバーレイ適用 |
| `assets/icon.png` | ランチャー・スプラッシュアイコンの生成元（`npx @capacitor/assets generate`） |
| `docs/ROADMAP.md` | **マイルストーン M0〜M5** |
| `docs/UX-REVIEW-MODERN-WEB-GUIDANCE.md` | UX 改善候補と実機受け入れ項目 |
| `docs/SMOKE-TESTS.md` | 上流と APK オーバーレイのブラウザー smoke 手順 |
| `docs/BACKGROUND-PLAYBACK.md` | プレイヤーのバックグラウンド再生設定と実機確認 |
| `docs/DEBUG-PRESETS.md` | APK のテスト用プリセットと呼び出し方 |
| `docs/DEVELOPMENT-VALIDATION-GUIDE.md` | Modern Web Guidance・smoke・Java テスト・Actions/APK の再実行手順 |
| `docs/PERMISSIONS.md` | 権限の設計（サイドロード段 / Play 段） |
| `.github/workflows/build-apk.yml` | CI ビルド（APK / AAB） |

## はじめかた

```sh
git clone --recurse-submodules https://github.com/Trk-Nexus/trk-apk.git
cd trk-apk
npm ci
npm run prepare:mobile     # mobile-web/ を作る
```

- **初回だけ** Android プロジェクトを作る：`npm run cap:add:android`
- 同期してビルド：`npm run cap:sync` → `npm run apk:debug`（要 JDK21 + Android SDK）
- 上流を追従：`git submodule update --remote` → 差分をコミット

## ビルド

このリポジトリの実 APK は **GitHub Actions** でビルドします（JDK21・Android SDK は runner 同梱）。

- push / PR → debug APK を artifact としてアップロード
- タグ `v*` → `assembleRelease`（署名前）＋ `bundleRelease`（AAB）をビルドし GitHub Release に添付
- 署名（keystore・secrets）は **M5** で人側が用意します（鍵はエージェントが作らない）

## ライセンス

GPL-3.0-or-later（上流に準拠。`LICENSE` 参照）。同梱素材の条件は上流の `NOTICE.md` に従います。
