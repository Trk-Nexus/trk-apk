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

## M2.5 — 共有曲の再生不具合の修正（2026-11-28・実機報告）

実機で「ミュージックフォルダを共有」の曲だけ再生不可（`mediaPlaybackFailed`）。
原因と対策（詳細は [`M2-BRIDGE.md`](M2-BRIDGE.md) §6）：

- [x] **主因**：ページの Service Worker が `/trk-file` を拾い、Capacitor の
      `resolveServiceWorkerRequests`（既定 true）経由でローカルサーバへ流してしまい、
      自前の配信に届かない → **再生 URL のオリジンを `https://127.0.0.1` に変更**して
      SW の scope 判定（origin 比較）を素通りさせる
- [x] **副因A**：スキャン由来の MIME が空/汎用値のとき `withMimeHint` が
      `new File([plainObject])` を作り中身が化ける → **MIME を拡張子から必ず補完**
- [x] **副因B**：`slice()` が未実装で、先頭バイト読み取り（失敗理由の診断・解析キャッシュ鍵）が動かない
      → **遅延 slice（`__trkSliceStart`）を実装**
- [x] 診断の足し上げ：`TrkNative.selfTest()`（実機で fetch 検証）・`ping()`・
      WebView デバッグ有効化（個人用。M5 のリリース前に無効化する）
- [ ] 実機で共有曲の再生・シーク・解析が通ること（Issue #2 に追加）

## M2.6 — 共有曲レビューの反映（遅延ファイル・全体読み・走査ゴミ）

> 2026-11-28 の外部レビュー（Google Drive の2パッチ）を trk-apk 側から先行反映。
> 詳細は [`M2-BRIDGE.md`](M2-BRIDGE.md) §7。

| # | 原因（レビュー） | 修正 | 状態 |
|---|---|---|---|
| 1 | 💾ON＋遅延ファイルが `new File([x])` で15バイトの "[object Object]" に化け、保存後に再生不能・重複キー | `TrkCompatFile`：遅延ファイルを包んだら中身を壊さず遅延のまま返す（`instanceof` は元の File のまま） | ✅ |
| 2 | 32MB超を `readAllBytes` が throw → 💾ON でフォルダー走査全体が停止（1曲で0曲） | 💾ON の実体化を try/catch（失敗しても遅延のまま）＋上流 scanHandle の例外個別処理（パッチB） | ✅（APK側） |
| 3 | 解析・逆再生・タグ書き換えが base64 ブリッジ（2MB刻み・32MB上限）で失敗 | 全体読みを `/trk-file` の fetch（Range・256MB上限・失敗時は base64 へフォールバック） | ✅ |
| 4 | 再生不能曲（ALAC等）で ⏭/自動送りが最初の曲で停止 | 上流 `stepMedia` に自動スキップ（最大10曲・4言語トースト、手動タップは理由付きで停止）＋scanHandle が `._x.mp3`/拡張子なしを除外 | ✅ 上流PR #104 マージ `c5d5f66`（依頼文経由・上流2076テスト緑）→ サブモジュール更新で APK にも反映。実機確認は Issue #2 |
| 5 | 走査が Thumbs.db/cover で3000件キャップ → リスト打ち切り | `isJunk()`（Thumbs.db・desktop.ini・AlbumArt_{…}.jpg・__MACOSX・$RECYCLE.BIN 等）を除外＋上限6000・`truncated` 返却 | ✅（APK側。拡張子/AppleDouble はパッチBで上流も） |
| 6 | コーデック互換（ALAC/AC3/MPEG-2/ProRes は端末依存） | 変更不要・**実機での再生確認リスト**に追加 | 📱 実機待ち |

- テスト：`tools/test-native-bridge.mjs` **46/46**（M2.5の31 ＋ レビュー由来の12 ＋ 💾無効化の5）
- パッチA（trk-apk）：`2026-11-28-trk-apk-m2-6-shared-playback.patch` — 原因1・2(APK側)・3・5
- パッチB（上流）：`2026-11-28-trk-upstream-skip-unplayable.patch` — 原因4と走査の拡張子対策

**決定（2026-11-28・確認済み）**：
1. パッチBは **上流 Trk-Nexus/trk へ PR**（上流非改変方針の一部をこの共通修正に限り変更。投入先＝上流で確定）
2. APK の「💾 端末に残す」は **無効化**（永続許可で実体化は不要。設定UIを隠し・prefs を強制OFF・`keepSharedOn()` 常時false）
3. 自動スキップ仕様は **レビューどおり**（最大10曲・手動⏭もスキップ・4言語トースト・手動タップは理由付き停止）
4. **Media3 への移行を M3 のうちにはじめる**（プレイヤーモードの音声を ExoPlayer、ゲーム/効果は WebView のまま分割）

