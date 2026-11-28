// SPDX-License-Identifier: GPL-3.0-or-later
package com.trk.agrg;

import android.Manifest;
import android.content.ContentUris;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.provider.Settings;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.File;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 2026-11-28 決定1・2。
 * <ul>
 *   <li>決定1（方式A）：端末の曲（Music・Download）を MediaStore で読む。許可は READ_MEDIA_AUDIO／VIDEO
 *       （12 以下は READ_EXTERNAL_STORAGE）のダイアログ1回。フォルダーの追加は要らない。
 *       Android 11 以上の SAF では Download を選べない（公式文書の制限）ため、こちらを基本にする。</li>
 *   <li>決定2：「アプリで開く」（ACTION_VIEW）と共有（ACTION_SEND／SEND_MULTIPLE）で受けた曲を JS へ渡す。
 *       受け取った URI の読み取り許可は一時的なので、JS 側は保存しない「一時の曲」として扱う。</li>
 * </ul>
 * 権限の正本は docs/PERMISSIONS.md。
 */
@CapacitorPlugin(
    name = "TrkLibrary",
    permissions = {
        @Permission(strings = { Manifest.permission.READ_MEDIA_AUDIO, Manifest.permission.READ_MEDIA_VIDEO }, alias = "media"),
        @Permission(strings = { Manifest.permission.READ_EXTERNAL_STORAGE }, alias = "mediaLegacy")
    }
)
public class TrkLibraryPlugin extends Plugin {

    private static final String PREFS = "trk_library";
    private static final String KEY_ASKED = "mediaAsked";
    private static final String EXTRA_HANDLED = "trk_open_with_handled";
    private static final int MAX_FILES = 6000;
    /** MediaStore から読む場所（RELATIVE_PATH の先頭）。 */
    private static final String[] ROOTS = { "Music/", "Download/" };

    private final ExecutorService io = Executors.newSingleThreadExecutor();

    @Override
    public void load() {
        /* 冷えた起動（アプリが動いていない状態で「アプリで開く」）は、起動 Intent をここで1回だけ見る */
        try {
            if (getActivity() != null) handleIntent(getActivity().getIntent());
        } catch (Throwable t) {
            Logger.warn("TrkLibrary: initial intent failed: " + t);
        }
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        handleIntent(intent);
    }

    /* ---------------- 許可（初回1回） ---------------- */

    private String mediaAlias() {
        return Build.VERSION.SDK_INT >= 33 ? "media" : "mediaLegacy";
    }

    static boolean mediaGranted(Context c) {
        if (Build.VERSION.SDK_INT >= 33) {
            return ContextCompat.checkSelfPermission(c, Manifest.permission.READ_MEDIA_AUDIO) == PackageManager.PERMISSION_GRANTED;
        }
        return ContextCompat.checkSelfPermission(c, Manifest.permission.READ_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED;
    }

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private JSObject mediaStatus() {
        JSObject ret = new JSObject();
        boolean granted = mediaGranted(getContext());
        boolean asked = prefs().getBoolean(KEY_ASKED, false);
        String perm = Build.VERSION.SDK_INT >= 33 ? Manifest.permission.READ_MEDIA_AUDIO : Manifest.permission.READ_EXTERNAL_STORAGE;
        boolean rationale = getActivity() != null && getActivity().shouldShowRequestPermissionRationale(perm);
        ret.put("granted", granted);
        ret.put("asked", asked);
        /* canAsk：ダイアログを出せる見込み（未質問か、一度断られただけ）。false ならアプリの設定画面へ案内する */
        ret.put("canAsk", !granted && (!asked || rationale));
        return ret;
    }

    @PluginMethod
    public void checkMediaAccess(PluginCall call) {
        call.resolve(mediaStatus());
    }

    @PluginMethod
    public void requestMediaAccess(PluginCall call) {
        if (mediaGranted(getContext())) {
            call.resolve(mediaStatus());
            return;
        }
        prefs().edit().putBoolean(KEY_ASKED, true).apply();
        requestPermissionForAlias(mediaAlias(), call, "onMediaPermission");
    }

    @PermissionCallback
    private void onMediaPermission(PluginCall call) {
        call.resolve(mediaStatus());
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        try {
            Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.fromParts("package", getContext().getPackageName(), null));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
            call.resolve();
        } catch (Throwable t) {
            call.reject("cannot open settings: " + t.getMessage());
        }
    }

    /* ---------------- MediaStore の走査（scanFolder と同じ形で返す） ---------------- */

