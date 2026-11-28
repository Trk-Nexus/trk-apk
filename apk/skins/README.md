# apk/skins — ブラウズ画面の見た目（スキン）

`apk/css/apk-ux.css` のブラウズ画面は、色をすべて CSS 変数で持っています。
ここに 1 ファイル足すだけで、見た目を差し替えられます。

## 変数

| 変数 | 用途 |
| --- | --- |
| `--trk-browse-bg` | 背景（グラデーション可） |
| `--trk-browse-fg` | 文字 |
| `--trk-browse-muted` | 補助文字（大きさ・項目数） |
| `--trk-browse-accent` | 強調（選択中の枠・「読み込む」ボタン） |
| `--trk-browse-row` | 行の背景 |
| `--trk-browse-row-active` | 行を押したとき |
| `--trk-browse-line` | 区切り線 |
| `--trk-browse-radius` | 角の丸み |
| `--trk-browse-font` | 文字の種類（省略時は端末の既定） |

## 足し方

1. `apk/skins/<id>.css` を作る（下の見本をコピー）
2. `apk/js/apk-browse.js` の `SKINS` に同じ id と名前を足す
   （アプリ内の「見た目」ボタンに出ます。CSS だけで試すときは 1 は不要）
3. `npm run prepare:mobile` で `mobile-web/` に反映される

値はアプリ内の「見た目」で選んだスキンが `#trkBrowse` の `style` に直接入ります。
つまり **CSS を書き換えなくても切り替わる**（同梱の 7 種類）ので、ここに置くのは
「同梱しない自作スキンを配りたいとき」の型です。

現在のスキン：`night`（既定）／`paper`／`midnight`／`forest`／`sakura`／`neon`／`hacker`。
