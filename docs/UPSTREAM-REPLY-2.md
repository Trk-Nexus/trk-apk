# 上流 trk への返信（2026-11-28・第2便）— APK で見つけた「縦型の画面」と「全ファイル」

Patch C の返信（`docs/PATCH-C-FOLLOWUP.md`）の続きです。今回は**上流のバグ報告ではなく**、
「APK（Android の WebView）で触ってみて分かったこと」と「上流にも効きそうな提案」をまとめました。
APK 側はもう直してあります（上流のファイルは一切書き換えていません）。

---

## 1. 縦型のスマホでプレイヤーの下が見えない

### 症状

スマホを縦にしてメディアプレーヤーモードを開くと、**「一時停止」より下に何も出ない**。
「全画面で表示」も「← 曲リストに戻る」も画面の外にあって、触れませんでした。
横向きにすると出てきます。

### 原因（`trk/css/style.css` の mobile 指定）

```css
@media(max-width:680px){
  .mediaDialog{ width:100%; height:100vh; height:100dvh; ... }
}
```

`.mediaDialog` は `display:flex; flex-direction:column` ですが、**中身に `flex:0 0 auto` が無い**ため、
`.mediaQueuePanel`（`min-height:130px`）と `.mediaOptions`（2 列グリッド）が伸び、
`.mediaDialog` の `overflow:hidden` で**下が切れます**。
`.instBody` の `overflow-y:auto` は `.mediaDialog` の直下の子ではないので効きません。

さらに `100dvh` は Android のキーボード表示中に実寸より大きいままになることがあり、
そのときは**操作の列ごと**画面の外へ出ます。

### APK での直し方（上流を変えない上書き）

`apk/css/apk-ux.css` で、mobile のときだけ次のように上書きしました。

```css
@media (max-width:680px){
  .mediaDialog{ display:flex; flex-direction:column; height:100dvh; max-height:100dvh; min-height:0; overflow:hidden; }
  .mediaHeader, .mediaDisplay, .mediaControls, .mediaProgressRow, .mediaFooter{ flex:0 0 auto; }
  .mediaQueuePanel{ flex:1 1 auto; min-height:0; max-height:none; overflow-y:auto; }
  .mediaQueueList{ overflow:visible; max-height:none; }
}
```

### 上流への提案（小さめ）

同じ 4 行を `style.css` の mobile 節に入れるだけで直ります（APK 側の上書きを消せます）。
`height:100dvh` は残してよいですが、**スクロールする 1 か所を決める**のが肝でした。
`@media (orientation: landscape) and (max-height:480px)` で `.mediaDisplay` を 64px ほどに詰めるのも併せてどうぞ。

---

## 2. 動画の全画面に「指で戻る」道がほしい（提案）

`#videoMaxView` の閉じ方は ✕・ESC・黒いところのクリックの 3 つで、どれも**マウス前提**でした。
縦型のスマホだと、上・下のバーは自動で隠れる（`mediaChromeIdle`）ため、
「全画面をやめる」ためだけに画面の端を 1 回叩いてバーを出し、✕ を狙う必要があります。

APK では上流を触らずに、`TrkVideoMax.close()` を呼ぶ**上端からのフリック**を重ねました（既定は下スワイプ）。

```js
/* 上端 18% 以内で始まった 1 本指のスワイプ。
   ・64px 以上 ・縦横のうち縦が 1.35 倍以上 ・900ms 以内 のときだけ閉じる
   （ゆっくり動かしたときは「つまんで移動」、2 本指は拡大に譲る） */
window.addEventListener("pointerdown", ..., {capture:true});
window.addEventListener("pointermove", ..., {passive:false, capture:true});
```

上流入りの案：`video-max.js` に `closeGesture: "down"|"right"|"both"|"none"` を足し、
既定を `"down"` にする（＝今の APK と同じ）。`TrkVideoMax` の API は増やさず、
`video-max.js` の中だけで完結できます。**2 本指ピンチ（trk212）と長押しシーク（trk188）を壊さない**のが条件で、
上の 3 条件（開始位置・距離・時間）で実質ぶつかりません。

---

## 3. 端末の向きを固定したい（APK 固有・上流は不要）

Web からは `screen.orientation.lock()` が使えますが、**全画面（Fullscreen API）の中だけ**しか効かず、
`#videoMaxView` は Fullscreen を使っていないので縦のままです。
APK では `Activity.setRequestedOrientation(SENSOR_LANDSCAPE)` を 1 つのプラグイン
（`TrkDisplayPlugin.setOrientation`）にして、次の 2 つで切り替えています。

- 動画の全画面を開いている間（`TrkVideoMax.onChange`）
- ゲーム中（`Trk.core.phase` が `playing`／`paused`）

どちらも既定 ON・設定で個別 OFF。抜けるときは `UNSPECIFIED`（端末の自動回転）へ戻します。
マニフェストの `configChanges` に `orientation|screenSize` が入っているので、切り替えで Activity は作り直されず、
**再生も WebView も止まりません**。

