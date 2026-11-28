package com.trk.agrg;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(TrkFilesPlugin.class);
        registerPlugin(TrkMediaPlugin.class);
        // M3-P1: Media3（ExoPlayer）プレイヤー（docs/MEDIA3-MIGRATION.md）。既定は web バックエンドで休止。
        registerPlugin(TrkPlayerPlugin.class);
        // M2.5: 実機デバッグ用（chrome://inspect で selfTest 等を打てるように）。
        // M5 のリリースビルドでは無効化する（docs/ROADMAP.md M5 を参照）。
        android.webkit.WebView.setWebContentsDebuggingEnabled(true);
        super.onCreate(savedInstanceState);
    }
}
