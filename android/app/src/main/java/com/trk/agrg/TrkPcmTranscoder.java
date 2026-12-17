// SPDX-License-Identifier: GPL-3.0-or-later
package com.trk.agrg;

import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.Handler;
import android.os.HandlerThread;
import android.provider.OpenableColumns;

import androidx.media3.common.AudioAttributes;
import androidx.media3.common.AuxEffectInfo;
import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.common.TrackSelectionParameters;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.audio.AudioSink;

import com.getcapacitor.Logger;

import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Comparator;

/**
 * 2026-11-28 決定 b（既定）：WebView の &lt;audio&gt; が鳴らせない曲（ALAC・AC3・DTS・TrueHD・MP2 など）を
 * ExoPlayer（＋Media3 FFmpeg 拡張）で <b>PCM（16bit WAV）へ変換</b>し、アプリの cache に置く。
 * 変換後のファイルは /trk-file（file://）から &lt;audio&gt; で再生するので、
 * trk のエフェクト・スペクトラム・ギャップレス・逆再生などがそのまま効く。
 *
 * <p>しくみ：音の出力先（AudioSink）を「すぐ受け取ってファイルへ書くだけ」のものに差し替えると、
 * ExoPlayer の時計は書いた量だけ進むため、実時間より速くデコードが進む（オフライン変換）。
 * デコーダーの選び方（端末／FFmpeg）は再生形式の設定（decoderMode）と同じ。
 *
 * <p>上限：1曲 {@link #MAX_DURATION_MS}（約 30 分 ≒ 300MB）。cache 全体は {@link #CACHE_LIMIT_BYTES}
 * を超えたら古いものから消す。超える曲はエラー（JS 側が「ネイティブで再生」か自動スキップへ回す）。
 */
final class TrkPcmTranscoder {

    interface Listener {
        void onProgress(int percent);
        void onDone(File wav, long durationMs, boolean cached);
        void onError(String code, String message);
    }

    static final long MAX_DURATION_MS = 30L * 60L * 1000L;
    static final long CACHE_LIMIT_BYTES = 1024L * 1024L * 1024L;
    private static final long WATCHDOG_MS = 5L * 60L * 1000L;
    /** 2026-12-17：音が1バイトも増えないまま、この時間が過ぎたら「進まない」としてエラーにする（5分待たせない）。 */
    static final long STALL_MS = 20L * 1000L;
    private static final long PART_STALE_MS = 60L * 60L * 1000L;
    private static final String DIR = "trk-pcm";

    private final Context ctx;
    private final int extensionMode;
    private HandlerThread thread;
    private Handler handler;
    private ExoPlayer player;
    private CaptureSink sink;
    private File partFile;
    private File outFile;
    private Listener listener;
    private boolean finished = false;
    private long durationMs = C.TIME_UNSET;
    private int lastPercent = -1;
    private long lastFrames = -1;
    private long lastGrowthAt = 0;

    private TrkPcmTranscoder(Context ctx, int extensionMode) {
        this.ctx = ctx.getApplicationContext();
        this.extensionMode = extensionMode;
    }

    static File cacheDir(Context ctx) {
        File d = new File(ctx.getCacheDir(), DIR);
        //noinspection ResultOfMethodCallIgnored
        d.mkdirs();
        return d;
    }

    /** 同じ曲（URI＋サイズ）なら同じファイル名。変換済みなら即座に使う。 */
    static File cacheFileFor(Context ctx, String uri) {
        long size = -1;
        try (Cursor c = ctx.getContentResolver().query(Uri.parse(uri), new String[] { OpenableColumns.SIZE }, null, null, null)) {
            if (c != null && c.moveToFirst() && !c.isNull(0)) size = c.getLong(0);
        } catch (Throwable ignored) {}
        return new File(cacheDir(ctx), sha1(uri + "|" + size) + ".wav");
    }

