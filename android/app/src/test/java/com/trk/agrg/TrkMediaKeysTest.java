// SPDX-License-Identifier: GPL-3.0-or-later
package com.trk.agrg;

/** JVM-only test: Android key codes/actions have stable public integer values. */
public final class TrkMediaKeysTest {
    private static void check(int expected, int actual, String message) {
        if (expected != actual) throw new AssertionError(message + ": " + actual);
    }
    public static void main(String[] args) {
        for (int key : new int[]{79, 85}) { // HEADSETHOOK / MEDIA_PLAY_PAUSE
            check(TrkMediaKeys.TOGGLE, TrkMediaKeys.classify(key, 0, 0), "first key down");
            check(TrkMediaKeys.CONSUME, TrkMediaKeys.classify(key, 0, 1), "repeat down");
            check(TrkMediaKeys.CONSUME, TrkMediaKeys.classify(key, 1, 0), "key up");
        }
        for (int key : new int[]{126, 127, 87, 88, 86, 25}) {
            check(TrkMediaKeys.PASS, TrkMediaKeys.classify(key, 0, 0), "other key delegated");
        }
        System.out.println("TrkMediaKeys tests passed");
    }
}
