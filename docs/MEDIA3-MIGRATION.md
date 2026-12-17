# Media3 移行設計 — プレイヤーモードの音声を ExoPlayer へ（M3 内・2026-11-28 決定）

> 決定（ask #4）: **M3 のうちにはじめる**。レビュー推奨の分割構成を採用する。
> プレイヤーモードの音声出力・デコードを Media3（ExoPlayer）へ、
> ゲーム・効果・スペクトラムは WebView のまま（レビュー「真ん中の実装」案）。

> 決定（2026-11-28 夜）: ふだんの再生は **web（<audio>）のまま**（trk のエフェクトを守るため、native を既定にする案は取り止め）。
> <audio> が鳴らせない曲だけ、設定「鳴らない形式の曲」で選んだ方法で鳴らす：
> **b. 変換して再生（既定）** … `TrkPcmTranscoder`（ExoPlayer＋FFmpeg、AudioSink 差し替えで実時間より速く WAV 化）→ cache の WAV を <audio> で再生＝エフェクト可。1曲30分・cache 1GB まで。
> **a. ネイティブで再生** … プレイヤーモードでは ExoPlayer で直接（その曲はエフェクトなし）。ゲーム中は b。
> FFmpeg の .so は `abiFilters 'arm64-v8a', 'armeabi-v7a'`（エミュレーターは `-PtrkAllAbis=true`）。

**実装ステータス**
- ✅ **P1 完了（2026-11-28）**: `media3-exoplayer:1.11.1`（variables.gradle/app build.gradle）、
  `TrkPlayerPlugin`（load/play/pause/seek/stop/getStatus・state イベント250msポーリング・mainスレッド規約）、
  `TrkNative.playerBackend`（既定 `"web"`／`setPlayerBackend("native")`）、MainActivity 登録、
  テスト +6（計52）。**既定 web = 現状の再生を完全維持**（native は休止）。
  `media3-session` は P2（`TrkMediaService` 統合）で追加。
- ✅ **P2 完了（2026-11-28）**: `core.video`（`<video id=video>`）の**インプレース・フェアシード**。
  条件は `playerBackend==="native"`（localStorage `trk_player_backend` に永続）かつ
  プレイヤーモード `_trkMediaPlayerMode` 中のみ＝**ゲーム・選曲プレビュー・動画は WebView 従来どおり**。
  - src 設定で `/trk-file?u=content://` を逆変換して `TrkPlayer.load`。blob: 等は web 素通し
  - `loadedmetadata`/`canplay`/`play`/`playing`/`pause`/`timeupdate`/`ended`/`error`/`seeked` を擬似発火
    （`media.js` の読み込み待ち promise・`videoReady`・自動スキップがそのまま機能する）
  - `currentTime/volume/muted/playbackRate/duration/paused/ended/readyState/error` を native 状態から提供
    （`TrkPlayerPlugin` に `setVolume`/`setPlaybackRate` を追加）
  - **native 失敗・8秒タイムアウト → web フォールバック**（`error` イベント → 上流の理由表示・自動スキップ）
  - 有効化: コンソール `await TrkNative.setPlayerBackend("native")`（P3 の実機検証用・再起動後も維持）
- ✅ **FFmpeg 拡張（P2.1・2026-11-28）**: 再生の「鳴る／鳴らない」安定化
  - **調査結果**: media3 は FFmpeg 拡張を Maven 公開していない（README 明記）→ `androidx/media` の
    `libraries/decoder_ffmpeg`（Apache-2.0）を `android/media3-ffmpeg/` に同梱し、CI で自前ビルド
    - CI: NDK r26b + FFmpeg release/6.0（github.com/FFmpeg/FFmpeg）を `build_ffmpeg.sh` で4ABIビルド
      → gradle の CMake が `libffmpegJNI.so` を静的リンク（キャッシュあり）
    - 同梱デコーダ: `alac ac3 eac3 dca mlp truehd mp1 mp2 mp3 flac opus vorbis aac amrnb amrwb pcm_mulaw pcm_alaw`
      （レビュー原因6の ALAC/AC3 ＋ `FfmpegLibrary.getCodecName` の対応表を埋める）
  - **切替ロジック（安定化の核心）**: `TrkPlayerPlugin` が
    `DefaultRenderersFactory.EXTENSION_RENDERER_MODE_ON` ＋ `setEnableDecoderFallback(true)`
    - 端末の MediaCodec が使える曲 → **端末側**（従来どおり・遅延最小）
    - 使えない曲・端末デコーダの初期化失敗 → **FFmpeg が救う**（フォールバック）
    - `FfmpegLibrary.supportsFormat()` は `avcodec_find_decoder_by_name()` で**ビルド済みだけ**を返す
      → 未対応は安全に非対象（ブラウザ fallback へ）
  - **MIME ヒント**: ファサードが `/trk-file` の `m=` を `TrkPlayer.load({uri, mime})` に変換
    → `MediaItem.setMimeType` で抽出器・レンダラ選択を固定化（試行錯誤による失敗を削減）
  - ライセンス: 同梱コード Apache-2.0 / FFmpeg（GPL ビルド）は trk の GPL-3.0 と互換