上流にお願いしたいこと：`Trk.core.screen`（＝`title`／`settings`／…）と `phase` の変化だけは
今のまま公開を続けてください（APK はこの 2 つを見て向きを決めています）。
`window.Trk.overlay` に「全画面の動画」「プレイヤー」が載るなら、なお嬉しいです。

---

## 4. ブラウザーから「端末の全ファイル」を見たい（VLC の内部メモリ相当）

上流のフォルダー読み込み（`showDirectoryPicker`／`webkitdirectory`）は、
**端末の索引に載っている曲・動画**しか拾えません。実際に困ったのは：

- `.mka`／`.alac` のままのファイル（`MEDIA_EXT` の外なので一覧に出ない）
- 新しくコピーした直後のファイル（索引が追いつくまで出ない）
- `.cue` しか無いアルバム、`.ts` の録画、`Download/` に散らばった動画

APK では全ファイルアクセス（`MANAGE_EXTERNAL_STORAGE`・サイドロード段）で
`/storage/emulated/0` と SD カードを**1 階層ずつ**列挙し、専用のブラウザー画面を重ねました
（`TrkLibraryPlugin.listRoots`／`listDir`＋`apk/js/apk-ux.js`）。
選んだものは上流の `addSongFiles`（音）／`addVideoFiles`（映像）にそのまま渡すので、
**上流の一覧・解析・再生の道は変わりません**。

上流への提案として意味がありそうなのは次の 2 つです。

1. **`MEDIA_EXT` に `.mka`／`.weba`／`.m4b` を足す**（中身は同じ MP4/Matroska なので、Chrome でそのまま鳴ります）。
   APK 側ではブラウズから入れるときに個別に通していますが、上流の「＋ ファイルを追加」は
   `MEDIA_EXT` で弾くので、同じファイルが入口によって入ったり入らなかったりします。
2. **フォルダー読み込みの `skipped` の内訳を出す**（「対象外が何件」だけでなく「拡張子ごと」）。
   `Download/` のような混ざったフォルダーでは、何が弾かれたか分かると users が助かります。

---

## 5. ついでに（小さめ）

- `videoMaxHint`（「触れると操作が出ます」）は縦型だと下のバーの真上に重なります。
  `body.helpTextOff` と同じ扱いで、**縦型では出さない**か、`bottom:calc(62px + env(safe-area-inset-bottom))` に。
- `.mediaDialog` の mobile 幅で `.mediaFooter > *` が `display:block; margin:3px 0` になりますが、
  `min-height` が無いのでタップ領域が 32px ほどになります。`min-height:44px` を推奨（タッチ端末の目安）。
- `TrkVideoMax` は `Object.freeze` 済みで API が増やせません。`chromeMode` のように
  **読み取り専用の関数を 1 つ足す**ぶんには互換が壊れないので、`closeGesture` の案と一緒にどうぞ。

---

## こちらの状況（2026-11-28）

- 上流 `trk` は `d43b89a`（PR #105 ＋ Patch C）のまま。**submodule は書き換えていません**。
- APK 側は `apk/js/apk-ux.js`・`apk/css/apk-ux.css`・`TrkDisplayPlugin.java`・
  `TrkLibraryPlugin` の追加 2 メソッドのみ（上流の JS/CSS は 1 行も変えていません）。
- 検証：`node tools/test-native-bridge.mjs` は全件 green（今回の分を 30 件ほど追加）。
  実機の画面確認は CI の APK でお願いします（サンドボックスにブラウザーが無いため）。

---

## 6. 追記（同じ日・M3.6）：一覧の「検索・並べ替え」は APK 側で足しました

Download のような混ざったフォルダーでは、**探す**のがいちばん時間を使うところでした。
APK のブラウズ画面に次の 3 つを足しています（上流の曲一覧には手を入れていません）。

- 検索：開いているフォルダーの中で、ファイル名の部分一致（日本語・英字の大小を無視）
- 並べ替え：名前／更新日時／大きさ／種類 × 昇順・降順。名前は数字を自然に（`曲2` < `曲10`）
- 絞り込み：すべて／曲／動画／字幕／画像

上流への提案として、**曲一覧の検索欄（`mediaSearch`）に「大きさ・更新日時で並べ替え」を足す**のは
いかがでしょう。`mediaQueueList` は 2 列グリッドなので、並べ替えの選択肢は
`mediaOptions` の 1 枠（`select`）で足りるはずです。手元のフォルダーに数千曲あると、
「新しい順」「軽い順」で絞れるだけで探す時間がかなり変わります。

見た目は APK 側で **7 種類のスキン**（夜／紙／深藍／森／桜／ネオン／端末）を用意しました。
色は `--trk-browse-*` の CSS 変数だけで持っているので、スキンを増やすのは CSS 1 枚です。
上流のスキン（`js/skins-*.js`）とは別系統にしてあるので、上流のスキン定義には影響しません。

