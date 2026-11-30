# M3 技術記録 — OS統合プレイヤー（通知・ロック画面・Bluetooth・バックグラウンド再生）

- 日付：2026-11-28（実装）
- 目標（[`ROADMAP.md`](ROADMAP.md) M3 の完了の定義）：
  **アプリを閉じても音が続き、通知・ロック画面・Bluetooth ボタンで操作できる。**
- 前提：上流 trk327 は Web の `navigator.mediaSession` に metadata /
  `playbackState` / `setPositionState` / `setActionHandler` を既に流し込んでいる。
  **Android WebView の `mediaSession` は OS と連携しない**ので、その全部を
  ネイティブへ橋渡しする（上流は一切書き換えない）。

## 1. 構成

```
上流（fx-dock.js / media-player-mode.js）
   │  navigator.mediaSession への代入・setActionHandler（従来どおり）
   ▼
apk/js/native-bridge.js  ← 「最初の <script src="js/…"> の前」に注入
   │  ・mediaSession を自前のシムに差し替え（fx-dock は load 時にキャプチャするため
   │    それより前でなければならない＝prepare-mobile-web.mjs が担保）
   │  ・metadata（アートは fetch→base64／400KB 超は canvas で 512px に縮小）
   │  ・playbackState / setPositionState / actions 一覧
   │  ・通知権限は最初の再生時に1回だけ要求（TrkFiles.requestNotificationPermission）
   ▼
Capacitor.Plugins.TrkMedia.setState(...)          ← TrkMediaPlugin.java
   ▼
TrkMediaService（フォアグラウンドサービス・mediaPlayback）
   ├─ android.media.session.MediaSession（通知・ロック画面・BT の操作を受け）
   ├─ Notification（MediaStyle＋前・再生/停止・次の3ボタン・曲名/アート）
   ├─ 音声フォーカス（AudioFocusRequest）
   └─ PARTIAL_WAKE_LOCK（再生中のみ）
   ▲
   └─ 操作（ボタン/ロック画面/BT/フォーカス奪還）
      → window.TrkMediaDispatch(action, data) → 上流の登録済みハンドラを呼ぶ
        （play / pause / nexttrack / previoustrack / seekto / seekbackward / seekforward）
```

- **同期の原理**：ネイティブ側の操作は必ず**上流が登録した同じ関数**を呼ぶ。
  通知の絵とアプリ内の UI が食い違うことがない。
- **ボタンの有無**：`PlaybackState` のアクションマスクは JS の
  `setActionHandler` 登録状況から組み立てる（未登録の操作は出さない）。
- **通知ボタン**：`TrkMediaButtonReceiver`（再生/一時停止トグル・前後）。
  ロック画面・ヘッドセット・Bluetooth の操作は `MediaSession.Callback` 経由。

## 2. 決定事項（方針の記録）

| 論点 | 決めたこと | 理由 |
| --- | --- | --- |
| 音声フォーカス一時喪失 | **一時停止し、奪還で自動再開**（奪還時にユーザーが止めていたら再開しない） | 通話・他アプリに配慮した標準挙動。2026-11-30 実装を決定どおりに修正：一時停止中に利用者が再生した（JS の状態が paused→playing）、または通知・ロック画面・ヘッドセットから一時停止した時点で自動再開を取り消す。奪還時に状態が paused のままのときだけ再開する |
| ダッキング（LOSS_TRANSIENT_CAN_DUCK） | **無視して等倍で再生継続** | WebView の音量を部分的に下げる経路が無いため。通知音程度は無視できる |
| タスク削除（スワイプ） | **サービスも止める**（通知・WakeLock・音声フォーカスを外す。2026-11-30 改） | 音は Activity 側の WebView／TrkPlayerPlugin で鳴るため、タスク削除で Activity が消えると音も止まる。旧方針（止めない）では、音が無いのに「再生中」の通知と WakeLock が残り、通知のボタンも消えたブリッジに届くだけだった。描画プロセス落ちの作り直しも同じ扱い。`TrkMediaPlugin.handleOnDestroy`／`TrkMediaService.onTaskRemoved` → `hostGone()` |
| サービスの再起動 | `START_NOT_STICKY` | 殺されたら音も止まる（WebView＝本体）。再起動しても状態が無いので無駄 |
| 通知の消し方 | **再生中のみ fixed（スワイプで消せない）**。停止は再生ボタンから | FGS 通知は消されると管理下が曖昧になるため。v1 はシンプルさ優先 |
| 通知の要求タイミング | **最初の再生時に1回だけ**（`maybeRequestNotify`） | 権限の文脈が「再生＝通知」で最も自然。リピート要求はしない |
| 画面消灯 | 再生中のみ `PARTIAL_WAKE_LOCK`（画面は消える・CPU は維持） | 音は続行、省電力。Web 側の Wake Lock とは二重化 |
| アート | JS 側で 512px に縮小してから base64（>400KB は縮小、>1.5MB は送らない） | 通知の large icon は小さいので無駄にビットマップを渡さない |
| 通知のスタイル | **MediaStyle＋MediaSession トークン**（プラットフォームの `android.app.Notification.MediaStyle`。依存追加なし。2026-11-30 改） | ロック画面・クイック設定のメディア枠（Android 11+）は MediaStyle 通知に `setMediaSession(token)` があるときに出る。Android 13+ で通知の許可が無いときにメディア通知として出せるのも同じ前提。旧記述「アクティブな MediaSession だけで OS が出す」は誤り。一時停止中や状態 none ではサービスを止めない：止めると、画面オフ中の曲送りで背景からの FGS 起動になり Android 12+ で失敗するため |
| プラットフォームのアート鍵 | `METADATA_KEY_ART` ＋互換リテラル `"android.media.metadata.ARTWORK"` を両方セット | プラットフォームには `METADATA_KEY_ARTWORK` 定数が無い（AOSP 確認済み）。androidx 側の読取には文字列 ARTWORK キーが効く |