- ⬜ P3: 実機検証（原因6コーデック含む・下の既知の制限も確認）
- ✅ **P2.2: 再生形式セレクタ＋Download 追加＋🎬動画判別（2026-11-28）**
  - **設定「オプション」に「再生形式」欄**（APK オーバーレイが注入・上流無改修）
    | 選択肢 | 挙動（`DefaultRenderersFactory`） |
    |---|---|
    | **Media3 FFmpeg 拡張（既定）** | `EXTENSION_RENDERER_MODE_ON`＝端末 MediaCodec 優先・対応外を FFmpeg が受ける |
    | ExoPlayer | `OFF`＝端末デコーダのみ（軽量・対応コーデック限定） |
    | FFmpeg | `PREFER`＝FFmpeg ソフトデコード優先（ビルドに無い h264/hevc 等は supportsFormat が拒否し映像は自動で端末へ） |
    - 保存: JS=`localStorage trk_player_decoder` / Java=`SharedPreferences trk_player.decoderMode`（`TrkPlayer.setDecoderMode` が両方書く＝齟齬なし）
    - 再生中に変更しても位置・再生状態を保ったままプレイヤーを再生成
    - `setEnableDecoderFallback(true)` は全モードで有効
  - **Download フォルダの読み取り追加**（設定「共有フォルダ」の「📥 Download を追加」）
    - ① `TrkFiles.addDownloadFolder()`＝`primary:Download` ツリーへの永続付与を試み、実際にクエリできるか確認
    - ② 端末によっては①が弾かれる → `startIn:"downloads"` の SAF ピッカー（`EXTRA_INITIAL_URI`・API26+）を1回だけ開く
    - ③ 上流 `addSharedFolder` と同式で登録簿（IndexedDB）へ＝次回起動も自動読み込み
    - `showDirectoryPicker({startIn})` は全フォルダで初期位置が効く（music/videos/pictures 等）
  - **music フォルダの動画付きの曲の判別**: 上流 `VIDEO_ONLY_EXT`（.mkv/.mpg 等）は 🎬 を付けるが
    **.mp4/.webm/.mov が素通し**だった → APK が `ingestFolder` を包んで `video:true` を補完
    （行の 🎬 表示・字幕読み込み `subsAllowed`・動画扱いが有効になる）
  - テスト **91/91**（section15: 再生形式の保存/切替/不正値/バックエンド同期・markMvSongs の安全動作）
    ＋ Patch C 追従の4件を追加し、現在は **135 件**（`tools/test-native-bridge.mjs`）

- ✅ **Patch C 追従（2026-11-28）**: 上流 PR #105 の「`NotSupportedError` の曲だけを次へスキップ」に合わせ、
  **変換中（b）の `play()` は変換完了で解決する Promise を返す**ようにした。
  以前は変換中に `<audio>`（元ファイル）の `play()` が `NotSupportedError` を返し、上流が
  「再生できない曲」と判断して**変換が終わる前に次の曲へ飛んでいた**（最大10曲＝キュー全滅）。
  失敗時は解決して上流の `error` に 1 回だけ渡す（`NotAllowedError`/`AbortError` を曲のせいに
  しない上流の方針と同じ扱い）。詳細は [`PATCH-C-FOLLOWUP.md`](PATCH-C-FOLLOWUP.md)。
- ⬜ P4（任意）

**P2 既知の制限（native バックエンド有効時・P3/P4 で扱う）**
- プレイヤーの効果・スペクトラムは無音（WebView を通らない＝設計どおり。必要性は実機で確認）
- gapless・クロスフェード（既定OFF）・逆再生は native 非対応（挙動は未保証）
- プレイヤー以外（ゲーム BGM・選曲プレビュー・動画）は web のまま＝影響なし
- enable は `setPlayerBackend("native")`。戻すは `setPlayerBackend("web")`（即時・次曲から web）

## 1. なぜ移行するか

| 問題（レビュー原因6ほか） | WebView `<audio>` | Media3 |
|---|---|---|
| ALAC .m4a / AC3 .mkv / MPEG-2 .mpg / ProRes .mov が再生できない | デコーダが端末/WebView依存で欠ける | **Media3 がソフトデコーダ内蔵**（libavif/exoplayer コードック依存。必要なら `media3-exoplayer-decoder-ffmpeg` 等を追加検討） |
| 大ファイル（32MB超）のデコード・解析 | WebView メモリ制限 | ネイティブ側でストリーミング（ContentResolver 直読み） |
| バックグラウンド/通知との一体感 | 音声が WebView に閉じる | MediaSession がプレイヤーそのもの（M3 の中継が不要に） |
| バッテリー | WebView コードック＋JS グラフ | ネイティブデコードは省電力 |

