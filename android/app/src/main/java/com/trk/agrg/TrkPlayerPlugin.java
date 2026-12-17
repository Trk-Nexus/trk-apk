// SPDX-License-Identifier: GPL-3.0-or-later
package com.trk.agrg;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;

import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;

import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * M3-P1：メディアプレーヤーモードの音声を Media3（ExoPlayer）へ出すための土台。
 * 設計は docs/MEDIA3-MIGRATION.md。
 *
 * <p>バックエンドは既定で web（&lt;audio&gt;＝現状の動作を完全維持）。JS から
 * {@code TrkNative.setPlayerBackend("native")} で切り替える（切替機構＝P2）。
 * ここではプレイヤー本体・状態取得・イベント（state）だけを提供する。
 *
 * <p>ExoPlayer のスレッド規約に従い、全操作をメインスレッドで行う。
 * 位置は再生中のみ 250ms ごとに state イベントを飛ばす（P2 の timeupdate 擬似発火に使う）。
 */
@CapacitorPlugin(name = "TrkPlayer")
public class TrkPlayerPlugin extends Plugin {

    private static final String TAG = "TrkPlayer";
    private static final long POS_POLL_MS = 250;
    /* M3-P2.2 再生形式（設定の「再生形式」欄）: exoplayer=端末のみ / ffmpeg=FFmpeg優先 /
       ffmpeg_ext=端末優先＋FFmpegフォールバック（既定＝Media3 FFmpeg 拡張）。 */
    private static final String PREFS = "trk_player";
    private static final String KEY_DECODER = "decoderMode";
    private static final String MODE_EXOPLAYER = "exoplayer";
    private static final String MODE_FFMPEG = "ffmpeg";
    private static final String MODE_FFMPEG_EXT = "ffmpeg_ext";

    private final Handler main = new Handler(Looper.getMainLooper());
    private ExoPlayer player;
    private String currentUri;
    private String currentMime;
    private String decoderMode = MODE_FFMPEG_EXT;
    private String lastError;
    private boolean polling = false;

    private final Runnable posTick = new Runnable() {
        @Override
        public void run() {
            polling = false;
            if (player == null) return;
            emitState();
            if (player.isPlaying()) {
                polling = true;
                main.postDelayed(this, POS_POLL_MS);
            }
        }
    };

    @Override
    public void load() {
        /* プレイヤーは最初の呼び出しで遅延生成（起動コストゼロ・web バックエンド運用に影響しない）。
           再生形式は永続化された値を読み込んでおく（JS 側の localStorage と setPlayerDecoder が同期する）。 */
        try {
            SharedPreferences sp = getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String m = sp.getString(KEY_DECODER, MODE_FFMPEG_EXT);
            if (MODE_EXOPLAYER.equals(m) || MODE_FFMPEG.equals(m) || MODE_FFMPEG_EXT.equals(m)) decoderMode = m;
        } catch (Throwable t) {
            decoderMode = MODE_FFMPEG_EXT;
        }
    }

    /** 再生形式 → DefaultRenderersFactory の拡張レンダラモード。 */
    private static int extensionModeOf(String mode) {
        if (MODE_EXOPLAYER.equals(mode)) return DefaultRenderersFactory.EXTENSION_RENDERER_MODE_OFF;
        if (MODE_FFMPEG.equals(mode)) return DefaultRenderersFactory.EXTENSION_RENDERER_MODE_PREFER;
        return DefaultRenderersFactory.EXTENSION_RENDERER_MODE_ON;   /* ffmpeg_ext（既定） */
    }

    private ExoPlayer ensurePlayer() {
        if (player == null) {
            Context ctx = getContext();
            /* M3-P2.1/P2.2 安定化（再生形式で選ぶ）:
               - exoplayer … EXTENSION_RENDERER_MODE_OFF（端末の MediaCodec のみ）
               - ffmpeg     … PREFER（FFmpeg のソフトデコードを優先。ビルドに無い h264/hevc 等は
                              supportsFormat が false を返すので映像側は自動的に端末へ落ちる）
               - ffmpeg_ext … ON（＝Media3 FFmpeg 拡張。端末優先・対応外を FFmpeg が受ける＝既定）
               - setEnableDecoderFallback(true) … 端末デコーダの初期化失敗時に代替デコーダへ
                 （「ある曲は鳴る・鳴らない」の端末依存バグを吸収）。 */
            DefaultRenderersFactory renderersFactory = new DefaultRenderersFactory(ctx)
                .setExtensionRendererMode(extensionModeOf(decoderMode))
                .setEnableDecoderFallback(true);
            player = new ExoPlayer.Builder(ctx, renderersFactory).build();
            player.addListener(new Player.Listener() {
                @Override
                public void onPlaybackStateChanged(int state) {
                    emitState();
                }

                @Override
                public void onIsPlayingChanged(boolean isPlaying) {
                    emitState();
                    if (isPlaying) {
                        schedulePoll();
                    } else {
                        main.removeCallbacks(posTick);
                        polling = false;
                    }
                }

                @Override
                public void onPlayerError(PlaybackException error) {
                    lastError = error.getMessage();
                    Logger.warn(TAG + ": playback error: " + lastError);
                    emitState();
                }
            });
        }
        return player;
    }

