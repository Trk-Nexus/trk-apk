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
      localStorage.setItem(PREFS_KEY, JSON.stringify(next));
      window.location.reload();
      return result("info", "debug trk1 を保存しました。再読み込みします。");
    } catch (e) {
      return result("err", "プリセットを適用できませんでした: " + (e && e.message ? e.message : String(e)));
    }
  }
  function command(line) {
    const match = /^\s*debug(?:\s+(.*?))?\s*$/i.exec(String(line));
    if (!match) return null;
    const name = (match[1] || "").trim().toLowerCase();
    if (!name) return result("info", "APK プリセット: debug trk1（音量最大・設定を上書きして再読み込み）");
    return apply(name);
  }
  window.TrkApkPresets = Object.freeze({ names: () => Object.keys(PRESETS), apply, command });
})();