- レビューの実機での設問（失敗曲の拡張子/サイズ・導入経路・💾ON/OFF・表示メッセージ）と M3 実機チェックは Issue #2 で回収
- ✅ パッチBの上流PRは解決済み（上流 PR #104 → `c5d5f66`）

## M2.7 — 上流 Patch C（再生不能曲の通知・依存関係の更新）への追従（2026-11-28）

> 上流からの返信 `2026-11-28-trk-apk-reply-patch-c-security.md` を受けた追従。
> 詳細は [`PATCH-C-FOLLOWUP.md`](PATCH-C-FOLLOWUP.md)。

- [x] 上流 PR #105 の**マージを確認**（`d43b89a`。文書の「オープン中」は古い）
- [x] **サブモジュール pin の切れを修正**：`c2a51cf`（上流に存在しないコミット）→ main `d43b89a`。
      このせいで CI `build-apk` は直近3回 Checkout で失敗し、APK が作られていなかった
- [x] **Capacitor 8.6.3 に統一**（上流と同一・`npm audit` 0件。`cap update android` で生成物の整合も確認）
- [x] **Patch C と APK の変換（b）の順序バグ**：変換中の `play()` が `NotSupportedError` を返し、
      上流が「再生できない曲」とみなして**変換完了前に次の曲へ飛ぶ**問題を修正
      （変換完了で解決する Promise を返す・失敗は上流の `error` に1回だけ・回帰テスト4件）
- [x] 上流テスト 2078/2078・APK ブリッジテスト全件・`prepare:mobile`＋`cap sync` を確認
- [ ] CI で debug APK をビルド → Google Drive へ配布
- [ ] 実機で Patch C の挙動（変換中の曲・連続失敗・シャッフル・自動再生制限/中断）を確認
      （項目は [`PATCH-C-FOLLOWUP.md`](PATCH-C-FOLLOWUP.md) §6）
- 📌 上流の既知の制限2点（全曲失敗時の理由が最後の曲になる／シャッフルで試行上限に達し得る）は
  **未修正のまま**。APK は上流を書き換えないため、上流の判断待ち

## M3 — OS統合プレイヤー（VLC / Spotify 風の土台）

実装と決定事項の全容は [`M3-MEDIA.md`](M3-MEDIA.md)（2026-11-28）。

- [ ] **Media3（ExoPlayer）へのプレイヤー音声の移行**（2026-11-28 決定＝ask #4。
      設計は [`MEDIA3-MIGRATION.md`](MEDIA3-MIGRATION.md)。プレイヤー＝Media3、ゲーム/効果＝WebView の分割）
  - [x] P1: native `TrkPlayer`（`media3-exoplayer:1.11.1`）＋ブリッジ API（既定は web バックエンド＝現状維持、
        `TrkPlayerPlugin`・`TrkNative.playerBackend`・テスト52件。`media3-session` は P2 で追加）
  - [x] P2: `core.video` のインプレース・フェアシードでプレイヤーモードだけ native へ（上流無改修・
        native失敗は web へフォールバック・ゲーム/プレビュー/動画は WebView 従来どおり。テスト計81）
  - [x] P2.1: **FFmpeg 拡張で安定化**（`EXTENSION_RENDERER_MODE_ON`＋`setEnableDecoderFallback`＝
        MediaCodec が使える曲は端末・使えない曲は FFmpeg（ALAC/AC3/DTS/TrueHD/MP1/2/3 他17種）。
        Maven 非公開のため `android/media3-ffmpeg/` にソース同梱・CI で NDK r26b+FFmpeg6.0 を自前ビルド。
        MIME ヒント（`m=` → `MediaItem.setMimeType`）で抽出器選択も固定化）
  - [x] P2.2: **再生形式セレクタ**（設定「オプション」に ExoPlayer／FFmpeg／**Media3 FFmpeg 拡張（既定）**、
        `TrkPlayer.setDecoderMode`＝OFF/PREFER/ON・位置維持で再生成・localStorage+SharedPreferences 同期）
        ＋ **Download フォルダ追加**（`addDownloadFolder`＝永続付与→失敗時は startIn=downloads の1タップピッカー、
        上流登録簿へ同式で載せて永続）＋ **🎬動画判別**（musicフォルダの .mp4/.webm/.mov に video フラグ補完。
        テスト計91）
  - [ ] P3: 実機検証（原因6 コーデック ALAC/AC3/MPEG-2/ProRes・効果なし運用の可否・通知/ロック画面）
  - [ ] P4（任意）: プレイヤー効果の取り込み方針・2プレイヤー crossfade・デコーダ追加の要否
