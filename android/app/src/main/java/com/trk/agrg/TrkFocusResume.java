// SPDX-License-Identifier: GPL-3.0-or-later
package com.trk.agrg;

/** Conservative focus-resume policy; never infer user intent from position updates. */
final class TrkFocusResume {
    private boolean pending;

    synchronized void interrupted() { pending = true; }
    synchronized void cancel() { pending = false; }

    synchronized void onState(String previous, String next) {
        if ("none".equals(next) || ("playing".equals(next) && !"playing".equals(previous))) cancel();
    }

    synchronized boolean onGain(String playback) {
        boolean resume = pending && "paused".equals(playback);
        cancel();
        return resume;
    }
}
