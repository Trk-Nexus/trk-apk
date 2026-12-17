// SPDX-License-Identifier: GPL-3.0-or-later
package com.trk.agrg;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.IntentFilter;
import android.content.BroadcastReceiver;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;

import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;

import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;

import com.getcapacitor.Logger;

import org.json.JSONArray;

/**
 * M3：バックグラウンド再生を支えるフォアグラウンドサービス（mediaPlayback）。
 *
 * - {@link TrkMediaPlugin} が JS（navigator.mediaSession シム）から受け取った
 *   再生状態・曲情報・位置をここに流し込み、OS 側（通知・ロック画面・Bluetooth）へ出す
 * - MediaSession.Callback で届く OS 側の操作（通知ボタン／ロック画面／ヘッドセット）
 *   は JS の登録済みハンドラへ転送する（上流と同じ関数＝UI と必ず同期）
 * - 音声フォーカス：一時喪失で一時停止、奪還で自動再開（duck は無視＝等倍で再生継続）。
 *   2026-11-30（D）：一時停止中に利用者が自分で再生・一時停止したら、奪還しても自動再開しない
 * - デバイス判断（docs/M3-MEDIA.md §決定事項）：
 *   ・2026-11-30 改：音は Activity 側（WebView／TrkPlayerPlugin）で鳴るため、
 *     Activity が消えた（タスク削除・描画プロセス落ちの作り直し）時点で音も止まる。
 *     そのときはサービスも止めて通知・WakeLock・音声フォーカスを残さない（{@link #hostGone}）。
 *     次の再生で新しい Activity から起動し直す
 *   ・START_NOT_STICKY（殺されたら WebView 再起動時に JS が状態を張り直す）
 *   ・通知は再生中のみ fixed。停止はアプリ側（再生ボタン）から
 *   ・2026-11-30 改：通知は MediaStyle＋MediaSession トークン（ロック画面・
 *     クイック設定のメディア枠、Android 13+ の通知許可の対象外の扱いはこれが前提）
 */
public class TrkMediaService extends Service {

    public static final String CHANNEL_ID = "trk_playback";
    public static final int NOTIF_ID = 0x74726B; /* "trk" */

    /* JS から受けた最新スナップ（サービス未起動中も保持する） */
    static final class Snap {
        volatile String title = "";
        volatile String artist = "";
        volatile String album = "";
        volatile String playback = "none";
        volatile Bitmap art;
        volatile boolean hasArt = false;
        volatile long durationMs;
        volatile long positionMs;
        volatile double rate = 1.0;
        volatile String[] actions = new String[0];
    }

    static final Snap SNAP = new Snap();
    private static volatile TrkMediaService sInstance;
    private static volatile boolean sRunning;

    private MediaSession session;
    private NotificationManager notifManager;
    private AudioManager audioManager;
    private PowerManager.WakeLock wakeLock;
    private AudioFocusRequest focusRequest26;
    private boolean hasFocus;
    private final TrkFocusResume focusResume = new TrkFocusResume();
    private final Handler main = new Handler(Looper.getMainLooper());

    /* ---------------- JS→ネイティブ（プラグインから呼ばれる） ---------------- */

    static boolean isRunning() {
        return sRunning;
    }

    /** プラグインから：スナップを更新して（起動していれば）反映する。 */
    static void updateFromJs(String title, String artist, String album,
                             Bitmap art, boolean artClear,
                             String playback, long durationMs, long positionMs, double rate,
                             JSONArray actions) {
        Snap s = SNAP;
        String previousPlayback = s.playback;
        if (title != null) s.title = title;
        if (artist != null) s.artist = artist;
        if (album != null) s.album = album;
        if (artClear) {
            s.art = null;
            s.hasArt = false;
        } else if (art != null) {
            s.art = art;
            s.hasArt = true;
        }
        if (playback != null) s.playback = playback;
        if (durationMs >= 0) s.durationMs = durationMs;
        if (positionMs >= 0) s.positionMs = positionMs;
        if (rate > 0) s.rate = rate;
        if (actions != null) {
            String[] out = new String[actions.length()];
            for (int i = 0; i < actions.length(); i++) out[i] = actions.optString(i, "");
            s.actions = out;
        }
        TrkMediaService inst = sInstance;
        if (inst != null) {
            inst.focusResume.onState(previousPlayback, playback);
            inst.applyOnMain();
        }
    }

