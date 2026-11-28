# 上流 Patch C の追従（2026-11-28）

受け取った文書：`2026-11-28-trk-apk-reply-patch-c-security.md`（上流 trk チームからの返信）
上流 PR：<https://github.com/Trk-Nexus/trk/pull/105>「fix: 再生不能曲の通知と Capacitor 依存関係の更新」

## 1. 上流の状態（確認結果）

| 項目 | 文書の記載 | 実際（2026-11-28 時点の確認） |
| --- | --- | --- |
| PR #105 | オープン中・未マージ | **マージ済み**。main は `d43b89aca388c80a32e3b2461bca432ecda2945d` |
| Patch C コミット | `88e99cd0` | 一致（main に含まれる） |
| 依存関係更新コミット | `09e2ac56`（PR HEAD） | 一致（同上） |
| ベース | Patch B マージ後 `c5d5f66` | 一致 |
| `npm run check` | 2078 件成功 | **2078/2078 成功**（本リポジトリのサブモジュールで再実行） |
| `npm audit` | 0 vulnerabilities（8.6.3 へ更新後） | **0（`--omit=dev` も 0）** |
| APK ビルド | 未実施（SDK/JDK 無し） | 本ラウンドでも**ローカルでは未実施**（CI で実施） |

→ 文書の「まだ main にはマージされていません」は**すでに古い**。追従は「main の pin 更新」で足りる。

## 2. 見つけた実害：サブモジュール pin の切れ（CI が全滅していた）

- trk-apk の pin は `c2a51cf4`（上流の**別ブランチのコミット**）で、上流の main 履歴に存在しない。
  → `actions/checkout` の `submodules: recursive` が
  `fatal: remote error: upload-pack: not our ref c2a51cf4…` で失敗。
- GitHub Actions `build-apk` は直近3回（13:29 / 13:29 / 13:52）**すべて Checkout で失敗**し、
  APK が作られていなかった（テストも FFmpeg ビルドも走っていない）。
- 対応：`trk` を main `d43b89a`（Patch B＋Patch C＋依存関係更新を含む）へ更新。
  **上流へは何も push していない**（上流非改変の方針のまま）。

## 3. trk-apk 側の追随（このラウンドの変更）

1. **サブモジュール更新** `c2a51cf` → `d43b89a`（Patch B・Patch C・Capacitor 8.6.3 を含む）
2. **Capacitor を 8.6.3 に統一**（`@capacitor/core` / `android` / `cli`）
   - 上流と同一版。`npm audit` は 0 件（旧 8.5.2 では uuid→xcode 経由で 3 件）
   - `npx cap update android` と `cap sync` のあと `android/` に差分が出ないこと（＝生成物の整合）を確認
3. **Patch C と APK の「鳴らない曲の変換（b）」の順序バグを修正**（`apk/js/native-bridge.js`）
   - 上流は `play()` が `NotSupportedError` を返した曲だけをスキップ対象にする。
   - APK は形式非対応の曲を「変換して再生」するが、変換中は `<audio>` に**元ファイル**が入っており、
     `play()` が `NotSupportedError` を返していた。→ 上流 `stepMedia` が
     「再生できない曲」と判断し、**変換完了前に次の曲へ飛ぶ**（最大10曲＝全曲変換中なら全滅）。
   - 修正：変換中は「変換完了で解決する Promise」を `play()` が返す（失敗時は解決して上流の
     `error` 経由で1回だけ知らせる）。`NotAllowedError`/`AbortError` を曲のせいにしない上流の方針と一致。
   - 回帰テスト4件を追加（`tools/test-native-bridge.mjs`）。
4. ドキュメント更新（本ファイル・`docs/ROADMAP.md`・`docs/MEDIA3-MIGRATION.md`）

## 4. 検証

| 項目 | 結果 |
| --- | --- |
| 上流 `npm run check`（サブモジュール内） | **2078/2078 成功** |
| 上流 `tests/skip-unplayable.test.mjs`（Patch C の回帰） | 9/9 成功 |
| `tools/test-native-bridge.mjs`（APK ブリッジ） | **全件成功**（Patch C 追従の4件を追加） |
| `npm run prepare:mobile` → `cap sync` | 成功（`native-bridge.js` の注入順も維持） |
| `npm audit` / `npm audit --omit=dev` | 0 / 0 |
| APK の実ビルド・実機再生 | **CI と実機で確認**（この環境に JDK/Android SDK が無いため） |

## 5. 残る宿題（上流の「既知の制限」への返信）

上流の文書にある未修正2点は、APK 側でも**そのまま残る**（上流の修正を待つ。APK は上流を書き換えない）。

1. 全曲失敗時、状態行には**最初ではなく最後**の曲の失敗理由が出る。
2. シャッフル時は失敗曲を再選択し得るため、再生可能な曲が残っていても試行上限（10曲）に達することがある。

APK 側の補足（実機確認の観点）:

- 変換（b）で失敗した曲は `error` を1回だけ上流へ渡す＝上の1・2の対象になるが、
  **変換済み WAV はキャッシュ**されるため、同じ曲の再選択は2回目以降は即座に鳴る。
- ネイティブ（a）で失敗した曲は、`TrkPlayer` の `error` → `nativeToWebFallback` → web の
  `error` の順で1回だけ上流へ渡る（二重スキップしない）。

## 6. 実機で見ていただきたいこと（Patch C と APK の組み合わせ）

- [ ] 非対応形式（ALAC .m4a / AC3 .mkv など）の曲で ⏭・自動送り → 変換中の進捗表示が出て、
      **変換後にその曲が鳴る**（スキップされない・トーストが出ない）
- [ ] 変換が終わらない／失敗した曲だけがスキップされ、「⏭ 再生できない曲を飛ばしました（n曲…）」が**1回**出る
- [ ] 手動で曲をタップ → 失敗理由が出て止まる（飛ばさない）。もう一度タップすると変換キャッシュで即再生
- [ ] 自動再生制限・中断（`NotAllowedError` / `AbortError`）では曲を飛ばさず、その場に留まる
- [ ] 設定「鳴らない形式の曲」＝**ネイティブで再生（a）**でも、プレイヤーでは変換せず鳴る
      （ゲーム中は変換＝譜面同期のため）
- [ ] シャッフルで失敗曲を含むキューを送ったとき、再生可能な曲が残っていれば止まらない
