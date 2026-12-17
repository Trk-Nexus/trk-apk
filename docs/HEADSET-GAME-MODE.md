# イヤホン操作と長押しシークの不具合修正（2026-12-17）

## 概要

実機で報告された2つの不具合を修正し、それぞれを❓謎設定として実装した。

## 不具合1: イヤホンの次の曲でゲームモードに突入する

### 症状

ライブラリ画面（タイトルフェーズ）で曲を再生中に、イヤホン（Bluetooth/有線）の
「次の曲」ボタンを押すと、次の曲が選ばれた直後に**自動でゲームモードが始まって
しまう**。

### 原因

上流の `sessionSong(dir)`（`js/media-player-mode.js`）と `goNext()`（`js/fx-dock.js`）
は、曲を選んだあとに `core.settings.autoPlay` が ON だと `startGame()` を呼ぶ設計。
これは**UI から明示的に曲を選んだとき**の挙動としては正しいが、イヤホンのハード
ウェアキーから来た `nexttrack`/`previoustrack` も同じ経路を通るため、結果として
ゲームが始まってしまう。

### 修正

- ❓謎設定「イヤホン操作でゲームを自動開始しない」を追加
  - **既定 ON**: イヤホン操作ではゲームを始めない（不具合修正）
  - OFF: 従来の動作（autoPlay 設定に従う）
  - localStorage キー: `trk_apk_no_auto_game_from_hw`

- `media-player-mode.js`: `apkSessionSongNoAuto(dir)` を追加。`sessionSong` と同じく
  曲を選ぶが、`autoPlay` を見ず `startGame()` を呼ばない。`nexttrack`/`previoustrack`
  のハンドラは、`noAutoGameFromHw` が ON のときにこれを使う。

- `fx-dock.js`: `apkGoNextNoAuto()` を追加。`goNext()` と同じく曲を選ぶが、
  `autoPlay` を見ない。fx-dock の `nexttrack` ハンドラは、`noAutoGameFromHw` が ON
  のときにこれを使う。

### 影響範囲

- プレイヤー内の `stepMedia`（⏭ ボタンや自動送り）は変更しない
- UI から曲を選んだ場合の autoPlay 動作は変更しない
- イヤホン・通知・ロック画面からの次/前の操作だけが対象

## 不具合2: 画面を閉じている時に長押しの早送りが起動する

### 症状

プレイヤーを閉じたあとや、プレイヤー以外の全画面表示（TV ドック等）で、意図せず
長押しシークが起動してしまう。

### 原因

従来の APK パッチ（`apkHoldAllowed`）は、プレイヤーの外では**常に長押しシークを
許可**していた。プレイヤーの外でも video-max の全画面が開いていれば、タッチ操作が
そのまま長押しシークとして解釈される。

### 修正

- ❓謎設定「プレイヤー以外でも全画面の長押しシークを使う」を追加
  - **既定 OFF**: プレイヤーの外では長押しシークを使わない（不具合修正）
  - ON: 従来の動作（プレイヤーの外でも許可）
  - localStorage キー: `trk_apk_hold_seek_outside`

- `video-max.js` の `apkHoldAllowed()` を変更:
  - プレイヤー内: `holdSeek` 設定が ON のときだけ許可（従来どおり）
  - プレイヤー外: `holdSeekOutside` 設定が ON のときだけ許可（**既定 OFF**）

### 影響範囲

- プレイヤー内の長押しシークは `holdSeek` 設定で制御（変更なし）
- プレイヤー外の全画面（TV ドック等）では、既定で長押しシークが無効
- `holdSeekOutside` を ON にすると、従来の動作に戻る

## 設定の場所

どちらも設定 → オプション →「画面（APK）」セクションに表示される。

## テスト

`npm run test:bridge` に 14 件のテストを追加（全 149 件以上）。

- `TrkApkUiPrefs` の新しいキーの存在と既定値
- localStorage への保存・読み込み
- ステージング後のファイルに関数と参照があること
- `apkSessionSongNoAuto` が `startGame` を呼ばないこと
- `apkSessionSongNoAuto` が `autoPlay` 設定を参照しないこと
- `apkHoldAllowed` が `holdOutsidePref` を返す分岐を持つこと

## 確認（実機待ち）

- Bluetooth イヤホンでライブラリ画面から次の曲 → ゲームが始まらないこと
- 通知の「次へ」ボタンでも同様にゲームが始まらないこと
- プレイヤーを閉じた後の全画面で、長押ししてもシークが始まらないこと
- 設定を OFF/ON に切り替えたあと、即座に動作が変わること