## 3. 触ったファイル

| ファイル | 内容 |
| --- | --- |
| `android/.../TrkMediaPlugin.java` | JS↔サービスの橋渡し（部分更新の setState・dispatchMediaAction） |
| `android/.../TrkMediaService.java` | FGS・MediaSession・通知・音声フォーカス・WakeLock |
| `android/.../TrkMediaButtonReceiver.java` | 通知ボタンの受け口 |
| `android/.../MainActivity.java` | `registerPlugin(TrkMediaPlugin)` |
| `android/app/src/main/AndroidManifest.xml` | `<service mediaPlayback>` ＋ `<receiver>` |
| `android/variables.gradle` / `app/build.gradle` | 変更なし（**依存追加なし**＝プラットフォームの `android.media.session` で完結） |
| `apk/js/native-bridge.js` | mediaSession シム・アート変換・権限トリガ |
| `tools/prepare-mobile-web.mjs` | 注入位置を「最初の js スクリプト前」へ（fx-dock の load 時キャプチャ対策） |
| `tools/test-native-bridge.mjs` | シムの単体テスト（送信内容・ディスパッチ・注入順序） |
| `docs/M3-MEDIA.md`（本ファイル） | 記録 |

## 4. 実機で見てほしいこと（受け入れチェック）

1. 曲を再生 → **通知に曲名・アート・前/再生/次が出る**（Android 13+ では初回に通知許可を1回だけ求める）
2. アプリをホームへ → **音が続き、通知の再生/一時停止・前後が効く**
3. ロック画面 → 操作でき、**止めたときに絵が「一時停止」に戻る**
4. Bluetooth ヘッドセットの再生/停止・前後キーが効く
5. 他アプリとのフォーカス競合（一時喪失／恒久喪失）で停止・復帰の挙動を確認
6. 画面を消しても再生が続く（WakeLock）
7. **回帰**：共有フォルダの曲再生（M2.5）・「曲ファイルを追加」の曲が壊れていないこと
8. （任意）`chrome://inspect` → `await TrkNative.selfTest()` が `status:200` のまま

## 5. 既知の限界・次の候補

- 曲中の **seekバーはロック画面上は離散更新**（上流の方針どおり position は出来事のときだけ）。
  OS は再生速度から補間するが、長尺では僅かにずれることがある。
- タスク削除後は通知も停止する方針。再起動後のキュー・位置復元は別途検証する。
- 着信・通話中の挙動は端末依存（AudioFocus の TRANSIENT_LOSS で一時停止はする）。
- 通知からの「停止（dismiss）」ボタンは未実装（Android のメディア通知にも標準では無い）。
- リリース前に `WebView.setWebContentsDebuggingEnabled(true)` を外す（ROADMAP M5）。

- フォーカス復帰が JS の一時停止通知より先に届いた場合は、安全側に倒して自動再開しない。すでに一時停止中の Web UI 操作は状態変化が無ければ検知できない。どちらも実機で検証する。
