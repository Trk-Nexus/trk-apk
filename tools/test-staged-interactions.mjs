// Run after npm run prepare:mobile. Exercise the actual staged handlers in isolation.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const source = name => readFileSync(new URL(`../mobile-web/js/${name}.js`, import.meta.url), 'utf8');
for (const [file, name] of [['media-player-mode', 'sessionSong'], ['fx-dock', 'goNext']]) {
  const handler = source(file).match(new RegExp(`async function ${name}\\([^]*?\\n}`))[0];
  for (const phase of ['title', 'playing']) for (const trackGame of [false, true]) {
    const core = { phase, settings: { autoPlay: true }, videoReady: true, chart: [1] };
    let games = 0;
    const library = { nextSong: () => ({}), selectSong: song => { core.currentSong = song; } };
    const play = { toTitle: () => { core.phase = 'title'; }, startGame: () => games++ };
    const window = { Trk: { library, play }, TrkApkUiPrefs: { trackGame } };
    await runInNewContext(`${handler}\n${name}(1)`, { core, window, ...library, ...play, skipCountsIfHidden() {} });
    assert.ok(core.currentSong);
    assert.equal(games, Number(phase !== 'title' || trackGame));
  }
}
const guards = source('video-max').match(/const apkHoldAllowed = .*\nconst apkTouchActive = .*/)[0];
const window = { TrkApkUiPrefs: { holdSeek: true, outsideHold: false }, TrkApkBackground: { interactive: true } };
const document = { hidden: false, hasFocus: () => true };
const allowed = () => runInNewContext(`${guards}\napkHoldAllowed() && apkTouchActive()`, { window, document });
assert.equal(allowed(), false);
window.TrkApkUiPrefs.outsideHold = true;
assert.equal(allowed(), true);
for (const mode of [false, true]) {
  window._trkMediaPlayerMode = mode;
  window.TrkApkBackground.interactive = false;
  assert.equal(allowed(), false);
  window.TrkApkBackground.interactive = true;
  document.hidden = true;
  assert.equal(allowed(), false);
  document.hidden = false;
}
