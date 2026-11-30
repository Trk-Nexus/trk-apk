// SPDX-License-Identifier: GPL-3.0-or-later
package com.trk.agrg;

/** JVM-only regression test; run with javac/java, no Android SDK or JUnit needed. */
public final class TrkFocusResumeTest {
    private static void check(boolean value, String message) {
        if (!value) throw new AssertionError(message);
    }
    public static void main(String[] args) {
        TrkFocusResume f = new TrkFocusResume();
        f.interrupted();
        f.onState("playing", "paused");
        check(f.onGain("paused"), "gain after pause resumes");
        check(!f.onGain("paused"), "resume only once");
        f.interrupted();
        check(!f.onGain("playing"), "gain before async pause does not schedule a surprise resume");
        f.onState("playing", "paused");
        check(!f.onGain("paused"), "late pause must not resume");
        f.interrupted();
        f.onState("playing", "paused");
        f.onState("paused", "playing");
        f.onState("playing", "paused");
        check(!f.onGain("paused"), "manual play then pause cancels auto resume");
        f.interrupted();
        f.onState("playing", "none");
        check(!f.onGain("none"), "closed playback does not resume");
        f.interrupted();
        f.cancel();
        check(!f.onGain("paused"), "permanent loss or user pause cancels");
        System.out.println("TrkFocusResume tests passed");
    }
}