    /** D：フォーカス奪還時の自動再開を取り消す（利用者が自分で操作した）。 */
    void cancelFocusResume() {
        focusResume.cancel();
    }

    /** 利用者の一時停止（通知・ロック画面・ヘッドセット）を JS へ。自動再開も取り消す。 */
    private static void userPause() {
        TrkMediaService inst = sInstance;
        if (inst != null) inst.cancelFocusResume();
        dispatchJs("pause", "{}");
    }

    /** プラグインから：service の起動（再生開始の最初の1回）。 */
    static void ensureStarted(Context context) {
        if (sRunning) return;
        try {
            Intent i = new Intent(context, TrkMediaService.class);
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(i);
            else context.startService(i);
        } catch (Throwable t) {
            Logger.warn("TrkMedia: start service failed: " + t);
        }
    }

    /**
     * 2026-11-30：音を鳴らしている Activity（WebView）が消えた。
     * TrkMediaPlugin.handleOnDestroy と onTaskRemoved から呼ばれる。
     * 音はもう鳴っていないので、状態を一時停止に直し、サービスごと止める。
     * 曲名などのスナップは残す（次の再生でそのまま使える）。
     */
    static void hostGone() {
        if ("playing".equals(SNAP.playback)) SNAP.playback = "paused";
        TrkMediaService inst = sInstance;
        if (inst == null) return;
        if (Looper.myLooper() == Looper.getMainLooper()) inst.shutdown();
        else inst.main.post(() -> {
            if (TrkMediaPlugin.sInstance == null && sInstance == inst) inst.shutdown();
        });
    }

    /** 通知のトグル／前後ボタン（TrkMediaButtonReceiver から）。 */
    static void handleButton(int btn) {
        switch (btn) {
            case 0:
                if ("playing".equals(SNAP.playback)) userPause();
                else {
                    TrkMediaService inst = sInstance;
                    if (inst != null) inst.cancelFocusResume();
                    dispatchJs("play", "{}");
                }
                break;
            case 1:
                dispatchJs("nexttrack", "{}");
                break;
            case 2:
                dispatchJs("previoustrack", "{}");
                break;
            default:
                break;
        }
    }

    private static void dispatchJs(String action, String dataJson) {
        TrkMediaPlugin p = TrkMediaPlugin.sInstance;
        if (p != null) p.dispatchMediaAction(action, dataJson);
    }

    /** Handle explicit Android transport key codes from either MediaSession or its receiver fallback. */
    static boolean handleMediaKey(int keyCode, int action, int repeatCount) {
        int command = TrkMediaKeys.classify(keyCode, action, repeatCount);
        switch (command) {
            case TrkMediaKeys.TOGGLE:
                cancelFocusResumeIfRunning();
                dispatchJs("toggle", "{}");
                return true;
            case TrkMediaKeys.PLAY:
                cancelFocusResumeIfRunning();
                dispatchJs("play", "{}");
                return true;
            case TrkMediaKeys.PAUSE:
                userPause();
                return true;
            case TrkMediaKeys.NEXT:
                dispatchJs("nexttrack", "{}");
                return true;
            case TrkMediaKeys.PREVIOUS:
                dispatchJs("previoustrack", "{}");
                return true;
            case TrkMediaKeys.FAST_FORWARD:
                dispatchJs("seekforward", "{\"seekOffset\":10}");
                return true;
            case TrkMediaKeys.REWIND:
                dispatchJs("seekbackward", "{\"seekOffset\":10}");
                return true;
            case TrkMediaKeys.CONSUME:
                return true;
            default:
                return false;
        }
    }

