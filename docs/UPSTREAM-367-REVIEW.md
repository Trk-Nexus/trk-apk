# APKから見た上流差分（2026-12-15）

`git -C trk diff --stat d43b89a 7a3f2a02` は148ファイル。APK固定版は据え置き。比較先は [trk367](https://github.com/Trk-Nexus/trk/commit/7a3f2a02)。以下は取り込み判断であり、上流更新済みという意味ではない。

|判定|対象|理由・次の確認|
|---|---|---|
|取り込み候補|trk364 辞書整理、設定検索・ダイアログのアクセシビリティ改善|Web UI 内の改善。辞書と呼び出し側を揃え、APK独自項目の表示・フォーカス復帰を確認する。|
|取り込み候補|trk361–362 レイアウト取得削減、spectrum の可視判定|音声経路を置換しない。WebViewでタブ復帰後の描画再開を確認する。|
|開発用に利用可|trk358・365 計測、367 tools/diff-for-apk.mjs|更新前の調査用。APKに同梱する必要なし。|
|単独では不可|trk359–360 遅延ロード、363 設定欄の生成延期|lazy-script.js と HTML・初期化順を一緒に更新。起動時に apk-ux が取得するチェック欄と、オフライン初回使用を確認する。|
|要統合|trk330 TrkMediaDispatch、audio-keep、fx-dock、media-player-mode|APKのネイティブ操作配送・音声復帰制御と重なる。再生停止の二重配送を検証するまで一括更新しない。上流でも sessionSong は autoPlay で startGame を呼ぶため更新だけでは解消しない。|
|対象外|trk366 配布ZIP、Web用SW更新|APKは固定ソースからステージしSWを無効化する。配布物の上書きはしない。|

library と media-player-mode の非表示時の停止処理は比較先にも残る。APKのバックグラウンド用差分は引き続き必要。更新時は厳密一致のステージング検査、再生スモーク、消灯・復帰・Bluetooth操作の実機確認を通す。
