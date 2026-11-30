# UX 改善の洗い出し — Modern Web Guidance

調査日: 2026-11-30。対象: trk-apk（Capacitor / Android）。本レビュー時点では調査・提案のみで、実装変更や実機テストは行っていない。レビュー時は `trk/` サブモジュールが未展開だったため、上流 Web 本体の詳細な実装・PiP 対応状況は未確認。既存の [M3 技術記録](M3-MEDIA.md)、[Media3 移行設計](MEDIA3-MIGRATION.md)、[ロードマップ](ROADMAP.md) と重複する項目は新規実装と決めつけずに扱う。

## 参照したガイダンスと適用範囲

[GoogleChrome/modern-web-guidance-src](https://github.com/GoogleChrome/modern-web-guidance-src) の `f5f5ea4e2fad1374b52fad2a70ef81ee0133b9c0` を参照した。これは Web の実装・互換性を考えるための資料で、Android のサービスや WebView の挙動を保証するものではない。特に下記の media-player-controls は、この時点では説明と feature ID のみで、詳細な実装手順は掲載されていない。

- [media-player-controls](https://github.com/GoogleChrome/modern-web-guidance-src/blob/f5f5ea4e2fad1374b52fad2a70ef81ee0133b9c0/guides/ui-components/media-player-controls/guide.md): 再生状態と同期する操作、字幕、PiP を検討対象にする。
- [lazy-load-video-and-audio](https://github.com/GoogleChrome/modern-web-guidance-src/blob/f5f5ea4e2fad1374b52fad2a70ef81ee0133b9c0/guides/performance/lazy-load-video-and-audio/guide.md): 画面外メディアの遅延ロード、サイズ確保、動きの設定への配慮。常時再生プレイヤーに機械的に適用しない。
- [respect-os-text-scale](https://github.com/GoogleChrome/modern-web-guidance-src/blob/f5f5ea4e2fad1374b52fad2a70ef81ee0133b9c0/guides/accessibility/respect-os-text-scale/guide.md): OS の文字サイズ、200% 拡大と狭い画面でのリフローを検証。`text-scale` の WebView 対応は別途確認する。
- [background-sync-and-transfers](https://github.com/GoogleChrome/modern-web-guidance-src/blob/f5f5ea4e2fad1374b52fad2a70ef81ee0133b9c0/guides/pwa/background-sync-and-transfers/guide.md): オフライン操作や転送に関する項目であり、**音楽のバックグラウンド再生の代替ではない**。

## 優先度付き一覧

| 優先 | 項目 | 現状・課題 | 次の作業 / 完了条件 |
| --- | --- | --- | --- |
| P0 | ホーム移動・画面消灯中の連続再生 | `TrkMediaService` は mediaPlayback FGS、MediaSession、再生中の partial WakeLock を実装。通常の音声は Web 再生が既定。実機の継続性は未確認。 | 曲の途中と曲送りを含め画面オフ・ロック・他アプリ移動後も音と操作を確認。省電力設定や端末差も記録。画面を点灯し続ける必要はない。 |
| P0 | 通知・ロック画面・イヤホン | MediaSession シムから通知・OS 操作を JS に配送する実装あり。通知表示、再生状態、アートや音声フォーカスの同期は実機未確認。 | 再生/一時停止・前後・シーク・BT・着信・ヘッドホン抜去、通知許可の拒否時を検証。表示と実音が一致し、意図しない再開がないこと。 |
| P0 | タスク削除・プロセス終了時の期待値 | サービスは `START_NOT_STICKY`。OS 操作の配送先は WebView/JS。ネイティブ再生側の `TrkPlayerPlugin.handleOnDestroy` はプレイヤーを解放する。FGS が存在しても WebView や Activity の生存は保証されない。2026-11-30 に Activity 消失時はサービスも停止する方針へ変更。実機確認待ち。 | ホーム移動、履歴スワイプ、OS によるプロセス終了、ユーザーの強制停止を分けて再現・仕様決定。再起動後は明示操作でキュー/位置を復元できる設計を検討。強制停止後の継続再生は前提にしない。確実なタスク削除後の継続が必要ならサービス所有の Media3 プレイヤーを検討し、Web エフェクト喪失とのトレードオフを決める。 |
| P1 | 動画の画中画（PiP） | APK 側 manifest に `supportsPictureInPicture` がなく、APK 側に PiP 処理は見当たらない。上流や端末の WebView 対応は未確認。音声だけの再生に PiP は必須ではない。 | 動画再生中の明示ボタン・ホーム移動時の挙動を決め、Android Activity の PiP と Web の PiP の実現性を WebView で比較。入れない端末は通常再生に戻し理由を案内。縦横比、字幕、前後/再生停止、復帰、終了後の音声継続を実機確認。ゲーム画面・音声だけには誤発動させない。 |
| P1 | フォーカス・中断からの復帰 | 既存実装は一時喪失で停止・奪還で再開、ダッキングは無視という方針。端末や他アプリとの競合は未検証。 | 通話、ナビ音声、他アプリ、ユーザーが中断中に手動停止した場合を検証。ダッキング無視の体験を見直し、可能なら音量低下か一時停止を選択。 |
| P1 | 再生中の状態とエラー | 変換・未対応曲・自動スキップの経路があり、ロードマップにも整理が残る。 | 読込/変換中、再生不能、アクセス権切れ、空キューを区別し、原因と再試行・次曲の選択肢を表示。TalkBack にも状態を伝える。 |
| P1 | 操作のアクセシビリティ | 既存の縦画面スクロール等は実装済みだが、拡大文字・TalkBack の実機確認は未確認。 | 操作名・再生状態・シーク値を読み上げ可能にし、200% 文字サイズと狭い画面で主要操作が隠れないことを確認。タッチ以外のフォーカス操作も検証。 |
| P2 | 操作導線・復帰 | ロードマップ M4 にミニプレイヤー、片手操作、戻る操作、前回の続きが残る。 | ミニプレイヤーから本画面へ戻れること、再生/前後/シーク/キュー/設定への到達性を確認。位置・キューの保存頻度と権限失効時の復元方法を決める。 |
| P2 | 性能・電池 | WebView 再生、波形/視覚効果、WakeLock、変換処理の負荷は実機で要測定。 | 画面オフ中の CPU・電池・発熱を比較し、視覚処理や不要なバックグラウンド処理を抑える。画面外メディアが多数ある場合のみ遅延ロードを検討し、再生中の要素には適用しない。 |

## 追加調査（上流サブモジュール展開後）

固定済み上流 `d43b89a` の `trk/js/media-player-mode.js` には動画の Web PiP ボタン・対応判定・継続設定があり、`trk/js/subtitles.js` に PiP 向け字幕の処理もある。`player-panel.js` の Document PiP は別機能の PC 向け操作パネル。APK の WebView で動画 PiP が使えるかは実機未確認なので、新規 UI を作る前に既存の導線と Android Activity PiP の連携可能性を調べる。Chromium smoke の構築・実行結果は [SMOKE-TESTS.md](SMOKE-TESTS.md) を参照。

## 実機受け入れの最小マトリクス

- Android 11〜16 の利用可能な複数バージョンとメーカー、WebView バージョン、省電力設定を記録する。少なくとも通常の Web 再生と、設定で使うネイティブ再生/変換経路を分ける。
- 各経路でローカル曲・共有フォルダの曲・動画を使い、ホーム → 画面オフ/ロック → 10分以上の再生 → 曲送り → 復帰を確認。通知拒否時も別に確認する。
- タスク削除、プロセス終了、強制停止を別々に試す。音の継続、通知の残存・操作、再起動時のキューと位置を記録する。プロセス終了後の自動再生を前提にしない。
- 着信・他アプリ・Bluetooth 接続/切断、再生中にユーザーが停止した後のフォーカス復帰を確認する。
- PiP は動画で開始・戻る・閉じる・画面回転・字幕とコントロールを確認。非対応端末も確認する。
- 結果には端末/OS/WebView、再生経路、ファイル形式、操作手順、期待/実際、再現率を残す。自動テストでのブリッジ確認と実機の OS 統合確認は別物として扱う。

## 実装順の提案

1. まず P0 の実機検証で「既に動く範囲」と停止条件を特定する。特にタスク削除後の仕様を決める。
2. 結果に応じて再生・通知のライフサイクルを修正し、その後 PiP の小さな技術検証を行う。PiP は Web API があるだけで WebView 内で動くとは仮定しない。
3. 状態表示・アクセシビリティ・操作導線を改善し、最後に負荷を測定して最適化する。共通の Web 修正は上流への提案、Android 固有の変更は APK 側で行う。
