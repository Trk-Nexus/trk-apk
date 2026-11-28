# trk-apk 権限の設計（PERMISSIONS）

- 日付：2026-11-27
- 前提：方針は「**インストール（初回）時に許可を持ち、再起動時の確認を省く**」。
- 上流のWeb版の権限挙動（File System Access API）との差分を含む。
- **この文書は設計と実装の突き合わせ表**。実装が変わったら同じ行を更新する。

## 1. 方針

1. **確認は最大1回**。初回起動（または初回の選択操作）で受けた許可は端末に永続させ、
   以降の起動では**確認ダイアログを出さない**（許可が端末側で取り消された場合のみ出す）。
2. **インストール時に自動で付く権限**（マニフェスト・確認なし）と、**初回に1回聞く権限**
   （ランタイム／特別許可）を区別して管理する。
3. 権限は「遊ぶために最小」。**送信しない・計測しない**（上流のプライバシー方針）を崩さない。
4. Google Play 向けは別段（`READ_MEDIA_*`）で作り、サイドロード段と** flavor で分ける**（ROADMAP M5）。

## 2. 権限一覧

### A. インストール時（マニフェスト・確認なし）

| 権限 | 目的 | 備考 |
| --- | --- | --- |
| `INTERNET` | オプション機能（カタログ照合・アドオン例の参照など） | 曲・記録の送信はしない（上流方針） |
| `ACCESS_NETWORK_STATE` | オンライン状態の表示判定（任意機能用） | |
| `WAKE_LOCK` | 再生中の画面消灯抑止（Web Wake Lock の保険） | trk は既定オン |
| `VIBRATE` | ゲームの触覚フィードバック | |
| `FOREGROUND_SERVICE` | バックグラウンド再生の維持（M3） | |
| `FOREGROUND_SERVICE_MEDIA_PLAYBACK` | 上記のうちメディア再生種別（Android 14+ で必須） | |
| `POST_NOTIFICATIONS` 以外の通知制御 | メディア通知は本権限＋M3 のサービス | |

### B. 初回に1回だけ要求する権限（ランタイム／特別）

| 権限 | 段 | いつ聞く | 再起動時 | 目的 |
| --- | --- | --- | --- | --- |
| `MANAGE_EXTERNAL_STORAGE`（全ファイルアクセス） | **サイドロード段** | 初回の「ミュージックフォルダを共有」タップ時（設定画面へ一度だけ誘導） | **聞き直さない**（状態を保存し、起動時に黙って確認） | 端末中の曲・動画・画像を VLC 風に直接読む |
| `READ_MEDIA_AUDIO` | **Play 段**（サイドロードでも取れたら有効） | 初回1回 | 同上 | 音楽ライブラリの読み取り（Android 13+） |
| `READ_MEDIA_VIDEO` | Play 段 | 初回1回 | 同上 | 動画の読み取り |
| `READ_EXTERNAL_STORAGE` | Play 段（Android 12 以下） | 初回1回 | 同上 | 旧世代の外部ストレージ |
| `POST_NOTIFICATIONS` | 全段 | 初回の再生開始時（通知が要るタイミングで） | 同上（一度許可すれば自動） | メディア通知・ロック画面操作 |
| SAF ツリー許可（`takePersistableUriPermission`） | 全段の**代替・併用** | フォルダ選択の1回 | **永続して聞き直さない** | フォルダ単位の共有（上流 UI 互換） |
| 端末の曲（Music・Download）の読み取り（2026-11-28 決定1） | 全段 | 初回の案内「🎵 読み込む」または共有フォルダ欄「🎵 端末の曲」のタップ時に1回（`READ_MEDIA_AUDIO`／`READ_MEDIA_VIDEO`、12 以下は `READ_EXTERNAL_STORAGE`。`TrkLibraryPlugin`） | **聞き直さない**（起動時に黙って確認。設定で外されたときだけ再案内） | MediaStore で Music・Download の曲を読む。旧「📥 Download を追加」（SAF・タップ0回）は Android 11 以上で Download を選べず SecurityException になるため削除 |
| 「アプリで開く」／共有で受けた曲（決定2） | 全段 | 確認なし（送り手が付けた一時的な URI 許可） | — | 保存しない「一時の曲」（🕘）。アプリを閉じると一覧から消える |

### C. 明示的に使わないもの

- 位置情報・連絡先・カレンダー・録音・カメラ・広告ID — **要求しない**。
- 曲・スコア・設定の**外部送信** — 上流の設計どおり行わない。

## 3. 「再起動時の確認」を消す仕組み

> **実装状況（2026-11-28）**：SAF 永続化・全ファイルアクセス確認/要求・通知の確認/要求は
> `TrkFilesPlugin`（Java）として実装済み。JS 側は `apk/js/native-bridge.js`。
> 経路の詳細と既知の制限は [`M2-BRIDGE.md`](M2-BRIDGE.md)。実機での受け入れ確認は未了。
> **M3 追記**：`POST_NOTIFICATIONS` の「初回の再生開始時に1回だけ」の呼び出しを実装
> （mediaSession シムの最初の `playbackState=playing` → `maybeRequestNotify`）。詳細は
> [`M3-MEDIA.md`](M3-MEDIA.md)。

```
初回起動
  └─ フォルダ共有タップ → 許可を要求（ダイアログ1回）
        ├─ サイドロード段：全ファイルアクセスの設定画面 → 戻ったら状態を保存
        ├─ Play 段：READ_MEDIA_* のシステムダイアログ
        └─ 併用可：SAF ツリー選択 → takePersistableUriPermission（OSが永続）
  └─ SharedPreferences に { granted: true, at: ... } を保存

2回目以降の起動
  └─ 起動時に黙って状態確認（ダイアログなし）
        ├─ granted → 保存済み URI / MediaStore を走査して曲リストを復元
        └─ 端末側で取り消し済み → そのときだけ初回フローを再案内
```

- **Web 版との違い**：WebView の File System Access API は使えないため、
  `<input type=file>`（今回のみ）ではなくネイティブ経路に載せ替える（`apk/js/` アダプタ）。
- 「取り消されたときだけ聞く」は、Android の設定で利用者が許可を外した場合に限る。

## 4. Play Store との兼ね合い（リスクと対策）

- `MANAGE_EXTERNAL_STORAGE` は Play の**許可ケース登録（declaration）が必要**で、
  却下・削除のリスクがある。音楽再生アプリの定番は `READ_MEDIA_AUDIO`。
- 対策：**flavor で分ける**
  - `sideload`（GitHub Releases / 既定）：`MANAGE_EXTERNAL_STORAGE` を要求
  - `play`（M5）：同権限をマニフェストから外し、`READ_MEDIA_AUDIO`/`READ_MEDIA_VIDEO` ＋ SAF 永続フォルダで代替
- 両 flavor 共通の受け入れ条件：**初回1回の許可 → 以降の起動は無確認**。

## 5. プライバシー表記の連動

- 権限を増減したら `privacy.html`（上流）とストア説明の該当節を同じ内容で更新する
  （上流側の更新は上流リポジトリで、APK 側の追記は `apk/` オーバーレイで行う）。
- ログ・issue・PR に許可状態の詳細個人情報・Secret を書かない。
