# apk/ — APK 固有のオーバーレイ

`tools/prepare-mobile-web.mjs` が `mobile-web/` を作った**あと**、このディレクトリの
内容をそのまま上に重ねます。上流（`trk/`）のファイルは一切書き換えないため、
上流追従と APK 固有の機能を並存できます。

## 実装済み（M2）

- `js/native-bridge.js` — `showDirectoryPicker` のネイティブ実装・`URL.createObjectURL` パッチ・
  IndexedDB 復元対応のハンドル（`window.TrkNative` ファサード付き）。
  `tools/prepare-mobile-web.mjs` が staged `index.html` の `js/shared-folders.js` より前へ
  script タグを注入する（上流の index.html は直接編集しない）。
  詳細：[`../docs/M2-BRIDGE.md`](../docs/M2-BRIDGE.md)

## 今後の予定（M3〜）

- 通知連携（メディア通知の操作を JS へ渡す補助など）

## ルール

1. 上流のファイルと**同名衝突は禁止**（同名＝上流の上書き＝追従事故の元）。衝突が必要なら上流に相談する。
2. このディレクトリ直下の `README.md` はオーバーレイにコピーされない。
3. ネイティブ実装（Java）は `android/` 側に置く。ここは Web 側だけ。