**触らないもの（現状維持）**: ゲーム（タタコン処理・同時再生）、効果（reverb/EQ）、
スペクトラム表示、逆再生（WebAudio デコード）、動画プレイヤー（`<video>` 系は別系譜）。

## 2. 現状の接続点（調査済み・行番号は upstream `02d5fd3`）

| 場所 | 内容 |
|---|---|
| `js/media-player-mode.js:1025` | `document.createElement("audio")` — プレイヤーの音源要素（`el`/`v`） |
| `js/media-player-mode.js:1159` | `v.play()` — 再生開始（以降 `updateMediaSession()` が随時呼ばれる） |
| `js/media-player-mode.js:1210,1239` | `updateMediaSession()` — `navigator.mediaSession` へ状態反映（**M3 ブリッジのシムが受ける**） |
| `js/fx-dock.js:325` | `navigator.mediaSession` を load 時にキャプチャ（ブリッジ注入がそれより前＝M3 で解決済み） |
| `js/fx.js:705` | `createMediaElementSource(el)` — 音源を WebAudio グラフへ（効果・スペクトラム） |
| `apk/js/native-bridge.js` | M3 シム（`TrkMedia.setState` / `TrkMediaDispatch`）＋ M2.6 の fetch 配信 |
| `android/.../TrkMediaService.java` | プラットフォーム MediaSession・通知・オーディオフォーカス・WakeLock（**本移行で ExoPlayer を直接司会させる**） |

## 3. アーキテクチャ（分割案）

```
【プレイヤーモード】                     【ゲーム／効果】
 media-player-mode.js                     game.js / fx.js / spectrum.js
      │  (① 音源要素の差し替え)                 │
      ▼                                       ▼
 TrkAudioProxy（ブリッジが createElement("audio") を差し替え）   <audio>/<video> 従来どおり
      │  play/pause/seek/currentTime/ended/error イベント          │
      ▼                                                           ▼
 TrkPlayer（android.media3 ExoPlayer）                      WebView WebAudio（効果・Spectrum）
      │ content:// を ContentResolver 直読み（256MB も不要・Range も不要）
      ├─→ AudioFocus / WakeLock / 通知 / ロック画面（TrkMediaService と一体化）
      └─→ 位置・状態をポーリング/イベントで JS へ（updateMediaSession は継続）
```

### ブリッジ側の差し替え方針（上流ファイルは一切修正しない）

1. `document.createElement("audio")` をブリッジがラップ：
   プレイヤーモードが作る要素だけ `TrkAudioProxy` を返す
   （判定: `TrkNative.playerBackend` が `native` のとき。ゲーム側は素通し）。
2. プロキシは `HTMLMediaElement` 相当の最小APIを実装:
   `play/pause/load`・`currentTime`・`duration`・`paused`・`ended`・`src`・
   `addEventListener(timeupdate/ended/error/play/pause/loadedmetadata)`。
   実体は native `TrkPlayer`（ Capacitor プラグイン `TrkPlayer` ）へ委譲し、
   位置は ~250ms ポーリングで `timeupdate` を擬似発火（描画・バーは維持）。
3. `createMediaElementSource` はプロキシに対して呼ばれるので、
   **プロキシでは WebAudio グラフへ繋がない**（音はネイティブから出るため）。
   `fx.js` 側は無改変（呼び出しが失敗しないようブリッジで空実装に丸める）。
4. `navigator.mediaSession` シムは維持。違いは「ハンドラを JS の `v.*` ではなく
   `TrkPlayer` へ直接届ける」よう `TrkMediaDispatch` の経路を分岐
   （UI との二重管理を避けるため、再生状態の真実は常に native）。

## 4. 既知のトレードオフ（レビューの論点）

| 論点 | 初期方針 | 将来 |
|---|---|---|
| プレイヤーの効果・スペクトラム | **プレイヤーモードでは無効**（音が WebView を通らないため）。ゲームの効果は従来どおり | 必要なら (a) ExoPlayer → WebView へ取り込み（遅延増）or (b) ネイティブ FX を検討。**実機で必要性を確認してから** |
| gapless・クロスフェード（既定OFF） | native バックエンド時は**無効**（単一 ExoPlayer のため） | フェーズ2で ExoPlayer を2台（crossfade=2 player、gapless=queue） |
| 動画プレイヤー | **WebView のまま**（`<video>` 系・字幕・壁紙は別系譜として温存） | 需要確認後に動画のみ media3 の別経路 |
| 逆再生 | WebAudio デコードの従来経路を維持（音源は element前提 → native バックエンド時は無効化し「映像のみ」等は従来どおり） | native 逆再生は対象外 |
| コーデック（原因6） | Media3 で大半が解消するが、**端末依存は実機リストで確認**（ALAC/AC3/MPEG-2/ProRes の実機再生） | 不足時 `media3-exoplayer-decoder-*` 追加 |