    private static void cancelFocusResumeIfRunning() {
        TrkMediaService inst = sInstance;
        if (inst != null) inst.cancelFocusResume();
    }

    static boolean handleMediaButtonIntent(Intent intent) {
        if (intent == null || !Intent.ACTION_MEDIA_BUTTON.equals(intent.getAction())) return false;
        android.view.KeyEvent event = intent.getParcelableExtra(Intent.EXTRA_KEY_EVENT);
        return event != null && handleMediaKey(event.getKeyCode(), event.getAction(), event.getRepeatCount());
    }

    /* ---------------- サービス本体 ---------------- */

    @Override
    public void onCreate() {
        super.onCreate();
        sInstance = this;
        sRunning = true;
        notifManager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "trk:playback");
            wakeLock.setReferenceCounted(false);
        }
        /* 2026-11-28：イヤホン・Bluetooth が外れたら一時停止（ACTION_AUDIO_BECOMING_NOISY）。
           外れた瞬間にスピーカーから大音量で鳴り続けるのを防ぐ（音楽アプリの定番の振る舞い）。 */
        try {
            ContextCompat.registerReceiver(this, noisyReceiver,
                new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY), ContextCompat.RECEIVER_NOT_EXPORTED);
            noisyRegistered = true;
        } catch (Throwable t) {
            Logger.warn("TrkMedia: noisy receiver failed: " + t);
        }
        createChannel();
        session = new MediaSession(this, "trk-playback");
        /* Bluetooth headsets (including AVRCP devices) need an explicitly opted-in
           MediaSession; active alone is not enough on every Android/WebView build. */
        try {
            session.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
            Intent mediaButton = new Intent(Intent.ACTION_MEDIA_BUTTON, null, this, TrkMediaButtonReceiver.class);
            PendingIntent receiver = PendingIntent.getBroadcast(this, 7001, mediaButton,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            session.setMediaButtonReceiver(receiver);
        } catch (Throwable t) {
            Logger.warn("TrkMedia: media button registration failed: " + t);
        }
        session.setCallback(new MediaSession.Callback() {
            /* 2026-11-30：実機の切り分け用。どのボタンがどの経路で届いたかを1行残す
               （adb logcat -s Capacitor で "TrkMedia: button" を探す）。処理は既定のまま。 */
            @Override
            public boolean onMediaButtonEvent(Intent mediaButtonIntent) {
                try {
                    android.view.KeyEvent ke = mediaButtonIntent == null ? null
                        : mediaButtonIntent.getParcelableExtra(Intent.EXTRA_KEY_EVENT);
                    if (ke != null && ke.getAction() == android.view.KeyEvent.ACTION_DOWN) {
                        Logger.info("TrkMedia: button " + android.view.KeyEvent.keyCodeToString(ke.getKeyCode())
                            + " repeat=" + ke.getRepeatCount() + " state=" + SNAP.playback);
                    }
                    if (ke != null && Intent.ACTION_MEDIA_BUTTON.equals(mediaButtonIntent.getAction())) {
                        if (handleMediaKey(ke.getKeyCode(), ke.getAction(), ke.getRepeatCount())) return true;
                    }
                } catch (Throwable t) {
                    Logger.warn("TrkMedia: media button failed: " + t);
                }
                return super.onMediaButtonEvent(mediaButtonIntent);
            }

            @Override
            public void onPlay() {
                cancelFocusResume();
                dispatchJs("play", "{}");
            }

            @Override
            public void onPause() {
                userPause();
            }

            @Override
            public void onStop() {
                userPause();
            }

            @Override
            public void onSkipToNext() {
                dispatchJs("nexttrack", "{}");
            }

            @Override
            public void onSkipToPrevious() {
                dispatchJs("previoustrack", "{}");
            }

            @Override
            public void onSeekTo(long positionMs) {
                try {
                    org.json.JSONObject d = new org.json.JSONObject();
                    d.put("seekTime", positionMs / 1000.0);
                    dispatchJs("seekto", d.toString());
                } catch (Throwable ignored) {
                }
            }

            @Override
            public void onRewind() {
                dispatchJs("seekbackward", "{\"seekOffset\":10}");
            }

            @Override
            public void onFastForward() {
                dispatchJs("seekforward", "{\"seekOffset\":10}");
            }
        });
        session.setActive(true);
        if (TrkMediaPlugin.sInstance != null) applySnap(); /* host が残っている場合のみ */
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        /* startForegroundService の期限内に必ず startForeground を呼ぶ。
           ServiceCompat で foregroundServiceType を明示（API 34+ の要件・旧版は無視）。 */
        try {
            ServiceCompat.startForeground(this, NOTIF_ID, buildNotification(),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        } catch (Throwable t) {
            Logger.warn("TrkMedia: startForeground failed: " + t);
        }
        // startForegroundService は破棄前に予約され、hostGone 後に届くことがある。
        if (TrkMediaPlugin.sInstance == null) {
            shutdown();
            return START_NOT_STICKY;
        }
        sInstance = this;
        sRunning = true;
        applyOnMain();
        return START_NOT_STICKY;
    }

    /** 履歴からスワイプで消された（stopWithTask=false の既定で届く）。 */
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        hostGone();
        super.onTaskRemoved(rootIntent);
    }

    /** 通知・WakeLock・フォーカスを外して止まる。後始末の残りは onDestroy。 */
    private void shutdown() {
        /* 新しい Activity からの ensureStarted が、止まりかけのこの個体を
           「起動済み」と見て素通りしないよう、先に旗を下ろす */
        if (sInstance == this) {
            sInstance = null;
            sRunning = false;
        }
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Throwable ignored) {
        }
        abandonFocus();
        try {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        } catch (Throwable ignored) {
        }
        stopSelf();
    }

    @Override
    public void onDestroy() {
        if (noisyRegistered) {
            try { unregisterReceiver(noisyReceiver); } catch (Throwable ignored) {}
            noisyRegistered = false;
        }
        if (sInstance == this) {
            sRunning = false;
            sInstance = null;
        }
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Throwable ignored) {
        }
        abandonFocus();
        try {
            if (session != null) {
                session.setActive(false);
                session.release();
            }
        } catch (Throwable ignored) {
        }
        try {
            if (notifManager != null) notifManager.cancel(NOTIF_ID);
        } catch (Throwable ignored) {
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    /* ---------------- スナップの反映（メインスレッド） ---------------- */

    private void applyOnMain() {
        if (Looper.myLooper() == Looper.getMainLooper()) applySnap();
        else main.post(this::applySnap);
    }

    private void applySnap() {
        if (session == null || sInstance != this || TrkMediaPlugin.sInstance == null) return;
        Snap s = SNAP;

        /* 1) PlaybackState（ボタンの有無＝JS のハンドラ登録に合わせる） */
        int st;
        switch (s.playback) {
            case "playing":
                st = PlaybackState.STATE_PLAYING;
                break;
            case "paused":
                st = PlaybackState.STATE_PAUSED;
                break;
            default:
                st = PlaybackState.STATE_NONE;
                break;
        }
        try {
            session.setPlaybackState(new PlaybackState.Builder()
                .setActions(actionsMask(s.actions))
                .setState(st, Math.max(0, s.positionMs), (float) s.rate)
                .build());
        } catch (Throwable t) {
            Logger.warn("TrkMedia: setPlaybackState failed: " + t);
        }

        /* 2) MediaMetadata（通知・ロック画面の曲名とアート） */
        try {
            MediaMetadata.Builder md = new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, s.title.isEmpty() ? "trk!" : s.title)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, s.artist)
                .putString(MediaMetadata.METADATA_KEY_ALBUM, s.album)
                .putLong(MediaMetadata.METADATA_KEY_DURATION, Math.max(0, s.durationMs));
            if (s.hasArt && s.art != null) {
                /* プラットフォームの定数は METADATA_KEY_ART。 androidx 互換の
                   "android.media.metadata.ARTWORK" も同じ値で入れる（SystemUI 等が読む） */
                md.putBitmap(MediaMetadata.METADATA_KEY_ART, s.art);
                md.putBitmap("android.media.metadata.ARTWORK", s.art);
            }
            session.setMetadata(md.build());
        } catch (Throwable t) {
            Logger.warn("TrkMedia: setMetadata failed: " + t);
        }

        /* 3) 音声フォーカス・WakeLock（再生中のみ保持） */
        boolean playing = "playing".equals(s.playback);
        if (playing) {
            ensureFocus();
            try {
                if (wakeLock != null && !wakeLock.isHeld()) wakeLock.acquire();
            } catch (Throwable ignored) {
            }
        } else {
            try {
                if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
            } catch (Throwable ignored) {
            }
        }

        /* 4) 通知の更新 */
        try {
            if (notifManager != null) notifManager.notify(NOTIF_ID, buildNotification());
        } catch (Throwable t) {
            Logger.warn("TrkMedia: notify failed: " + t);
        }
    }

    private static long actionsMask(String[] acts) {
        long m = 0;
        for (String a : acts) {
            if (a == null) continue;
            switch (a) {
                case "play": m |= PlaybackState.ACTION_PLAY; break;
                case "pause": m |= PlaybackState.ACTION_PAUSE; break;
                case "nexttrack": m |= PlaybackState.ACTION_SKIP_TO_NEXT; break;
                case "previoustrack": m |= PlaybackState.ACTION_SKIP_TO_PREVIOUS; break;
                case "seekto": m |= PlaybackState.ACTION_SEEK_TO; break;
                case "seekforward": m |= PlaybackState.ACTION_FAST_FORWARD; break;
                case "seekbackward": m |= PlaybackState.ACTION_REWIND; break;
                case "stop": m |= PlaybackState.ACTION_STOP; break;
                default: break;
            }
        }
        /* 再生/一時停止は常に揃える（通知のトグルが片側だけだと押せないため） */
        if ((m & (PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE)) != 0) {
            m |= PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE;
        }
        if (m == 0) m = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE;
        return m;
    }

    private boolean noisyRegistered = false;
    private final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent != null && AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction())
                && "playing".equals(SNAP.playback)) {
                focusResume.cancel();   /* フォーカスが戻っても自動では再開しない */
                dispatchJs("pause", "{}");
            }
        }
    };

    /* ---------------- 音声フォーカス ---------------- */

    private final AudioManager.OnAudioFocusChangeListener focusListener = change -> {
        switch (change) {
            case AudioManager.AUDIOFOCUS_LOSS:
                focusResume.cancel();
                if ("playing".equals(SNAP.playback)) dispatchJs("pause", "{}");
                break;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT:
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK:
                /* duck は無視（等倍で再生継続＝等倍方針 docs/M3-MEDIA.md）。
                   ただし一時喪失は止めて、奪還で自動再開する。 */
                if (change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT
                    && "playing".equals(SNAP.playback)) {
                    focusResume.interrupted();
                    dispatchJs("pause", "{}");
                }
                break;
            case AudioManager.AUDIOFOCUS_GAIN:
                if (focusResume.onGain(SNAP.playback)) dispatchJs("play", "{}");
                break;
            default:
                break;
        }
    };

    private void ensureFocus() {
        if (hasFocus || audioManager == null) return;
        try {
            if (Build.VERSION.SDK_INT >= 26) {
                focusRequest26 = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                    .setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build())
                    .setWillPauseWhenDucked(false)
                    .setOnAudioFocusChangeListener(focusListener)
                    .build();
                hasFocus = audioManager.requestAudioFocus(focusRequest26)
                    == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
            } else {
                hasFocus = audioManager.requestAudioFocus(focusListener,
                    AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN)
                    == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
            }
        } catch (Throwable t) {
            Logger.warn("TrkMedia: requestAudioFocus failed: " + t);
            hasFocus = false;
        }
    }

    private void abandonFocus() {
        if (!hasFocus || audioManager == null) return;
        try {
            if (Build.VERSION.SDK_INT >= 26 && focusRequest26 != null) {
                audioManager.abandonAudioFocusRequest(focusRequest26);
            } else {
                audioManager.abandonAudioFocus(focusListener);
            }
        } catch (Throwable ignored) {
        }
        hasFocus = false;
        focusResume.cancel();
    }

    /* ---------------- 通知 ---------------- */

    private void createChannel() {
        if (Build.VERSION.SDK_INT < 26 || notifManager == null) return;
        try {
            NotificationChannel ch = new NotificationChannel(CHANNEL_ID,
                "再生中", NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            ch.setSound(null, null);
            notifManager.createNotificationChannel(ch);
        } catch (Throwable t) {
            Logger.warn("TrkMedia: createChannel failed: " + t);
        }
    }

    private Notification buildNotification() {
        Snap s = SNAP;
        boolean playing = "playing".equals(s.playback);

        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentPi = PendingIntent.getActivity(this, 0, open,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        /* 2026-11-30：素の通知から MediaStyle（プラットフォーム版 android.app.Notification.MediaStyle、
           追加の依存なし）へ。setMediaSession(token) があって初めて
           ・ロック画面・クイック設定のメディア枠（Android 11+）に載る
           ・Android 13+ で通知の許可が無くても、メディアの通知として出せる
           Android 13+ のメディア枠のボタンは PlaybackState の actions から OS が作る。 */
        Notification.Builder b = Build.VERSION.SDK_INT >= 26
            ? new Notification.Builder(this, CHANNEL_ID)
            : legacyBuilder();
        b.setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(s.title.isEmpty() ? "trk!" : s.title)
            .setContentText(subtitle(s))
            .setShowWhen(false)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setCategory(Notification.CATEGORY_TRANSPORT)
            .setOngoing(playing)
            .setContentIntent(contentPi)
            .addAction(new Notification.Action.Builder(android.R.drawable.ic_media_previous, "前の曲", buttonPi(2)).build())
            .addAction(new Notification.Action.Builder(
                playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play,
                playing ? "一時停止" : "再生", buttonPi(0)).build())
            .addAction(new Notification.Action.Builder(android.R.drawable.ic_media_next, "次の曲", buttonPi(1)).build());
        if (s.hasArt && s.art != null) b.setLargeIcon(s.art);
        Notification.MediaStyle style = new Notification.MediaStyle().setShowActionsInCompactView(0, 1, 2);
        if (session != null) style.setMediaSession(session.getSessionToken());
        b.setStyle(style);
        return b.build();
    }

    @SuppressWarnings("deprecation")
    private Notification.Builder legacyBuilder() {
        /* API 24〜25：チャンネル無し。優先度は低め（音は鳴らさない） */
        return new Notification.Builder(this).setPriority(Notification.PRIORITY_LOW);
    }

    private static String subtitle(Snap s) {
        String a = s.artist == null ? "" : s.artist;
        String al = s.album == null ? "" : s.album;
        if (a.isEmpty()) return al;
        if (al.isEmpty()) return a;
        return a + " · " + al;
    }

    private PendingIntent buttonPi(int code) {
        Intent i = new Intent(this, TrkMediaButtonReceiver.class);
        i.putExtra("btn", code);
        return PendingIntent.getBroadcast(this, code, i,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }
}
