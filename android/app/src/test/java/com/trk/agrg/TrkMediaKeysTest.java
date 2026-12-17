// SPDX-License-Identifier: GPL-3.0-or-later
package com.trk.agrg;

/** JVM-only test: Android key codes/actions have stable public integer values. */
public final class TrkMediaKeysTest {
    private static void check(int expected, int actual, String message) {
        if (expected != actual) throw new AssertionError(message + ": " + actual);
    }
    public static void main(String[] args) {
        int[][] commands = {
            {79, TrkMediaKeys.TOGGLE}, {85, TrkMediaKeys.TOGGLE},
            {126, TrkMediaKeys.PLAY}, {127, TrkMediaKeys.PAUSE},
            {87, TrkMediaKeys.NEXT}, {88, TrkMediaKeys.PREVIOUS},
            {90, TrkMediaKeys.FAST_FORWARD}, {89, TrkMediaKeys.REWIND}
        };
        for (int[] item : commands) {
            int key = item[0], command = item[1];
            check(command, TrkMediaKeys.classify(key, 0, 0), "first key down " + key);
            check(TrkMediaKeys.CONSUME, TrkMediaKeys.classify(key, 0, 1), "repeat down " + key);
            check(TrkMediaKeys.CONSUME, TrkMediaKeys.classify(key, 1, 0), "key up " + key);
        }
        for (int key : new int[]{86, 25, 24, 4}) {
            check(TrkMediaKeys.PASS, TrkMediaKeys.classify(key, 0, 0), "other key delegated");
        }
        System.out.println("TrkMediaKeys tests passed");
    }
}