    /**
     * 変換を始める。返り値は cancel() 用。変換済みのキャッシュがあれば、その場で onDone(cached=true)。
     * Listener はバックグラウンドスレッドから呼ばれる。
     */
    static TrkPcmTranscoder start(Context ctx, String uri, String mime, int extensionMode, Listener l) {
        TrkPcmTranscoder t = new TrkPcmTranscoder(ctx, extensionMode);
        t.listener = l;
        t.outFile = cacheFileFor(ctx, uri);
        if (t.outFile.isFile() && t.outFile.length() > 44) {
            //noinspection ResultOfMethodCallIgnored
            t.outFile.setLastModified(System.currentTimeMillis());   /* LRU の「最近使った」 */
            t.finished = true;
            l.onDone(t.outFile, readWavDurationMs(t.outFile), true);
            return t;
        }
        /* 2026-12-17：取り消した前の変換と同じ .part を取り合わないよう、変換ごとに別の名前にする */
        t.partFile = new File(t.outFile.getPath() + "." + System.nanoTime() + ".part");
        pruneStaleParts(ctx);
        t.thread = new HandlerThread("trk-pcm");
        t.thread.start();
        t.handler = new Handler(t.thread.getLooper());
        t.handler.post(() -> t.run(uri, mime));
        t.handler.postDelayed(() -> t.fail("timeout", "transcode watchdog"), WATCHDOG_MS);
        return t;
    }

    void cancel() {
        if (handler == null) return;
        handler.post(() -> {
            if (finished) return;
            finished = true;
            cleanup(true);
        });
    }

    private void run(String uri, String mime) {
        Logger.info("TrkPcm: starting transcode uri=" + uri + " mime=" + mime);
        try {
            sink = new CaptureSink(partFile);
            DefaultRenderersFactory rf = new DefaultRenderersFactory(ctx) {
                @Override
                protected AudioSink buildAudioSink(Context context, boolean enableFloatOutput, boolean enableAudioOutputPlaybackParams) {
                    return sink;
                }
            }.setExtensionRendererMode(extensionMode).setEnableDecoderFallback(true);
            player = new ExoPlayer.Builder(ctx, rf).setLooper(thread.getLooper()).build();
            /* 音だけを取り出す（映像・字幕のデコードは不要） */
            player.setTrackSelectionParameters(new TrackSelectionParameters.Builder(ctx)
                .setTrackTypeDisabled(C.TRACK_TYPE_VIDEO, true)
                .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
                .build());
            player.addListener(new Player.Listener() {
                @Override
                public void onPlaybackStateChanged(int state) {
                    Logger.info("TrkPcm: playback state=" + state + " duration=" + (player == null ? -1 : player.getDuration()));
                    if (state == Player.STATE_ENDED) succeed();
                }

                @Override
                public void onPlayerError(PlaybackException error) {
                    Logger.error("TrkPcm: player error code=" + error.getErrorCodeName() + " msg=" + error.getMessage());
                    fail(errorCodeOf(error), error.getErrorCodeName() + ": " + error.getMessage());
                }
            });
            MediaItem.Builder mb = new MediaItem.Builder().setUri(Uri.parse(uri));
            if (mime != null && !mime.isEmpty() && !"application/octet-stream".equals(mime)) mb.setMimeType(mime);
            player.setMediaItem(mb.build());
            player.setVolume(1f);
            Logger.info("TrkPcm: calling prepare()");
            player.prepare();
            Logger.info("TrkPcm: calling play()");
            player.play();
            /* 2026-12-17：進み具合と「進まない」見張りは READY を待たずに始める（READY に来ない不具合の取りこぼし防止） */
            lastGrowthAt = android.os.SystemClock.elapsedRealtime();
            handler.postDelayed(this::tickProgress, 250);
        } catch (Throwable t) {
            Logger.error("TrkPcm: init error: " + t.getClass().getName() + ": " + t.getMessage());
            fail("init", String.valueOf(t));
        }
    }

