// SPDX-License-Identifier: GPL-3.0-or-later
package com.trk.agrg;

/** Pure media-key classification: Android KeyEvent values, kept here for JVM tests. */
final class TrkMediaKeys {
    static final int PASS = 0, CONSUME = 1, TOGGLE = 2;
    private static final int HEADSETHOOK = 79, MEDIA_PLAY_PAUSE = 85, ACTION_DOWN = 0;

    static int classify(int keyCode, int action, int repeatCount) {
        if (keyCode != HEADSETHOOK && keyCode != MEDIA_PLAY_PAUSE) return PASS;
        return action == ACTION_DOWN && repeatCount == 0 ? TOGGLE : CONSUME;
    }
    private TrkMediaKeys() { }
}
