// SPDX-License-Identifier: GPL-3.0-or-later
/*
 * apk/js/apk-skin.js — スキンを「アプリ全体」に広げる（2026-11-28・M3.8）
 *
 * これまでのスキン（apk/skins/*.css）はブラウズ画面だけでした。ここでは同じ 1 つの選択を
 * 上流 trk の画面全体（曲一覧・プレイヤー・設定・ゲーム以外のパネル）へ広げます。
 *
 * 仕組み：上流の CSS 変数（:root の --ui-*）を body[data-trk-skin] で上書きするだけ。
 * 上流のファイルは 1 行も変えない（staged copy の index.html に CSS を 1 枚足す）。
 *   --ui-bg / --ui-panel / --ui-soft / --ui-text / --ui-muted / --ui-border /
 *   --ui-button / --ui-button-hover / --ui-field / --ui-accent / --ui-on-accent / --ui-gold ほか
 *
 * 既定は「APK のスキンを使わない（上流の見た目）」。
 * ブラウズ画面だけで切り替えたい人と、アプリ全体を変えたい人を分けるため、
 * 保存キーも別にしてあります（trk_apk_skin_all / trk_apk_browse_skin）。
 */
(() => {
  "use strict";

  const K_ALL = "trk_apk_skin_all";          /* "off" なら上流の見た目（既定） */
  const K_BROWSE = "trk_apk_browse_skin";    /* ブラウズ画面が使うスキン id（apk-browse.js と共有） */

  /* アプリ全体に当てる変数。ブラウズ用の変数（--trk-browse-*）とは別に持つ。 */
  const THEMES = {
    night: {
      "--ui-bg": "#070a10", "--ui-panel": "rgba(16,20,30,.97)", "--ui-soft": "rgba(255,255,255,.05)",
      "--ui-text": "#f1f4f9", "--ui-muted": "#a3adbd", "--ui-border": "rgba(255,255,255,.15)",
      "--ui-button": "#181d29", "--ui-button-hover": "#232a3a", "--ui-field": "#0e1119",
      "--ui-accent": "#ffd166", "--ui-on-accent": "#19130b", "--ui-accent-ink": "#ffd166",
      "--ui-gold": "#ffd166", "--ui-glow": "rgba(255,209,102,.14)"
    },
    paper: {
      "--ui-bg": "#f6f1e6", "--ui-panel": "rgba(255,252,246,.98)", "--ui-soft": "rgba(0,0,0,.04)",
      "--ui-text": "#241f19", "--ui-muted": "#6f6455", "--ui-border": "rgba(0,0,0,.14)",
      "--ui-button": "#ece2d0", "--ui-button-hover": "#e0d3bd", "--ui-field": "#fffdf8",
      "--ui-accent": "#b4762a", "--ui-on-accent": "#fffaf1", "--ui-accent-ink": "#8a5715",
      "--ui-gold": "#b4762a", "--ui-glow": "rgba(180,118,42,.16)"
    },
    midnight: {
      "--ui-bg": "#05070f", "--ui-panel": "rgba(14,22,44,.97)", "--ui-soft": "rgba(124,196,255,.08)",
      "--ui-text": "#e8f0ff", "--ui-muted": "#8fa3c8", "--ui-border": "rgba(124,196,255,.18)",
      "--ui-button": "#15203a", "--ui-button-hover": "#1e2c4d", "--ui-field": "#0a1224",
      "--ui-accent": "#7cc4ff", "--ui-on-accent": "#04121f", "--ui-accent-ink": "#a8d8ff",
      "--ui-gold": "#7cc4ff", "--ui-glow": "rgba(124,196,255,.2)"
    },
    forest: {
      "--ui-bg": "#07110c", "--ui-panel": "rgba(14,32,24,.97)", "--ui-soft": "rgba(104,224,161,.07)",
      "--ui-text": "#e9f7ee", "--ui-muted": "#8bb29c", "--ui-border": "rgba(104,224,161,.17)",
      "--ui-button": "#12261c", "--ui-button-hover": "#1a3327", "--ui-field": "#0a1710",
      "--ui-accent": "#68e0a1", "--ui-on-accent": "#06180f", "--ui-accent-ink": "#9befc2",
      "--ui-gold": "#68e0a1", "--ui-glow": "rgba(104,224,161,.18)"
    },
    sakura: {
      "--ui-bg": "#150b10", "--ui-panel": "rgba(38,22,30,.97)", "--ui-soft": "rgba(255,158,194,.08)",
      "--ui-text": "#ffeaf1", "--ui-muted": "#c89aa9", "--ui-border": "rgba(255,158,194,.2)",
      "--ui-button": "#2a1721", "--ui-button-hover": "#3a1f2c", "--ui-field": "#1b0f15",
      "--ui-accent": "#ff9ec2", "--ui-on-accent": "#2a0b17", "--ui-accent-ink": "#ffc2d8",
      "--ui-gold": "#ffb3cf", "--ui-glow": "rgba(255,158,194,.2)"
    },
    neon: {
      "--ui-bg": "#07030f", "--ui-panel": "rgba(20,8,38,.97)", "--ui-soft": "rgba(77,255,224,.08)",
      "--ui-text": "#f3e9ff", "--ui-muted": "#b39ad6", "--ui-border": "rgba(210,140,255,.24)",
      "--ui-button": "#1c0f33", "--ui-button-hover": "#281347", "--ui-field": "#0d0619",
      "--ui-accent": "#4dffe0", "--ui-on-accent": "#06131a", "--ui-accent-ink": "#9ffff1",
      "--ui-gold": "#d28cff", "--ui-glow": "rgba(77,255,224,.22)"
    },
    hacker: {
      "--ui-bg": "#050805", "--ui-panel": "rgba(10,16,10,.98)", "--ui-soft": "rgba(157,255,74,.05)",
      "--ui-text": "#c8ffc8", "--ui-muted": "#5fa45f", "--ui-border": "rgba(157,255,74,.22)",
      "--ui-button": "#0e150e", "--ui-button-hover": "#162116", "--ui-field": "#070c07",
      "--ui-accent": "#9dff4a", "--ui-on-accent": "#06130a", "--ui-accent-ink": "#c0ff8a",
      "--ui-gold": "#9dff4a", "--ui-glow": "rgba(157,255,74,.2)"
    }
  };

  const readLS = k => { try { return localStorage.getItem(k); } catch (_) { return null; } };
  const writeLS = (k, v) => { try { localStorage.setItem(k, String(v)); } catch (_) { /* noop */ } };

  const browse = () => { try { return window.TrkBrowse || null; } catch (_) { return null; } };

  /* 「全体のスキン」= 明示的に選んだもの（"off" なら使わない） */
  function current() {
    const v = readLS(K_ALL);
    if (!v || v === "off" || !THEMES[v]) return "off";
    return v;
  }

  function toast(text) {
    if (!text) return;
    try {
      if (window.Trk && window.Trk.play && typeof window.Trk.play.showToast === "function") { window.Trk.play.showToast(text); return; }
    } catch (_) { /* noop */ }
    try { console.info("[trk-apk]", text); } catch (_) { /* noop */ }
  }

  /** 全体のスキンを決める。"off" で上流の見た目へ戻す。 */
  function applyAll(id, opts) {
    const want = id && id !== "off" && THEMES[id] ? id : "off";
    writeLS(K_ALL, want);
    const root = document.documentElement;
    if (root && root.style && typeof root.style.setProperty === "function" && root.dataset) {
      if (want === "off") {
        delete root.dataset.trkSkin;
        for (const k of Object.keys(THEMES.night)) root.style.removeProperty(k);
      } else {
        root.dataset.trkSkin = want;
        for (const [k, v] of Object.entries(THEMES[want])) root.style.setProperty(k, v);
        /* 書体も一緒に（端末スキンは等幅） */
        if (want === "hacker") root.style.setProperty("--font", "ui-monospace,SFMono-Regular,Menlo,monospace");
        else root.style.removeProperty("--font");
      }
    }
    /* ブラウズ画面だけ別のスキンにしている場合、全体のスキンに合わせるかは利用者の選択に任せる。
       「全体」を選んだときは、ブラウズも同じものに揃える（ちぐはぐを防ぐ）。 */
    if (want !== "off" && opts && opts.syncBrowse !== false) {
      try { if (browse()) browse().applySkin(want); } catch (_) { /* noop */ }
    }
    syncPickers();
    if (opts && opts.announce) toast(want === "off" ? "🎨 スキンを元に戻しました（上流の見た目）" : `🎨 アプリ全体を「${want}」にしました`);
    return want;
  }

  /* ブラウズ画面のスキンを全体に広げる／やめる、のトグル */
  function useBrowseSkinEverywhere() {
    const b = browse();
    if (!b) return "off";
    const id = (b.skin && b.skin()) || "night";
    return applyAll(id, { announce: true });
  }

  function syncPickers() {
    const cur = current();
    try {
      const seg = document.getElementById("trkSkinAllPicker");
      if (seg && typeof seg.querySelectorAll === "function") {
        for (const btn of seg.querySelectorAll("button[data-skin-all]")) {
          const on = btn.dataset.skinAll === cur;
          btn.classList.toggle("selected", on);
          btn.setAttribute("aria-pressed", String(on));
        }
      }
      const note = document.getElementById("trkSkinAllNote");
      if (note) {
        note.textContent = cur === "off"
          ? "いまは上流 trk の見た目のまま（ブラウズ画面だけスキンが効いています）"
          : `アプリ全体に「${cur}」を当てています`;
      }
    } catch (_) { /* noop */ }
  }

  /* ---------------- 設定への差し込み ---------------- */
  function injectSettings() {
    try {
      if (!document || typeof document.getElementById !== "function") return;
      if (document.getElementById("trkSkinAllBox")) return;
      const anchor = document.getElementById("trkApkUxBox") ||
        document.getElementById("trkUnplayableBox") || document.getElementById("trkDecoderBox");
      if (!anchor || typeof anchor.insertAdjacentElement !== "function") return;

      const wrap = document.createElement("div");
      wrap.id = "trkSkinAllBox";
      const h = document.createElement("h3");
      h.textContent = "見た目（APK）";
      const note = document.createElement("div");
      note.className = "hint";
      note.id = "trkSkinAllNote";

      const row = document.createElement("div");
      row.className = "trkApkRow";
      const label = document.createElement("span");
      label.className = "trkApkRowLabel";
      label.textContent = "アプリ全体のスキン";
      const seg = document.createElement("div");
      seg.className = "seg";
      seg.id = "trkSkinAllPicker";
      seg.setAttribute("role", "group");
      seg.setAttribute("aria-label", "アプリ全体のスキン");

      const names = { night: "夜", paper: "紙", midnight: "深藍", forest: "森", sakura: "桜", neon: "ネオン", hacker: "端末" };
      const mk = (id, text) => {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = text;
        b.dataset.skinAll = id;
        b.addEventListener("click", () => applyAll(id, { announce: true }));
        seg.append(b);
      };
      mk("off", "元の見た目");
      for (const id of Object.keys(THEMES)) mk(id, names[id] || id);

      row.append(label, seg);

      const row2 = document.createElement("div");
      row2.className = "trkApkRow";
      const spread = document.createElement("button");
      spread.type = "button";
      spread.textContent = "🎨 ブラウズ画面のスキンを全体にも使う";
      spread.addEventListener("click", () => { useBrowseSkinEverywhere(); });
      row2.append(spread);

      wrap.append(h, row, row2, note);
      anchor.insertAdjacentElement("afterend", wrap);
      syncPickers();
    } catch (_) { /* noop */ }
  }

  /* ブラウズ画面でスキンを変えたとき、全体にも当てているなら追従する */
  function hookBrowse() {
    const b = browse();
    if (!b || typeof b.onSkinChange !== "function") return false;
    b.onSkinChange(id => {
      /* 全体のスキンを使っていない（off）なら、ブラウズだけの変更として扱う */
      if (current() === "off") return;
      applyAll(id, { syncBrowse: false });
    });
    return true;
  }

  function start() {
    injectSettings();
    /* TrkBrowse は後から読まれることがあるので、数回だけ様子を見る */
    let tries = 0;
    const timer = setInterval(() => {
      tries++;
      injectSettings();
      if (hookBrowse() || tries > 20) clearInterval(timer);
    }, 500);
    syncPickers();
  }

  if (typeof document !== "undefined" && document) {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
    else start();
  }

  window.TrkSkin = Object.freeze({
    version: 1,
    themes: () => Object.keys(THEMES),
    current,
    apply: applyAll,
    useBrowseSkinEverywhere,
    /* テスト・診断用：上流の変数が実際に入っているか */
    applied: () => {
      try {
        const root = document.documentElement;
        return { skin: (root.dataset && root.dataset.trkSkin) || "off", bg: root.style.getPropertyValue("--ui-bg") || "" };
      } catch (_) { return { skin: "off", bg: "" }; }
    }
  });
})();
