# イヤホンの再生・一時停止ボタン

MediaSession の `KEYCODE_HEADSETHOOK` と `KEYCODE_MEDIA_PLAY_PAUSE` は、押下の最初の 1 回だけ APK の `toggle` として扱う。キーを離したイベントや長押しのリピートは消費し、二重切り替えを防ぐ。これらは Android 標準のダブルタップによる曲送りには割り当てず、押すたびに再生／一時停止を切り替える。独立した再生・一時停止・前後送りキーは Android 標準の処理に任せる。

再生状態は Android 側の非同期スナップではなく、WebView 内の実際のプレイヤー状態で判定し、登録済みの play / pause ハンドラへ送る。利用者が押したときはフォーカス復帰による自動再開予約を取り消す。MediaSession に PLAY_PAUSE アクションも公開する。

## 確認

`TrkMediaKeysTest` はヘッドセット両キーの押下・リピート・解放と別キーの委譲を JVM で確認する。`npm run smoke:playback` は無音 WAV と模擬 Capacitor を使い、画面表示中／非表示中／プレイヤー画面外の toggle を Chromium で確認する。実 Android のイベント配送や Bluetooth の機器固有挙動は検証できない。

実機では有線・Bluetooth の機種ごとに、画面表示中、ホーム、画面オフ、プレイヤーを閉じた状態で、1回押すと止まり、もう1回で同じ位置から再開すること、長押しで何度も切り替わらないことを確認する。独立した再生／一時停止／前後キー、通知、着信・イヤホン切断、タスク削除も回帰確認する。端末の OS、機器名、再生方式、設定、logcat の `TrkMedia: button` と `[trk-media] dispatch` を記録する。OS が別アプリへキーを配送した場合や WebView／サービスが終了した場合はこの処理に届かず、再生を保証できない。
