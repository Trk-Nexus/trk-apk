package com.trk.agrg;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(TrkFilesPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