    private void tickProgress() {
        if (finished || player == null) return;
        if (durationMs == C.TIME_UNSET) {
            long d = player.getDuration();
            if (d != C.TIME_UNSET && d > 0) {
                durationMs = d;
                if (durationMs > MAX_DURATION_MS) {
                    fail("too_long", "duration " + durationMs + "ms");
                    return;
                }
            }
        }
        long now = android.os.SystemClock.elapsedRealtime();
        long frames = sink.bytesWritten();
        if (frames != lastFrames) {
            lastFrames = frames;
            lastGrowthAt = now;
        } else if (now - lastGrowthAt > STALL_MS) {
            fail("stalled", "no audio for " + STALL_MS + "ms (state=" + player.getPlaybackState() + ", written=" + frames + ")");
            return;
        }
        if (durationMs != C.TIME_UNSET && durationMs > 0) {
            int p = (int) Math.max(0, Math.min(99, sink.writtenUs() / 10L / durationMs));
            if (p != lastPercent) {
                lastPercent = p;
                listener.onProgress(p);
            }
        }
        if (sink.overLimit()) {
            fail("too_large", "pcm size limit");
            return;
        }
        handler.postDelayed(this::tickProgress, 250);
    }

    private void succeed() {
        if (finished) return;
        finished = true;
        try {
            if (sink.bytesWritten() <= 0) throw new IOException("no audio");
            sink.finishWav();
            cleanup(false);
            if (!partFile.renameTo(outFile)) throw new IOException("rename failed");
            pruneCache(ctx, outFile);
            listener.onDone(outFile, sink.writtenUs() / 1000L, false);
        } catch (Throwable t) {
            cleanup(true);
            listener.onError("write", String.valueOf(t));
        }
    }

    private void fail(String code, String message) {
        if (finished) return;
        finished = true;
        Logger.warn("TrkPcm: " + code + " " + message);
        cleanup(true);
        listener.onError(code, message);
    }

    private void cleanup(boolean deletePart) {
        try { if (player != null) player.release(); } catch (Throwable ignored) {}
        player = null;
        try { if (sink != null) sink.closeQuietly(); } catch (Throwable ignored) {}
        if (deletePart && partFile != null) {
            //noinspection ResultOfMethodCallIgnored
            partFile.delete();
        }
        if (handler != null) handler.removeCallbacksAndMessages(null);
        if (thread != null) thread.quitSafely();
    }

    /** PlaybackException を JS 向けの短いコードへ（読めない＝許可・所在の問題は、形式の問題と分けて返す）。 */
    static String errorCodeOf(PlaybackException e) {
        if (e == null) return "decode";
        switch (e.errorCode) {
            case PlaybackException.ERROR_CODE_IO_NO_PERMISSION:
                return "no_permission";
            case PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND:
                return "not_found";
            default:
                return "decode";
        }
    }

    /** 取り消し・強制終了で残った古い .part を消す。 */
    static void pruneStaleParts(Context ctx) {
        File[] parts = cacheDir(ctx).listFiles((d, n) -> n.endsWith(".part"));
        if (parts == null) return;
        long now = System.currentTimeMillis();
        for (File f : parts) {
            if (now - f.lastModified() > PART_STALE_MS) {
                //noinspection ResultOfMethodCallIgnored
                f.delete();
            }
        }
    }

    /** cache を上限以下に（いま作ったファイルは残す）。 */
    static void pruneCache(Context ctx, File keep) {
        File[] files = cacheDir(ctx).listFiles((d, n) -> n.endsWith(".wav"));
        if (files == null) return;
        Arrays.sort(files, Comparator.comparingLong(File::lastModified));
        long total = 0;
        for (File f : files) total += f.length();
        for (File f : files) {
            if (total <= CACHE_LIMIT_BYTES) break;
            if (f.equals(keep)) continue;
            total -= f.length();
            //noinspection ResultOfMethodCallIgnored
            f.delete();
        }
    }

