// SPDX-License-Identifier: GPL-3.0-or-later
package com.trk.agrg;

import android.content.Context;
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

    private final Handler main = new Handler(Looper.getMainLooper());
    private ExoPlayer player;
    private String currentUri;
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
        /* プレイヤーは最初の呼び出しで遅延生成（起動コストゼロ・web バックエンド運用に影響しない） */
    }

    private ExoPlayer ensurePlayer() {
        if (player == null) {
            Context ctx = getContext();
            /* M3-P2.1 安定化:
               - EXTENSION_RENDERER_MODE_ON … 端末の MediaCodec が使える曲はそちら、
                 使えない曲だけ FFmpeg 拡張（android/media3-ffmpeg・ALAC/AC3/DTS 等）にフォールバック。
                 FfmpegLibrary.supportsFormat() はビルド済みデコーダを実行時確認するため、
                 未コンパイルのコーデックは無害に「非対象」となる。
               - setEnableDecoderFallback(true) … 端末デコーダの初期化失敗時に代替デコーダへ
                 （「ある曲は鳴る・鳴らない」の端末依存バグを吸収）。 */
            DefaultRenderersFactory renderersFactory = new DefaultRenderersFactory(ctx)
                .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_ON)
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

    @Override
    public void handleOnDestroy() {
        main.post(() -> {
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
