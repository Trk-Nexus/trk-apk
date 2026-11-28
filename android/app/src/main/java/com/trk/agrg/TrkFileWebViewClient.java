// SPDX-License-Identifier: GPL-3.0-or-later
package com.trk.agrg;

import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;

/**
 * Capacitor の WebViewClient を包み、/trk-file の要求だけ自前のローカル配信へ渡す。
 * それ以外は super（WebViewLocalServer＝アプリ資産の配信）へそのまま委譲する。
 */
public class TrkFileWebViewClient extends BridgeWebViewClient {

    public TrkFileWebViewClient(Bridge bridge) {
        super(bridge);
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
