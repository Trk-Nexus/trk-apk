package com.trk.agrg;

import android.content.pm.ApplicationInfo;
import android.os.Bundle;
import android.webkit.WebView;

import androidx.activity.OnBackPressedCallback;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(TrkFilesPlugin.class);
        registerPlugin(TrkMediaPlugin.class);
        // M3-P1: Media3（ExoPlayer）。2026-11-28 決定：再生は web が既定。ExoPlayer は
        // 「鳴らない曲の PCM 変換（既定）」と「ネイティブで再生（設定で選ぶ）」だけに使う。
        registerPlugin(TrkPlayerPlugin.class);
        // 2026-11-28 決定1・2：端末の曲（MediaStore）と「アプリで開く」
        registerPlugin(TrkLibraryPlugin.class);
        // 2026-11-28：画面の向き（動画の全画面・ゲーム中に横画面へ固定）と常時点灯
        registerPlugin(TrkDisplayPlugin.class);
        // chrome://inspect でのデバッグは debug ビルドだけ（リリースでは無効）。
        boolean debuggable = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        WebView.setWebContentsDebuggingEnabled(debuggable);
        super.onCreate(savedInstanceState);

        /* 2026-11-28：戻るボタン。Capacitor の既定は「WebView の履歴 → アプリ終了」で、
           再生中に押すと曲ごと止まっていた。まず JS（native-bridge.js の TrkNativeBack）に
           「開いているものを1つ閉じる」を頼み、閉じるものが無ければアプリを後ろへ回す（再生は続く）。 */
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView wv = bridge != null ? bridge.getWebView() : null;
                if (wv == null) {
                    moveTaskToBack(true);
                    return;
                }
                wv.evaluateJavascript(
                    "(function(){try{return window.TrkNativeBack&&window.TrkNativeBack()?'1':'0'}catch(e){return '0'}})()",
                    value -> {
                        if (!"\"1\"".equals(value)) moveTaskToBack(true);
                    });
            }
        });
    }
}