---

## 7. 追記（同じ日・M3.7/M3.8）：下の階層の検索と、スキンの「全体適用」

### 下の階層まで検索

開いているフォルダーの中だけでは足りない場面（`Download/` にサブフォルダーが散らばっている）が
多かったので、🔽 を押すと下の階層も辿るようにしました（最大 8 階層・400 フォルダー・3000 件）。
進捗は「いま何フォルダー見たか」を 1 行で出し、**途中で「やめる」で止められます**。
結果は同じ並べ替え・絞り込みで見せ、行には置き場所（`Download/sub/`）を添えています。

上流への提案：`mediaSearch`（プレイヤーの検索欄）も、いまは開いているキューの絞り込みだけです。
**「下の階層（＝登録した共有フォルダーの全走査）まで探す」** にすると、
フォルダーを開かずに曲名で探せるようになります。走査は `scanHandle()` がすでに持っているので、
`lastScan` を検索対象に使うだけでも近いことはできます（重いので、結果はキャッシュ推奨）。

### 検索履歴

最近の検索を 12 件まで残すようにしました（日本語は 1 文字から、英字は 2 文字から）。
`Download` のようなフォルダーでは「前に探した名前」を打ち直すことが多く、効きます。

### スキンの全体適用（APK 側）

APK のスキンは `--trk-browse-*`（ブラウズ画面）と `--ui-*`（上流の全体）の **2 系統**に分けました。
理由は、上流の見た目を勝手に変えないためです：既定は **「元の見た目」＝上流のまま**で、
設定で選んだときだけ `:root` の `--ui-*` を上書きします（`apk/js/apk-skin.js`）。

上流への提案としては、**`:root` の `--ui-*` を 1 か所にまとめて文書化**してもらえると助かります。
いまは `css/style.css` の 15〜27 行目にまとまっていますが、`skins-*.js` 側が別の変数を足しているので、
「どの変数を変えれば全体の色が変わるか」が外からは分かりにくいです。`docs/` に一覧があると、
APK のような外側のテーマが作りやすくなります（`--ui-bg` / `--ui-panel` / `--ui-soft` / `--ui-text` /
`--ui-muted` / `--ui-border` / `--ui-button` / `--ui-button-hover` / `--ui-field` / `--ui-accent` /
`--ui-on-accent` / `--ui-gold` / `--ui-glow` の 13 個で、ほぼ足りました）。
## 8. 追記（同じ日・M3.9/M4.0）：お気に入りのホームと、検索の「2 回目」

### お気に入りのホーム（M3.9）

「フォルダーを辿る」操作そのものが重いので、ブラウズを開いたら **ホーム**から始まるようにしました。
⭐ お気に入り（☆ で登録・★ で解除・左スワイプで削除）、🕘 最近開いた場所、📂 端末 の 3 段です。
UX で気をつけたのは次の 4 点です。

1. **勝手に増やさない**：よく開く場所は自動でも残しますが、対象は「2 回以上開いた場所」だけ。
   1 回開いただけの場所でホームが埋まると、かえって探しにくくなるためです。
2. **外したら戻さない**：自分で ★ を外した場所は、その後いくら開いても自動では戻しません
   （`trk_apk_browse_fav_off`）。これが無いと「外したのに戻ってくる」＝お気に入りが信用されません。
3. **いつもの操作だけを表に出す**：既定は 8 件まで（「ほか N 件」で展開）。↑↓ の並べ替えと ✕ は
   「編集」（または長押し）に畳み、通常時はタップで開くだけにしました。
4. **行き止まりを作らない**：8 件を超えても下に必ず「📂 端末」があり、検索欄はホームでは
   「お気に入りの絞り込み」になり、合わなければ「端末のフォルダーから探す」へ渡します。
   ← はホームへ戻り（閉じない）、カードの先が消えていたらその場でカードを片付けます。

### 検索結果のキャッシュ（M4.0）

下の階層検索は毎回 400 フォルダーを舐めるので、探した一覧を覚えて 2 回目を速くしました。
**古くならないことを優先**し、次の 3 つで無効化します。

- 10 分で失効（`CACHE_TTL`）
- フォルダーを開いたときに更新日時（`listDir` の `dirs[].modified`）と突き合わせ、変わった枝だけ捨てる
- 結果には「すぐ」と出し、**「探し直す」** ボタンでいつでも捨てられる

保存は最大 600 フォルダー／約 900KB。超えたら使っていないものから落とします。

上流への提案：`listDir` の結果に **フォルダー自身の更新日時**（いまは `dirs[].modified` と
`files[].modified` だけで、返ってくる一覧そのものの `modified` は無い）を足してもらえると、
「このフォルダーの中身が変わったか」を 1 回の呼び出しで判定できて、キャッシュの判定がさらに確かになります。
