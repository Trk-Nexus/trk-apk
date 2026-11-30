// SPDX-License-Identifier: GPL-3.0-or-later
package com.trk.agrg;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ActivityInfo;
import android.os.Build;
import android.os.PowerManager;
import android.view.View;
import android.view.WindowManager;

import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import androidx.core.content.ContextCompat;

/**
 * 2026-11-28：画面の向き（縦横）の固定と、画面の常時点灯。
 *
 * <p>trk（上流）は Web なので、端末の向きは「自動回転」に任せるしかない。APK では
 * 動画の全画面表示・ゲーム中に横画面へ固定したいので、Activity の
 * {@code setRequestedOrientation} を JS から切り替えられるようにする（上流は無改修）。
 *
 * <p>JS 側（apk/js/apk-ux.js）が状態の変化（全画面動画の開閉・ゲームの開始/終了・設定の変更）を
 * 見て {@code setOrientation} を呼ぶ。戻すときは {@code "auto"}（端末の自動回転に任せる）。
 *
 * <p>値は "auto" / "landscape" / "portrait" / "sensorLandscape" / "sensorPortrait" だけを受け付ける
 * （未知の値は "auto" に倒す）。マニフェストの {@code configChanges} に orientation が
 * 入っているため、切り替えで Activity は作り直されない（再生も WebView も止まらない）。
 */
@CapacitorPlugin(name = "TrkDisplay")
public class TrkDisplayPlugin extends Plugin {

    private static final String TAG = "TrkDisplay";

    /** 最後に要求した向き（"auto" など）。再起動時の復元や診断に使う。 */
    private String requested = "auto";

    /* 2026-11-30：画面が消えた／点いた（自動スリープ・電源ボタン）を JS へ知らせる。
       JS は「裏画面（ホーム・他のアプリ）」と「画面オフ」を別の設定で扱うため、隠れた理由を知る必要がある。
       SCREEN_ON/OFF は動的登録でしか受け取れない。 */
    private BroadcastReceiver screenReceiver;

    @Override
    public void load() {
        try {
            if (getActivity() != null) {
                requested = "auto";
            }
        } catch (Throwable t) {
            Logger.warn(TAG + ": load failed: " + t.getMessage());
        }
        try {
            screenReceiver = new BroadcastReceiver() {
                @Override
                public void onReceive(Context context, Intent intent) {
                    String a = intent == null ? null : intent.getAction();
                    boolean on = !Intent.ACTION_SCREEN_OFF.equals(a);
                    JSObject o = new JSObject();
                    o.put("interactive", on);
                    notifyListeners("screen", o, true);
                }
            };
            IntentFilter f = new IntentFilter();
            f.addAction(Intent.ACTION_SCREEN_OFF);
            f.addAction(Intent.ACTION_SCREEN_ON);
            ContextCompat.registerReceiver(getContext(), screenReceiver, f, ContextCompat.RECEIVER_NOT_EXPORTED);
        } catch (Throwable t) {
            screenReceiver = null;
            Logger.warn(TAG + ": screen receiver failed: " + t.getMessage());
        }
    }

    @Override
    protected void handleOnDestroy() {
        if (screenReceiver != null) {
            try { getContext().unregisterReceiver(screenReceiver); } catch (Throwable ignored) { }
            screenReceiver = null;
        }
        super.handleOnDestroy();
    }

    /** 2026-11-30：いま画面が点いているか（PowerManager.isInteractive）。 */
    @PluginMethod
    public void getScreenState(PluginCall call) {
        boolean on = true;
        try {
            PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
            if (pm != null) on = pm.isInteractive();
        } catch (Throwable ignored) {
        }
        JSObject ret = new JSObject();
        ret.put("interactive", on);
        call.resolve(ret);
    }

    private static int activityInfoOf(String mode) {
        if ("landscape".equals(mode)) return ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE;
        if ("portrait".equals(mode)) return ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT;
        return ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED;   /* auto（端末の自動回転に任せる） */
    }

    @PluginMethod
    public void setOrientation(PluginCall call) {
        String raw = call.getString("mode", "auto");
        final String mode = ("landscape".equals(raw) || "portrait".equals(raw)) ? raw : "auto";
        try {
            if (getActivity() == null) {
                call.reject("no activity");
                return;
            }
            getActivity().runOnUiThread(() -> {
                try {
                    getActivity().setRequestedOrientation(activityInfoOf(mode));
                    requested = mode;
                    applyImmersiveUi(mode);
                } catch (Throwable t) {
                    Logger.warn(TAG + ": setOrientation failed: " + t.getMessage());
                }
            });
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("mode", mode);
            call.resolve(ret);
        } catch (Throwable t) {
            call.reject("setOrientation failed: " + t.getMessage());
        }
    }

    /** 横向きの固定中は、システムバーを隠して動画を画面いっぱいに使う（触れば出る＝sticky）。 */
    private void applyImmersiveUi(String mode) {
        try {
            View decor = getActivity().getWindow().getDecorView();
            if ("landscape".equals(mode)) {
                int flags = View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN;
                decor.setSystemUiVisibility(flags);
            } else {
                decor.setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
                if (Build.VERSION.SDK_INT >= 30) {
                    getActivity().getWindow().setDecorFitsSystemWindows(true);
                }
            }
        } catch (Throwable ignored) {
            /* 見た目は補助。失敗しても向きの固定は効く */
        }
    }

    /** 画面の常時点灯（動画の全画面表示中だけ）。OFF に戻すと端末の設定へ戻る。 */
    @PluginMethod
    public void setKeepScreenOn(PluginCall call) {
        final boolean on = Boolean.TRUE.equals(call.getBoolean("on", false));
        try {
            if (getActivity() == null) {
                call.reject("no activity");
                return;
            }
            getActivity().runOnUiThread(() -> {
                try {
                    View decor = getActivity().getWindow().getDecorView();
                    decor.setKeepScreenOn(on);
                    if (on) getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                    else getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                } catch (Throwable t) {
                    Logger.warn(TAG + ": setKeepScreenOn failed: " + t.getMessage());
                }
            });
            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("on", on);
            call.resolve(ret);
        } catch (Throwable t) {
            call.reject("setKeepScreenOn failed: " + t.getMessage());
        }
    }

    @PluginMethod
    public void getOrientation(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("mode", requested);
        try {
            ret.put("activity", getActivity() == null ? "" : String.valueOf(getActivity().getRequestedOrientation()));
        } catch (Throwable ignored) {
            ret.put("activity", "");
        }
        call.resolve(ret);
    }
}
