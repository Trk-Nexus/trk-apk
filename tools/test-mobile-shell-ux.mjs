// SPDX-License-Identifier: GPL-3.0-or-later
// Fast regression checks for mobile-shell issues that need an Android/WebView follow-up.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
execFileSync(process.execPath, [path.join(root, "tools/prepare-mobile-web.mjs")], { cwd: root, stdio: "inherit" });
const [main, shell, css] = await Promise.all([
  readFile(path.join(root, "mobile-web/js/main.js"), "utf8"),
  readFile(path.join(root, "mobile-web/js/mobile-shell.js"), "utf8"),
  readFile(path.join(root, "mobile-web/css/mobile-shell.css"), "utf8"),
]);

assert.match(main, /headTools\.register\(\{\s*id:\s*["']openSettingsBtn["'][^}]*icon:\s*["']⚙["']/s,
  "Settings head-tool must render its visible gear icon, not only an accessible label");
assert.match(shell, /if \(open && dialog\) \{ if \(nav\.parentNode !== dialog\) dialog\.append\(nav\); \}/,
  "Mobile navigation should be moved into the visible media dialog");
assert.match(shell, /nav\.hidden = core\.phase !== "title" \|\| \(!open && \(!select \|\| select\.hidden\)\)/,
  "Selecting screen hidden state must not hide navigation while media player is open");
assert.match(shell, /!\(node\.classList\.contains\("mediaOverlay"\) && isMediaOpen\(\)\)/,
  "The media player's own overlay must not count as a blocking modal for its navigation");
assert.match(css, /\.trk-mobile #stage\[data-phase="title"\] \.card\s*\{\s*box-sizing:\s*border-box;/,
  "Mobile cards must include padding in their viewport width");
assert.match(css, /\.trk-mobile #settingsScreen \.card\.wide\s*\{[^}]*width:\s*min\(100%,\s*760px\)[^}]*box-sizing:\s*border-box/s,
  "Settings card should be capped to a readable mobile width");

console.log("Mobile shell UX regression checks passed (settings icon/width, media-player navigation).");
