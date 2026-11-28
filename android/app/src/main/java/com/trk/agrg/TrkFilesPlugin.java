// SPDX-License-Identifier: GPL-3.0-or-later
package com.trk.agrg;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.Settings;

import androidx.activity.result.ActivityResult;
import androidx.core.content.ContextCompat;

import com.getcapacitor.Bridge;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import android.content.res.AssetFileDescriptor;
import android.util.Base64;

import java.io.ByteArrayOutputStream;
import java.io.FileInputStream;
import java.io.InputStream;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * trk-apk ネイティブファイルブリッジ（M2）。
 *
 * - 権限：全ファイルアクセス（サイドロード段）・通知（初回1回）。再起動しても聞き直さない
 * - SAF：フォルダ選択1回 → takePersistableUriPermission で永続化（以降起動時無確認）
 * - 走査：DocumentsContract でツリーを列挙（JS 側の walk と同じ規約で rel を返す）
 * - 再生：/trk-file 配信（TrkFileServer）経由の URL を JS が組み立てる
 *
 * 権限の一覧は docs/PERMISSIONS.md が正本。
 */
@CapacitorPlugin(
    name = "TrkFiles",
    permissions = @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications")
)
public class TrkFilesPlugin extends Plugin {

    private static final String PREFS = "trk_files";
    private static final String KEY_FOLDERS = "folders";
    private static final int MAX_DEPTH = 8;
    /* M2.6: 3000 は「曲以外も含めた全ファイル」で数えていたため、アルバムごとの cover.jpg・.lrc・.cue が
       多いフォルダーでは、曲が上流の上限（LIB_MAX=3000曲・走査 6000件）より手前で打ち切られていた。
       ゴミ（下の isJunk）は数えず、上限は上流の走査と同じ 6000 件にそろえる。 */
    private static final int MAX_FILES = 6000;
    private static final int MAX_READ_BYTES = 4_000_000; /* 1回の橋渡し上限（JS は2MB刻み） */

    private static volatile ContentResolver sResolver;

    private final ExecutorService io = Executors.newSingleThreadExecutor();

    static AssetFileDescriptor openAsset(Uri uri) {
        ContentResolver cr = sResolver;
        if (cr == null) return null;
        try {
            return cr.openAssetFileDescriptor(uri, "r");
        } catch (Throwable t) {
            return null;
        }
    }

    @Override
    public void load() {
        try {
            sResolver = getContext().getContentResolver();
            installFileServer();
        } catch (Throwable t) {
            Logger.warn("TrkFiles: load failed: " + t.getMessage());
        }
    }

    /** 自前の /trk-file 配信クライアントを（再）設置する。何度呼ばれても安全（多重設置しない）。 */
    private void installFileServer() {
        try {
            Bridge bridge = getBridge();
            if (bridge == null) return;
            if (bridge.getWebViewClient() instanceof TrkFileWebViewClient) return;
            bridge.setWebViewClient(new TrkFileWebViewClient(bridge));
            Logger.info("TrkFiles: local file server installed");
        } catch (Throwable t) {
            Logger.warn("TrkFiles: installFileServer failed: " + t.getMessage());
        }
    }

    private boolean isFileServerInstalled() {
        try {
            Bridge bridge = getBridge();
            return bridge != null && bridge.getWebViewClient() instanceof TrkFileWebViewClient;
        } catch (Throwable t) {
            return false;
        }
    }

    /** M2.5: 起動時に JS から呼ばれ、配信クライアントの（再）設置と状態報告を行う。 */
    @PluginMethod
    public void installFileServer(PluginCall call) {
        installFileServer();
        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("server", isFileServerInstalled());
        call.resolve(ret);
    }

    /** M2.5: 診断用 ping（配信クライアントの有無を JS から確認できる）。 */
    @PluginMethod
    public void ping(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("server", isFileServerInstalled());
        ret.put("resolver", sResolver != null);
        call.resolve(ret);
    }

    /* ---------------- 全ファイルアクセス（サイドロード段） ---------------- */