    private void schedulePoll() {
        if (polling) return;
        polling = true;
        main.postDelayed(posTick, POS_POLL_MS);
    }

    private JSObject status() {
        JSObject o = new JSObject();
        o.put("uri", currentUri == null ? "" : currentUri);
        o.put("decoderMode", decoderMode);
        if (player == null) {
            o.put("idle", true);
            o.put("playing", false);
            o.put("playbackState", Player.STATE_IDLE);
            o.put("position", -1);
            o.put("duration", -1);
        } else {
            o.put("idle", false);
            o.put("playing", player.isPlaying());
            o.put("playbackState", player.getPlaybackState());
            o.put("position", player.getCurrentPosition());
            long dur = player.getDuration();
            o.put("duration", dur == C.TIME_UNSET ? -1 : dur);
        }
        if (lastError != null) o.put("error", lastError);
        return o;
    }

    private void emitState() {
        try {
            notifyListeners("state", status(), false);
        } catch (Throwable ignored) {
            /* ブリッジ未接続時など */
        }
    }

    private void resolveOk(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void load(PluginCall call) {
        String uri = call.getString("uri");
        if (uri == null || uri.isEmpty()) {
            call.reject("uri required");
            return;
        }
        String mime = call.getString("mime");
        main.post(() -> {
            try {
                ExoPlayer p = ensurePlayer();
                currentUri = uri;
                currentMime = mime;
                lastError = null;
                MediaItem.Builder item = new MediaItem.Builder().setUri(uri);
                /* MIME ヒント（/trk-file の m= パラメータ由来）で抽出器・レンダラ選択を安定させる */
                if (mime != null && !mime.isEmpty() && !"application/octet-stream".equals(mime)) {
                    item.setMimeType(mime);
                }
                p.setMediaItem(item.build());
                p.prepare();
                resolveOk(call);
            } catch (Throwable t) {
                call.reject("load failed: " + t.getMessage());
            }
        });
    }

    @PluginMethod
    public void play(PluginCall call) {
        main.post(() -> {
            try {
                ensurePlayer().play();
                resolveOk(call);
            } catch (Throwable t) {
                call.reject("play failed: " + t.getMessage());
            }
        });
    }

    @PluginMethod
    public void pause(PluginCall call) {
        main.post(() -> {
            try {
                if (player != null) player.pause();
                resolveOk(call);
            } catch (Throwable t) {
                call.reject("pause failed: " + t.getMessage());
            }
        });
    }

    @PluginMethod
    public void seek(PluginCall call) {
        Double seconds = call.getDouble("seconds");
        if (seconds == null) {
            call.reject("seconds required");
            return;
        }
        final long ms = Math.round(seconds * 1000.0);
        main.post(() -> {
            try {
                ensurePlayer().seekTo(ms);
                resolveOk(call);
            } catch (Throwable t) {
                call.reject("seek failed: " + t.getMessage());
            }
        });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        main.post(() -> {
            try {
                if (player != null) {
                    player.stop();
                    player.clearMediaItems();
                }
                currentUri = "";
                lastError = null;
                resolveOk(call);
            } catch (Throwable t) {
                call.reject("stop failed: " + t.getMessage());
            }
        });
    }

    @PluginMethod
    public void setVolume(PluginCall call) {
        Double vol = call.getDouble("volume");
        if (vol == null) {
            call.reject("volume required");
            return;
        }
        final float f = (float) Math.max(0.0, Math.min(1.0, vol));
        main.post(() -> {
            try {
                ensurePlayer().setVolume(f);
                resolveOk(call);
            } catch (Throwable t) {
                call.reject("setVolume failed: " + t.getMessage());
            }
        });
    }

    @PluginMethod
    public void setPlaybackRate(PluginCall call) {
        Double rate = call.getDouble("rate");
        if (rate == null) {
            call.reject("rate required");
            return;
        }
        final float f = (float) Math.max(0.05, Math.min(8.0, rate));
        main.post(() -> {
            try {
                ensurePlayer().setPlaybackSpeed(f);
                resolveOk(call);
            } catch (Throwable t) {
                call.reject("setPlaybackRate failed: " + t.getMessage());
            }
        });
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        main.post(() -> {
            try {
                call.resolve(status());
            } catch (Throwable t) {
                call.reject("getStatus failed: " + t.getMessage());
            }
        });
    }

    /**
     * M3-P2.2：再生形式の切替（設定の「再生形式」欄）。
     * exoplayer / ffmpeg / ffmpeg_ext（既定）を永続化し、プレイヤーが居れば
     * 位置と再生状態を保ったまま作り直す（設定変更で現在の曲を止めない）。
     */
    @PluginMethod
    public void setDecoderMode(PluginCall call) {
        String mode = call.getString("mode");
        if (!MODE_EXOPLAYER.equals(mode) && !MODE_FFMPEG.equals(mode) && !MODE_FFMPEG_EXT.equals(mode)) {
            call.reject("mode must be exoplayer|ffmpeg|ffmpeg_ext");
            return;
        }
        final String m = mode;
        main.post(() -> {
            try {
                decoderMode = m;
                getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                    .edit().putString(KEY_DECODER, m).apply();
                if (player != null) {
                    long pos = player.getCurrentPosition();
                    boolean wasPlaying = player.isPlaying();
                    String uri = currentUri;
                    String mime = currentMime;
                    main.removeCallbacks(posTick);
                    polling = false;
                    player.release();
                    player = null;
                    lastError = null;
                    if (uri != null && !uri.isEmpty()) {
                        ExoPlayer p = ensurePlayer();
                        MediaItem.Builder b = new MediaItem.Builder().setUri(uri);
                        if (mime != null && !mime.isEmpty() && !"application/octet-stream".equals(mime)) {
                            b.setMimeType(mime);
                        }
                        p.setMediaItem(b.build());
                        p.prepare();
                        if (pos > 0) p.seekTo(pos);
                        if (wasPlaying) p.play();
                    }
                }
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("decoderMode", decoderMode);
                call.resolve(ret);
            } catch (Throwable t) {
                call.reject("setDecoderMode failed: " + t.getMessage());
            }
        });
    }

    /* ================= 2026-11-28 決定 b：鳴らない曲を PCM（WAV）へ変換 =================
     * JS（native-bridge.js）が &lt;audio&gt; の再生失敗を見て呼ぶ。変換中は "transcode" イベントで進み具合、
     * 終わったら file:// の WAV を返す（/trk-file で配信 → &lt;audio&gt; で再生＝エフェクトが効く）。
     * 同時に走らせるのは1曲だけ（新しい依頼が来たら前のものは取り消す）。 */
    private TrkPcmTranscoder transcoder;
    private int transcodeToken = 0;

    @PluginMethod
    public void transcode(PluginCall call) {
        final String uri = call.getString("uri");
        if (uri == null || uri.isEmpty()) {
            call.reject("uri required");
            return;
        }
        final String mime = call.getString("mime", "");
        final int token = ++transcodeToken;
        main.post(() -> {
            if (transcoder != null) transcoder.cancel();
            transcoder = TrkPcmTranscoder.start(getContext(), uri, mime, extensionModeOf(decoderMode), new TrkPcmTranscoder.Listener() {
                @Override
                public void onProgress(int percent) {
                    if (token != transcodeToken) return;
                    JSObject ev = new JSObject();
                    ev.put("uri", uri);
                    ev.put("percent", percent);
                    notifyListeners("transcode", ev);
                }

                @Override
                public void onDone(java.io.File wav, long durationMs, boolean cached) {
                    if (token != transcodeToken) {
                        call.reject("superseded", "superseded");
                        return;
                    }
                    JSObject ret = new JSObject();
                    ret.put("uri", android.net.Uri.fromFile(wav).toString());
                    ret.put("durationMs", durationMs);
                    ret.put("cached", cached);
                    call.resolve(ret);
                }

                @Override
                public void onError(String code, String message) {
                    if (token != transcodeToken) {
                        call.reject("superseded", "superseded");
                        return;
                    }
                    call.reject(message == null ? code : message, code);
                }
            });
        });
    }

    @PluginMethod
    public void cancelTranscode(PluginCall call) {
        transcodeToken++;
        main.post(() -> {
            if (transcoder != null) transcoder.cancel();
            transcoder = null;
        });
        resolveOk(call);
    }

    @PluginMethod
    public void clearTranscodeCache(PluginCall call) {
        new Thread(() -> {
            JSObject ret = new JSObject();
            ret.put("freed", TrkPcmTranscoder.clearCache(getContext()));
            call.resolve(ret);
        }, "trk-pcm-clear").start();
    }

    @Override
    public void handleOnDestroy() {
        main.post(() -> {
            if (transcoder != null) transcoder.cancel();
            transcoder = null;
            main.removeCallbacks(posTick);
            polling = false;
            if (player != null) {
                try {
                    player.release();
                } catch (Throwable ignored) { /* already released */ }
                player = null;
            }
        });
        super.handleOnDestroy();
    }
}
