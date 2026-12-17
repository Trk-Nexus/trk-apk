// SPDX-License-Identifier: GPL-3.0-or-later
package com.trk.agrg;

import android.content.res.AssetFileDescriptor;
import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;

import com.getcapacitor.Logger;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URLConnection;
import java.util.HashMap;
import java.util.Map;

/**
 * ローカルファイルを https://&lt;origin&gt;/trk-file?u=&lt;encoded-uri&gt;&amp;m=&lt;mime&gt; として
 * WebView へ配信する（M2 の技術スパイク結果を採用。docs/M2-BRIDGE.md 参照）。
 *
 * - アプリと同じオリジンなので CORS・混合コンテンツの問題が起きず、
 *   WebAudio（MediaElementSource）とシーク（Range）もそのまま動く
 * - file:// は https オリジンから読めない／blob は全件メモリへ載せる必要があるため却不採用
 * - shouldInterceptRequest はバックグラウンドスレッドで走るので同期 I/O してよい
 * - M2.5: 失敗時は必ず Logger.warn に理由を残す（実機の原因切り分け用）
 */
public final class TrkFileServer {

    public static final String PATH = "/trk-file";

    private TrkFileServer() {}

    /** trk-file のリクエストなら応答を返す。それ以外は null（= Capacitor の通常配信へ委譲）。 */
    public static WebResourceResponse serve(WebResourceRequest request) {
        if (request == null) return null;
        Uri url = request.getUrl();
        if (url == null || !PATH.equals(url.getPath())) return null;

        /* プリフライト（将来の CORS モード fetch 対策） */
        if ("OPTIONS".equalsIgnoreCase(request.getMethod())) {
            Map<String, String> h = baseHeaders();
            h.put("Content-Length", "0");
            return new WebResourceResponse("text/plain", "UTF-8", 204, "No Content", h,
                new ByteArrayInputStream(new byte[0]));
        }

        String target = url.getQueryParameter("u");
        if (target == null || target.isEmpty()) return errorResponse(404, "missing u param");
        String mimeParam = url.getQueryParameter("m");

        InputStream raw = null;
        try {
            Uri fileUri = Uri.parse(target);
            String scheme = fileUri.getScheme();
            long total;
            if ("content".equals(scheme)) {
                AssetFileDescriptor afd;
                try {
                    afd = TrkFilesPlugin.openAssetOrThrow(fileUri);
                } catch (SecurityException se) {
                    /* 2026-12-17：許可が無い（共有をやめた・別のフォルダを選び直した等）。404 だと WebView は
                       「形式に対応していない」（MEDIA_ERR_SRC_NOT_SUPPORTED）と同じに見え、変換へ回ってしまう。 */
                    return errorResponse(403, "no permission for content uri: " + target + " (" + se.getMessage() + ")");
                } catch (java.io.FileNotFoundException fe) {
                    return errorResponse(404, "cannot open content uri: " + target + " (" + fe.getMessage() + ")");
                }
                if (afd == null) return errorResponse(404, "cannot open content uri: " + target);
                raw = afd.createInputStream();
                total = afd.getLength(); // -1 = 不明（Range なしで全文）
                /* 2026-11-30：長さが分からないと Range（シーク）に応えられない。WebView は裏で止めた再生を
                   内部で解放し、再開時に止めた位置から読み直す。そのとき Range が無いと頭から読み直すしかなく、
                   「一時停止で曲が最初に戻る」原因になる。ファイルの大きさ・プロバイダーの SIZE で補う。 */
                if (total < 0) total = TrkFilesPlugin.sizeOf(fileUri, afd);
                if (raw == null) return errorResponse(404, "null stream: " + target);
            } else if ("file".equals(scheme)) {
                String path = fileUri.getPath();
                File f = new File(path == null ? "" : path);
                if (!f.isFile()) return errorResponse(404, "no such file: " + target);
                raw = new FileInputStream(f);
                total = f.length();
            } else {
                return errorResponse(404, "unsupported scheme: " + scheme);
            }

            String mime = (mimeParam != null && !mimeParam.isEmpty()) ? mimeParam : guessMime(target);

            if ("HEAD".equalsIgnoreCase(request.getMethod())) {
                closeQuietly(raw);
                return headResponse(mime, total);
            }

            String rangeHeader = headerIgnoreCase(request, "Range");
            long[] range = parseRangeHeader(rangeHeader, total);
            return buildResponse(raw, total, mime, range);
        } catch (Throwable t) {
            closeQuietly(raw);
            Logger.warn("TrkFileServer: serve failed for " + target + ": " + t);
            return errorResponse(404, "exception: " + t);
        }
    }

    private static String headerIgnoreCase(WebResourceRequest request, String name) {
        Map<String, String> headers = request.getRequestHeaders();
        if (headers == null) return null;
        for (Map.Entry<String, String> e : headers.entrySet()) {
            if (e.getKey() != null && e.getKey().equalsIgnoreCase(name)) return e.getValue();
        }
        return null;
    }

