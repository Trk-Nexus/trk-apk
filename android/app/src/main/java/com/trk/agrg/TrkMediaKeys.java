// SPDX-License-Identifier: GPL-3.0-or-later
package com.trk.agrg;

/** Pure media-key classification: Android KeyEvent values, kept here for JVM tests. */
final class TrkMediaKeys {
    static final int PASS = 0, CONSUME = 1, TOGGLE = 2, PLAY = 3, PAUSE = 4,
        NEXT = 5, PREVIOUS = 6, FAST_FORWARD = 7, REWIND = 8;
    private static final int HEADSETHOOK = 79, MEDIA_PLAY_PAUSE = 85, MEDIA_NEXT = 87,
        MEDIA_PREVIOUS = 88, MEDIA_REWIND = 89, MEDIA_FAST_FORWARD = 90,
        MEDIA_PLAY = 126, MEDIA_PAUSE = 127, ACTION_DOWN = 0;

    static int classify(int keyCode, int action, int repeatCount) {
        int command;
        switch (keyCode) {
            case HEADSETHOOK:
            case MEDIA_PLAY_PAUSE: command = TOGGLE; break;
            case MEDIA_PLAY: command = PLAY; break;
            case MEDIA_PAUSE: command = PAUSE; break;
            case MEDIA_NEXT: command = NEXT; break;
            case MEDIA_PREVIOUS: command = PREVIOUS; break;
            case MEDIA_FAST_FORWARD: command = FAST_FORWARD; break;
            case MEDIA_REWIND: command = REWIND; break;
            default: return PASS;
        }
        // Dispatch once on the initial key-down. Consume key-up and key-repeat so
        // Android cannot also interpret a long press as a second transport action.
        return action == ACTION_DOWN && repeatCount == 0 ? command : CONSUME;
    }
    private TrkMediaKeys() { }
}
