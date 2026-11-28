# trk-apk ロードマップ（マイルストーン M0〜M5）

- 日付：2026-11-27
- 対象：`Trk-Nexus/trk-apk`（private）／上流：`Trk-Nexus/trk`（安定版 trk328・`02d5fd34`）
- 方針（決定済み）：
  1. **権限**：全ファイルアクセス（VLC 風）を基本にしつつ、**Google Play 向けは READ_MEDIA_* 段**を用意する（§権限の2段構え）
  2. **Web資産**：git submodule で上流を pin（更新は `git submodule update --remote`）
  3. **配布**：GitHub Releases（APK）＋ 将来の Google Play（AAB）を最初から見据える

## 全体像

```
上流 Trk-Nexus/trk（Web正本）
        │  git submodule（trk/・コミット固定）
        ▼
trk/tools/prepare-mobile-web.mjs ──► trk/mobile-web/
                                        │ ミラー
                                        ▼
                                  mobile-web/（webDir）
                                        │ ＋ apk/ オーバーレイ（ネイティブブリッジのJS等）
                                        ▼
                              cap sync ─► android/（Capacitor プロジェクト）
                                        ▼
                        GitHub Actions（JDK21・Android SDK） ─► APK / AAB
```

- **上流は触らない**。APK固有のJS/Kotlinは `apk/`（オーバーレイ）と `android/` に持つ。
- 上流のファイル一覧の正本は `trk/tools/prepare-mobile-web.mjs`。追従は自動。

---

## M0 — 基盤と同期 ✅ ほぼ完了

- [x] `trk/` submodule を安定版 `02d5fd34`（trk328）で pin
- [x] `package.json`（Capacitor 8.5.2・スクリプト）
- [x] `capacitor.config.ts`（appId `com.trk.agrg`・webDir `mobile-web`・`androidScheme: https`）
- [x] `tools/prepare-mobile-web.mjs`（上流ステージング→ミラー＋`apk/` オーバーレイ）
- [x] `docs/ROADMAP.md`・`docs/PERMISSIONS.md`・README
- [x] ローカルで `npm run prepare:mobile` が通ることを確認（2026-11-27・`mobile-web/` 31 MB 生成）

**完了の定義**：`git clone --recurse-submodules` → `npm ci` → `npm run prepare:mobile` で `mobile-web/` が完成する。

## M1 — Android プロジェクト生成と CI ビルド

- [x] `npx cap add android` で `android/` を生成・Git 管理
- [x] `.github/workflows/build-apk.yml`：push/PR で `assembleDebug` → artifact 配布
      （2026-11-27 初回グリーン：run `46050221756`・2m42s。JDK は **21** が必須＝Cap 8 の要件）
- [ ] タグ（`v*`）で `assembleRelease`（unsigned）＋ `bundleRelease` もビルドし GitHub Release に載せる（ワークフロー実装済み・初回タグ発行時に検証）
- [ ] アプリアイコン・表示名・バージョン（`versionName` 0.1.0／`versionCode` 1）を確認
- [ ] 実機/エミュレータで起動確認（docs/android.md のチェックリスト）

**完了の定義**：GitHub Actions の artifact から debug APK を入れて起動できる。

## M2 — 権限設計と「再起動時の確認」の排除 ★本命

現状の課題：Web版のフォルダ共有は File System Access API に依存し、WebView では
`showDirectoryPicker` が使えない（→「今回のみ」ファイル選択に退化）。許可が切れると
起動ごとに「1回タップ」の確認が返ってくる。

- [x] **ネイティブブリッジ**（Capacitor プラグイン/Java・`android/` 内）＝ `TrkFilesPlugin`
  - [x] 全ファイルアクセス（`MANAGE_EXTERNAL_STORAGE`）の要求と状態確認
  - [x] SAF フォルダ選択＋`takePersistableUriPermission`（永続フォルダ許可）
  - [x] 走査（深さ8・3000件・上流と同じ `rel` 規約）＋ブリッジ読み取り（2MB 刻み）
- [x] **JS アダプタ**（`apk/js/native-bridge.js` オーバーレイ＋script 注入）：
      `showDirectoryPicker` をネイティブ実装で定義、`URL.createObjectURL` パッチ、
      IndexedDB 復元後も動くマーカー方式（上流は変更しない）
- [x] **技術スパイク**：同オリジン `/trk-file` 配信（`Bridge.setWebViewClient` 継承・Range 対応）を採用
      → 経路と理由は [`M2-BRIDGE.md`](M2-BRIDGE.md)