## 5. フェーズ（各フェーズ = 1 PR、CI 緑 → 次へ）

- **P1 — native プレイヤー（土台）**
  - 依存: `androidx.media3:media3-exoplayer` / `media3-session`（`androidx.media` は不使用＝過去の事故参照）
  - `TrkPlayerPlugin`（play/pause/seek/toUri 読込/状态取得）＋ `TrkPlayerService`（Media3 の `MediaSession` を M3 の TrkMediaService と統合 or差し替え）
  - `content://` を `ContentResolver` データソースで直読み。通知・フォーカス・WakeLock は M3 実装を踏襲
  - ブリッジ API: `TrkPlayer.*` + `TrkNative.playerBackend`（既定 `web`、切替は設定ではなく実験フラグ）
  - テスト: ブリッジの API 存在・イベントディスパッチ（Node）、Java は CI
- **P2 — プレイヤーモードの切替**
  - `document.createElement("audio")` ラップ＋`TrkAudioProxy`（§3）
  - `TrkMediaDispatch` の分岐（native 真実）、`updateMediaSession` 維持確認
  - フラグ ON/OFF 双方で既存46テストが绿を維持
- **P3 — 実機検証（原因6 と併走）**
  - ALAC/AC3/MPEG-2/ProRes の再生、通知/ロック画面、バックグラウンド、画面オフ、
    効果なし運用が許容か（ユーザー確認）、gapless/crossfade 無効時の挙動
- **P4 — フェーズ2（任意）**: 効果の取り込み方針決定、2プレイヤー crossfade、
  コーデックデコーダ追加の要否

## 6. リスク登録

- **WebAudio グラフとの分岐漏れ**（fx.js:705 がプロキシに呼ばれることを検証テストで固定）
- **位置同期の滑らかさ**（250ms ポーリング → スライダー詰まりは `seekto` 時の強制同期で吸収）
- **二重出力**（プロキシ化漏れで element と ExoPlayer が同時に鳴る → `play()` 直前に element を `muted` 化する保険を P2 に組む）
- **Media3 バージョン**（compileSdk 36 / AGP 8.13 で安定する最新 stable を採用、AndroidX media とは無関係）
- M3 のプラットフォーム MediaSession 実装（ゼロ依存）と Media3 MediaSession の**重複統合**を P1 で整理

## 2026-12-17：「再生できる形に変換中… 0%」で止まる件

- **原因（変換が進まない）**：Media3 1.8 より後（少なくとも 1.11.1）では、`MediaCodecAudioRenderer`／`DecoderAudioRenderer` の `isReady()` は `AudioSink.hasPendingData()` だけで決まる（1.8 までは「または デコーダー側の準備」も見ていた。1.11.1 の jar でも `super.isReady()` を呼ばないことを確認）。`TrkPcmTranscoder.CaptureSink.hasPendingData()` が常に `false` だったため、レンダラーが一度も READY にならず、プレイヤーは BUFFERING のまま止まっていた。進み具合は READY になってから送っていたので、表示は 0% のまま。5分の見張りまでエラーにもならなかった。
- **修正**：`hasPendingData()` を「書き始めてから終わりまで true」にした。進み具合と「進まない」見張り（20秒、音が増えなければ `stalled`）は READY を待たずに始める。長さは分かった時点で取る。
- **同時に直したこと**
  - `/trk-file` が開けないとき、許可が無ければ 403、ファイルが無ければ 404 を返す（従来はどちらも 404 で理由を捨てていた）。
  - WebView の「形式に対応していない」（code 4）は、読めないときにも出る。そのため変換へ回す前に 1 バイトだけ読んで確かめ、403/404 なら変換せずに理由を出して上流へ返す。
  - 変換ごとに別の `.part` を使う（取り消した前の変換が同じファイルを消さないように）。古い `.part` は掃除する。
  - 取り消し後に届いた失敗は `superseded` として返す。
  - ExoPlayer の許可エラー・ファイルなしは `no_permission`／`not_found` として JS へ返す。
- **Media3 を上げるとき**：`AudioSink` を自前で実装している箇所（`CaptureSink`）は、レンダラーの準備判定の変更に直接影響される。`smoke`／`test:bridge` では検出できないので、実機で1曲変換して確かめる。
