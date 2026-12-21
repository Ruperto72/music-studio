# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Web Audio Studio — a browser-based, synth-based music studio. Everything is synthesised live with the Web Audio API: no audio files, no dependencies, no build step. The whole app is one self-contained `index.html` (HTML + CSS + JS, ~15k lines) plus a small song-data module. It was extracted from the Frog vs Toad game, whose soundtrack ships here as the demo song.

**Where the rest lives:** `DESIGN.md` describes how the app works today (Part A: GUI, Part B: architecture). `DONE.md` is the work journal — measurements, rejected hypotheses, and why each solution looks the way it does. `TODO.md` is what is missing. Read the relevant section of those before changing a subsystem; this file only holds what you must not get wrong.

## Commands

```bash
node dev-server.js          # serve the repo root at http://localhost:8080
node dev.js                 # same, and open it in the default browser
start.cmd                   # Windows double-click: runs `node dev.js`
node verify.js              # headless regression suite (see below)
node verify.js --only <s>   # only the steps whose name contains <s>
node shots.js [--only <s>]  # regenerate docs/img/*.png and docs/img/help/*.png
node icons.js               # regenerate icons/*.png and icons/*.svg
```

A server is required (ES modules don't load from `file://`); any static server works. There is no build, no lint, no dependencies to install.

## Files

- **`index.html`** — the entire app in one `<script type="module">`. Plain DOM, no framework: a central `state` object and a `render()` that rebuilds the DOM from it.
- **`js/song-data.js`** — the demo song in "export as code" shape; `index.html` only imports `TEMPO_BPM` from it.
- **`songs/*.json` + `songs/index.json`** — bundled example songs. Adding one = a `.json` file plus an `index.json` entry; `verify.js`'s first step (`auditBundledSongs()`) checks both directions and validates every file against what the loader accepts.
- **`help.html`** — the user guide, a standalone page opened in its own tab. A new composing tool belongs in its "From idea to song" walkthrough *and* its reference section, with a screenshot from `shots.js`. Its footer reads `APP_VERSION` out of `index.html`.
- **`verify.js`**, **`shots.js`**, **`icons.js`** — headless-Chromium tools over raw CDP. Their shared plumbing (browser discovery incl. hardcoded install paths, launch, `requireFreePort()`) is in **`cdp.js`**; don't copy it back into a tool.
- **`dev-server.js`** stays plain (it is run headlessly); **`dev.js`** wraps it and opens a browser.
- **`manifest.webmanifest` / `sw.js` / `icons/`** — PWA. **Bump `CACHE_NAME` in `sw.js` whenever a precached file changes.** The icon mark is defined once in `icons.js`; a new size is one row in `OUTPUTS`.

## Working in `index.html`

- **Mutate `state`, then `render()`** (and usually `autosave()`); don't patch the DOM directly. Reuse the grid/timing helpers near the top (`snapToGrid`, `quant`, `eighthsPerBar`/`eighthsPerBeat`, `clampCols`, `MICRO`) instead of re-deriving column/pixel math.
- **Tables, not code.** Most features are a table plus one generic function: `BUILTIN_PRESETS`, `RHYTHM_PATTERNS`, `EUCLID_PRESETS`, `SCALES`, `PROGRESSIONS`, `CHORD_PARTS`, `CHORD_PRESETS`, `DRUM_KITS`, `TRACK_FX_REGISTRY`, `MASTER_FX_REGISTRY`, `NOTE_LANE_PARAMS`, `AUTOMATION_PARAMS`, `GLYPHS`. A new instrument, groove, progression, kit, chord or lane value is **one row**, not a branch.
- **Absent means default.** Optional per-item and per-track values (`vel`, `pan`, `kit`, `arpRate`, `key`/`scale`, …) are *deleted* at their default, never stored as `1`/`0`/`'retro'`, so an untouched song serialises exactly as before the feature existed. Loaders range-check and fall back to the default.
- **`SPARSE_TRACK_MAPS`** names every per-track map where "absent = default". Every place that saves, restores, clears, removes or duplicates per-track settings walks it — add a new per-track map there, not at the call sites. Same rule one level down: **`ADSR_PANEL_MAPS`** is what the Env panel's Reset walks.
- **One place decides each thing — use it, don't re-implement it inline:**
  - collisions: `notesConflict()` / `hitsConflict()` / `clearOverlaps()`; item edits that can collide go through `applyItemEdit()`
  - a note's sound source: `createVoiceSource()`; oscillator shape: `setOscWave()`; duty: `effectiveDuty()`; per-track synth settings travel as the `voice` object (`getTrackVoice()`)
  - drum playback: `scheduleDrum()` (velocity, pan and kit are applied there — don't add arguments to the ten per-piece schedulers)
  - snapping: `snapToGrid()` on time, `snapToScale()` only inside `laneCoords()`; playing/recording is never corrected
  - moving time across the song: `shiftTime()` — any new kind of timed data must be moved there
  - channel chain / master bus construction: `buildChannelChain()` / `buildMasterBus()`, called from `ensureCtx()`, `ensureChannelNodes()` and `renderSongToWav()`
  - who owns the inspector: `inspectorOwner` via `setInspectorOwner()` (not `state.activeTrack = 'master'`)
  - MIDI drum notes: `drumForMidiNote()` (learned pads, then `GM_DRUM_REVERSE`); MIDI import uses `GM_DRUM_REVERSE` alone
  - selection: `state.selected` / `state.multiSelected` hold item *objects*, never indices; switch tracks through `activateTrack()`/`setActive()`
- **Editor state is not song content.** Recording arm, metronome, Slip/`snapOn`, Keep to scale, ghost notes, learned drum pads, collapse state: per-browser `localStorage`, never serialised, never in undo snapshots. Loading or creating a song is a new document (`resetHistory()`).
- **Anything that floats** (menus, the waveform/kit listbox) is portal-rendered into `#floating-layer` by `renderFloatingLayer()`, never nested inside `.daw` — `.daw`'s overflow clips it and no z-index undoes that.
- **Row cache:** a control that edits a track row in place makes that row's cache entry stale; `buildTrackRows()` drops it on any `input`/`change`. Anything a row draws from *another* track must be an input to `trackRowSignature()`. `window.__rowAudit` catches mistakes here.
- **Pointer events, not mouse events**, for every drag/edit state machine.
- **`[hidden]` always hides** (a global `!important` rule). Test whether something *renders* (`getClientRects().length`), not `.hidden`.
- **Icons** come only from `GLYPHS` via `glyph()` / `data-glyph` / `setGlyphLabel()`; they are decoration — every control keeps a text label or `aria-label`. No emoji in controls. Different effects never share a glyph.
- **Toggles** use the `--on-*` colours; red belongs to Record and Arm only.
- **Accessibility:** every grid item needs an aria label (`noteAriaLabel()`/`hitAriaLabel()`); stateful controls carry `aria-pressed`/`aria-checked`; keyboard actions report through `announce()`.
- **Menu tool panels** (Timing, Transpose, Dynamics, Variation, Arrange, Drum pads) are non-modal `dialog.tool-panel`s opened with `openToolPanel()`; Songs/presets/patterns/chords stay modal. Why a tool works the way it does goes in `help.html`, not in the panel.
- **Web Audio facts the code depends on:** exponential ramps can't touch 0 (keep the `0.0001` floors); `cancelScheduledValues(t)` cancels events *at* `t` too (hence `VOICE_RELEASE_PAD`); disconnect a shared LFO by naming it as the source (`lfo.disconnect(tap)`); noise/reverb buffers are seeded (`mulberry32()`), but a render is still not byte-reproducible — Chromium sums 3+ inputs in an unstable order, so compare exports within a tolerance, never by hash.

## `verify.js`

A permanent headless smoke test (raw CDP, Node built-ins only), run at 1280x900 so the desktop editor is shown. It fails on any wrong expectation *or* any console error/page exception during a step. Every step starts from `fresh()` (clears `localStorage`). It also runs in CI (`.github/workflows/verify.yml`) on pushes to `main` and PRs.

- When a change adds or reshapes UI, **extend `verify.js`** instead of writing a throwaway script.
- **Confirm a new assertion fails against the unfixed code** before trusting it — and make sure the injected breakage is actually on the path the step exercises.
- `[].every()` is `true`: assert counts or values first. Scope selectors to one track; a loaded song has several.
- Read a row's kind from `.track[data-kind]`, not from a control that only one kind happens to have.
- Run one injection at a time (`--only`).

## Shipping

- **Deployment:** GitHub Pages serves `main` from the repo root (`.nojekyll`); no deploy workflow, no build.
- **Versions:** every shipping change bumps `APP_VERSION` in `index.html` (patch for a fix, minor for a feature) and adds an entry at the top of `CHANGELOG.md` (Keep a Changelog; written for users, a line or two per change) plus its compare link at the bottom. Tag the commit `vX.Y.Z` and push the tag. Measurements and reasoning go in `DONE.md`, never in the changelog. No GitHub Releases.
- When a feature is finished, move its `TODO.md` entry to `DONE.md`.