    @PluginMethod
    public void checkAllFilesAccess(PluginCall call) {
        JSObject ret = new JSObject();
        boolean supported = Build.VERSION.SDK_INT >= 30;
        ret.put("supported", supported);
        ret.put("granted", supported && Environment.isExternalStorageManager());
        call.resolve(ret);
    }

    @PluginMethod
    public void requestAllFilesAccess(PluginCall call) {
        if (Build.VERSION.SDK_INT < 30) {
            JSObject ret = new JSObject();
            ret.put("supported", false);
            ret.put("granted", false);
            ret.put("requested", false);
            call.resolve(ret);
            return;
        }
        try {
            Intent intent = new Intent(
                Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                Uri.parse("package:" + getContext().getPackageName())
            );
            getActivity().startActivity(intent);
        } catch (ActivityNotFoundException | SecurityException e) {
            try {
                getActivity().startActivity(new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION));
            } catch (Exception e2) {
                call.reject("could not open all-files access settings: " + e2.getMessage());
                return;
            }
        }
        JSObject ret = new JSObject();
        ret.put("supported", true);
        ret.put("requested", true);
        call.resolve(ret); /* 戻ってきたら JS が checkAllFilesAccess で黙って再確認 */
    }

    /* ---------------- 通知（M3 で使う。初回1回だけ） ---------------- */

    private boolean notificationsGranted() {
        if (Build.VERSION.SDK_INT < 33) return true;
        return ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS)
            == PackageManager.PERMISSION_GRANTED;
    }

    @PluginMethod
    public void checkNotificationPermission(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("supported", Build.VERSION.SDK_INT >= 33);
        ret.put("granted", notificationsGranted());
        call.resolve(ret);
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (notificationsGranted()) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        requestPermissionForAlias("notifications", call, "onNotificationPermissionResult");
    }

    @PermissionCallback
    private void onNotificationPermissionResult(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("granted", notificationsGranted());
        call.resolve(ret);
    }

    /* ---------------- SAF：フォルダ選択と永続化 ---------------- */

    /** M3-P2.2: startIn（標準フォルダ）→ ピッカーの初期位置ドキュメント ID。 */
    private static String initialDocId(String startIn) {
        switch (startIn) {
            case "downloads": return "primary:Download";
            case "music": return "primary:Music";
            case "pictures": return "primary:Pictures";
            case "videos": return "primary:Movies";
            case "documents": return "primary:Documents";
            case "dcim": return "primary:DCIM";
            default: return null;
        }
    }

    @PluginMethod
    public void pickFolder(PluginCall call) {
        try {
            Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
            /* M3-P2.2: showDirectoryPicker({startIn}) をそのまま初期位置へ（API26+）。
               上流の startIn:"music"/"videos"/"pictures"・APK の Download 追加が該当。 */
            String startIn = call.getString("startIn");
            if (Build.VERSION.SDK_INT >= 26 && startIn != null && !startIn.isEmpty()) {
                String docId = initialDocId(startIn);
                if (docId != null) {
                    intent.putExtra(
                        DocumentsContract.EXTRA_INITIAL_URI,
                        Uri.parse("content://com.android.externalstorage.documents/document/" + Uri.encode(docId))
                    );
                }
            }
            startActivityForResult(call, intent, "onFolderPicked");
        } catch (Exception e) {
            call.reject("folder picker failed: " + e.getMessage());
        }
    }

    /**
     * M3-P2.2：Download フォルダを追加する（設定の共有フォルダ欄「📥 Download を追加」から）。
     * ① 自前で primary:Download のツリー URI に永続付与を試み、実際に読めるか確認。
     * ② 端末によっては①が弾かれる → granted:false を返し、JS 側が startIn=downloads の
     *    ピッカーを開く（1回タップで許可＝以降は永続）。
     */
    @PluginMethod
    public void addDownloadFolder(PluginCall call) {
        io.execute(() -> {
            String[] candidates = { "primary:Download", "primary:download" };
            for (String docId : candidates) {
                Uri tree = Uri.parse("content://com.android.externalstorage.documents/tree/" + Uri.encode(docId));
                try {
                    getContext().getContentResolver().takePersistableUriPermission(
                        tree, Intent.FLAG_GRANT_READ_URI_PERMISSION
                    );
                } catch (Throwable ignored) {
                    /* 付与できなくても読み取り確認で通る場合がある（全ファイルアクセス環境など） */
                }
                if (!canQueryTree(tree)) continue;
                String treeStr = tree.toString();
                JSONArray arr = loadFolderPrefs();
                boolean known = false;
                try {
                    for (int i = 0; i < arr.length(); i++) {
                        if (treeStr.equals(arr.getJSONObject(i).optString("uri"))) { known = true; break; }
                    }
                } catch (Throwable ignored) {}
                if (!known) saveFolder(tree, "Download");
                JSObject ret = new JSObject();
                ret.put("granted", true);
                ret.put("uri", treeStr);
                ret.put("name", "Download");
                ret.put("known", known);
                call.resolve(ret);
                return;
            }
            JSObject ret = new JSObject();
            ret.put("granted", false);
            call.resolve(ret);
        });
    }

    private boolean canQueryTree(Uri tree) {
        try {
            String docId = DocumentsContract.getTreeDocumentId(tree);
            Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId);
            Cursor c = getContext().getContentResolver().query(
                children, new String[] { DocumentsContract.Document.COLUMN_DOCUMENT_ID }, null, null, null
            );
            if (c == null) return false;
            c.close();
            return true;
        } catch (Throwable t) {
            return false;
        }
    }

    @ActivityCallback
    private void onFolderPicked(PluginCall call, ActivityResult result) {
        Intent data = result.getData();
        Uri uri = data != null ? data.getData() : null;
        JSObject ret = new JSObject();
        if (result.getResultCode() != Activity.RESULT_OK || uri == null) {
            ret.put("canceled", true);
            call.resolve(ret);
            return;
        }
        try {
            getContext().getContentResolver().takePersistableUriPermission(
                uri, Intent.FLAG_GRANT_READ_URI_PERMISSION
            );
        } catch (SecurityException e) {
            Logger.warn("TrkFiles: persistable grant unavailable: " + e.getMessage());
        }
        String name = treeDisplayName(uri);
        saveFolder(uri, name);
        ret.put("canceled", false);
        ret.put("uri", uri.toString());
        ret.put("name", name);
        call.resolve(ret);
    }

    private String treeDisplayName(Uri treeUri) {
        try {
            String docId = DocumentsContract.getTreeDocumentId(treeUri);
            Uri doc = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
            Cursor c = getContext().getContentResolver().query(
                doc, new String[] { DocumentsContract.Document.COLUMN_DISPLAY_NAME }, null, null, null
            );
            if (c != null) {
                try {
                    if (c.moveToFirst()) {
                        String n = c.getString(0);
                        if (n != null && !n.isEmpty()) return n;
                    }
                } finally {
                    c.close();
                }
            }
        } catch (Throwable ignored) {}
        String last = treeUri.getLastPathSegment();
        if (last != null && last.contains(":")) last = last.substring(last.indexOf(':') + 1);
        return (last == null || last.isEmpty()) ? "Folder" : last;
    }

    private JSONArray loadFolderPrefs() {
        try {
            String raw = getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .getString(KEY_FOLDERS, "[]");
            return new JSONArray(raw);
        } catch (Throwable t) {
            return new JSONArray();
        }
    }

    private void writeFolderPrefs(JSONArray arr) {
        getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit().putString(KEY_FOLDERS, arr.toString()).apply();
    }

    private void saveFolder(Uri uri, String name) {
        JSONArray arr = loadFolderPrefs();
        String uriStr = uri.toString();
        try {
            for (int i = 0; i < arr.length(); i++) {
                if (uriStr.equals(arr.getJSONObject(i).optString("uri"))) return; /* 既に登録済み */
            }
            JSONObject o = new JSONObject();
            o.put("uri", uriStr);
            o.put("name", name);
            o.put("addedAt", System.currentTimeMillis());
            arr.put(o);
            writeFolderPrefs(arr);
        } catch (Throwable t) {
            Logger.warn("TrkFiles: saveFolder failed: " + t.getMessage());
        }
    }

    @PluginMethod
    public void getFolders(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("folders", loadFolderPrefs()); /* JSONArray をそのまま（JSArray コンストラクタの型依存を避ける） */
        call.resolve(ret);
    }

    @PluginMethod
    public void removeFolder(PluginCall call) {
        String uriStr = call.getString("uri");
        if (uriStr == null) {
            call.reject("uri required");
            return;
        }
        JSONArray arr = loadFolderPrefs();
        JSONArray next = new JSONArray();
        try {
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.getJSONObject(i);
                if (uriStr.equals(o.optString("uri"))) {
                    try {
                        getContext().getContentResolver().releasePersistableUriPermission(
                            Uri.parse(uriStr), Intent.FLAG_GRANT_READ_URI_PERMISSION
                        );
                    } catch (Throwable ignored) {}
                } else {
                    next.put(o);
                }
            }
        } catch (Throwable ignored) {}
        writeFolderPrefs(next);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /* ---------------- ツリー走査（JS の walk と同じ規約） ---------------- */

    @PluginMethod
    public void scanFolder(PluginCall call) {
        String uriStr = call.getString("uri");
        if (uriStr == null) {
            call.reject("uri required");
            return;
        }
        final Uri treeUri = Uri.parse(uriStr);
        io.execute(() -> {
            try {
                JSObject out = new JSObject();
                scanTree(treeUri, out);
                call.resolve(out);
            } catch (Throwable t) {
                call.reject("scan failed: " + t.getMessage());
            }
        });
    }

    private void scanTree(Uri treeUri, JSObject out) throws Exception {
        ContentResolver cr = getContext().getContentResolver();
        String treeDocId = DocumentsContract.getTreeDocumentId(treeUri);
        String rootName = documentDisplayName(cr, treeUri, treeDocId);
        if (rootName == null || rootName.isEmpty()) rootName = "Folder";
        JSArray files = new JSArray();
        int[] skipped = { 0 };
        int[] count = { 0 };
        walk(cr, treeUri, treeDocId, rootName, 0, files, skipped, count);
        out.put("name", rootName);
        out.put("files", files);
        out.put("skipped", skipped[0]);
        out.put("truncated", count[0] >= MAX_FILES);
    }

    private String documentDisplayName(ContentResolver cr, Uri tree, String docId) {
        try {
            Uri doc = DocumentsContract.buildDocumentUriUsingTree(tree, docId);
            Cursor c = cr.query(doc, new String[] { DocumentsContract.Document.COLUMN_DISPLAY_NAME }, null, null, null);
            if (c != null) {
                try {
                    if (c.moveToFirst()) return c.getString(0);
                } finally {
                    c.close();
                }
            }
        } catch (Throwable ignored) {}
        return null;
    }

    /* M2.6: 端末やPCが勝手に作るファイル・フォルダーは、曲の候補にも「対象外」の件数にも入れない。
       （. で始まるもの＝.nomedia・._xxx（macOS の AppleDouble）・.thumbnails などは従来どおり除外） */
    private static final Set<String> JUNK_FILES = new HashSet<>(Arrays.asList(
        "thumbs.db", "ehthumbs.db", "ehthumbs_vista.db", "desktop.ini", "albumartsmall.jpg"
    ));
    private static final Set<String> JUNK_DIRS = new HashSet<>(Arrays.asList(
        "__macosx", "$recycle.bin", "recycler", "system volume information", "lost.dir", "found.000"
    ));

    static boolean isJunk(String name, boolean dir) {
        if (name == null || name.isEmpty() || name.startsWith(".")) return true;
        String lower = name.toLowerCase(Locale.ROOT);
        if (dir) return JUNK_DIRS.contains(lower);
        if (JUNK_FILES.contains(lower)) return true;
        return lower.startsWith("albumart_{") && lower.endsWith(".jpg");   /* Windows Media Player の隠し画像 */
    }

    private void walk(ContentResolver cr, Uri tree, String docId, String relBase, int depth,
                      JSArray files, int[] skipped, int[] count) {
        if (depth > MAX_DEPTH || count[0] >= MAX_FILES) return;
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId);
        Cursor c = null;
        try {
            c = cr.query(
                children,
                new String[] {
                    DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                    DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                    DocumentsContract.Document.COLUMN_MIME_TYPE,
                    DocumentsContract.Document.COLUMN_SIZE
                },
                null, null, null
            );
            if (c == null) return;
            while (c.moveToNext() && count[0] < MAX_FILES) {
                String id = c.getString(0);
                String name = c.getString(1);
                String mime = c.getString(2);
                long size = c.isNull(3) ? -1L : c.getLong(3);
                boolean isDir = DocumentsContract.Document.MIME_TYPE_DIR.equals(mime);
                if (isJunk(name, isDir)) {
                    skipped[0]++;
                    continue;
                }
                String rel = relBase + "/" + name;
                if (isDir) {
                    walk(cr, tree, id, rel, depth + 1, files, skipped, count);
                } else {
                    JSONObject o = new JSONObject();
                    o.put("rel", rel);
                    o.put("name", name);
                    o.put("size", size);
                    o.put("mime", mime == null ? "" : mime);
                    o.put("uri", DocumentsContract.buildDocumentUriUsingTree(tree, id).toString());
                    files.put(o);
                    count[0]++;
                }
            }
        } catch (Throwable t) {
            /* 途中で権限が切れたら今の分まで返す */
            Logger.warn("TrkFiles: walk stopped: " + t.getMessage());
        } finally {
            if (c != null) c.close();
        }
    }

    /* ---------------- ファイル読み取り（譜面・歌詞・画像など小物用） ---------------- */

    @PluginMethod
    public void readFile(PluginCall call) {
        String uriStr = call.getString("uri");
        if (uriStr == null) {
            call.reject("uri required");
            return;
        }
        long offset = call.getLong("offset", 0L);
        int length = call.getInt("length", MAX_READ_BYTES);
        if (length <= 0 || length > MAX_READ_BYTES) length = MAX_READ_BYTES;
        final long off = Math.max(0, offset);
        final int len = length;
        final Uri uri = Uri.parse(uriStr);
        io.execute(() -> {
            InputStream in = null;
            try {
                String scheme = uri.getScheme();
                if ("content".equals(scheme)) {
                    AssetFileDescriptor afd = openAsset(uri);
                    if (afd == null) {
                        call.reject("cannot open: " + uriStr);
                        return;
                    }
                    in = afd.createInputStream();
                } else if ("file".equals(scheme)) {
                    in = new FileInputStream(uri.getPath());
                } else {
                    call.reject("unsupported scheme");
                    return;
                }
                long skip = off;
                while (skip > 0) {
                    long s = in.skip(skip);
                    if (s <= 0) {
                        if (in.read() < 0) break;
                        skip--;
                    } else skip -= s;
                }
                ByteArrayOutputStream bos = new ByteArrayOutputStream(Math.min(len, 8192));
                byte[] buf = new byte[8192];
                int remaining = len;
                boolean eof = false;
                while (remaining > 0) {
                    int n = in.read(buf, 0, Math.min(buf.length, remaining));
                    if (n < 0) {
                        eof = true;
                        break;
                    }
                    bos.write(buf, 0, n);
                    remaining -= n;
                }
                JSObject ret = new JSObject();
                ret.put("data", Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP));
                ret.put("eof", eof);
                ret.put("read", bos.size());
                call.resolve(ret);
            } catch (Throwable t) {
                call.reject("read failed: " + t.getMessage());
            } finally {
                try {
                    if (in != null) in.close();
                } catch (Throwable ignored) {}
            }
        });
    }
}