- [x] `docs/PERMISSIONS.md` と実装の突き合わせ（本リポジトリ側）
- [ ] 実機確認：起動→共有タップ1回→終了→再起動で**確認ゼロ**（[Issue #2](https://github.com/Trk-Nexus/trk-apk/issues/2)）
- [ ] `privacy.html` の権限節を更新（上流リポジトリ側の作業）
- [ ] M2-2：全ファイルアクセス許可時のに「ピッカー無し自動ルート」（VLC 風）

**完了の定義**：インストール初回に許可を1回だけ受けたら、以降の起動は無確認で曲が読める。

## M3 — OS統合プレイヤー（VLC / Spotify 風の土台）

- [ ] フォアグラウンドサービス（`FOREGROUND_SERVICE_MEDIA_PLAYBACK`）で**バックグラウンド再生を維持**
- [ ] メディア通知（再生/停止・前後・シーク・クローズ）とメタデータ・アート表示
  - Web 側は trk327 で MediaSession 対応済み。**WebView が Android 通知へ正しく橋渡しするか検証**し、
    されない場合は Kotlin 側で MediaSession を受け持つ
- [ ] ヘッドセット/Bluetooth の再生・前後キー、ロック画面操作
- [ ] 画面消灯抑止（Web Wake Lock ＋ ネイティブ `WAKE_LOCK` の二重化）
- [ ] 通知権限（`POST_NOTIFICATIONS`・Android 13+）を**初回起動に1回だけ**要求

**完了の定義**：アプリを閉じても音が続き、通知・ロック画面・Bluetooth ボタンで操作できる。

## M4 — プレイヤーUXの磨き込み

上流 trk327（MediaSession・Spotify型キュー・ギャップレス/クロスフェード）を土台に、
APK 固有の詰めを行う。

- [ ] フルスクリーン Now Playing 画面のタッチ最適化（シークのスワイプ・音量ジェスチャ）
- [ ] 通知のアート・曲名が曲のメタデータと一致（trk327 の artwork 拡張を APK で確認）
- [ ] 前回の続き再生・キュー操作の操作数を VLC/Spotify 基準で点検（主要操作は1タップ）
- [ ] 端末のバックボタン／ジェスチャとの調停（再生中はミニマライズ、二度押しで終了等）
- [ ] 横画面・タブレット・セーフエリア（ノッチ）対応
- [ ] スリープ復帰・電話着信などの一時中断と復帰

**完了の定義**：片手操作で主要6操作（再生・音量・シーク・前後・キュー・設定）が完結する。

## M5 — リリース配布（GitHub Releases → Google Play）

- [ ] 署名設計：**鍵は人側で生成**し、GitHub Secrets（`KEYSTORE_*`）として登録
  （エージェントは鍵・Secret を作らない／扱わない）
- [ ] CI：`bundleRelease` を署名済みでビルドし、GitHub Releases に AAB/APK を添付
- [ ] **Play 向けビルド**（§権限の2段構え）：
  - [ ] product flavor `play`：`MANAGE_EXTERNAL_STORAGE` を外し `READ_MEDIA_AUDIO`/`READ_MEDIA_VIDEO` に切替
  - [ ] Play Console の全ファイルアクセス声明（申請）の要否を確認
  - [ ] ストア用プライバシー表記・権限の説明を `docs/PERMISSIONS.md` から転記
- [ ] バージョニング運用（`versionName`＝package.json に連動／`versionCode` は上げ方を決める）
- [ ] `docs/android.md` のリリース前チェックリストを全消化し、APK のハッシュを記録

**完了の定義**：Releases から署名済み APK を入れられ、Play 用 AAB のビルドが通る。

---

## 権限の2段構え（M2/M5 共通の設計）

| 段 | 用途 | 音源へのアクセス | 扱い |
| --- | --- | --- | --- |
| **サイドロード段**（GitHub Releases） | まずここから | `MANAGE_EXTERNAL_STORAGE`（全ファイル・VLC風）＋ SAF 永続フォルダ | 初回に1回だけ。以後無確認 |
| **Play 段**（M5） | Google Play 申請用 | `READ_MEDIA_AUDIO`/`READ_MEDIA_VIDEO`（初回1回）＋ SAF 永続フォルダ | 全ファイルアクセスは「取れたら有効」の設定に |

- どちらの段でも、「**一度許可したら再起動で聞き直さない**」を共通の受け入れ条件にする。
- 保留：`MANAGE_EXTERNAL_STORAGE` は Play の許可ケース登録が必要で却下リスクあり。**サイドロード版は常時この段**で問題ない。

## 環境メモ

- この作業環境（Arena サンドボックス）には **Java / Android SDK が無い**ため、Gradle ビルドは
  **GitHub Actions**（ubuntu-latest・JDK21・Android SDK 同梱）で行う。npm・codeload・GitHub は利用可。
- ローカルでビルドしたい場合は Android Studio + JDK21 で `npm run cap:open:android`。