    static long clearCache(Context ctx) {
        long freed = 0;
        File[] files = cacheDir(ctx).listFiles();
        if (files == null) return 0;
        for (File f : files) {
            freed += f.length();
            //noinspection ResultOfMethodCallIgnored
            f.delete();
        }
        return freed;
    }

    static long readWavDurationMs(File wav) {
        try (RandomAccessFile f = new RandomAccessFile(wav, "r")) {
            byte[] h = new byte[44];
            f.readFully(h);
            ByteBuffer b = ByteBuffer.wrap(h).order(ByteOrder.LITTLE_ENDIAN);
            int byteRate = b.getInt(28);
            long dataLen = b.getInt(40) & 0xffffffffL;
            return byteRate > 0 ? dataLen * 1000L / byteRate : 0;
        } catch (Throwable t) {
            return 0;
        }
    }

    private static String sha1(String s) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-1").digest(s.getBytes("UTF-8"));
            StringBuilder sb = new StringBuilder();
            for (byte x : d) sb.append(String.format("%02x", x));
            return sb.toString();
        } catch (Throwable t) {
            return Integer.toHexString(s.hashCode());
        }
    }

    /**
     * 受け取った PCM（16bit）をそのまま WAV へ書く AudioSink。
     * 位置（getCurrentPositionUs）は書いた量から計算するので、ExoPlayer は実時間を待たずに次を渡してくる。
     */
    static final class CaptureSink implements AudioSink {
        private static final long MAX_BYTES = 400L * 1024L * 1024L;
        private final File file;
        private RandomAccessFile out;
        private Listener sinkListener;
        private int channels = 0;
        private int sampleRate = 0;
        private long frames = 0;
        private long startUs = C.TIME_UNSET;
        private boolean ended = false;
        private boolean playing = false;
        private PlaybackParameters params = PlaybackParameters.DEFAULT;
        private AudioAttributes attrs = AudioAttributes.DEFAULT;
        private byte[] scratch = new byte[64 * 1024];

        CaptureSink(File file) {
            this.file = file;
        }

        long bytesWritten() { return frames * channels * 2L; }
        boolean overLimit() { return bytesWritten() > MAX_BYTES; }
        long writtenUs() { return sampleRate > 0 ? frames * 1_000_000L / sampleRate : 0; }

        void finishWav() throws IOException {
            if (out == null) throw new IOException("not configured");
            long dataLen = bytesWritten();
            ByteBuffer h = header(channels, sampleRate, dataLen);
            out.seek(0);
            out.write(h.array());
            out.getFD().sync();
            out.close();
            out = null;
        }

        void closeQuietly() {
            try { if (out != null) out.close(); } catch (Throwable ignored) {}
            out = null;
        }

        static ByteBuffer header(int ch, int rate, long dataLen) {
            ByteBuffer b = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN);
            b.put(new byte[] { 'R', 'I', 'F', 'F' }).putInt((int) Math.min(0xffffffffL, 36 + dataLen));
            b.put(new byte[] { 'W', 'A', 'V', 'E', 'f', 'm', 't', ' ' }).putInt(16);
            b.putShort((short) 1).putShort((short) ch).putInt(rate).putInt(rate * ch * 2).putShort((short) (ch * 2)).putShort((short) 16);
            b.put(new byte[] { 'd', 'a', 't', 'a' }).putInt((int) Math.min(0xffffffffL, dataLen));
            return b;
        }

        @Override public void setListener(Listener listener) { this.sinkListener = listener; }

        private static boolean isPcm16(Format f) {
            return f != null && androidx.media3.common.MimeTypes.AUDIO_RAW.equals(f.sampleMimeType) && f.pcmEncoding == C.ENCODING_PCM_16BIT;
        }

        @Override public boolean supportsFormat(Format format) { return isPcm16(format); }

        @Override public int getFormatSupport(Format format) {
            return isPcm16(format) ? SINK_FORMAT_SUPPORTED_DIRECTLY : SINK_FORMAT_UNSUPPORTED;
        }

        @Override public long getCurrentPositionUs(boolean sourceEnded) {
            if (startUs == C.TIME_UNSET) return CURRENT_POSITION_NOT_SET;
            return startUs + writtenUs();
        }

        @Override public void configure(Format inputFormat, int specifiedBufferSize, int[] outputChannels) throws ConfigurationException {
            if (!isPcm16(inputFormat)) throw new ConfigurationException("pcm16 only", inputFormat);
            if (out != null && (inputFormat.channelCount != channels || inputFormat.sampleRate != sampleRate)) {
                throw new ConfigurationException("format changed mid-stream", inputFormat);
            }
            if (out != null) return;
            channels = inputFormat.channelCount;
            sampleRate = inputFormat.sampleRate;
            try {
                out = new RandomAccessFile(file, "rw");
                out.setLength(0);
                out.write(header(channels, sampleRate, 0).array());
            } catch (IOException e) {
                throw new ConfigurationException(e, inputFormat);
            }
        }

        @Override public void configure(AudioSinkConfig config) throws ConfigurationException {
            configure(config.format, config.preferredBufferSizeOverride, null);
        }

        @Override public void play() { playing = true; }
        @Override public void handleDiscontinuity() { }

        @Override public boolean handleBuffer(ByteBuffer buffer, long presentationTimeUs, int encodedAccessUnitCount) throws WriteException {
            if (out == null) return true;
            if (startUs == C.TIME_UNSET) startUs = Math.max(0, presentationTimeUs);
            int n = buffer.remaining();
            try {
                while (buffer.hasRemaining()) {
                    int k = Math.min(scratch.length, buffer.remaining());
                    buffer.get(scratch, 0, k);
                    out.write(scratch, 0, k);
                }
            } catch (IOException e) {
                throw new WriteException(0, null, false);
            }
            frames += n / (channels * 2L);
            return true;
        }

        @Override public void playToEndOfStream() { ended = true; }
        @Override public boolean isEnded() { return ended; }
        /* 2026-12-17：Media3 1.11.1（1.8 より後）の MediaCodecAudioRenderer／DecoderAudioRenderer は、
           isReady() を「AudioSink に未再生のデータがあるか（hasPendingData）」だけで決める
           （1.8 までは「または デコーダー側の準備」も見ていた）。ここが常に false だと
           レンダラーが一度も READY にならず、プレイヤーは BUFFERING のまま進まない
           ＝「再生できる形に変換中… 0%」で止まる。書き始めてから終わりまでは「まだ流す音がある」と答える。 */
        @Override public boolean hasPendingData() { return out != null && !ended; }
        @Override public void setPlaybackParameters(PlaybackParameters playbackParameters) { params = playbackParameters; }
        @Override public PlaybackParameters getPlaybackParameters() { return params; }
        @Override public void setSkipSilenceEnabled(boolean skipSilenceEnabled) { }
        @Override public boolean getSkipSilenceEnabled() { return false; }
        @Override public void setAudioAttributes(AudioAttributes audioAttributes) { attrs = audioAttributes; }
        @Override public AudioAttributes getAudioAttributes() { return attrs; }
        @Override public void setAudioSessionId(int audioSessionId) { }
        @Override public void setAuxEffectInfo(AuxEffectInfo auxEffectInfo) { }
        @Override public long getAudioTrackBufferSizeUs() { return 0; }
        @Override public void enableTunnelingV21() { }
        @Override public void disableTunneling() { }
        @Override public void setVolume(float volume) { }
        @Override public void pause() { playing = false; }
        @Override public void flush() { ended = false; }
        @Override public void reset() { ended = false; }
    }
}
