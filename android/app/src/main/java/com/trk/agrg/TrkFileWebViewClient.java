// SPDX-License-Identifier: GPL-3.0-or-later
package com.trk.agrg;

import android.app.Activity;
import android.content.Context;
import android.view.ViewGroup;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.Logger;

/**
 * Capacitor の WebViewClient を包み、/trk-file の要求だけ自前のローカル配信へ渡す。
 * それ以外は super（WebViewLocalServer＝アプリ資産の配信）へそのまま委譲する。
 */
public class TrkFileWebViewClient extends BridgeWebViewClient {

    private final Bridge trkBridge;

    public TrkFileWebViewClient(Bridge bridge) {
        super(bridge);
        this.trkBridge = bridge;
    }

    /**
     * 2026-11-28：WebView の描画プロセスが落ちた（メモリ不足でバックグラウンド中に起きやすい）。
     * false を返すとアプリごと落ちるので、壊れた WebView を外して Activity を作り直す。
     * 再起動後は native-bridge.js が "trk_renderer_gone" を見て一言出す（曲の位置は上流が保存済み）。
     */
    @Override
    public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
        Logger.warn("TrkFileWebViewClient: render process gone (crash=" + (detail != null && detail.didCrash()) + ")");
        try {
            Context c = view.getContext();
            c.getSharedPreferences("trk_files", Context.MODE_PRIVATE).edit().putBoolean("trk_renderer_gone", true).apply();
            if (view.getParent() instanceof ViewGroup) ((ViewGroup) view.getParent()).removeView(view);
            view.destroy();
            Activity a = trkBridge != null ? trkBridge.getActivity() : null;
            if (a != null && !a.isFinishing()) a.recreate();
        } catch (Throwable t) {
            Logger.warn("TrkFileWebViewClient: recover failed: " + t);
        }
        return true;
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        try {
            WebResourceResponse local = TrkFileServer.serve(request);
            if (local != null) return local;
        } catch (Throwable t) {
            // 自前配信の失敗でアプリ全体を止めない（super へフォールバック）
        }
        return super.shouldInterceptRequest(view, request);
    }
}
