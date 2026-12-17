# 上流パッチの確認（trk330 → trk367）

## 概要

trk-apk の現在の pin: `d43b89a` (trk330)
上流の最新: `7a3f2a0` (trk367)

trk330 は既に trk-apk に取り込み済み（PR #22/#23 経由）。trk331 以降の変更を確認。

## 取り込める部分

### trk331-trk332: アクセシビリティ・UI の改善
- OS の文字サイズへの追随
- 指の 44px タップ領域
- 下のバーに焦点が隠れない
- **影響**: CSS・JS の軽微な変更。APK のオーバーレイと競合しない
- **取り込み**: ✅ 可能（サブモジュール更新のみ）

### trk333: 確認ダイアログを `<dialog>` に
- `confirm()`/`prompt()` をカスタムダイアログに置き換え
- **影響**: `library.js` の大幅な変更
- **取り込み**: ✅ 可能（APK 側の変更は不要）

### trk334-trk336: 焦点管理・操作パネル
- 焦点があるあいだは操作パネルを隠さない
- 映像の上の焦点の輪
- Tab キーで画面の外へ抜ける問題を修正
- **影響**: `video-max.js` の `syncChrome()` に `holdForFocus()` を追加
- **取り込み**: ✅ 可能（APK の `apkHoldAllowed()` と競合しない）

### trk337: ことばの切替
- 設定と初回の案内で言語を切替
- **影響**: `core.js`, `main.js`, `library.js`
- **取り込み**: ✅ 可能

### trk338-trk339: 設定の検索欄・見出しの道具箱
- 設定の検索欄を1本に統合
- 見出しの道具箱を登録して並べる形に
- **影響**: `mobile-shell.js`, `core.js`
- **取り込み**: ✅ 可能（APK の設定パッチのアンカーが変わる可能性あり→確認必要）

### trk340-trk341: 読み上げ
- 小ダイアログ・初回の案内が読み上げ
- **影響**: `main.js`, `library.js`
- **取り込み**: ✅ 可能

### trk342-trk344: 数字・日付・並び順
- OS の「暗い」「白黒」に合わせる
- 数字の桁を揃える
- 並び順・日付・数字を「いまのことば」で
- **影響**: `core.js`, `i18n.js`, `library.js`
- **取り込み**: ✅ 可能

### trk345-trk346: confirm()/prompt() の土台
- 危ない操作の置き換え
- **影響**: `library.js`, `core.js`
- **取り込み**: ✅ 可能

### trk348-trk349: 小窓・プレイリスト
- 残りの小窓もアプリの窓に
- プレイリストの曲順をキーボードでも変えられるように
- **影響**: `media-player-mode.js`, `library.js`
- **取り込み**: ✅ 可能

### trk357-trk367: 起動の軽量化・安定化
- 起動の重さを測定・軽量化
- frame-interp を要るときまで作らない
- 閉じた欄の中身を起動で作らない
- ことばの辞書を2か所に書かない
- **影響**: `core.js`, `media-player-mode.js`, `mobile-shell.js`
- **取り込み**: ✅ 可能（パフォーマンス改善）

## 取り込めない部分・注意が必要な部分

### trk330 のパッチ（既に APK 側で実装済み）
- イヤホンの再生/一時停止: `TrkMediaDispatch` の受け口
- 全画面の長押し: `videoMaxHoldSeek` 設定
- エフェクトタブ: `playerExitEffects` 設定
- **状態**: ✅ 既に trk-apk の `prepare-mobile-web.mjs` でパッチ済み
- **注意**: 上流の trk330 と APK のパッチは同一の機能を実現しているが、実装方法が異なる
  - 上流: `core.settings` を使う
  - APK: `window.TrkApkUiPrefs` を使う
  - **理由**: APK は上流の `core.settings` に書き込めないため、独自の実装になっている

### trk335: 軽量版の案内
- 軽量版の MMD が段で消える理由を直す
- **影響**: 上流の配布用ファイル
- **取り込み**: ⚠️ APK には影響しない（配布 ZIP 用の変更）

## 推奨されるアクション

1. **サブモジュールを trk367 まで更新**: 起動の軽量化・アクセシビリティ改善を取り込む
2. **パッチのアンカー確認**: trk338-trk339 で `mobile-shell.js` の設定周辺が変わる可能性
3. **smoke テスト**: 更新後に `npm run smoke:playback` で回帰確認

## 2つの不具合の原因と修正方針

### 不具合1: イヤホンの次の曲でゲームモード突入

**原因**:
- 上流の `sessionSong(dir)` (media-player-mode.js:1301) と `goNext()` (fx-dock.js:332) は、`autoPlay` 設定が ON のとき自動的にゲームを開始する
- ライブラリ画面（タイトルフェーズ）でイヤホンの「次の曲」を押すと、`TrkMediaDispatch("nexttrack")` → `sessionSong(1)` または `goNext()` が呼ばれる
- これらが `selectSong()` の後に `startGame()` を呼ぶため、ゲームモードに入ってしまう

**修正方針**:
- ❓謎設定「イヤホンの次の曲でゲームを始めない」を追加（既定 OFF）
- OFF のとき: イヤホン操作ではゲームを開始しない（曲の選択だけ）
- ON のとき: 従来の動作（autoPlay 設定に従う）

**実装場所**:
- `apk/js/native-bridge.js`: `TrkMediaDispatch` で `nexttrack`/`previoustrack` をインターセプト
- または、上流の `sessionSong`/`goNext` にパラメータを追加（上流への PR が必要）

### 不具合2: 画面を閉じている時の長押し早送り

**原因**:
- 現在の APK のパッチでは `document.hidden` でチェックしている
- しかし、実機では `document.hidden` が画面オフ時に正しく設定されない場合がある
- また、タッチイベントが画面オフ後も配信される場合がある

**修正方針**:
- ❓謎設定「画面オフ時の長押しを止める」を追加（既定 OFF）
- OFF のとき: 画面オフ時は長押しを無効化（`TrkDisplay` の画面状態を使用）
- ON のとき: 従来の動作（`document.hidden` のみで判断）

**実装場所**:
- `tools/prepare-mobile-web.mjs`: `video-max.js` のパッチに画面状態のチェックを追加
- `apk/js/native-bridge.js`: 画面状態の監視を追加