- [x] **フォアグラウンドサービス**（`FOREGROUND_SERVICE_MEDIA_PLAYBACK`）でバックグラウンド再生を維持
  - [x] サービスの開始/停止を再生状態と同期（`TrkMediaPlugin.setState` ← mediaSession シム）
  - [x] アプリのタスク削除（スワイプ）時の挙動を決定・記録（2026-11-30 改：Activity 消失時はサービス・通知も停止。実機検証待ち）
  - [ ] 画面オフ・他アプリ起動・メモリ圧迫での生存確認（ANR/クラッシュなし）← **実機**
- [x] **メディア通知**（再生/一時停止・前後）とメタデータ・アート表示
  - [x] WebView→Android の橋渡しは**ネイティブ側が MediaSession を受け持つ**形で実装
    （`navigator.mediaSession` シム → `TrkMedia` → `TrkMediaService`、上流は無改修）
  - [x] アート：JS 側で 512px に縮小 → base64 → `MediaMetadata`/通知の large icon
  - [ ] 実機で通知の絵・ボタン・ロック画面連携を確認 ← **実機**
- [x] ヘッドセット/Bluetooth の再生・前後キー、ロック画面操作（MediaSession.Callback と接続）
  - [ ] Bluetooth ヘッドセットでの実機確認 ← **実機**
- [x] **音声フォーカス**：方針を決定・記録（一時喪失→一時停止→奪還で自動再開／ダッキングは無視＝等倍継続）
  - [ ] 他アプリの音と競合させたときの実機確認 ← **実機**
- [x] 画面消灯抑止（再生中のみ `PARTIAL_WAKE_LOCK`。Web 側 Wake Lock と二重化）
- [x] 通知権限（`POST_NOTIFICATIONS`・Android 13+）を**最初の再生時に1回だけ**要求
      （`maybeRequestNotify` → `TrkFiles.requestNotificationPermission`）
- [x] 着信・通話で一時停止し、通知の再生ボタンで復帰（フォーカス喪失ハンドラ実装）
  - [ ] 実機での挙動確認 ← **実機**
- [ ] リリース前に WebView デバッグ（`setWebContentsDebuggingEnabled`）を見直す ← M5

**完了の定義**：アプリを閉じても音が続き、通知・ロック画面・Bluetooth ボタンで操作できる。
（＝上記の「← 実機」チェックを Issue で消化すること）

## M3.5 — 画面まわりと「全ファイル」ブラウズ（2026-11-28）

実機（縦型）で見つかった 2 つの不便と、VLC の「内部メモリ」に相当する入口を APK 側で足す。
上流のファイルは一切書き換えない（`apk/js/apk-ux.js`・`apk/css/apk-ux.css`・
`TrkDisplayPlugin.java`・`TrkLibraryPlugin` の 2 メソッドだけ）。

- [x] **縦型でプレイヤーの下が見えない**：モバイルの `.mediaDialog` を「頭と操作は固定・中身だけスクロール」に直し、
      `100dvh` でも ✕・再生・「全画面で表示」に必ず触れるようにする（`apk/css/apk-ux.css`）
- [x] **全画面からの戻り道**：上端からフリックで閉じる（既定＝下スワイプ）。設定で 下／右／両方／使わない
- [x] **画面の向きの固定**：動画の全画面・ゲーム中は横画面（既定は両方 ON、個別に OFF 可）。
      `TrkDisplayPlugin.setOrientation`（UNSPECIFIED へ戻す＝端末の自動回転へ）＋ 横向きの間は常時点灯
- [x] **全ファイルのブラウズ**：`TrkLibraryPlugin.listRoots`／`listDir`（全ファイルアクセスで実フォルダーを 1 階層ずつ列挙）。
      曲・動画・字幕・画像を一覧し、選んだもの／フォルダー丸ごとを曲一覧へ読み込む。
      見た目は CSS 変数（`--trk-browse-*`）で差し替え可（`TrkApkUx.applyBrowseSkin`）
