// SPDX-License-Identifier: GPL-3.0-or-later
package com.trk.agrg;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** 通知の再生/一時停止・前後ボタンの受け口（{@link TrkMediaService} へ転送）。 */
public class TrkMediaButtonReceiver extends BroadcastReceiver {

    public static final String EXTRA_BTN = "btn";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        if (Intent.ACTION_MEDIA_BUTTON.equals(intent.getAction())) {
            TrkMediaService.handleMediaButtonIntent(intent);
            return;
        }
        TrkMediaService.handleButton(intent.getIntExtra(EXTRA_BTN, -1));
    }
}
