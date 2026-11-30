// SPDX-License-Identifier: GPL-3.0-or-later
package com.trk.agrg;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.util.Base64;

import com.getcapacitor.Bridge;
import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * M3：navigator.mediaSession シム（apk/js/native-bridge.js）と
 * {@link TrkMediaService}（通知・ロック画面・Bluetooth・音声フォーカス）をつなぐプラグイン。
 *
 * JS → ネイティブ: setState({ state: { title, artist, album, artworkB64?, playbackState,
 *   position?, actions? } }) — 部分更新。欠いたキーは現状を維持する。
 * ネイティブ → JS: dispatchMediaAction() で window.TrkMediaDispatch(action, data)
 *   （通知ボタン／ロック画面／ヘッドセット／音声フォーカス喪失からの自動再開）。
 */
@CapacitorPlugin(name = "TrkMedia")
public class TrkMediaPlugin extends Plugin {

    static volatile TrkMediaPlugin sInstance;

    @Override
    public void load() {
        sInstance = this;
    }

    /**
     * 2026-11-30：Activity が消えた（タスク削除・描画プロセス落ちの作り直し）。
     * WebView と TrkPlayerPlugin の ExoPlayer も一緒に消えて音は止まるので、
     * 消えたブリッジへ操作を送らないよう外し、サービスも止める（TrkMediaService.hostGone）。
     */
    @Override
    protected void handleOnDestroy() {
        if (sInstance == this) {
            sInstance = null;
            TrkMediaService.hostGone();
        }
        super.handleOnDestroy();
    }

    @PluginMethod
    public void setState(PluginCall call) {
        // A late message from an Activity being destroyed must not restart its service.
        if (sInstance != this) {
            call.resolve();
            return;
        }
        try {
            JSObject state = call.getObject("state");
            if (state == null) {
                call.resolve();
                return;
            }

            String title = state.has("title") ? state.getString("title", null) : null;
            String artist = state.has("artist") ? state.getString("artist", null) : null;
            String album = state.has("album") ? state.getString("album", null) : null;
            String playback = state.has("playbackState") ? state.getString("playbackState", null) : null;

            Bitmap art = null;
            boolean artClear = state.optBoolean("artworkClear", false);
            if (state.has("artworkB64")) {
                art = decodeArt(state.getString("artworkB64", null));
            }

            long durationMs = -1;
            long positionMs = -1;
            double rate = -1;
            org.json.JSONObject pos = state.optJSONObject("position");
            if (pos != null) {
                double dur = pos.optDouble("duration", -1);
                double p = pos.optDouble("position", -1);
                double r = pos.optDouble("playbackRate", -1);
                if (dur >= 0) durationMs = Math.round(dur * 1000.0);
                if (p >= 0) positionMs = Math.round(p * 1000.0);
                if (r > 0) rate = r;
            }

            JSONArray actions = state.optJSONArray("actions");

            TrkMediaService.updateFromJs(title, artist, album, art, artClear,
                playback, durationMs, positionMs, rate, actions);

            if ("playing".equals(playback)) {
                /* 通知権限の要求は JS 側（最初の再生時に1回＝maybeRequestNotify）が行う */
                TrkMediaService.ensureStarted(getContext());
            }
            call.resolve();
        } catch (Throwable t) {
            Logger.warn("TrkMedia: setState failed: " + t);
            call.resolve();
        }
    }

    /** ネイティブ→JS：登録済みハンドラを呼ぶ（TrkMediaDispatch）。 */
    void dispatchMediaAction(String action, String dataJson) {
        try {
            Bridge b = getBridge();
            if (b == null) return;
            String js = "window.TrkMediaDispatch&&window.TrkMediaDispatch("
                + JSONObject.quote(action) + ","
                + (dataJson == null || dataJson.isEmpty() ? "{}" : dataJson) + ")";
            b.eval(js, null);
        } catch (Throwable t) {
            Logger.warn("TrkMedia: dispatch failed: " + t);
        }
    }

    private static Bitmap decodeArt(String b64) {
        if (b64 == null || b64.isEmpty()) return null;
        try {
            byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
            Bitmap bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
            if (bmp == null) return null;
            int max = 512;
            if (bmp.getWidth() > max || bmp.getHeight() > max) {
                float sc = Math.min((float) max / bmp.getWidth(), (float) max / bmp.getHeight());
                int w = Math.max(1, Math.round(bmp.getWidth() * sc));
                int h = Math.max(1, Math.round(bmp.getHeight() * sc));
                Bitmap small = Bitmap.createScaledBitmap(bmp, w, h, true);
                if (small != bmp) bmp.recycle();
                bmp = small;
            }
            return bmp;
        } catch (Throwable t) {
            Logger.warn("TrkMedia: artwork decode failed: " + t);
            return null;
        }
    }
}