    /** Range ヘッダを解釈（単一レンジのみ。bytes=start-end / start- / -suffix） */
    static long[] parseRangeHeader(String header, long total) {
        if (header == null || total <= 0) return null;
        if (!header.startsWith("bytes=")) return null;
        String spec = header.substring("bytes=".length()).trim();
        int comma = spec.indexOf(',');
        if (comma >= 0) spec = spec.substring(0, comma); // 複数レンジは最初だけ扱う
        int dash = spec.indexOf('-');
        if (dash < 0) return null;
        try {
            String s = spec.substring(0, dash).trim();
            String e = spec.substring(dash + 1).trim();
            long start, end;
            if (s.isEmpty()) { // suffix: -N
                long suffix = Long.parseLong(e);
                if (suffix <= 0) return null;
                start = Math.max(0, total - suffix);
                end = total - 1;
            } else {
                start = Long.parseLong(s);
                end = e.isEmpty() ? total - 1 : Long.parseLong(e);
            }
            if (start < 0 || start >= total || end < start) return null;
            end = Math.min(end, total - 1);
            return new long[] { start, end };
        } catch (NumberFormatException ex) {
            return null;
        }
    }

    private static WebResourceResponse buildResponse(InputStream raw, long total, String mime, long[] range) {
        Map<String, String> headers = baseHeaders();
        String reason = "OK";
        int status = 200;
        long start = 0;
        long end = total > 0 ? total - 1 : -1;
        if (total > 0) headers.put("Accept-Ranges", "bytes");   /* 長さが分かるときだけ Range に応じられる */
        if (range != null) {
            start = range[0];
            end = range[1];
            status = 206;
            reason = "Partial Content";
            headers.put("Content-Range", "bytes " + start + "-" + end + "/" + total);
        }
        long length = (total > 0 && end >= start) ? (end - start + 1) : -1;
        if (length >= 0) headers.put("Content-Length", String.valueOf(length));
        InputStream data = raw;
        try {
            if (range != null && start > 0) skipFully(raw, start);
        } catch (IOException e) {
            closeQuietly(raw);
            Logger.warn("TrkFileServer: range skip failed: " + e);
            return errorResponse(404, "range skip failed: " + e);
        }
        if (length >= 0) data = new LimitedInputStream(raw, length);
        return new WebResourceResponse(mime, null, status, reason, headers, data);
    }

    private static WebResourceResponse headResponse(String mime, long total) {
        Map<String, String> headers = baseHeaders();
        if (total >= 0) headers.put("Content-Length", String.valueOf(total));
        if (total > 0) headers.put("Accept-Ranges", "bytes");
        return new WebResourceResponse(mime, null, 200, "OK", headers, new ByteArrayInputStream(new byte[0]));
    }

    private static WebResourceResponse errorResponse(int status, String detail) {
        Map<String, String> headers = baseHeaders();
        headers.put("Content-Length", "0");
        String reason = status == 404 ? "Not Found" : status == 403 ? "Forbidden" : "Error";
        Logger.warn("TrkFileServer: " + status + " (" + detail + ")");
        return new WebResourceResponse("text/plain", "UTF-8", status, reason, headers,
            new ByteArrayInputStream(new byte[0]));
    }

    /** 共通ヘッダ（同オリジンだが念のため CORS 系も付ける＝将来の CORS fetch / WebAudio 対策） */
    private static Map<String, String> baseHeaders() {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        headers.put("Access-Control-Allow-Origin", "*");
        headers.put("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
        headers.put("Access-Control-Allow-Headers", "Range, Content-Type");
        headers.put("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
        return headers;
    }

    private static String guessMime(String target) {
        String guess = URLConnection.guessContentTypeFromName(target);
        if (guess == null || guess.isEmpty()) {
            String lower = target.toLowerCase(java.util.Locale.US);
            if (lower.endsWith(".flac")) return "audio/flac";
            if (lower.endsWith(".m4a")) return "audio/mp4";
            if (lower.endsWith(".opus")) return "audio/ogg";
            if (lower.endsWith(".weba") || lower.endsWith(".webm")) return "audio/webm";
            if (lower.endsWith(".mkv")) return "video/x-matroska";
            if (lower.endsWith(".mp4") || lower.endsWith(".m4v")) return "video/mp4";
            if (lower.endsWith(".mid") || lower.endsWith(".midi")) return "audio/midi";
            if (lower.endsWith(".lrc") || lower.endsWith(".txt")) return "text/plain";
            if (lower.endsWith(".srt") || lower.endsWith(".vtt")) return "text/vtt";
            return "application/octet-stream";
        }
        return guess;
    }

    private static void skipFully(InputStream in, long n) throws IOException {
        while (n > 0) {
            long skipped = in.skip(n);
            if (skipped <= 0) {
                if (in.read() < 0) break;
                n--;
            } else {
                n -= skipped;
            }
        }
    }

    private static void closeQuietly(InputStream in) {
        if (in == null) return;
        try { in.close(); } catch (IOException ignored) {}
    }

    private static class LimitedInputStream extends FilterInputStream {
        private long remaining;

        LimitedInputStream(InputStream in, long limit) {
            super(in);
            this.remaining = limit;
        }

        @Override
        public int read() throws IOException {
            if (remaining <= 0) return -1;
            int b = super.read();
            if (b >= 0) remaining--;
            return b;
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            if (remaining <= 0) return -1;
            int n = super.read(b, off, (int) Math.min(len, remaining));
            if (n > 0) remaining -= n;
            return n;
        }
    }
}
