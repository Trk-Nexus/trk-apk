// SPDX-License-Identifier: GPL-3.0-or-later
/* APK-only named test presets. Seed remains solely a chart seed. */
(() => {
  "use strict";
  const PREFS_KEY = "shadow_taiko_preferences_v2";
  // Matches AMP_STACKS.trk in the pinned upstream fx-dock.js.
  const TRK_AMP = [
    { type: "gate", threshold: -58, floor: -34, attack: 2, release: 120 },
    { type: "exciter", freq: 3200, amount: .28, mix: .4 },
    { type: "comp", threshold: -20, ratio: 2.5, attack: .015, release: .3, knee: 14, makeup: 3 },
    { type: "gain", db: -1 }
  ];
  const PRESETS = Object.freeze({
    trk1: Object.freeze({
      fxOn: true, fxPreset: "checkbuds", fxRackOn: true, fxRack: TRK_AMP,
      videoStyle: "quality_cinema", mediaStartFromZero: true,
      setLevel: "wizard", displayMode: "full", skin: "wizard-seven-military-classics",
      libSkin: "geta", musicVolume: 1, musicVolumeRestore: 1,
      specStyle: "city", specTheme: "mono", specOn: false
    })
  });
  const result = (kind, text) => ({ out: [{ kind, text }], action: false });
  function validate(p) {
    const core = window.Trk && window.Trk.core;
    if (!core || !core.settings || core.phase !== "title") throw new Error("選曲画面で実行してください。");
    if (typeof window.TrkSafeMode === "function" && window.TrkSafeMode()) throw new Error("セーフモードでは実行できません。");
    if (!window.TrkFX || !window.TrkFX.list().some(x => x.id === p.fxPreset) ||
        !window.TrkTV || !window.TrkTV.list().some(x => x.id === p.videoStyle) ||
        !window.Trk.data || !window.Trk.data.SKINS[p.skin] ||
        !window.TrkLibSkins || !window.TrkLibSkins.skins().includes(p.libSkin) ||
        !window.TrkSpec || !window.TrkSpec.styles().includes(p.specStyle) || !window.TrkSpec.themes().includes(p.specTheme)) {
      throw new Error("この版に必要な設定が見つかりません。適用していません。");
    }
    for (const key of Object.keys(p)) if (!Object.prototype.hasOwnProperty.call(core.settings, key)) throw new Error("設定項目が見つかりません: " + key);
    return core;
  }
  function apply(id) {
    const name = String(id || "").toLowerCase();
    const p = Object.prototype.hasOwnProperty.call(PRESETS, name) ? PRESETS[name] : null;
    if (!p) return result("err", "プリセットが見つかりません。debug と入力すると一覧を表示します。");
    try {
      const core = validate(p);
      if (!window.confirm("debug trk1 を適用しますか？\n音量をアプリ内最大にし、音のエフェクトとアンプも有効にします。イヤホン・端末の音量にご注意ください。\n指定した設定とアンプの段を上書きし、再読み込みするため再生は停止します。")) return result("info", "キャンセルしました。設定は変更していません。");
      const raw = localStorage.getItem(PREFS_KEY);
      const saved = raw ? JSON.parse(raw) : {};
      if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error("保存済み設定を読み取れません。");
      // One atomic localStorage write; retain unrelated and unknown settings.
      const next = Object.assign({}, saved, core.settings, p, { fxRack: TRK_AMP.map(x => ({ ...x })) });
      /* メモリ上の設定も同じ値にそろえる。起動直後は上流の initLibrary（pruneFolderRefsOnce・
         trkOstLegacyCleanOnce など）が非同期に saveUserPrefs を呼び、保存値と「メモリ上の古い設定」を
         混ぜて書き戻すため、ここで書いた値が再読み込みの前に消えることがあった（2026-12-17、CI の preset smoke で判明）。 */
      Object.assign(core.settings, p, { fxRack: TRK_AMP.map(x => ({ ...x })) });
      localStorage.setItem(PREFS_KEY, JSON.stringify(next));
      window.location.reload();
      return result("info", "debug trk1 を保存しました。再読み込みします。");
    } catch (e) {
      return result("err", "プリセットを適用できませんでした: " + (e && e.message ? e.message : String(e)));
    }
  }
  function command(line) {
    const debugMatch = /^\s*debug(?:\s+(.*?))?\s*$/i.exec(String(line));
    if (debugMatch) {
      const name = (debugMatch[1] || "").trim().toLowerCase();
      if (!name) return result("info", "APK プリセット: debug trk1（音量最大・設定を上書きして再読み込み）");
      return apply(name);
    }

    const bugcheckMatch = /^\s*bugcheck(?:\s+(.*?))?\s*$/i.exec(String(line));
    if (bugcheckMatch) {
      const subcmd = (bugcheckMatch[1] || "").trim().toLowerCase();
      return bugcheck(subcmd);
    }

    return null;
  }

  function bugcheck(subcmd) {
    const lines = [];
    const core = window.Trk && window.Trk.core;

    if (!subcmd || subcmd === "all" || subcmd === "status") {
      lines.push("=== APK Bug Check ===");
      lines.push("");

      // Current song info
      if (core && core.currentSong) {
        lines.push("Current song: " + (core.currentSong.title || core.currentSong.base || "(no title)"));
        lines.push("  file: " + (core.currentSong.file && core.currentSong.file.name || "(unknown)"));
      } else {
        lines.push("Current song: (none)");
      }
      lines.push("");

      // Player mode
      lines.push("Player mode: " + (window._trkMediaPlayerMode ? "YES" : "NO"));
      lines.push("Phase: " + (core && core.phase || "(unknown)"));
      lines.push("");

      // Video element state
      const video = core && core.video;
      if (video) {
        lines.push("Video element:");
        lines.push("  src: " + (video.src || "(none)"));
        lines.push("  paused: " + video.paused);
        lines.push("  ended: " + video.ended);
        lines.push("  readyState: " + video.readyState);
        lines.push("  currentTime: " + video.currentTime.toFixed(2));
        lines.push("  duration: " + (isFinite(video.duration) ? video.duration.toFixed(2) : "(unknown)"));
        if (video.error) {
          lines.push("  ERROR: code=" + video.error.code + " message=" + video.error.message);
        }
      }
      lines.push("");

      // Transcode state
      if (window.__trkMediaShim) {
        const shim = window.__trkMediaShim;
        lines.push("Media shim:");
        lines.push("  playbackState: " + shim.playbackState);
        lines.push("  positionState: " + JSON.stringify(shim.positionState));
      }
      lines.push("");

      // Native player
      if (window.TrkNative && window.TrkNative.getPlayerStatus) {
        try {
          const status = window.TrkNative.getPlayerStatus();
          lines.push("Native player:");
          lines.push("  state: " + status.state);
          lines.push("  position: " + (status.position / 1000).toFixed(2) + "s");
          lines.push("  duration: " + (status.duration / 1000).toFixed(2) + "s");
          if (status.error) {
            lines.push("  ERROR: " + status.error);
          }
        } catch (e) {
          lines.push("Native player: (error getting status: " + e.message + ")");
        }
      }
      lines.push("");

      // APK preferences
      if (window.TrkApkUiPrefs) {
        lines.push("APK preferences:");
        lines.push("  holdSeek: " + window.TrkApkUiPrefs.holdSeek);
        lines.push("  holdSeekOutside: " + window.TrkApkUiPrefs.holdSeekOutside);
        lines.push("  effectsNow: " + window.TrkApkUiPrefs.effectsNow);
        lines.push("  compactEffects: " + window.TrkApkUiPrefs.compactEffects);
        lines.push("  noAutoGameFromHw: " + window.TrkApkUiPrefs.noAutoGameFromHw);
      }
      lines.push("");

      // Background playback
      if (window.TrkApkBackground) {
        const bg = window.TrkApkBackground;
        lines.push("Background playback:");
        lines.push("  enabled: " + bg.enabled);
        lines.push("  screenOff: " + bg.screenOff);
        lines.push("  outside: " + bg.outside);
      }
      lines.push("");

      lines.push("Commands:");
      lines.push("  bugcheck uri       - Show current song URI details");
      lines.push("  bugcheck transcode - Show transcode status");
      lines.push("  bugcheck cache     - Show transcode cache info");
      lines.push("  bugcheck permissions - Check URI permissions");
      lines.push("  bugcheck logs      - Show recent debug logs");
      lines.push("  bugcheck playback  - Playback health (drift / jumps / unasked pauses)");
      lines.push("  bugcheck buttons   - Headset buttons (keys received, mapped actions)");
      lines.push("");

      return result("info", lines.join("\n"));
    }

    if (subcmd === "playback") {
      /* 2026-12-17：再生の健康記録（音が速い・飛ぶ、の切り分け） */
      const h = window.TrkPlaybackHealth;
      if (!h) return result("err", "再生の記録がありません（ブリッジが読み込まれていません）。");
      const counts = h.counts(), rows = h.log();
      lines.push("=== Playback health ===");
      lines.push("audio latency: " + h.latency());
      lines.push("counts: " + (Object.keys(counts).length ? Object.keys(counts).map(k => k + "=" + counts[k]).join(" ") : "(none)"));
      lines.push("");
      for (const r of rows.slice(-40)) {
        const d = new Date(r.at);
        const hh = String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0") + ":" + String(d.getSeconds()).padStart(2, "0");
        lines.push(hh + " " + r.kind + (r.detail ? " " + r.detail : "") + " | t=" + r.t + " rate=" + r.rate + (r.hidden ? " hidden" : "") + (r.screenOn === false ? " screen-off" : "") + (r.ac ? " ac=" + r.ac : ""));
      }
      lines.push("");
      lines.push("drift＝速さのずれ、jump＝飛び、pause(unasked)＝頼んでいない停止。bugcheck playback clear で消去。");
      return result("info", lines.join("\n"));
    }
    if (subcmd === "buttons") {
      /* 2026-12-17：イヤホンの物理ボタン（どのキーが届き、何をしたか） */
      const b = window.TrkApkButtons;
      if (!b) return result("err", "ボタンの割り当てが読み込まれていません。");
      const m = b.map();
      lines.push("=== Headset buttons ===");
      lines.push("profile: " + b.profile);
      lines.push("map: " + b.keys.map(k => k + "→" + m[k]).join("  "));
      lines.push("");
      const rows = b.log();
      if (!rows.length) lines.push("(まだキーは届いていません。イヤホンのボタンを押してからもう一度)");
      for (const r of rows.slice(-20)) {
        const d = new Date(r.at);
        const hh = String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0") + ":" + String(d.getSeconds()).padStart(2, "0");
        lines.push(hh + " " + r.key + " (code " + r.code + ") → " + r.action);
      }
      lines.push("");
      lines.push("キーが届かない＝別のアプリが音楽の操作を持っている／Bluetooth の接続の問題。届いて別の動き＝割り当てを見直す。");
      return result("info", lines.join("\n"));
    }
    if (subcmd === "playback clear") {
      if (window.TrkPlaybackHealth) window.TrkPlaybackHealth.clear();
      return result("info", "再生の記録を消しました。");
    }
    if (subcmd === "uri") {
      if (!core || !core.currentSong) {
        return result("err", "曲が選択されていません。");
      }
      const video = core.video;
      lines.push("=== URI Details ===");
      lines.push("");
      lines.push("Song file: " + (core.currentSong.file && core.currentSong.file.name || "(unknown)"));
      lines.push("");
      if (video) {
        lines.push("Video src:");
        lines.push("  " + video.src);
        lines.push("");

        // Parse the src
        if (video.src && video.src.includes("/trk-file")) {
          try {
            const url = new URL(video.src);
            const u = url.searchParams.get("u");
            const m = url.searchParams.get("m");
            lines.push("Parsed:");
            lines.push("  content URI: " + (u || "(none)"));
            lines.push("  MIME type: " + (m || "(none)"));
            lines.push("");

            // Try to get native URI
            if (window.TrkNative && window.TrkNative.srcToNativeUri) {
              const nativeUri = window.TrkNative.srcToNativeUri(video.src);
              lines.push("Native URI: " + (nativeUri || "(conversion failed)"));
            }
          } catch (e) {
            lines.push("Parse error: " + e.message);
          }
        }
      }
      return result("info", lines.join("\n"));
    }

    if (subcmd === "transcode") {
      lines.push("=== Transcode Status ===");
      lines.push("");

      // Check if TrkPlayer plugin is available
      if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.TrkPlayer) {
        lines.push("TrkPlayer plugin: AVAILABLE");
      } else {
        lines.push("TrkPlayer plugin: NOT FOUND");
      }
      lines.push("");

      // Try to get transcode status
      if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.TrkPlayer) {
        try {
          const plugin = window.Capacitor.Plugins.TrkPlayer;
          if (plugin.getTranscodeStatus) {
            plugin.getTranscodeStatus().then(status => {
              lines.push("Transcode status:");
              lines.push("  " + JSON.stringify(status, null, 2));
            }).catch(e => {
              lines.push("Error getting status: " + e.message);
            });
          } else {
            lines.push("getTranscodeStatus: NOT AVAILABLE");
          }
        } catch (e) {
          lines.push("Error: " + e.message);
        }
      }
      lines.push("");
      lines.push("Check logcat for real-time transcode logs:");
      lines.push("  adb logcat | grep -E 'TrkPcm:|trk-media'");
      return result("info", lines.join("\n"));
    }

    if (subcmd === "cache") {
      lines.push("=== Transcode Cache ===");
      lines.push("");
      lines.push("Cache location: /data/data/com.trk.agrg/cache/trk-pcm/");
      lines.push("");

      if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.TrkPlayer) {
        try {
          const plugin = window.Capacitor.Plugins.TrkPlayer;
          if (plugin.getCacheStats) {
            plugin.getCacheStats().then(stats => {
              lines.push("Cache stats:");
              lines.push("  files: " + (stats.fileCount || 0));
              lines.push("  size: " + ((stats.totalSize || 0) / 1024 / 1024).toFixed(2) + " MB");
              lines.push("  max size: " + ((stats.maxSize || 0) / 1024 / 1024).toFixed(2) + " MB");
            }).catch(e => {
              lines.push("Error: " + e.message);
            });
          } else {
            lines.push("getCacheStats: NOT AVAILABLE");
          }
        } catch (e) {
          lines.push("Error: " + e.message);
        }
      }
      lines.push("");
      lines.push("To clear cache:");
      lines.push("  Settings → Options → 再生形式 → 変換キャッシュを消去");
      return result("info", lines.join("\n"));
    }

    if (subcmd === "permissions") {
      lines.push("=== URI Permissions ===");
      lines.push("");

      if (!core || !core.currentSong) {
        return result("err", "曲が選択されていません。");
      }

      const video = core.video;
      if (video && video.src && video.src.includes("/trk-file")) {
        try {
          const url = new URL(video.src);
          const u = url.searchParams.get("u");
          if (u && u.startsWith("content://")) {
            lines.push("Content URI: " + u);
            lines.push("");
            lines.push("Permission check:");
            lines.push("  URI scheme: " + u.split(":")[0]);
            lines.push("  Authority: " + u.split("/")[2]);
            lines.push("");
            lines.push("Note: If transcoding fails at 0%, this URI may lack");
            lines.push("persistable permissions. Try re-sharing the folder.");
          } else {
            lines.push("Not a content:// URI");
          }
        } catch (e) {
          lines.push("Error parsing URI: " + e.message);
        }
      } else {
        lines.push("No content URI found");
      }

      return result("info", lines.join("\n"));
    }

    if (subcmd === "logs") {
      lines.push("=== Recent Debug Logs ===");
      lines.push("");
      lines.push("JavaScript logs are shown in the console.");
      lines.push("For native logs, use:");
      lines.push("  adb logcat | grep -E 'TrkPcm:|TrkMedia:|Capacitor'");
      lines.push("");
      lines.push("Recent JS errors:");
      if (window.__trkRecentErrors && window.__trkRecentErrors.length > 0) {
        for (const err of window.__trkRecentErrors) {
          lines.push("  " + err);
        }
      } else {
        lines.push("  (no recent errors)");
      }
      return result("info", lines.join("\n"));
    }

    return result("err", "Unknown bugcheck command: " + subcmd);
  }

  window.TrkApkPresets = Object.freeze({ names: () => Object.keys(PRESETS), apply, command });
})();