    @PluginMethod
    public void scanMediaStore(PluginCall call) {
        final String root = call.getString("name", "端末の曲");
        io.execute(() -> {
            JSObject out = new JSObject();
            JSArray files = new JSArray();
            int[] skipped = { 0 };
            if (!mediaGranted(getContext())) {
                out.put("name", root);
                out.put("files", files);
                out.put("skipped", 0);
                out.put("denied", true);
                call.resolve(out);
                return;
            }
            int n = query(MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL), root, files, skipped, 0, true);
            boolean videoOk = Build.VERSION.SDK_INT < 33
                || ContextCompat.checkSelfPermission(getContext(), Manifest.permission.READ_MEDIA_VIDEO) == PackageManager.PERMISSION_GRANTED;
            if (videoOk) {   /* MV（動画付きの曲）も同じ一覧へ。13 以上は動画の許可が別 */
                query(MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL), root, files, skipped, n, false);
            }
            out.put("name", root);
            out.put("files", files);
            out.put("skipped", skipped[0]);
            out.put("truncated", files.length() >= MAX_FILES);
            call.resolve(out);
        });
    }

    private int query(Uri base, String root, JSArray files, int[] skipped, int count, boolean audio) {
        final boolean q = Build.VERSION.SDK_INT >= 29;
        List<String> cols = new ArrayList<>();
        cols.add(MediaStore.MediaColumns._ID);
        cols.add(MediaStore.MediaColumns.DISPLAY_NAME);
        cols.add(MediaStore.MediaColumns.SIZE);
        cols.add(MediaStore.MediaColumns.MIME_TYPE);
        cols.add(q ? MediaStore.MediaColumns.RELATIVE_PATH : MediaStore.MediaColumns.DATA);
        StringBuilder sel = new StringBuilder();
        List<String> args = new ArrayList<>();
        if (q) {
            sel.append("(");
            for (int i = 0; i < ROOTS.length; i++) {
                if (i > 0) sel.append(" OR ");
                sel.append(MediaStore.MediaColumns.RELATIVE_PATH).append(" LIKE ?");
                args.add(ROOTS[i] + "%");
            }
            sel.append(") AND ").append(MediaStore.MediaColumns.IS_PENDING).append("=0");
        }
        /* 着信音・通知音・アラームは曲ではない（Music・Download の外にあることが多いが念のため） */
        if (audio) {
            sel.append(sel.length() > 0 ? " AND " : "");
            sel.append(MediaStore.Audio.AudioColumns.IS_RINGTONE).append("=0 AND ")
               .append(MediaStore.Audio.AudioColumns.IS_NOTIFICATION).append("=0 AND ")
               .append(MediaStore.Audio.AudioColumns.IS_ALARM).append("=0");
        }
        try (Cursor c = getContext().getContentResolver().query(base, cols.toArray(new String[0]),
                sel.length() > 0 ? sel.toString() : null, args.isEmpty() ? null : args.toArray(new String[0]),
                MediaStore.MediaColumns.DISPLAY_NAME + " ASC")) {
            if (c == null) return count;
            while (c.moveToNext() && count < MAX_FILES) {
                long id = c.getLong(0);
                String name = c.getString(1);
                long size = c.isNull(2) ? -1L : c.getLong(2);
                String mime = c.getString(3);
                String rel = relativeDirOf(c.getString(4), q);
                if (rel == null || TrkFilesPlugin.isJunk(name, false)) {
                    skipped[0]++;
                    continue;
                }
                JSObject o = new JSObject();
                o.put("rel", root + "/" + rel + name);
                o.put("name", name);
                o.put("size", size);
                o.put("mime", mime == null ? "" : mime);
                o.put("uri", ContentUris.withAppendedId(base, id).toString());
                files.put(o);
                count++;
            }
        } catch (Throwable t) {
            Logger.warn("TrkLibrary: MediaStore query failed: " + t);
        }
        return count;
    }

    /** "Music/Album/"（Q+ の RELATIVE_PATH）または DATA の絶対パスから、Music・Download 以下の相対フォルダを作る。 */
    static String relativeDirOf(String raw, boolean isRelativePath) {
        if (raw == null) return null;
        String p = raw.replace('\\', '/');
        if (!isRelativePath) {
            int slash = p.lastIndexOf('/');
            p = slash >= 0 ? p.substring(0, slash + 1) : "";
            String lower = p.toLowerCase(Locale.ROOT);
            int at = -1;
            for (String r : ROOTS) {
                int k = lower.indexOf("/" + r.toLowerCase(Locale.ROOT));
                if (k >= 0 && (at < 0 || k < at)) at = k;
            }
            if (at < 0) return null;
            p = p.substring(at + 1);
        }
        for (String r : ROOTS) {
            if (p.regionMatches(true, 0, r, 0, r.length())) {
                if (!p.endsWith("/")) p = p + "/";
                return p;
            }
        }
        return null;
    }

    /* ================= 2026-11-28：全ファイルのブラウズ（VLC の「内部メモリ」相当） =================
     *
     * MediaStore は「端末が索引した曲・動画」しか返さない。VLC のブラウザーは
     * /storage/emulated/0（内部メモリ）や SD カードの実際のフォルダーを直に見るので、
     * 索引に載っていないファイル（.alac のまま・.mka・.cue しか無い・新しくコピーした等）も出る。
     *
     * APK は全ファイルアクセス（MANAGE_EXTERNAL_STORAGE・サイドロード段）を持っているので、
     * java.io.File で同じことができる。ここでは「1階層だけ」を返し、JS 側のブラウザー UI が
     * フォルダーを開くたびに呼ぶ（6000件の一括走査をやめ、大きなフォルダーでも固まらない）。
     *
     * 返す uri は content://（TrkFiles の readFile / TrkFileServer がそのまま読める）。
     * 権限が無い端末（Play 向けの段）でも落ちないよう、失敗は空の一覧として返す。
     */

    /** 内部メモリのルート（/storage/emulated/0）。無ければ null。 */
    private static File primaryRoot() {
        try {
            File f = android.os.Environment.getExternalStorageDirectory();
            if (f != null && f.isDirectory()) return f;
        } catch (Throwable ignored) {}
        File f = new File("/storage/emulated/0");
        return f.isDirectory() ? f : null;
    }

    /** ブラウズの入口（内部メモリ・SD カード）。 */
    @PluginMethod
    public void listRoots(PluginCall call) {
        io.execute(() -> {
            JSObject ret = new JSObject();
            JSArray roots = new JSArray();
            boolean allowed = Build.VERSION.SDK_INT < 30 || android.os.Environment.isExternalStorageManager();
            ret.put("allFiles", allowed);
            File primary = primaryRoot();
            if (primary != null) {
                JSObject o = new JSObject();
                o.put("id", "primary");
                o.put("name", "内部メモリ");
                o.put("path", primary.getAbsolutePath());
                o.put("uri", uriOf(primary));
                roots.put(o);
            }
            /* /storage の下にある他のボリューム（SD カード・USB） */
            try {
                File storage = new File("/storage");
                File[] kids = storage.listFiles();
                if (kids != null) {
                    Arrays.sort(kids, (a, b) -> a.getName().compareToIgnoreCase(b.getName()));
                    for (File k : kids) {
                        if (k == null || !k.isDirectory()) continue;
                        String n = k.getName();
                        if ("emulated".equals(n) || "self".equals(n)) continue;
                        JSObject o = new JSObject();
                        o.put("id", "vol:" + n);
                        o.put("name", n);
                        o.put("path", k.getAbsolutePath());
                        o.put("uri", uriOf(k));
                        roots.put(o);
                    }
                }
            } catch (Throwable ignored) {}
            ret.put("roots", roots);
            call.resolve(ret);
        });
    }

    /**
     * 1 フォルダーの中身（ファイルとフォルダー）を返す。
     * path は内部メモリの絶対パス（/storage/emulated/0/Download など）。
     * 危険な path（.. による脱出）は拒否する。
     */
    @PluginMethod
    public void listDir(PluginCall call) {
        String raw = call.getString("path", "");
        final File dir = safeDir(raw);
        if (dir == null || !dir.isDirectory()) {
            call.reject("not a readable directory: " + raw);
            return;
        }
        io.execute(() -> {
            JSObject ret = new JSObject();
            JSArray files = new JSArray();
            JSArray dirs = new JSArray();
            int skipped = 0, total = 0;
            boolean truncated = false;
            try {
                File[] kids = dir.listFiles();
                if (kids != null) {
                    Arrays.sort(kids, (a, b) -> {
                        boolean da = a.isDirectory(), db = b.isDirectory();
                        if (da != db) return da ? -1 : 1;
                        return a.getName().compareToIgnoreCase(b.getName());
                    });
                    for (File k : kids) {
                        if (k == null || (k.isHidden() && !BROWSE_SHOW_HIDDEN)) { skipped++; continue; }
                        String name = k.getName();
                        if (isJunkForBrowse(name, k.isDirectory())) { skipped++; continue; }
                        if (total >= MAX_BROWSE_ENTRIES) { truncated = true; break; }
                        total++;
                        if (k.isDirectory()) {
                            JSObject o = new JSObject();
                            o.put("name", name);
                            o.put("path", k.getAbsolutePath());
                            o.put("uri", uriOf(k));
                            o.put("modified", k.lastModified());
                            try { String[] l = k.list(); o.put("count", l == null ? 0 : l.length); } catch (Throwable t) { o.put("count", 0); }
                            dirs.put(o);
                        } else {
                            JSObject o = new JSObject();
                            o.put("name", name);
                            o.put("path", k.getAbsolutePath());
                            o.put("uri", uriOf(k));
                            o.put("size", k.length());
                            o.put("modified", k.lastModified());
                            o.put("mime", guessMimeByName(name));
                            files.put(o);
                        }
                    }
                }
            } catch (Throwable t) {
                Logger.warn("TrkLibrary: listDir failed: " + t.getMessage());
            }
            ret.put("path", dir.getAbsolutePath());
            ret.put("name", dir.getName().isEmpty() ? "内部メモリ" : dir.getName());
            ret.put("parent", dir.getParent());
            ret.put("dirs", dirs);
            ret.put("files", files);
            ret.put("skipped", skipped);
            ret.put("truncated", truncated);
            call.resolve(ret);
        });
    }

    private static final int MAX_BROWSE_ENTRIES = 2000;
    /* 隠しファイル（.nomedia など）は標準では出さない。設定で出す（JS の browse 引数ではなく定数で切替）。 */
    private static final boolean BROWSE_SHOW_HIDDEN = false;

    /** 端末や PC が勝手に作るファイル（TrkFilesPlugin.isJunk と同じ規約）＋ブラウズ専用の除外。 */
    private static final Set<String> BROWSE_JUNK_FILES = new HashSet<>(Arrays.asList(
        "thumbs.db", "ehthumbs.db", "desktop.ini"
    ));
    private static final Set<String> BROWSE_JUNK_DIRS = new HashSet<>(Arrays.asList(
        "android", "__macosx", "$recycle.bin", "lost.dir"
    ));

    private static boolean isJunkForBrowse(String name, boolean dir) {
        if (name == null || name.isEmpty()) return true;
        String lower = name.toLowerCase(Locale.ROOT);
        if (dir) return BROWSE_JUNK_DIRS.contains(lower);
        return BROWSE_JUNK_FILES.contains(lower);
    }

    /** ".." で外へ出ようとする path を弾いたうえで File にする（存在は呼び出し側で確認）。 */
    static File safeDir(String raw) {
        if (raw == null) return null;
        String p = raw.trim();
        if (p.isEmpty()) p = "/storage/emulated/0";
        if (p.contains("..")) return null;
        File f = new File(p);
        try {
            String canon = f.getCanonicalPath();
            if (!canon.startsWith("/storage") && !canon.startsWith("/sdcard") && !canon.startsWith("/mnt")) return null;
            return new File(canon);
        } catch (Throwable t) {
            return null;
        }
    }

    /** 端末側のファイル → TrkFileServer / readFile が読める content:// URI。 */
    private String uriOf(File f) {
        try {
            return Uri.fromFile(f).toString();
        } catch (Throwable t) {
            return "";
        }
    }

    /** 拡張子から MIME（TrkFileServer の guessMime と同じ方針＋ブラウズ用の追加）。 */
    static String guessMimeByName(String name) {
        String lower = name == null ? "" : name.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".flac")) return "audio/flac";
        if (lower.endsWith(".m4a") || lower.endsWith(".aac")) return "audio/mp4";
        if (lower.endsWith(".mp3")) return "audio/mpeg";
        if (lower.endsWith(".ogg") || lower.endsWith(".oga") || lower.endsWith(".opus")) return "audio/ogg";
        if (lower.endsWith(".wav")) return "audio/wav";
        if (lower.endsWith(".mka") || lower.endsWith(".mkv")) return "video/x-matroska";
        if (lower.endsWith(".webm") || lower.endsWith(".weba")) return "video/webm";
        if (lower.endsWith(".mp4") || lower.endsWith(".m4v")) return "video/mp4";
        if (lower.endsWith(".avi")) return "video/x-msvideo";
        if (lower.endsWith(".mpg") || lower.endsWith(".mpeg")) return "video/mpeg";
        if (lower.endsWith(".ts") || lower.endsWith(".m2ts")) return "video/mp2t";
        if (lower.endsWith(".m3u") || lower.endsWith(".m3u8")) return "audio/x-mpegurl";
        if (lower.endsWith(".cue")) return "application/x-cue";
        if (lower.endsWith(".lrc") || lower.endsWith(".txt")) return "text/plain";
        if (lower.endsWith(".srt")) return "application/x-subrip";
        if (lower.endsWith(".vtt")) return "text/vtt";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".png")) return "image/png";
        return "application/octet-stream";
    }

    /* ---------------- 「アプリで開く」と共有 ---------------- */

    private void handleIntent(Intent intent) {
        if (intent == null || intent.getBooleanExtra(EXTRA_HANDLED, false)) return;
        String action = intent.getAction();
        List<Uri> uris = new ArrayList<>();
        try {
            if (Intent.ACTION_VIEW.equals(action) && intent.getData() != null) {
                uris.add(intent.getData());
            } else if (Intent.ACTION_SEND.equals(action)) {
                Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
                if (u != null) uris.add(u);
            } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
                ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
                if (list != null) uris.addAll(list);
            } else {
                return;
            }
            if (uris.isEmpty() && intent.getClipData() != null) {
                for (int i = 0; i < intent.getClipData().getItemCount(); i++) {
                    Uri u = intent.getClipData().getItemAt(i).getUri();
                    if (u != null) uris.add(u);
                }
            }
        } catch (Throwable t) {
            Logger.warn("TrkLibrary: read intent failed: " + t);
        }
        intent.putExtra(EXTRA_HANDLED, true);   /* 回転・再生成で二重に処理しない */
        if (uris.isEmpty()) return;
        final int flags = intent.getFlags();
        io.execute(() -> {
            JSArray items = new JSArray();
            for (Uri u : uris) {
                JSObject o = describe(u, flags);
                if (o != null) items.put(o);
            }
            if (items.length() == 0) return;
            JSObject ev = new JSObject();
            ev.put("items", items);
            /* retainUntilConsumed=true：JS のリスナーがまだ無い（冷えた起動）ときも取りこぼさない */
            notifyListeners("openWith", ev, true);
        });
    }

    /** 受け取った URI を「次回も読めるか」で仕分ける（永続化 → MediaStore 化 → 一時）。 */
    private JSObject describe(Uri uri, int flags) {
        if (uri == null || !"content".equals(uri.getScheme())) return null;
        Context c = getContext();
        Uri use = uri;
        boolean persistent = false;
        if ((flags & Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION) != 0) {
            try {
                c.getContentResolver().takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                persistent = true;
            } catch (Throwable ignored) {}
        }
        if (!persistent && Build.VERSION.SDK_INT >= 29 && mediaGranted(c)) {
            try {
                Uri media = MediaStore.getMediaUri(c, uri);
                if (media != null) {
                    use = media;
                    persistent = true;
                }
            } catch (Throwable ignored) {}
        }
        String name = null;
        long size = -1;
        try (Cursor cur = c.getContentResolver().query(uri, new String[] { OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE }, null, null, null)) {
            if (cur != null && cur.moveToFirst()) {
                name = cur.getString(0);
                if (!cur.isNull(1)) size = cur.getLong(1);
            }
        } catch (Throwable ignored) {}
        if (name == null || name.isEmpty()) {
            String last = uri.getLastPathSegment();
            name = last == null ? "song" : last.substring(last.lastIndexOf('/') + 1);
        }
        String mime = null;
        try { mime = c.getContentResolver().getType(uri); } catch (Throwable ignored) {}
        JSObject o = new JSObject();
        o.put("uri", use.toString());
        o.put("name", name);
        o.put("size", size);
        o.put("mime", mime == null ? "" : mime);
        o.put("persistent", persistent);
        return o;
    }

    /* ---------------- 描画プロセスの再起動の知らせ ---------------- */

    @PluginMethod
    public void consumeRendererGone(PluginCall call) {
        SharedPreferences sp = getContext().getSharedPreferences("trk_files", Context.MODE_PRIVATE);
        boolean gone = sp.getBoolean("trk_renderer_gone", false);
        if (gone) sp.edit().remove("trk_renderer_gone").apply();
        JSObject ret = new JSObject();
        ret.put("gone", gone);
        call.resolve(ret);
    }
}
