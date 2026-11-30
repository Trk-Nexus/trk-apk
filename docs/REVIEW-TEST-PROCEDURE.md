# trk-apk UX・smoke 検証手順書（レビュー用）

作成日: 2026-11-30  
対象: [Trk-Nexus/trk-apk](https://github.com/Trk-Nexus/trk-apk)、固定済み上流 trk `d43b89a`  
目的: 今回追加したブラウザー smoke の再現と、未検証の Android 再生 UX の確認。

## 1. 現在の状態

- 上流 smoke と APK 側のブラウザー smoke、ブリッジ単体テストは作業環境で成功。ブラウザー smoke の Android プラグインは模擬であり、実機 OS 統合を検証したものではない。
- 画面オフ・バックグラウンド・通知・Bluetooth は既存の実装があるが、今回の実機確認は未実施。履歴スワイプ後の再生継続は保証できない。
- 上流には動画の Web PiP UI があるが、Android WebView での動作は未確認。PiP 自体の新規実装は行っていない。A・B・D の後始末と通知・フォーカス修正は実機未確認。
- 2026-11-28 のパッチ一式（鳴らない曲の変換／ネイティブ、戻るボタン、イヤホン切断で一時停止、描画プロセス落ちからの復帰、端末の曲、アプリで開く）はマージ済みだが、いずれも実機未確認。3 章の 8〜12 で確かめる。

### 1.1 コードから先に見込まれる不具合（実機で真っ先に確かめる）

| 記号 | 見込み | 根拠 | 確かめる手順 |
| :-- | :-- | :-- | :-- |
| A | 履歴からスワイプして音が止まっても、通知と WakeLock（`trk:playback`）が残り続ける。**2026-11-30 の修正パッチで対処**：Activity が消えたらサービスも止める | 修正前は `TrkMediaService` を止める処理（`stopSelf`／`onTaskRemoved`）がどこにも無かった。音は WebView（Activity 側）で鳴るため、Activity が消えると音は止まるが、サービスは「再生中」のまま残る | 4・7・12 |
| B | ロック画面・クイック設定に**メディア操作（プレイヤー枠）が出ない**。Android 13 以上で通知を拒否すると、通知そのものが出ない。**2026-11-30 の修正パッチで対処**：MediaStyle＋セッショントークン | 修正前は通知が `MediaStyle`＋`setMediaSession(token)` ではなかった（素の通知＋ボタン3つ）。OS のメディア枠と「メディアセッションの通知は通知許可の対象外」の扱いは、どちらも MediaStyle の通知が前提 | 2 |
| C | WebView では PiP の入口が出ない（押せない） | Android WebView は Picture-in-Picture API に対応していない見込み。`AndroidManifest.xml` に `supportsPictureInPicture` も無い | 5 |
| D | 着信などで一時停止中に、利用者が自分で再生→一時停止しても、通話後に再開する。**2026-11-30 の修正パッチで対処**：利用者の再生・一時停止で自動再開を取り消す | 修正前は `pausedByFocus` が利用者の操作で解除されず、docs/M3-MEDIA.md の決定事項（「奪還時にユーザーが止めていたら再開しない」）と食い違っていた | 3 |

## 2. PC で自動検証

### 準備

Git、Node.js 22.12 以上、npm、Chrome または Chromium を用意する。Linux/macOS のシェルで次を実行する。`SMOKE_CHROME` は各自のブラウザーの実行ファイルに変更する。

```sh
git clone --recurse-submodules https://github.com/Trk-Nexus/trk-apk.git
cd trk-apk
npm ci
npm run prepare:mobile
npm run test:bridge
export SMOKE_CHROME=/path/to/chromium
npm run smoke:upstream
npm run smoke:mobile
```

CI 等で必要な場合に限り `export SMOKE_CHROME_ARGS='["--no-sandbox", "--disable-dev-shm-usage"]'` を設定する。通常のローカル環境ではブラウザーのサンドボックスを維持する。`npm ci` はブラウザー本体をインストールしない。

### 期待結果

- `test:bridge`: `all tests passed`。存在しないフォルダーを模擬するテストの `ENOENT` ログは想定内。
- `smoke:upstream`: 基準との差分がなく `OK` で終了。起動・譜面・画面サイズ・オフライン安全性等を確認する。途中の「window の名前の増減（報告のみ）」は情報表示で、失敗ではない。
- `smoke:mobile`: `OK: staged mobile-web boot, bridge injection, simulated media state/actions and skins` と表示され終了コード 0。APK 用スクリプトの注入順と模擬プラグインへの状態・操作を確認する。
- GitHub Actions の `browser-smoke` でも両 smoke とブリッジテストを実行する。結果は PR の Checks で確認する。

どのテストも Android WebView、実際の通知、実際の音声再生や PiP の成功を保証しない。

Debian/Ubuntu の最小環境で Chromium が `libatk-1.0.so.0` などの不足で起動しない場合は、`libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 libxcomposite1 libxdamage1` を入れる（Playwright の `npx playwright install --with-deps chromium` でも可）。

## 3. Android 実機検証（未実施）

### 準備・記録

1. テスト対象の debug APK を GitHub Actions のビルド成果物または手元の Android Studio ビルドから用意し、バージョン・コミットを記録する。
2. 端末名、Android バージョン、Android System WebView バージョン、電池の最適化設定を記録する。可能なら異なる OS・メーカーで繰り返す（最低でも Android 11〜12 と 13 以上の各1台。13 以上は通知・メディアの許可の扱いが違う）。
   - WebView のバージョン: `adb shell dumpsys package com.google.android.webview | grep versionName`
   - ログ: `adb logcat -s TrkMedia TrkPlayer TrkPcm TrkFiles TrkLibrary TrkFileWebViewClient chromium`
3. 再生可能なローカル音声、共有フォルダー内の音声、字幕付き動画、Bluetooth ヘッドセットを用意する。初回のファイル・通知権限を許可した場合と、通知を拒否した場合を分けて記録する。
4. 通常の Web 再生、変換が必要な曲、設定で選ぶネイティブ再生を区別する。破壊的な強制停止や設定変更を行う前に必要なデータを保存する。
   - 変換が必要な曲の例: ALAC の .m4a、AC3／DTS の .mka（音声だけのもの）。映像付きの .mkv は、音だけ無音で error にならないことがあり、変換の対象外。
5. 待ち時間を縮める道具（任意）
   - Doze を今すぐ起こす: `adb shell dumpsys deviceidle force-idle`（戻す: `adb shell dumpsys deviceidle unforce`）
   - 電池の記録を消してから測る: `adb shell dumpsys batterystats --reset`
   - WakeLock の確認: `adb shell dumpsys power | grep trk:playback`

### 手順と確認項目

| 番号 | 操作 | 確認・期待する挙動 |
| --- | --- | --- |
| 1 | 曲を再生し、ホームに移動。画面を消してロックしたまま10分以上待ち（任意で `force-idle` も別に試す）、曲の終わりをまたぐ | 曲の途中も、**次の曲への自動送り**も止まらない。自動送りは WebView の JS が担うため、ここが一番落ちやすい。次の曲が変換の要る曲の場合も1回試す（画面オフのまま変換→再生に進むか）。 |
| 2 | 通知・ロック画面・クイック設定・Bluetooth で再生/一時停止、前後、可能ならシーク。Android 13 以上では通知を「許可しない」でも同じことを試す | 操作と実音・画面表示・曲名・アートが一致する。ロック画面・クイック設定に**メディアの枠が出る**こと（1.1 の B の修正後）。枠のボタン（再生/一時停止・前後・シークバー）が効くか。通知を拒否したときに通知が出るか、Bluetooth・イヤホンのボタンが効くかを分けて記録する。 |
| 3 | 他の音楽アプリの再生、着信、ナビ音声、イヤホン・Bluetooth の切断をそれぞれ試す | 恒久喪失は再開しない、一時喪失は停止後にフォーカスが戻れば再開を試みる。ダッキングはアプリ側では無視する方針で、OS・端末ごとの結果を記録。切断後は自動再開しないことを確認。着信中にアプリか通知で「再生」→「一時停止」とした場合は、通話後に**再開しない**（1.1 の D の修正後）。何も触らなければ通話後に再開する。 |
| 4 | ホーム移動、履歴からスワイプ削除、OS によるプロセス終了、設定から強制停止を別々に試す | 音の継続、通知の残存と操作、再起動後のキュー/位置を記録。強制停止後の継続は期待しない。スワイプ後は**音が止まり、通知も消える**（1.1 の A の修正後）。消えずに残ったら、そのボタンを押すと何が起きるかも記録する。もう一度開いて再生すると、通知が戻ること。 |
| 5 | 動画を再生し、画中画の入口があれば押す。ホーム移動、復帰、閉じる、画面回転を試す | PiP の入口が出るか（出ない見込み、1.1 の C）。出ない・押せないときに、理由の表示が適切で、通常再生に戻れるか。回転で再生が止まらず位置が保たれるか。 |
| 6 | 文字サイズを最大にし、TalkBack を有効にして再生、シーク、前後、キュー、設定、戻るボタンを操作 | 文字や操作が隠れず、操作名・状態を読み上げられる。タップ対象が小さすぎないか（お気に入りのチップは約 30px で 48dp 未満の指摘あり）。画面端（ジェスチャーナビ・ノッチ）に操作が重ならないか（targetSdk 36 で edge-to-edge が強制）。 |
| 7 | 通常再生と画面オフ中の電池・発熱を観察。一時停止して画面オフで30分置く | 端末と設定を記録し、異常な発熱や電池消費がないか。**一時停止中に WakeLock が外れているか**（`dumpsys power`）、スワイプ削除後に残っていないか（1.1 の A）。 |
| 8 | 戻るボタン（ジェスチャー・3ボタンの両方）を、設定・ダイアログ・プレイヤー（再生中／停止中）・ゲーム中・一時停止中・ホーム画面で押す | 1回で1つだけ閉じる。再生中のプレイヤーとホーム画面では、アプリが後ろへ回って**音が続く**（終了しない）。ゲーム中は一時停止、一時停止中は後ろへ回る（勝手に再開しない）。 |
| 9 | 鳴らない形式の曲を、設定「鳴らない形式の曲」の 変換（既定）／ネイティブ で1回ずつ再生する。プレイヤーとゲームの両方で試す | 変換：「🔄 変換中 n%」→ エフェクト付きで鳴る。2回目はすぐ鳴る。30分を超える曲はプレイヤーではネイティブで鳴る。ネイティブ：プレイヤーではすぐ鳴る（エフェクトなし）。ゲームでは変換される。「🧹 一時保存を消す」で空きが戻る。 |
| 10 | 新規インストール直後に起動し、「🎵 端末の曲」の案内を 読み込む／あとで の両方で試す。許可後に再起動する。設定アプリで許可を外して起動する | ダイアログは1回だけ。Music・Download の曲が出て、再起動しても何も聞かれない。拒否後に自動では聞き直さず、ボタンから設定画面へ案内される。 |
| 11 | ファイルアプリ（Files by Google など）の「アプリで開く」と「共有」（3曲）を、アプリが動いている時と止まっている時の両方で試す | trk! が候補に出て、🕘 付きの一時の曲としてすぐ鳴る。3曲送るとすべて一覧に入る。回転しても二重に追加されない。 |
| 12 | 再生中に WebView の描画プロセスを落とす（`adb shell ps -A \| grep sandboxed_process` → `adb shell kill <PID>`） | アプリが落ちずに画面が作り直され、「画面が止まったため作り直しました」と出る。通知が「再生中」のまま残っていないか。 |

## 4. 報告テンプレート

```text
検証日 / 担当:
APK のコミット / ビルド種別:
端末 / Android / WebView:
電池設定 / 通知権限:
再生経路（Web・変換・ネイティブ）/ ファイル形式:
手順番号と操作:
期待結果:
実際の結果:
再現率:
1.1 の見込み（A〜D）に当たったか:
ログ・スクリーンショット（個人情報を除去）:
```

詳細な優先順位と設計上の注意: [UX レビュー](https://github.com/Trk-Nexus/trk-apk/blob/main/docs/UX-REVIEW-MODERN-WEB-GUIDANCE.md)。ブラウザーの補足手順: [SMOKE-TESTS.md](https://github.com/Trk-Nexus/trk-apk/blob/main/docs/SMOKE-TESTS.md)。

注: フォーカス復帰が WebView からの一時停止通知より早い場合は安全側で自動再開しない。既に paused の Web UI 操作は状態変化がなければ検知できないため、実機で追加確認する。`force-idle` は画面オフ時間の検証を代替せず、検証後に必ず `unforce` で戻す。
