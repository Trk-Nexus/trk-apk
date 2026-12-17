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
        String[][] names = {
            {"79", "playpause"}, {"85", "playpause"}, {"126", "play"}, {"127", "pause"},
            {"87", "next"}, {"88", "previous"}, {"90", "ff"}, {"89", "rew"}
        };
        for (String[] item : names) {
            String got = TrkMediaKeys.keyName(TrkMediaKeys.classify(Integer.parseInt(item[0]), 0, 0));
            if (!item[1].equals(got)) throw new AssertionError("key name " + item[0] + ": " + got);
        }
        if (TrkMediaKeys.keyName(TrkMediaKeys.CONSUME) != null || TrkMediaKeys.keyName(TrkMediaKeys.PASS) != null)
            throw new AssertionError("consume/pass have no key name");
        System.out.println("TrkMediaKeys tests passed");
    }
}