- [x] **スキン集**（`apk/skins/*.css`）：夜／紙／深藍／森／桜／ネオン／端末 の 7 種類。
      色は CSS が正本（`data-skin` で切替）、実行中に足すスキンは `TrkBrowse.registerSkin({id,name,vars})`
- [x] **検索・並べ替え・絞り込み**：このフォルダー内の部分一致（日本語・大小文字を無視）、
      名前／更新日時／大きさ／種類 の昇順・降順、すべて／曲／動画／字幕／画像
- [x] **複数選択**（☑ 選ぶ → チェックしたものだけ読み込む）・**戻る位置の記憶**（最後に開いたフォルダー）
- [x] **下の階層まで検索**（M3.7）：🔽 を押すと下のフォルダーも辿る（最大 8 階層・400 フォルダー・3000 件、
      進捗表示・「やめる」で中断）。結果は「同じ並べ替え・絞り込み」で見え、行には置き場所を添える
- [x] **検索履歴**（M3.7）：最近の検索 12 件（日本語は 1 文字から、英字は 2 文字から）。1 件ずつ／全部 消せる
- [x] **検索結果のキャッシュ**（M4.0）：下の階層検索で舐めた一覧を覚え、2 回目はネイティブを呼ばずに即返す
      （結果に「すぐ」と出る・「探し直す」で捨てられる）。古くならないよう 10 分で失効、
      フォルダーを開いたときに更新日時と突き合わせて変わった枝だけ捨てる。保存は最大 600 フォルダー
      ／約 900KB に抑え、超えたら使っていないものから落とす
- [x] **スキンをアプリ全体へ**（M3.8）：`apk/js/apk-skin.js` が上流の `--ui-*` を上書きするだけ。
      既定は「上流の見た目」（`trk_apk_skin_all = off`）、設定 →「見た目（APK）」で 7 種類から選ぶ
- [x] **お気に入りフォルダー**（M3.9）：開くとホーム（⭐ お気に入り＋🕘 最近の場所＋📂 端末）から始まり、
      よく開く場所へ 1 タップで着く。☆ で登録／★ で解除、左スワイプで削除、
      「2 回以上開いた場所」だけ自動で残す（1 回だけの場所で埋めない・自分で外した場所は戻さない）。
      既定は 8 件まで＋「ほか N 件」、↑↓ の並べ替えと ✕ は「編集」に畳む（長押しでも入れる）。
      検索欄はホームでは「お気に入りの絞り込み」になり、合わなければ「端末から探す」へ渡す

**完了の定義**：縦型でも全画面・戻る・設定が片手で届き、Download の全ファイルから曲を 2 タップで再生できる。
（2026-11-28 追加分＝M3.6：ブラウズの検索・並べ替え・選択・スキン集まで到達・M3.9 でお気に入りホーム）

## M4 — プレイヤーUXの磨き込み

上流 trk327（MediaSession・Spotify型キュー・ギャップレス/クロスフェード）を土台に、
APK 固有の詰めを行う。

- [ ] フルスクリーン Now Playing 画面のタッチ最適化（シークのスワイプ・音量ジェスチャ）
- [ ] インラインのミニプレイヤー常設と、本体プレイヤー画面への突き戻し
- [ ] 通知のアート・曲名が曲のメタデータと一致（trk327 の artwork 拡張を APK で確認）
- [ ] 前回の続き再生・キュー操作の操作数を VLC/Spotify 基準で点検（主要操作は1タップ）
- [ ] 上流機能への Android らしい導線（長押しメニュー・設定からの到達・シェアシート連携）
      — 上流は直接書き換えず、**APK 側 overlay か上流への提案（issue/PR）**で進める
- [ ] 端末のバックボタン／ジェスチャとの調停（再生中はミニマライズ、二度押しで終了等）
- [ ] 横画面・タブレット・セーフエリア（ノッチ）対応
- [ ] スリープ復帰・電話着信などの一時中断と復帰
- [ ] 空のキュー・読込中の表示・失敗曲のスキップ（recoveryUI）の整理と、1曲目/最末曲の端挙動の確認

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
- [ ] **リリース前ハードening**：WebView デバッグ OFF・minify 有効化・`TrkNative.selfTest` の診断ログ方針の確定
- [ ] 対象端末（Android 11〜16）での総当たり受入確認（初回許可1回きり・バックグラウンド再生・通知・共有フォルダ再生）
- [ ] リリースノートと APK/AAB のハッシュを記録（`docs/android.md` のリリース前チェックリストと合わせて消化）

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
