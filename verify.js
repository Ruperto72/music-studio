#!/usr/bin/env node
// A reusable browser smoke test: starts dev-server.js, drives the app in a
// real headless browser, and fails if any step's expectation is wrong OR if
// the page logs a console error / throws an uncaught exception at any point
// during the run — a permanent, rerunnable version of the one-off
// Playwright scripts written by hand for every feature during development.
//
// Deliberately talks to the browser over the Chrome DevTools Protocol
// (WebSocket + JSON-RPC) using only Node's own built-ins (`http`, the
// global `WebSocket`, stable since Node 21) instead of a browser-automation
// library — matching this repo's "no dependencies to install" rule (see
// dev-server.js/dev.js) rather than introducing the first npm dependency
// (and package.json/node_modules) this project would ever have. It's more
// code than `page.click()` would be, but `element.click()` / dispatching a
// real DOM event via Runtime.evaluate() achieves the same thing for a
// single-page app like this one — no Input.dispatchMouseEvent coordinate
// juggling needed.
//
// Usage: node verify.js
//   CHROME_PATH=/path/to/chrome   override browser auto-discovery
//   VERIFY_PORT=8099              port for the throwaway dev-server instance
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { findBrowser, requireFreePort, waitForHttp, launchChrome, openPage } = require('./cdp.js');
// The icon generator, imported for its mark rather than run: auditIcons()
// compares the committed SVGs against what icons.js actually draws, so the
// drawing is never retyped here. Requiring it is side-effect free — it only
// draws under `require.main === module`.
const ICONS_GENERATOR = require('./icons.js');

// `--only <substring>` runs just the steps whose name contains it, which is
// what makes a single step cheap enough to re-run while working on it — the
// whole suite is a twenty-minute round trip. Every step resets the app first
// (see fresh()), so one run alone means the same thing it means in the suite.
const onlyArg = process.argv.indexOf('--only');
const ONLY = onlyArg !== -1 ? (process.argv[onlyArg + 1] || '').toLowerCase() : '';
const SERVER_PORT = process.env.VERIFY_PORT || 8099;
const APP_URL = `http://127.0.0.1:${SERVER_PORT}`;

// A saved song stores a track's part as *clips* rather than a flat note list
// (see the Clips section in index.html): each clip is a window onto its own
// notes, which carry timeline columns — the `offset` model this once described
// was removed while it was being built. Anything
// asserting on a saved song therefore has to flatten that the way the app's
// own trackNotes() does — read `song.tracks[id][0]` directly and you get a
// clip object where you meant a note, which does not throw, it just silently
// compares the wrong thing. That is exactly how ten steps in this suite failed
// at once with `{"start":0,"len":null}` in their message: not one of them had
// found a bug, they had all read a clip as a note.
//
// Takes both shapes on purpose. A v2 file (and any hand-written one) still
// holds a flat list, and `applySongData()` still loads it, so the audit below
// must keep accepting it too.
function savedNotesOf(song, id) {
  const part = ((song && song.tracks) || {})[id] || [];
  // Note the empty-array trap CLAUDE.md warns about: [].every() is true, so an
  // empty part would read as "already clips" and flatten to nothing rather
  // than to itself. Length first.
  if (!part.length || !part.every((c) => c && Array.isArray(c.notes))) return part;
  const out = [];
  // Notes carry timeline columns, so a window shows an item when the item's
  // own start falls inside it — no translation. See the Clips section in
  // index.html for why the `offset` this used to apply was removed.
  for (const c of part) {
    for (const n of c.notes) {
      if (n.start >= c.start && (c.len == null || n.start < c.start + c.len)) out.push(n);
    }
  }
  return out;
}
// The same function, installed on the page once per document so the browser-
// side assertions can call it too. One definition, two sides — the alternative
// was pasting the flattening into seventeen evaluate() strings.
const SAVED_NOTES_INSTALL = `window.__savedNotes = ${String(savedNotesOf)};`;

// ---------------------------------------------------------------------------
// Bundled-song audit. The first of two checks in this file that never open a
// browser: it reads songs/*.json and asks whether index.html would accept
// every field in them.
//
// Every constant it validates against is pulled out of index.html rather than
// retyped, so the audit cannot drift from the app — which is the same failure
// this repo already hit when six places each hand-wrote the list of per-track
// settings and four of them fell out of step. Extraction that stops matching
// throws rather than yielding an empty list, since an audit with nothing to
// compare against passes everything.
// ---------------------------------------------------------------------------
function auditBundledSongs(repoRoot) {
  const html = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
  const constArray = (name) => {
    const m = html.match(new RegExp(`const ${name} = (\\[[^\\]]*\\]);`));
    if (!m) throw new Error(`could not read ${name} out of index.html — the audit would pass vacuously`);
    return eval(m[1]);
  };
  const WAVEFORMS = constArray('WAVEFORMS');
  const RHYTHM_ROWS = constArray('RHYTHM_ROWS');
  const DUTY_VALUES = constArray('DUTY_VALUES');
  const AUTOMATION_PARAMS = constArray('AUTOMATION_PARAMS');
  const SPARSE_TRACK_MAPS = constArray('SPARSE_TRACK_MAPS');
  // Scalar limits the loader range-checks against, read the same way.
  const constNumbers = (re, what) => {
    const m = html.match(re);
    if (!m) throw new Error(`could not read ${what} out of index.html — the audit would pass vacuously`);
    return m.slice(1).map((s) => eval(s));
  };
  const [MIDI_MIN, MIDI_MAX] = constNumbers(/const MIDI_MIN = (\d+), MIDI_MAX = (\d+);/, 'MIDI_MIN/MIDI_MAX');
  const [ARP_STEP_MIN, ARP_STEP_MAX] = constNumbers(/const ARP_STEP_MIN = ([\d./ ]+), ARP_STEP_MAX = ([\d./ ]+);/, 'ARP_STEP_MIN/MAX');
  const [SYNC_SWEEP_MAX] = constNumbers(/const SYNC_SWEEP_MAX = ([\d.]+);/, 'SYNC_SWEEP_MAX');
  const KIT_IDS = (() => {
    const from = html.indexOf('const DRUM_KITS = {');
    if (from < 0) throw new Error('could not find DRUM_KITS in index.html');
    const src = html.slice(from, from + html.slice(from).indexOf('\n};'));
    const ids = [...src.matchAll(/^  (\w+): \{$/gm)].map((m) => m[1]);
    if (!ids.length) throw new Error('read no kits out of DRUM_KITS');
    return ids;
  })();
  const rangeSrc = html.match(/const AUTOMATION_RANGE = (\{.*?\});/);
  if (!rangeSrc) throw new Error('could not read AUTOMATION_RANGE out of index.html');
  const AUTOMATION_RANGE = eval('(' + rangeSrc[1] + ')');

  // Each effect's field ranges, read straight off the TRACK_FX_REGISTRY
  // table. Grouped by dataKey (falls back to key) since the three send
  // entries all share state.fxSend/data.fxSend — see applySavedMix()'s
  // matching group-by in index.html. EFFECT_KEYS/TONAL_ONLY_EFFECTS keep the
  // ungrouped per-entry list (9 keys) for validating activeFx's own
  // effect-key references below, which is a level below what `registry`
  // (grouped by storage, 7 keys after the split) can answer.
  const registry = {};
  const EFFECT_KEYS = [];
  const TONAL_ONLY_EFFECTS = [];
  {
    const from = html.indexOf('const TRACK_FX_REGISTRY = [');
    if (from < 0) throw new Error('could not find TRACK_FX_REGISTRY in index.html');
    const src = html.slice(from, from + html.slice(from).indexOf('\n];'));
    let key = null;
    for (const line of src.split('\n')) {
      const k = line.match(/^\s*key: '(\w+)'/);
      if (k) {
        EFFECT_KEYS.push(k[1]);
        if (/tonalOnly: true/.test(line)) TONAL_ONLY_EFFECTS.push(k[1]);
        const dk = line.match(/dataKey: '(\w+)'/);
        key = dk ? dk[1] : k[1];
        if (!registry[key]) registry[key] = [];
        continue;
      }
      const f = line.match(/\{ param: '(\w+)',.*?min: (-?[\d.]+), max: (-?[\d.]+)/);
      if (f && key) registry[key].push({ param: f[1], min: +f[2], max: +f[3], optional: /optional: true/.test(line) });
    }
    if (!Object.keys(registry).length) throw new Error('read no effects out of TRACK_FX_REGISTRY');
    if (EFFECT_KEYS.length !== 9) throw new Error(`expected 9 TRACK_FX_REGISTRY entries, read ${EFFECT_KEYS.length}: ${EFFECT_KEYS.join(',')}`);
  }

  // sync and arpRate are read back for tonal tracks only, like the rest.
  const TONAL_ONLY = ['adsr', 'filter', 'fm', 'vibrato', 'duty', 'harmonics', 'sync', 'arpRate'];
  const SEEDED_MAPS = ['gains', 'waveform', 'pan', 'mute', 'solo'];
  const REQUIRED_FIELDS = {
    adsr: ['attack', 'decay', 'sustain', 'release'],
    filter: ['cutoff', 'q', 'envAmount'],
    fm: ['ratio', 'depth'],
  };

  const problems = [];
  const songsDir = path.join(repoRoot, 'songs');
  const files = fs.readdirSync(songsDir).filter((f) => f.endsWith('.json') && f !== 'index.json').sort();
  const index = JSON.parse(fs.readFileSync(path.join(songsDir, 'index.json'), 'utf8'));
  if (!files.length) throw new Error('found no example songs to audit');

  // Both directions: a song the menu never offers is invisible, and an entry
  // with no file behind it is a row that fails when clicked.
  const listed = index.map((e) => e.file);
  for (const f of files) if (!listed.includes(f)) problems.push(`${f} is not listed in songs/index.json`);
  for (const e of listed) if (!files.includes(e)) problems.push(`songs/index.json lists ${e}, which does not exist`);

  for (const file of files) {
    const song = JSON.parse(fs.readFileSync(path.join(songsDir, file), 'utf8'));
    const add = (s) => problems.push(`${file}: ${s}`);
    const list = Array.isArray(song.trackList) ? song.trackList : [];
    const ids = list.map((t) => t.id);
    const kind = Object.fromEntries(list.map((t) => [t.id, t.kind]));
    const isRhythm = (id) => kind[id] === 'rhythm';
    const cols = typeof song.cols === 'number' ? song.cols : 64;

    if (!list.length) add('no trackList');
    if (new Set(ids).size !== ids.length) add('duplicate track ids in trackList');
    if (typeof song.masterVol !== 'number') add('no masterVol');

    for (const id of Object.keys(song.tracks || {})) {
      if (!ids.includes(id)) { add(`tracks["${id}"] is not in trackList — its notes/hits are dropped on load`); continue; }
      const seq = savedNotesOf(song, id);
      if (isRhythm(id)) {
        const unknown = [...new Set(seq.filter((h) => !RHYTHM_ROWS.includes(h.type)).map((h) => h.type))];
        if (unknown.length) add(`${id}: hit(s) on an unknown drum: ${unknown.join(', ')}`);
        const badVel = seq.filter((h) => h.vel != null && (h.vel < 0.1 || h.vel > 1));
        if (badVel.length) add(`${id}: ${badVel.length} hit(s) with a velocity outside 0.1-1`);
        // vel: 1 is the same sound as no vel at all, so it is pure file weight
        // — and it is what the inspector deliberately avoids writing.
        const unity = seq.filter((h) => h.vel === 1);
        if (unity.length) add(`${id}: ${unity.length} hit(s) store vel: 1, which means the same as leaving it off`);
        // hitsConflict() never lets a user put two of one drum in one column;
        // a file can, and they play at double level while drawing as one.
        const seen = new Set();
        const dup = seq.filter((h) => { const k = h.start + ':' + h.type; if (seen.has(k)) return true; seen.add(k); return false; });
        if (dup.length) add(`${id}: ${dup.length} hit(s) stacked on an identical hit in the same column`);
      } else {
        const notes = seq.filter((n) => typeof n.freq === 'number' && n.freq > 0);
        const midiOf = (f) => Math.round(69 + 12 * Math.log2(f / 440));
        const outside = notes.filter((n) => midiOf(n.freq) < MIDI_MIN || midiOf(n.freq) > MIDI_MAX);
        if (outside.length) add(`${id}: ${outside.length} note(s) outside the pitch range the lane can show (MIDI ${MIDI_MIN}-${MIDI_MAX})`);
        // A bend is the target frequency in Hz. A small number is a semitone
        // count written into it — it bends to a near-zero or negative pitch.
        const semis = notes.filter((n) => typeof n.bend === 'number' && n.bend !== 0 && n.bend < 20);
        if (semis.length) add(`${id}: ${semis.length} note(s) bend to ${[...new Set(semis.map((n) => n.bend))].join('/')} Hz — written as semitones?`);
        // notesConflict(): same pitch, overlapping in time.
        const sorted = [...notes].sort((a, b) => a.start - b.start);
        let overlaps = 0;
        for (let i = 0; i < sorted.length; i++) {
          for (let j = i + 1; j < sorted.length && sorted[j].start < sorted[i].start + sorted[i].len - 1e-9; j++) {
            if (sorted[j].freq === sorted[i].freq) overlaps++;
          }
        }
        if (overlaps) add(`${id}: ${overlaps} pair(s) of same-pitch notes overlap — the editor would never let that be drawn`);
      }
      const past = seq.filter((n) => typeof n.start === 'number' && n.start >= cols);
      if (past.length) add(`${id}: ${past.length} item(s) start past the song end (cols ${cols})`);
    }
    for (const id of ids) if (!(song.tracks || {})[id]) add(`${id} has a trackList entry but no tracks[] data`);

    for (const key of [...SPARSE_TRACK_MAPS, ...SEEDED_MAPS]) {
      const map = song[key];
      if (!map || typeof map !== 'object') continue;
      for (const id of Object.keys(map)) {
        // The shape a pre-#96 save could carry: settings for a track that
        // belonged to whichever song was loaded before this one.
        if (!ids.includes(id)) { add(`${key}["${id}"] — no such track in this song`); continue; }
        if (TONAL_ONLY.includes(key) && isRhythm(id)) add(`${key}["${id}"] is on a rhythm track, where it does nothing`);
        const v = map[id];
        for (const f of REQUIRED_FIELDS[key] || []) {
          if (typeof (v || {})[f] !== 'number') add(`${key}["${id}"] is missing ${f} — the whole entry is dropped on load`);
        }
        for (const f of registry[key] || []) {
          if (typeof (v || {})[f.param] !== 'number') {
            if (!f.optional) add(`${key}["${id}"] is missing ${f.param} — the whole entry is dropped on load`);
            continue;
          }
          if (v[f.param] < f.min || v[f.param] > f.max) add(`${key}["${id}"].${f.param} = ${v[f.param]}, outside ${f.min}..${f.max}`);
        }
        if (key === 'duty' && !DUTY_VALUES.includes(v)) add(`duty["${id}"] = ${v}, not one of ${DUTY_VALUES.join('/')} — dropped on load`);
        if (key === 'waveform') {
          if (isRhythm(id) && v !== 'kit') add(`waveform["${id}"] = "${v}" on a rhythm track (expected "kit")`);
          if (!isRhythm(id) && !WAVEFORMS.includes(v)) add(`waveform["${id}"] = "${v}", not a selectable waveform — dropped on load`);
        }
        if (key === 'pan' && (v < -1 || v > 1)) add(`pan["${id}"] = ${v}, outside -1..1`);
        if (key === 'kit') {
          if (!isRhythm(id)) add(`kit["${id}"] is on a tonal track — dropped on load`);
          else if (!KIT_IDS.includes(v)) add(`kit["${id}"] = "${v}", not one of ${KIT_IDS.join('/')} — dropped on load`);
        }
        if (key === 'arpRate' && !(typeof v === 'number' && v >= ARP_STEP_MIN && v <= ARP_STEP_MAX)) add(`arpRate["${id}"] = ${v}, outside the range the loader keeps — dropped on load`);
        if (key === 'sync' && !(v && typeof v.sweep === 'number' && v.sweep >= 0 && v.sweep <= SYNC_SWEEP_MAX)) add(`sync["${id}"] = ${JSON.stringify(v)}, outside 0..${SYNC_SWEEP_MAX} — dropped on load`);
      }
    }

    // harmonics' own shape (`{ amps: number[8], phases: number[8] }`) is
    // array-valued, not the flat "id -> {param: number}" the loop above
    // assumes — same reason activeFx below needs its own block.
    for (const id of Object.keys(song.harmonics || {})) {
      if (!ids.includes(id)) continue; // already reported above
      const h = song.harmonics[id];
      if (!h || typeof h !== 'object') continue;
      if (!Array.isArray(h.amps) || h.amps.length !== 8) add(`harmonics["${id}"].amps should be an 8-element array — dropped on load`);
      else if (h.amps.some((v) => typeof v !== 'number')) add(`harmonics["${id}"].amps has a non-numeric value — dropped on load`);
      else if (h.amps.some((v) => v < 0 || v > 1)) add(`harmonics["${id}"].amps has a value outside 0..1`);
      if (!Array.isArray(h.phases) || h.phases.length !== 8) add(`harmonics["${id}"].phases should be an 8-element array — dropped on load`);
      else if (h.phases.some((v) => typeof v !== 'number')) add(`harmonics["${id}"].phases has a non-numeric value — dropped on load`);
      else if (h.phases.some((v) => v < 0 || v > 360)) add(`harmonics["${id}"].phases has a value outside 0..360`);
    }

    // activeFx's own shape (`{ [effectKey]: { bypassed } }`) is one level
    // deeper than the flat "id -> {param: number}" maps the loop above
    // assumes (registry has no 'activeFx' entry, so the loop's own per-field
    // checks silently skip it) — this covers the nesting the loop can't.
    for (const id of Object.keys(song.activeFx || {})) {
      if (!ids.includes(id)) continue; // already reported above
      const entry = song.activeFx[id];
      if (!entry || typeof entry !== 'object') continue;
      for (const effectKey of Object.keys(entry)) {
        if (!EFFECT_KEYS.includes(effectKey)) { add(`activeFx["${id}"] names an unknown effect: ${effectKey}`); continue; }
        if (TONAL_ONLY_EFFECTS.includes(effectKey) && isRhythm(id)) {
          add(`activeFx["${id}"].${effectKey} is on a rhythm track, where it does nothing`);
        }
        const v = entry[effectKey];
        if (v && typeof v === 'object' && v.bypassed !== undefined && typeof v.bypassed !== 'boolean') {
          add(`activeFx["${id}"].${effectKey}.bypassed should be a boolean`);
        }
      }
    }

    for (const id of Object.keys(song.automation || {})) {
      if (!ids.includes(id)) continue; // already reported by the loop above
      for (const param of Object.keys(song.automation[id])) {
        if (!AUTOMATION_PARAMS.includes(param)) { add(`automation["${id}"].${param} is not an automatable parameter — dropped on load`); continue; }
        const r = AUTOMATION_RANGE[param];
        const pts = song.automation[id][param] || [];
        const malformed = pts.filter((p) => typeof p.col !== 'number' || typeof p.value !== 'number');
        if (malformed.length) add(`automation["${id}"].${param}: ${malformed.length} malformed point(s)`);
        const oor = pts.filter((p) => typeof p.value === 'number' && (p.value < r.min || p.value > r.max));
        if (oor.length) add(`automation["${id}"].${param}: ${oor.length} point(s) outside ${r.min}..${r.max}`);
        const past = pts.filter((p) => typeof p.col === 'number' && p.col > cols);
        if (past.length) add(`automation["${id}"].${param}: ${past.length} point(s) past the song end`);
        if (pts.some((p, i) => i && p.col < pts[i - 1].col)) add(`automation["${id}"].${param} is not sorted by col`);
      }
    }

    if (song.masterEQ) for (const b of ['low', 'mid', 'high']) {
      const v = song.masterEQ[b];
      if (typeof v !== 'number') add(`masterEQ.${b} is not a number — the whole EQ is dropped on load`);
      else if (v < -12 || v > 12) add(`masterEQ.${b} = ${v}, outside -12..12`);
    }
    if (song.masterComp) for (const f of ['threshold', 'ratio', 'attack', 'release']) {
      if (typeof song.masterComp[f] !== 'number') add(`masterComp.${f} is not a number — the whole compressor is dropped on load`);
    }
  }
  return { files, problems };
}

// ---------------------------------------------------------------------------
// Icon audit. The second check that never opens a browser. Three files
// declare icons — manifest.webmanifest, index.html's <link>s and sw.js's
// SHELL_URLS — and nothing ties them to what is on disk, which is how
// icons/favicon-32.png sat referenced by nothing at all for months and how
// the tab icon stayed a 🎵 emoji in an app that audits every other control
// for exactly that. Values are read out of the real files rather than
// retyped, and a read that finds nothing throws rather than passing
// vacuously.
// ---------------------------------------------------------------------------
// A file that exists on disk but is never referenced is exactly as broken as
// a reference that points at nothing — it's how favicon-32.png sat unused
// for months before this audit existed. `icon-maskable.svg` is the one
// deliberate exception: it's a readable source for the PNGs icons.js
// generates from it, not a runtime asset any of the three files above needs
// to name.
const ICON_ORPHAN_ALLOWLIST = ['icons/icon-maskable.svg'];

function auditIcons(repoRoot) {
  const problems = [];
  const checked = [];
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
  const exists = (rel) => fs.existsSync(path.join(repoRoot, rel));
  const pngSize = (rel) => {
    const b = fs.readFileSync(path.join(repoRoot, rel));
    if (b.length < 24 || b.readUInt32BE(12) !== 0x49484452) throw new Error(`${rel} is not a PNG`);
    return [b.readUInt32BE(16), b.readUInt32BE(20)];
  };
  // The same codepoint ranges the interface-icon step uses on controls.
  const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/u;

  // Referenced by the app (manifest + index.html) vs. actually precached by
  // sw.js are tracked separately from `checked` so they can be compared
  // against each other below — checking declared-icon-exists-on-disk alone
  // (the loop bodies pushing into `checked`) never notices an icon that one
  // of the three files forgot to mention at all.
  const referenced = [];
  const precached = [];

  const manifest = JSON.parse(read('manifest.webmanifest'));
  if (!manifest.icons || !manifest.icons.length) {
    throw new Error('manifest.webmanifest declares no icons — the audit would pass vacuously');
  }
  for (const ic of manifest.icons) {
    checked.push(ic.src);
    referenced.push(ic.src);
    if (!exists(ic.src)) { problems.push(`manifest icon missing on disk: ${ic.src}`); continue; }
    const [w, h] = pngSize(ic.src);
    if (`${w}x${h}` !== ic.sizes) {
      problems.push(`${ic.src} is ${w}x${h} but the manifest declares ${ic.sizes}`);
    }
  }

  const html = read('index.html');
  const links = [...html.matchAll(/<link\b[^>]*\brel="(?:shortcut )?(?:apple-touch-)?icon"[^>]*>/g)].map((m) => m[0]);
  if (!links.length) {
    throw new Error('index.html declares no icon links — the audit would pass vacuously');
  }
  for (const tag of links) {
    const href = (tag.match(/href="([^"]+)"/) || [])[1];
    if (!href) { problems.push(`icon link with no href: ${tag}`); continue; }
    if (href.startsWith('data:')) {
      // An inline SVG favicon is allowed; an emoji pasted into one is not.
      // The app removed emoji from its controls deliberately and audits them
      // above — the <head> was simply never in scope.
      const decoded = decodeURIComponent(href);
      const em = EMOJI.exec(decoded);
      if (em) {
        // Slice a window *around* the match — the codepoint that actually
        // trips this can sit well past character 70 (the 🎵 this audit was
        // written to catch is at roughly 100), so a flat slice(0, 70) names
        // an emoji in the message without showing one.
        const start = Math.max(0, em.index - 40);
        const window = decoded.slice(start, em.index + 40);
        problems.push(`icon link is an emoji data URL: ${start > 0 ? '…' : ''}${window}…`);
      }
      continue;
    }
    checked.push(href);
    referenced.push(href);
    if (!exists(href)) problems.push(`icon link points at a missing file: ${href}`);
  }

  if (exists('icons/apple-touch-icon.png')) {
    const [w, h] = pngSize('icons/apple-touch-icon.png');
    if (w !== 180 || h !== 180) problems.push(`apple-touch-icon.png is ${w}x${h}, expected 180x180`);
  }

  const swSrc = read('sw.js');
  const shell = swSrc.match(/const SHELL_URLS = \[([\s\S]*?)\];/);
  if (!shell) throw new Error('could not read SHELL_URLS out of sw.js — the audit would pass vacuously');
  for (const m of shell[1].matchAll(/'\.\/([^']+)'/g)) {
    if (!/^icons\//.test(m[1])) continue;
    checked.push(m[1]);
    precached.push(m[1]);
    if (!exists(m[1])) problems.push(`sw.js precaches a missing file: ${m[1]}`);
  }

  // Referenced → precached: an icon the manifest or index.html points at but
  // sw.js never lists leaves an installed PWA with no offline copy of it —
  // gutting SHELL_URLS entirely used to still pass, since nothing compared
  // it against what the app actually needs.
  for (const href of referenced) {
    if (!precached.includes(href)) {
      problems.push(`${href} is referenced by manifest.webmanifest/index.html but sw.js's SHELL_URLS never precaches it`);
    }
  }

  // Exists → declared: a file nobody points at is the mirror image of a
  // dangling reference, and it's the exact shape of bug this audit exists
  // for (favicon-32.png sat orphaned this way for months). Checked against
  // `referenced` rather than `checked` — sw.js is meant to *mirror* the
  // manifest/index.html references (that's what the check above verifies),
  // not stand in as its own source of "this icon is used"; a file that
  // dropped out of index.html but still happens to linger in SHELL_URLS is
  // exactly as orphaned as one absent from all three.
  const onDisk = fs.readdirSync(path.join(repoRoot, 'icons')).map((f) => `icons/${f}`);
  for (const f of onDisk) {
    if (ICON_ORPHAN_ALLOWLIST.includes(f)) continue;
    if (!referenced.includes(f)) problems.push(`${f} exists in icons/ but nothing declares it`);
  }

  // Everything above asks whether the *declarations* and the *files* agree.
  // None of it looks at the drawing, so an icons/ full of plausible-looking
  // files that no longer come from the mark passes: rewriting icon.svg by
  // hand to a completely different shape used to be green. icons.js is the
  // single source of the path, the gradient and the three framings, so ask
  // it directly rather than retyping any of that here — the same rule
  // auditBundledSongs follows when it reads its constants out of index.html.
  //
  // Line endings are normalised because the repo has core.autocrlf on and no
  // .gitattributes: a fresh Windows clone gets CRLF in these files while the
  // generator writes LF, and that difference is not the mark drifting.
  const norm = (s) => s.replace(/\r\n/g, '\n');
  for (const out of ICONS_GENERATOR.OUTPUTS) {
    const rel = `icons/${out.file}`;
    if (!exists(rel)) {
      problems.push(`${rel} is missing — icons.js declares it, so run \`node icons.js\``);
      continue;
    }
    if (out.size) {
      // A PNG's *drawing* can only be compared by re-rendering it, which needs
      // a browser this audit deliberately doesn't open. Its dimensions can be
      // read straight out of the header, though, and that is the half that
      // catches a size changed in OUTPUTS without re-running the generator —
      // which used to pass silently: the manifest check below compares the
      // file against the *manifest*, so a declaration only icons.js knows
      // about had nothing checking it at all.
      const [w, h] = pngSize(rel);
      if (w !== out.size || h !== out.size) {
        problems.push(`${rel} is ${w}x${h} but icons.js declares ${out.size} — re-run \`node icons.js\``);
      }
      continue;
    }
    if (norm(read(rel)) !== norm(ICONS_GENERATOR.markup(out.framing))) {
      problems.push(`${rel} is not what icons.js draws for the '${out.framing}' framing — re-run \`node icons.js\``);
    }
  }

  return { checked, problems };
}

async function main() {
  const errors = [];
  const steps = [];
  // Each line carries how long its step took. A full run is a twenty-minute
  // round trip, so "the suite got slower" is a thing that happens and then has
  // to be chased with no evidence — the timing turns that into a line you can
  // read off the log. It is also the cheapest way to notice a step that has
  // quietly started waiting out a timeout instead of asserting something.
  // A console error or page exception during a step fails *that* step. They
  // used to be collected namelessly and printed at the end, so the step that
  // caused one still reported ok.
  let ran = 0;
  function step(name, fn) {
    steps.push(async () => {
      if (ONLY && !name.toLowerCase().includes(ONLY)) return;
      ran++;
      const t0 = Date.now();
      const secs = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
      const before = errors.length;
      try {
        await fn();
        const raised = errors.slice(before);
        if (raised.length) throw new Error(`logged ${raised.length} error(s): ${raised[0]}`);
        console.log(`  ok  [${secs()}] ${name}`);
      } catch (e) { console.log(`FAIL  [${secs()}] ${name}: ${e.message}`); errors.push(`[${name}] ${e.message}`); }
    });
  }

  const repoRoot = path.join(__dirname);
  const browserPath = findBrowser();
  if (!browserPath) {
    console.error('No Chromium-family browser found. Set CHROME_PATH to one, or install Chrome/Chromium/Edge.');
    process.exit(1);
  }

  console.log(`Starting dev server on ${APP_URL} ...`);
  await requireFreePort(SERVER_PORT, 'VERIFY_PORT');
  const server = spawn(process.execPath, [path.join(repoRoot, 'dev-server.js')], {
    env: { ...process.env, PORT: String(SERVER_PORT) },
    stdio: 'ignore',
  });
  // The `finally` below only runs when this process gets to finish. Killed
  // from outside — a harness timeout, Ctrl-C — it does not, and the dev-server
  // outlives it holding the port. The next run then tests *that* tree instead
  // of its own; requireFreePort() above turns the aftermath into an error, but
  // not leaving it behind is the actual fix.
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { server.kill(); process.exit(130); });
  }
  await waitForHttp(APP_URL, 10000).catch((e) => { server.kill(); throw e; });

  let launched, cdp;
  try {
    launched = await launchChrome(browserPath, {
      profilePrefix: 'music-studio-verify-',
      // Without this an AudioContext stays suspended — a synthetic click
      // through the DevTools Protocol is not a trusted user gesture, so
      // resume() never takes and ctx.currentTime sits at 0 forever. Anything
      // that measures *when* something happened (the recording step) would then
      // see every event at time zero.
      // A desktop window. Chrome's headless default here is 750px, under the
      // app's 760px breakpoint, so the phone player took over: the editor, the
      // toolbar and the floating layer were display:none, every rect read
      // zero, and about half the suite either timed out or asserted over
      // nothing. The phone-layout steps set their own width.
      args: ['--autoplay-policy=no-user-gesture-required', '--window-size=1280,900'],
    });
    cdp = await openPage(launched.httpBase);
    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') errors.push('[console] ' + p.args.map((a) => a.value ?? a.description ?? '').join(' '));
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      errors.push('[pageerror] ' + (p.exceptionDetails.exception?.description || p.exceptionDetails.text));
    });
    cdp.on('Page.javascriptDialogOpening', () => { cdp.send('Page.handleJavaScriptDialog', { accept: true }); });
    await cdp.send('Page.setBypassCSP', { enabled: true });
    // Row reuse audits itself for the whole run. renderTracks() skips rebuilding
    // a track row whose signature is unchanged, and a signature that forgets an
    // input is a row that silently stops updating — the failure that sent two
    // earlier attempts back (DESIGN.md B.4). With this flag set, every reused
    // row is rebuilt and compared against the one kept, and a mismatch is a
    // console error; this file already fails any step that logs one. So the
    // whole suite becomes one long test of whether the signature is complete,
    // measured against every interaction these steps perform rather than
    // against the inputs whoever wrote it thought of.
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.__rowAudit = true;' });
    // Survives every goto()/fresh(), so a step never has to remember to
    // install it — see SAVED_NOTES_INSTALL for why the assertions need it.
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: SAVED_NOTES_INSTALL });

    async function goto(url) {
      // The app asks before unloading a song with unsaved changes. Every step
      // leaves the editor in whatever state it made, so without this a
      // navigation after any edit can open that prompt, and one such
      // navigation never completed (the Waveforms step, then the PWM step's
      // fresh()) even with the dialog handler above accepting dialogs — the
      // whole suite hung there. Not traced further. A capture
      // listener on window runs before the app's own, and stopping it there
      // is a test-side decision that leaves the app's prompt untouched. The
      // Unsaved-work step tests the prompt's condition (isDirty) directly.
      await cdp.evaluate(`window.addEventListener('beforeunload', (e) => e.stopImmediatePropagation(), true)`).catch(() => {});
      const loaded = new Promise((resolve) => cdp.on('Page.loadEventFired', resolve));
      await cdp.send('Page.navigate', { url });
      await loaded;
      // Deep into a full run, headless Chrome stopped producing animation
      // frames after a reload: a requestAnimationFrame did not fire in two
      // minutes, so a wheel scroll never panned and the playhead never moved,
      // and steps that passed alone failed in the suite. Bringing the page to
      // the front after each load restores them — measured on steps 7-18, red
      // twice without it and green twice with it. Waits instead of the fixed
      // sleeps did not help; flags against background throttling hung the run.
      await cdp.send('Page.bringToFront').catch(() => {});
    }
    // Every browser step starts from here. The suite used to let steps inherit
    // whatever the previous one left: only 16 of 67 reset themselves and the
    // other 51 quietly relied on their neighbours. That coupling is not a
    // tidiness problem, it decided *results* — the same broken hitsConflict was
    // caught or missed by the same three steps depending only on what else was
    // injected in that run, which means an audit run against a coupled suite
    // reports things that are not true.
    async function fresh() {
      // What a previous step left in storage — an open palette, a saved song,
      // a draft — is state this step did not set up. Cleared on the page that
      // is still loaded (same origin), before leaving it.
      await cdp.evaluate(`location.origin === ${JSON.stringify(APP_URL)} && localStorage.clear()`).catch(() => {});
      await goto(APP_URL);
      await waitFor(`document.querySelectorAll('.track').length >= 5`);
    }
    // A fresh page with one note placed and selected — the precondition five
    // steps were getting from whichever step ran in front of them. The note
    // inspector only exists while something is selected, so a step that reads
    // it has to put it there itself.
    async function withSelectedNote() {
      await fresh();
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`{
        const lane = document.querySelector('.track.active .lane');
        const rect = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + 60, clientY: rect.top + 40 }));
      }`);
      await waitFor(`!!document.querySelector('.track.active .lane .note')`);
      await waitFor(`!!document.querySelector('.inspector .fx-toggle')`);
    }
    async function waitFor(expr, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await cdp.evaluate(expr)) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`Timed out waiting for: ${expr}`);
    }

    // The inspector's preset grids are not in the DOM until asked for: the
    // chord grid sits behind Add chord (collapsed by default, remembered), and
    // the arpeggio grid shows only while the note's pitch movement is
    // Arpeggio. Reach one the way a user does before clicking through it —
    // otherwise these checks would exercise buttons no user could actually
    // reach (element.click() works on hidden nodes, and would have worked on
    // detached-by-default markup too, quietly proving nothing). Choosing
    // Arpeggio gives the note its starting arpeggio, which a preset replaces.
    const CHORD_TOGGLE = `document.querySelector('.inspector [data-palette="chord"]')`;
    async function openPalette(kind) {
      const attr = kind === 'chord' ? 'data-chord' : 'data-arp';
      if (await cdp.evaluate(`!!document.querySelector('.preset-grid button[${attr}]')`)) return;
      const trigger = kind === 'chord' ? CHORD_TOGGLE : `document.querySelector('.inspector [data-move="arp"]')`;
      await waitFor(`!!${trigger}`);
      await cdp.evaluate(`${trigger}.click()`);
      await waitFor(`!!document.querySelector('.preset-grid button[${attr}]')`);
    }

    // The rhythm lane, addressed by kind rather than by position: the starter
    // layout puts four tonal tracks ahead of it, so `.track .lane` — which
    // used to mean "the drum grid" only because a new project had nothing
    // else — now picks the Lead track's piano roll.
    // Read the kind off the row rather than inferring it from which controls
    // the header happens to carry. The old form — "the track with no waveform
    // trigger" — silently stopped matching anything when the kit picker moved
    // onto that same trigger, and five steps timed out at once.
    const RHYTHM_LANE = `document.querySelector('.track[data-kind="rhythm"] .lane')`;

    // First, and not the last step that needs no browser: a song file the app
    // would silently mangle is worth hearing about before thirteen minutes of
    // rendering, and a bad example ships to everyone who opens the Songs menu.
    step('Bundled songs: every field is one the app will actually load', async () => {
      const { files, problems } = auditBundledSongs(repoRoot);
      if (files.length < 5) throw new Error(`only found ${files.length} example songs — expected the bundled set`);
      if (problems.length) {
        throw new Error(`${problems.length} problem(s):\n        ` + problems.join('\n        '));
      }
    });

    // Second, and the last check that needs no browser: a missing or
    // mis-sized icon should be reported in a second rather than after a
    // browser has started.
    step('Icons: every declared icon exists, is the size it claims, and no emoji is left in the head', async () => {
      const { checked, problems } = auditIcons(repoRoot);
      if (checked.length < 14) throw new Error(`only found ${checked.length} icon references — expected the declared set`);
      if (problems.length) {
        throw new Error(`${problems.length} problem(s):\n        ` + problems.join('\n        '));
      }
    });

    step('loads with no console errors, boots into the starter layout', async () => {
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('#file-menu-toggle')`);
      // The names, not just the count: STARTER_TRACKS is what a new user sees
      // first, and a typo or a dropped row there is invisible to a count.
      const names = await cdp.evaluate(`[...document.querySelectorAll('.track .th-name')].map(e => e.textContent)`);
      const want = ['Lead', 'Harmony', 'Bass', 'Pad', 'Rhythm'];
      if (names.join(',') !== want.join(',')) {
        throw new Error(`expected the starter layout ${JSON.stringify(want)}, got ${JSON.stringify(names)}`);
      }
      // Four empty tonal lanes at the old 28-semitone empty window were 321px
      // each — you could not see the drum track at all. An empty lane shows
      // MIN_SPAN now. The floor itself moved up from 220 to 270 with the
      // Osc/Inserts/Output header redesign: the Inserts (FX) section is now
      // always visible instead of hidden behind a toggle, and all three
      // sections carry their own caption row — a real, ~35-40px increase in
      // the header's own minimum height, not lane growth.
      const heights = await cdp.evaluate(`[...document.querySelectorAll('.track')].map(t => Math.round(t.getBoundingClientRect().height))`);
      const tallest = Math.max(...heights);
      if (tallest > 270) throw new Error(`an empty starter lane should stay compact, tallest is ${tallest}px`);
      // The kit is last and the melody voice is where you'd start writing.
      const active = await cdp.evaluate(`(document.querySelector('.track.active .th-name') || {}).textContent`);
      if (active !== 'Lead') throw new Error(`expected the Lead track to start active, got ${JSON.stringify(active)}`);
    });

    step('FX panel: the add-effect menu stays fully on-screen even opened near the bottom of a scrolled .daw', async () => {
      // Reproduces the original bug's trigger condition directly: scroll
      // .daw so a track's FX panel sits near the very bottom of the visible
      // area, then open its add-menu and confirm the whole menu's
      // bounding box is inside the viewport — the concrete, user-visible
      // symptom "the menu doesn't show" was actually "renders outside what
      // .daw lets you see."
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      await cdp.evaluate(`document.getElementById('daw').scrollTop = 999999`); // scroll to the bottom
      // The browser dispatches the resulting 'scroll' event asynchronously
      // (at the next "update the rendering" step), not synchronously with the
      // scrollTop write above — without this wait, that event can land right
      // after the click below opens the menu instead of before, and the new
      // .daw scroll-close listener (Step 6) would then immediately close the
      // very menu this step is trying to inspect.
      await new Promise((r) => setTimeout(r, 150));
      // Every track header now has a .th-fx-panel (Inserts is always-visible,
      // no more show/hide toggle), so .find() above used to just grab the
      // FIRST track — after scrolling .daw to its max that header sits far
      // ABOVE the visible area, not "near the bottom" as this test's own name
      // claims. .pop() instead grabs the LAST header with a .th-fx-panel,
      // which is the one actually scrolled near .daw's bottom edge.
      const headSel = `[...document.querySelectorAll('.track-header')].filter(h => h.querySelector('.th-fx-panel')).pop()`;
      await cdp.evaluate(`(${headSel}).querySelector('.th-fx-add-btn').click()`);
      await waitFor(`!!document.querySelector('.th-fx-add-menu')`);
      const box = await cdp.evaluate(`(() => {
        const r = document.querySelector('.th-fx-add-menu').getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, vw: window.innerWidth, vh: window.innerHeight };
      })()`);
      if (box.top < 0 || box.left < 0 || box.right > box.vw || box.bottom > box.vh) {
        throw new Error(`add-effect menu rendered partly outside the viewport: ${JSON.stringify(box)}`);
      }
      // getBoundingClientRect() is unaffected by an ancestor's overflow
      // clipping — an element clipped by .daw still reports a perfectly
      // normal, in-viewport bounding box. So the bounds check above can never
      // fail for the original bug (an invisible-but-technically-in-viewport
      // popup). Hit-test the menu's own centre point to confirm it is
      // actually the topmost painted element there, not just coordinates.
      const hit = await cdp.evaluate(`(() => {
        const m = document.querySelector('.th-fx-add-menu');
        const r = m.getBoundingClientRect();
        const topEl = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return m.contains(topEl);
      })()`);
      if (!hit) throw new Error('the add-effect menu is in the viewport but something else is painted on top of it at its own position');
    });

    step('Pen: clicking into a track that is not active places at the clicked cell', async () => {
      await fresh();
      // setActive() re-renders, which replaces the lane element the handler is
      // attached to — so reading its rect after activating read a detached
      // node's zeros and the item landed wherever the raw viewport coordinates
      // divided into. Only reachable when some *other* track is active, which
      // a one-track new project never was.
      //
      // The check is that the same click gives the same cell whether or not
      // the track was already active. Against the unfixed code the first one
      // landed on a different bar and a different pitch entirely.
      await goto(APP_URL);
      await waitFor(`document.querySelectorAll('.track').length === 5`);
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      const bassLane = `[...document.querySelectorAll('.track')].find(t => (t.querySelector('.th-name') || {}).textContent === 'Bass').querySelector('.lane')`;
      const clickBass = () => cdp.evaluate(`(() => {
        const lane = ${bassLane};
        const r = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 180, clientY: r.top + 44 }));
      })()`);
      const bassNote = () => cdp.evaluate(`(() => {
        const n = (${bassLane}).querySelector('.note');
        return n ? n.getAttribute('aria-label') : null;
      })()`);

      const active = await cdp.evaluate(`(document.querySelector('.track.active .th-name') || {}).textContent`);
      if (active === 'Bass') throw new Error('this step needs Bass to start inactive');
      await clickBass();
      await new Promise((r) => setTimeout(r, 400));
      const whileInactive = await bassNote();
      if (!whileInactive) throw new Error('clicking an inactive lane placed nothing');

      // Same click again, this time with Bass already active.
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }))`);
      await waitFor(`!(${bassLane}).querySelector('.note')`);
      await clickBass();
      await new Promise((r) => setTimeout(r, 400));
      const whileActive = await bassNote();
      if (whileInactive !== whileActive) {
        throw new Error(`the same click should land in the same cell either way: inactive ${JSON.stringify(whileInactive)} vs active ${JSON.stringify(whileActive)}`);
      }
    });

    step('loads the Froggy Hop example via the Songs menu', async () => {
      await fresh();
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`Array.from(document.querySelectorAll('#file-menu-panel button')).find(b => b.textContent.includes('Songs')).click()`);
      await waitFor(`document.querySelectorAll('.song-item').length > 0`);
      await cdp.evaluate(`
        const row = Array.from(document.querySelectorAll('.song-item')).find(r => r.querySelector('.song-title')?.textContent === 'Froggy Hop');
        row.querySelector('button').click();
      `);
      await waitFor(`document.querySelector('#song-name-display').textContent === 'Froggy Hop'`);
      const trackCount = await cdp.evaluate(`document.querySelectorAll('.track').length`);
      if (trackCount < 2) throw new Error(`expected multiple tracks after loading Froggy Hop, got ${trackCount}`);
    });

    step('opens the Automation panel and adds a curve point', async () => {
      await fresh();
      await cdp.evaluate(`Array.from(document.querySelectorAll('.track')[0].querySelectorAll('button')).find(b => b.textContent.includes('Auto')).click()`);
      await waitFor(`!!document.querySelector('.automation-lane-el')`);
      const before = await cdp.evaluate(`document.querySelectorAll('.automation-point').length`);
      await cdp.evaluate(`
        const lane = document.querySelector('.automation-lane-el');
        const rect = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + 40, clientY: rect.top + 10 }));
      `);
      await waitFor(`document.querySelectorAll('.automation-point').length > ${before}`);
    });

    // Small helpers shared by every FX-panel step below. `panel` is always
    // the first track's (`.track`s[0]) — same target the old slider-grid
    // tests used, kept for continuity with the rest of the suite.
    const fxPanelSel = `document.querySelectorAll('.track')[0].querySelector('.th-fx-panel')`;
    // Adds `label` (e.g. 'EQ') via the "+ Add effect" menu if not already a
    // chip, and returns once its section is showing in the inspector column's
    // track strip (adding points the strip at it).
    async function addFxEffect(label) {
      const already = await cdp.evaluate(`!![...(${fxPanelSel}).querySelectorAll('.th-fx-chip-body')].find(b => b.getAttribute('aria-label').split(', ').slice(1).join(', ') === ${JSON.stringify(label)})`);
      if (already) return;
      await cdp.evaluate(`(${fxPanelSel}).querySelector('.th-fx-add-btn').click()`);
      await waitFor(`!!document.querySelector('.th-fx-add-menu')`);
      await cdp.evaluate(`[...document.querySelectorAll('.th-fx-add-menu button')].find(b => b.textContent.trim() === ${JSON.stringify(label)}).click()`);
      await waitFor(`!!document.querySelector('.th-strip-section[data-key]')`);
    }
    // Steps a knob (identified by its label, e.g. 'Lo') by dispatching N
    // keydowns rather than replaying pointer-drag pixel math — deterministic,
    // and it exercises the knob's keyboard support as a side effect.
    async function stepKnob(sectionKey, fieldLabel, key, times) {
      const dialSel = `[...document.querySelector('.th-strip-section[data-key="${sectionKey}"]').querySelectorAll('.th-knob')]` +
        `.find(k => k.querySelector('.th-knob-label').textContent === ${JSON.stringify(fieldLabel)}).querySelector('.th-knob-dial')`;
      await cdp.evaluate(`(() => {
        const dial = ${dialSel};
        dial.focus();
        for (let i = 0; i < ${times}; i++) dial.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true }));
      })()`);
    }
    // Clicks Duplicate/Remove in the inspector's Track section
    // (buildTrackActionsSection), which renders for whichever track owns the
    // column. Both ask before acting, and this run's
    // Page.javascriptDialogOpening handler accepts every dialog — so declining
    // has to be a window.confirm stub rather than a different reply to the real
    // one. Set on every call, not only when declining, or a step that declines
    // once leaves the next click answering "no" too. A goto()/fresh() puts the
    // real confirm back.
    async function clickTrackAction(label, answer = true) {
      const clicked = await cdp.evaluate(`(() => {
        window.confirm = () => ${answer};
        const btn = [...document.querySelectorAll('.inspector .th-strip-actions button')]
          .find(b => b.textContent.includes(${JSON.stringify(label)}));
        if (!btn) return false;
        btn.click();
        return true;
      })()`);
      if (!clicked) throw new Error(`no "${label}" button in the inspector's Track section`);
    }
    // A clip's grip and trim edges are built only under the Grab tool
    // (addClipBlocks), the same rule a note's own resize handle follows — so
    // every step that reaches for one has to be holding Grab first. Waits for a
    // handle to actually be in the DOM rather than for the click to return:
    // the tool change goes through render(), and a querySelector racing it
    // reads null and throws somewhere far less obvious than here.
    async function grabTool() {
      await cdp.evaluate(`document.querySelector('[data-tool="grab"]').click()`);
      await waitFor(`!!document.querySelector('.lane .clip-grip')`);
    }
    async function knobText(sectionKey, fieldLabel) {
      return cdp.evaluate(`[...document.querySelector('.th-strip-section[data-key="${sectionKey}"]').querySelectorAll('.th-knob')]` +
        `.find(k => k.querySelector('.th-knob-label').textContent === ${JSON.stringify(fieldLabel)}).querySelector('.th-knob-val').textContent`);
    }

    step('FX panel: adding Delay opens its popover with a working knob', async () => {
      await fresh();
      await addFxEffect('Delay');
      // 0 -> 0.5 at a 0.02 step is exactly 25 presses.
      await stepKnob('sendDelay', 'Delay', 'ArrowUp', 25);
      const text = await knobText('sendDelay', 'Delay');
      if (text !== '50%') throw new Error(`expected Delay to show 50%, got ${text}`);
      // The readout alone is the knob talking to itself: it is painted from
      // the dial's own value, so a knob that repaints and never calls onInput
      // reads 50% while nothing downstream has moved. Ask the song instead.
      await waitFor(`(() => {
        const k = Object.keys(localStorage).find((k) => k.includes('autosave'));
        if (!k) return false;
        const fx = (JSON.parse(localStorage.getItem(k)).fxSend || {});
        return Object.values(fx).some((s) => s && s.delay === 0.5);
      })()`);
    });

    step('FX panel: EQ chip renders before Comp regardless of add order, and survives a reload', async () => {
      await fresh();
      // Comp added first, EQ second — if the chip row still shows EQ before
      // Comp, the order is registry-driven (the real audio chain), not
      // insertion order.
      await addFxEffect('Comp');
      await addFxEffect('EQ');
      const chipLabels = await cdp.evaluate(
        `[...(${fxPanelSel}).querySelectorAll('.th-fx-chip-body')].map(b => b.getAttribute('aria-label').split(', ').slice(1).join(', '))`);
      if (chipLabels.indexOf('EQ') === -1 || chipLabels.indexOf('EQ') > chipLabels.indexOf('Comp')) {
        throw new Error(`EQ should render before Comp regardless of add order, got ${JSON.stringify(chipLabels)}`);
      }
      // 0 -> 6 and 0 -> -4.5 at a 0.5 step: 12 up, 9 down.
      await stepKnob('eq', 'Lo', 'ArrowUp', 12);
      await stepKnob('eq', 'Hi', 'ArrowDown', 9);
      const lo = await knobText('eq', 'Lo');
      const hi = await knobText('eq', 'Hi');
      if (lo !== '6.0dB') throw new Error(`expected Lo to read 6.0dB, got ${lo}`);
      if (hi !== '-4.5dB') throw new Error(`expected Hi to read -4.5dB, got ${hi}`);
      // Round-trip through the song payload the same way a save/load would.
      await new Promise((r) => setTimeout(r, 500)); // autosave is debounced
      const stored = await cdp.evaluate(`(() => {
        const key = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!key) return null;
        const eq = (JSON.parse(localStorage.getItem(key)) || {}).eq || {};
        return eq[Object.keys(eq)[0]] || null;
      })()`);
      if (!stored || stored.low !== 6 || stored.high !== -4.5) {
        throw new Error(`EQ should be part of the saved song, got ${JSON.stringify(stored)}`);
      }
    });

    step('FX panel: bypass dims the chip and its strip section but keeps showing the dialled value, and Reset clears every chip', async () => {
      await fresh();
      // Adds what it bypasses and dials it, instead of finding both left over
      // from the step before. Without a dialled value, "bypass does not hide
      // the real value" is being asserted about a default.
      await addFxEffect('EQ');
      await addFxEffect('Comp');
      await stepKnob('eq', 'Lo', 'ArrowUp', 12); // 0 -> 6.0dB at a 0.5 step
      await waitFor(`[...document.querySelector('.th-strip-section[data-key="eq"]').querySelectorAll('.th-knob')]
        .find(k => k.querySelector('.th-knob-label').textContent === 'Lo').querySelector('.th-knob-val').textContent === '6.0dB'`);
      // Bypass moved off the chip and onto the strip section head, so each
      // control exists once rather than on both surfaces.
      await cdp.evaluate(`document.querySelector('.th-strip-section[data-key="eq"] .th-fx-chip-bypass').click()`);
      const bypassedState = await cdp.evaluate(`(() => {
        const chip = [...(${fxPanelSel}).querySelectorAll('.th-fx-chip')].find(c => c.querySelector('.th-fx-chip-body').getAttribute('aria-label').split(', ').slice(1).join(', ') === 'EQ');
        const sec = document.querySelector('.th-strip-section[data-key="eq"]');
        return { chipDimmed: chip.classList.contains('bypassed'), secDimmed: sec.classList.contains('bypassed') };
      })()`);
      if (!bypassedState.chipDimmed || !bypassedState.secDimmed) {
        throw new Error(`bypass should dim both the chip and its strip section: ${JSON.stringify(bypassedState)}`);
      }
      const stillShown = await knobText('eq', 'Lo');
      if (stillShown !== '6.0dB') throw new Error(`bypass must not hide the real dialled value, Lo now reads ${stillShown}`);

      await cdp.evaluate(`(${fxPanelSel}).querySelector('.th-fx-reset').click()`);
      await waitFor(`(${fxPanelSel}).querySelectorAll('.th-fx-chip').length === 0`);
      // Re-adding EQ after Reset should start from default again.
      await addFxEffect('EQ');
      const backToDefault = await knobText('eq', 'Lo');
      if (backToDefault !== '0.0dB') throw new Error(`Reset should clear EQ's values, Lo now reads ${backToDefault}`);
      await cdp.evaluate(`(${fxPanelSel}).querySelector('.th-fx-reset').click()`);
      await waitFor(`(${fxPanelSel}).querySelectorAll('.th-fx-chip').length === 0`);
    });

    step('FX panel: the "+ Add effect" menu renders in the floating layer, not clipped by .daw', async () => {
      await fresh();
      // The bug this used to chase (a sibling track's header painting over
      // the menu inside .daw's own stacking context) can't happen any more
      // now that the menu is portaled to #floating-layer, a
      // document.body-level, position:fixed element with no ancestor
      // overflow box left to clip against. This checks that portal
      // relationship directly instead of re-deriving an overlap that no
      // longer has anything to overlap with. Reuses the already-reset
      // fxPanelSel track from the step above rather than reloading the
      // page, so the Froggy Hop song and every other step's state stays
      // intact for the steps that follow.
      await cdp.evaluate(`(${fxPanelSel}).querySelector('.th-fx-add-btn').click()`);
      await waitFor(`!!document.querySelector('.th-fx-add-menu')`);
      const result = await cdp.evaluate(`(() => {
        const menu = document.querySelector('.th-fx-add-menu');
        return {
          inLayer: menu.parentElement && menu.parentElement.id === 'floating-layer',
          position: getComputedStyle(menu).position,
        };
      })()`);
      if (!result.inLayer) throw new Error('the add-effect menu should be a direct child of #floating-layer');
      if (result.position !== 'fixed') throw new Error(`expected the add-effect menu to be position:fixed, got ${result.position}`);
      await cdp.evaluate(`(${fxPanelSel}).querySelector('.th-fx-add-btn').click()`); // close the menu back up
    });

    step('plays back for a moment with no errors', async () => {
      await fresh();
      const before = errors.length;
      await cdp.evaluate(`document.querySelector('#play').click()`);
      // Actually playing: without this a Play button that did nothing passed.
      await waitFor(`document.body.classList.contains('playing')`, 8000)
        .catch(() => { throw new Error('Play did not start playback'); });
      await new Promise((r) => setTimeout(r, 1200));
      // Stop, not a second Play: Play while playing is deliberately a no-op.
      await cdp.evaluate(`document.querySelector('#stop').click()`);
      await new Promise((r) => setTimeout(r, 100));
      if (errors.length > before) throw new Error('errors occurred during playback');
    });

    step('adds a track via the menu and undoes it', async () => {
      await fresh();
      // This step used to stop after adding — it never undid anything, so the
      // half its own name promised was untested. Found by counting assertions
      // per step rather than by reading: it had none at all.
      const ids = () => cdp.evaluate(`[...document.querySelectorAll('.track')].map(t => t.dataset.track)`);
      const before = await ids();
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`Array.from(document.querySelectorAll('#file-menu-panel button')).find(b => b.textContent.includes('Add track')).click()`);
      await waitFor(`document.querySelectorAll('.track').length === ${before.length} + 1`);
      const added = (await ids()).find((id) => !before.includes(id));
      if (!added) throw new Error('the new track has no id of its own');

      // Wait for the history to actually hold something: commitHistory() is
      // debounced, and on a fresh page the stack starts empty. Before this
      // step reset itself, the stack was full of whatever earlier steps had
      // done — so its undo may well have been undoing one of those instead.
      await waitFor(`!document.querySelector('#undo-btn').disabled`, 4000)
        .catch(() => { throw new Error('adding a track should put something on the undo stack'); });
      await cdp.evaluate(`document.querySelector('#undo-btn').click()`);
      await waitFor(`document.querySelectorAll('.track').length === ${before.length}`, 4000)
        .catch(() => { throw new Error('undo did not remove the added track'); });
      // The count coming back is not enough — undo has to restore the same
      // tracks, not merely the same number of them.
      const after = await ids();
      if (JSON.stringify(after) !== JSON.stringify(before)) {
        throw new Error(`undo should restore the same track list: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
      }
      if (after.includes(added)) throw new Error('the undone track is still there');
      // Undo rolls the *song* back, not just the track list, so this step now
      // hands the next one a different starting state than it used to — which
      // is exactly what broke the two steps after it on the first run. Reload
      // so what follows starts from a defined state rather than from whatever
      // this step happened to leave.
      await goto(APP_URL);
    });

    step('Pen: clicking a different pitch at the same time in a tonal track adds a chord tone, not a replacement', async () => {
      await fresh();
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      const hasLane = await cdp.evaluate(`!!document.querySelector('.track.active .lane')`);
      if (!hasLane) throw new Error('expected an active tonal track with a .lane element');
      await cdp.evaluate(`{
        const lane = document.querySelector('.track.active .lane');
        const rect = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + 20, clientY: rect.top + 20 }));
      }`);
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length === 1`);
      await cdp.evaluate(`{
        const lane = document.querySelector('.track.active .lane');
        const rect = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + 20, clientY: rect.top + 100 }));
      }`);
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length === 2`);
    });

    step('Note inspector: Add chord starts collapsed, and the inspector fits a small laptop even with the arpeggio presets showing', async () => {
      await withSelectedNote();
      // Expanded, the old pair of ten-button grids were 384px of a 745px
      // inspector, which pushed the panels below them off a 1366x768 screen.
      // The chord grid collapses by default behind Add chord and remembers the
      // choice; this must run before any other step discloses it. A collapsed
      // grid renders no buttons at all — element.click() would happily fire on
      // merely-hidden ones.
      await waitFor(`!!${CHORD_TOGGLE}`);
      const toggles = await cdp.evaluate(`document.querySelectorAll('.inspector .palette-toggle').length`);
      if (toggles !== 1) throw new Error(`expected one disclosure, Add chord, got ${toggles}`);
      const grids = await cdp.evaluate(`document.querySelectorAll('.inspector .preset-grid').length`);
      if (grids !== 0) throw new Error(`expected no preset grid on a plain note, ${grids} were open`);
      const collapsed = await cdp.evaluate(`${CHORD_TOGGLE}.getAttribute('aria-expanded')`);
      if (collapsed !== 'false') throw new Error('a collapsed Add chord should report aria-expanded="false"');
      // And the inspector fits without scrolling on a small laptop — measured
      // against that screen rather than a fixed pixel count, which only ever
      // passed because the suite's old 750px window hid the editor and every
      // height read zero. Measured twice: on a plain note, and with the
      // arpeggio presets showing, which they now do without being asked for.
      const measure = async (what) => {
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
        try {
          await new Promise((r) => setTimeout(r, 200));
          const fits = await cdp.evaluate(`(() => {
            const col = document.querySelector('.inspector-column');
            return { content: document.querySelector('.inspector').scrollHeight, visible: col.clientHeight };
          })()`);
          if (!(fits.visible > 0)) throw new Error('the inspector column has no height — it is not on screen to measure');
          if (fits.content > fits.visible) {
            throw new Error(`${what}: the inspector should fit a 1366x768 screen, ${fits.content}px of content in ${fits.visible}px`);
          }
        } finally {
          await cdp.send('Emulation.clearDeviceMetricsOverride', {});
        }
      };
      await measure('a plain note');
      await openPalette('arp');
      await measure('an arpeggio with its presets');
    });

    step('Note inspector: pitch movement is one visible choice, and the sound toggles are one group', async () => {
      await withSelectedNote();
      // Bend, Arpeggio and Glide (portamento) always replaced each other, but
      // two of them sat under Pitch and the third under Modulation, so turning
      // one on silently cleared another you could not see. They are one
      // choice now, and each one the others replace is visibly unchosen.
      const lead = () => cdp.evaluate(`(() => {
        const d = JSON.parse(localStorage.getItem('music-studio-autosave'));
        const n = d && window.__savedNotes(d, 'lead')[0];
        return n ? { bend: n.bend || null, arp: n.arp && n.arp.length ? n.arp.join(',') : null, porta: !!n.porta, freq: n.freq } : null;
      })()`);
      const waitLead = (cond) => waitFor(`(() => {
        const d = JSON.parse(localStorage.getItem('music-studio-autosave'));
        const n = d && window.__savedNotes(d, 'lead')[0];
        if (!n) return false;
        const bend = n.bend || null, arp = n.arp && n.arp.length ? n.arp.join(',') : null, porta = !!n.porta;
        return ${cond};
      })()`);
      const movement = () => cdp.evaluate(`(() => {
        const g = document.querySelector('.inspector [role="radiogroup"]');
        return g ? g.getAttribute('aria-label') + ': ' + [...g.querySelectorAll('[role="radio"]')]
          .map(b => b.textContent.trim() + (b.getAttribute('aria-checked') === 'true' ? '*' : '')).join(' ') : null;
      })()`);
      const fields = () => cdp.evaluate(`[...document.querySelectorAll('.inspector .insp-field > span:first-child')].map(s => s.textContent).join('|')`);
      const choose = (move) => cdp.evaluate(`document.querySelector('.inspector [data-move="${move}"]').click()`);
      const expectMovement = async (want, what) => {
        const got = await movement();
        if (got !== `Pitch movement: ${want}`) throw new Error(`${what}: the movement should read "${want}", got ${JSON.stringify(got)}`);
      };
      await expectMovement('None* Bend Arpeggio Glide', 'a plain note');
      // Modulation and Texture/FX are one Sound group; Duty (a square track's
      // pulse width) is timbre, so it moved there from Pitch. Chord is no
      // panel of its own any more.
      const layout = await cdp.evaluate(`(() => {
        const panels = [...document.querySelectorAll('.inspector .insp-panel')];
        const sound = panels.find(p => p.querySelector('.insp-cap')?.textContent === 'Sound');
        return {
          caps: panels.map(p => p.querySelector('.insp-cap')?.textContent).join('|'),
          toggles: sound ? [...sound.querySelectorAll('.fx-toggle')].map(b => b.textContent.trim()).join(' ') : null,
          duty: !!(sound && sound.querySelector('select')),
        };
      })()`);
      if (layout.caps !== 'Selected note|Pitch|Sound') throw new Error(`the panels should be Selected note, Pitch and Sound: ${layout.caps}`);
      if (layout.toggles !== 'Vibrato Tremolo Bitcrush Echo Chorus Reverb' || !layout.duty) {
        throw new Error(`Sound should hold the six toggles and a square track's Duty: ${JSON.stringify(layout)}`);
      }
      if ((await fields()) !== 'Velocity|Pan|Duty cycle') throw new Error(`a plain note shows no Bend or Arpeggio field: ${await fields()}`);
      // Each choice starts from something audible and clears the other two.
      await choose('bend');
      await waitLead(`bend && !arp && !porta`);
      await expectMovement('None Bend* Arpeggio Glide', 'after choosing Bend');
      const n = await lead();
      if (Math.abs(n.bend - n.freq * Math.pow(2, 2 / 12)) > 0.02) throw new Error(`Bend should start two semitones up: ${JSON.stringify(n)}`);
      if ((await fields()) !== 'Velocity|Pan|Bend (semitones)|Duty cycle') throw new Error(`Bend shows only its own field: ${await fields()}`);
      await choose('arp');
      await waitLead(`arp === '4,7' && !bend && !porta`);
      await expectMovement('None Bend Arpeggio* Glide', 'after choosing Arpeggio');
      if ((await fields()) !== 'Velocity|Pan|Arpeggio|Duty cycle') throw new Error(`Arpeggio shows only its own field: ${await fields()}`);
      const presets = await cdp.evaluate(`document.querySelectorAll('.inspector .preset-grid button[data-arp]').length`);
      if (presets !== 10) throw new Error(`the arpeggio presets show with Arpeggio, without being disclosed: ${presets}`);
      await choose('porta');
      await waitLead(`porta && !arp && !bend`);
      await expectMovement('None Bend Arpeggio Glide*', 'after choosing Glide');
      await choose('none');
      await waitLead(`!porta && !arp && !bend`);
      await expectMovement('None* Bend Arpeggio Glide', 'after choosing None');
      // Emptying a movement's own value is choosing None.
      await choose('bend');
      await waitLead(`bend && !arp && !porta`);
      await cdp.evaluate(`(() => {
        const f = [...document.querySelectorAll('.inspector .insp-field')].find(x => x.textContent.includes('Bend'));
        const input = f.querySelector('input');
        input.value = '0';
        input.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitLead(`!bend && !arp && !porta`);
      await expectMovement('None* Bend Arpeggio Glide', 'after setting Bend to 0');
      // A note carrying more than one (a file written by hand, or before they
      // excluded each other) shows the one playback uses: glide, then arpeggio.
      const draft = await cdp.evaluate(`JSON.parse(localStorage.getItem('music-studio-autosave'))`);
      const clips = draft.tracks.lead;
      const note = Array.isArray(clips[0] && clips[0].notes) ? clips[0].notes[0] : clips[0];
      Object.assign(note, { arp: [4, 7], porta: true, bend: null });
      draft.songName = 'Two movements';
      await cdp.evaluate(`(() => {
        const input = document.getElementById('load-file-input');
        const f = new File([${JSON.stringify(JSON.stringify(draft))}], 'two.json', { type: 'application/json' });
        const dt = new DataTransfer(); dt.items.add(f);
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitFor(`document.querySelector('#song-name-display').textContent === 'Two movements'`);
      await cdp.evaluate(`document.querySelector('.track[data-kind="pitch"] .lane .note').click()`);
      await waitFor(`!!document.querySelector('.inspector [role="radiogroup"]')`);
      await expectMovement('None Bend Arpeggio Glide*', 'a note carrying both an arpeggio and a glide');
    });

    step('Note inspector: the maj chord button adds two real notes and multi-selects the whole chord', async () => {
      await withSelectedNote();
      await waitFor(`!!${CHORD_TOGGLE}`);
      await openPalette('chord');
      await cdp.evaluate(`
        document.querySelector('.preset-grid button[data-chord="maj"]').click();
      `);
      // Root plus two chord tones. This read `=== 4` while the lane also held
      // a note from an earlier step: the count was calibrated to inherited
      // state rather than to what the button does.
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length === 3`);
      const multiCount = await cdp.evaluate(`document.querySelectorAll('.track.active .lane .note.multi-selected').length`);
      if (multiCount !== 3) throw new Error(`expected 3 notes multi-selected as the chord group, got ${multiCount}`);
      // No single note is selected any more, so the column falls back to the
      // active track's FX strip (or the empty placeholder on a narrow layout).
      // Either way the *note* panel must be gone — that is what this asserts,
      // rather than the specific thing that replaced it.
      const noteePanelGone = await cdp.evaluate(`!document.querySelector('.inspector .insp-panel .fx-toggle')`);
      if (!noteePanelGone) throw new Error('expected the single-note inspector to close after the chord is selected as a group');
    });

    step('Chord buttons: re-running on the same root adds nothing (no stacked duplicates)', async () => {
      await withSelectedNote();
      // The palettes are collapsed by default and render no buttons while
      // closed, so a step that clicks one has to open it — and build the chord
      // it is about to ask for again, rather than inheriting one.
      await openPalette('chord');
      await cdp.evaluate(`document.querySelector('.preset-grid button[data-chord="maj"]').click()`);
      await waitFor(`document.querySelectorAll('.track.active .lane .note.multi-selected').length === 3`);
      // The chord tones from the previous step are already there, so asking
      // for the same chord again must be a no-op rather than stacking exact
      // duplicates on top of them. Done here, before the pitch-window pan
      // below, so every note is still inside the visible window — a note
      // scrolled outside it renders at a clamped row (renderPitchTrack's
      // `Math.max(0, Math.min(pitchCount - 1, ...))`), which would make two
      // different pitches share one style.top and break the comparison.
      // The chord group is multi-selected; its root is the lowest pitch of
      // the three, i.e. the largest style.top.
      await cdp.evaluate(`{
        const chord = Array.from(document.querySelectorAll('.track.active .lane .note.multi-selected'));
        chord.sort((a, b) => parseFloat(b.style.top) - parseFloat(a.style.top))[0].click();
      }`);
      await waitFor(`!!${CHORD_TOGGLE}`);
      const before = await cdp.evaluate(`document.querySelectorAll('.track.active .lane .note').length`);
      await openPalette('chord');
      await cdp.evaluate(`
        document.querySelector('.preset-grid button[data-chord="maj"]').click();
      `);
      await new Promise((r) => setTimeout(r, 150));
      const after = await cdp.evaluate(`document.querySelectorAll('.track.active .lane .note').length`);
      if (after !== before) throw new Error(`expected the repeat chord to be a no-op, got ${before} -> ${after} notes`);
    });

    step('Chord buttons at the pitch ceiling: root survives, nothing is deleted', async () => {
      await fresh();
      // Push the pitch window's auto-fit all the way up first (a big
      // negative-deltaY wheel scroll pans toward higher pitches, clamped at
      // MIDI_MAX) so a click near the very top row lands on the instrument's
      // actual ceiling — otherwise the auto-fit window for whatever notes
      // this track happens to hold wouldn't reliably reach MIDI_MAX, and the
      // "+4/+7 clamps back to the root" case below wouldn't reproduce.
      await cdp.evaluate(`{
        const lane = document.querySelector('.track.active .lane');
        const rect = lane.getBoundingClientRect();
        lane.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -100000, clientX: rect.left + 10, clientY: rect.top + 10 }));
      }`);
      // The wheel pans the window on the next animation frame. A fixed 100ms
      // was enough on its own but not deep into a full run, where the first
      // frames after a reload come late: the click landed on the window
      // before the pan (D#5) and the step read as a leak between steps.
      await waitFor(`(document.querySelector('.track.active [data-midi]') || {}).dataset?.midi === '96'`)
        .catch(() => { throw new Error('the wheel scroll never panned the active lane up to C7'); });
      await cdp.evaluate(`{
        const lane = document.querySelector('.track.active .lane');
        const rect = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + 60, clientY: rect.top + 5 }));
      }`);
      // The root sits on row 0 here, the one row the render clamp can't
      // ambiguate (notes panned out of view clamp to the *bottom* row), so
      // its style.top/left pair identifies it reliably without reaching into
      // the app's module-private state.
      const rootKey = `(n => n.style.top + '|' + n.style.left)`;
      const before = await cdp.evaluate(`(() => {
        const root = document.querySelector('.track.active .lane .note.selected');
        return { count: document.querySelectorAll('.track.active .lane .note').length, rootKey: root ? ${rootKey}(root) : null };
      })()`);
      if (!before.rootKey) throw new Error('expected the just-placed note to be the selected root');
      // The setup has to have reached the ceiling, or a maj chord adds its two
      // tones like anywhere else and every check below passes untested.
      const rootLabel = await cdp.evaluate(`document.querySelector('.track.active .lane .note.selected').getAttribute('aria-label')`);
      if (!/^C7(,|$)/.test(rootLabel)) throw new Error(`the root should sit on the ceiling (C7, MIDI_MAX), it is "${rootLabel}"`);
      await waitFor(`!!${CHORD_TOGGLE}`);
      await openPalette('chord');
      await cdp.evaluate(`
        document.querySelector('.preset-grid button[data-chord="maj"]').click();
      `);
      await new Promise((r) => setTimeout(r, 150));
      const after = await cdp.evaluate(`(() => {
        const keys = Array.from(document.querySelectorAll('.track.active .lane .note')).map(${rootKey});
        return { count: keys.length, keys };
      })()`);
      // At the ceiling both +4 and +7 clamp back onto the root's own pitch, so
      // there is no chord to add and the click is a no-op — what must never
      // happen is the root (or any other note) being deleted on the way, or
      // a duplicate being stacked on the root's own pitch.
      if (!after.keys.includes(before.rootKey)) {
        throw new Error(`the root note was deleted by a chord button (root at ${before.rootKey} is gone)`);
      }
      if (after.keys.filter((k) => k === before.rootKey).length !== 1) {
        throw new Error(`a chord button stacked a duplicate on the root's own pitch (${before.rootKey})`);
      }
      if (after.count !== before.count) {
        throw new Error(`at the ceiling the chord button is a no-op, but the note count went ${before.count} -> ${after.count}`);
      }
    });

    step('Chord presets: every voicing is offered, and a 7th adds all three tones', async () => {
      await withSelectedNote();
      // The other chord steps only exercise `maj` (two tones). A seventh is the
      // three-tone shape, and the power chord the one-tone shape, so check the
      // table is fully wired and that a longer interval list lands correctly.
      // Opened here: it used to pass only because an earlier step left the
      // palette open in localStorage, and fresh() clears that now.
      await openPalette('chord');
      const labels = await cdp.evaluate(`Array.from(document.querySelectorAll('.preset-grid button[data-chord]')).map(b => b.dataset.chord)`);
      const expected = ['5', 'maj', 'min', 'dim', 'aug', 'sus2', 'sus4', '7', 'maj7', 'm7'];
      if (labels.join(',') !== expected.join(',')) {
        throw new Error(`chord presets should be ${expected.join(',')}, got ${labels.join(',')}`);
      }
      if (!await cdp.evaluate(`Array.from(document.querySelectorAll('.preset-grid button[data-chord]')).every(b => b.title.length > 0)`)) {
        throw new Error('every chord button needs a tooltip — the labels alone are abbreviations');
      }
      // Fresh track so the root's own column is empty and the lane's pitch
      // window is not panned; rows are then a direct read of the intervals.
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`Array.from(document.querySelectorAll('#file-menu-panel button')).find(b => b.textContent.trim().startsWith('Add track')).click()`);
      await new Promise((r) => setTimeout(r, 350));
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`{
        const lane = document.querySelector('.track.active .lane');
        const rect = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + 100, clientY: rect.top + 120 }));
      }`);
      await new Promise((r) => setTimeout(r, 250));
      const col = await cdp.evaluate(`(() => { const s = document.querySelector('.track.active .lane .note.selected'); return s ? s.style.left : null; })()`);
      if (!col) throw new Error('expected the placed note to be selected');
      await openPalette('chord');
      await cdp.evaluate(`document.querySelector('.preset-grid button[data-chord="maj7"]').click()`);
      await new Promise((r) => setTimeout(r, 300));
      // ROW_H is 11px per semitone; measure upward from the lowest note.
      const offsets = await cdp.evaluate(`(() => {
        const tops = Array.from(document.querySelectorAll('.track.active .lane .note'))
          .filter(n => n.style.left === ${JSON.stringify(col)})
          .map(n => parseFloat(n.style.top)).sort((a, b) => b - a);
        return tops.map(t => Math.round((tops[0] - t) / 11));
      })()`);
      if (offsets.join(',') !== '0,4,7,11') {
        throw new Error(`maj7 should voice root/+4/+7/+11 semitones, got ${offsets.join(',')}`);
      }
    });

    step('Arpeggio presets: same palette as Chord, writing intervals into the note', async () => {
      await fresh();
      // Both rows read CHORD_PRESETS, so they must offer the same voicings —
      // but an arpeggio only rewrites this one note's `arp` list rather than
      // adding notes, and the Arpeggio field is where that shows up.
      //
      // Select a note before comparing: the previous step ends on a chord
      // button, which multi-selects the new group and so closes the single-note
      // inspector. Reading the two palettes with no inspector rendered would
      // compare one empty list against another and pass for the wrong reason.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`{
        const lane = document.querySelector('.track.active .lane');
        const rect = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + 300, clientY: rect.top + 120 }));
      }`);
      await waitFor(`!!document.querySelector('.track.active .lane .note.selected')`);
      await openPalette('arp');
      await openPalette('chord');
      const arpLabels = await cdp.evaluate(`Array.from(document.querySelectorAll('.preset-grid button[data-arp]')).map(b => b.dataset.arp)`);
      const chordLabels = await cdp.evaluate(`Array.from(document.querySelectorAll('.preset-grid button[data-chord]')).map(b => b.dataset.chord)`);
      if (!arpLabels.length) throw new Error('no Arpeggio presets rendered — is a note selected?');
      if (arpLabels.join(',') !== chordLabels.join(',')) {
        throw new Error(`Arpeggio and Chord rows should offer the same voicings — arp [${arpLabels}] vs chord [${chordLabels}]`);
      }
      if (!await cdp.evaluate(`Array.from(document.querySelectorAll('.preset-grid button[data-arp]')).every(b => b.title.length > 0)`)) {
        throw new Error('every arpeggio button needs a tooltip — the labels alone are abbreviations');
      }
      const notesBefore = await cdp.evaluate(`document.querySelectorAll('.track.active .lane .note').length`);
      await cdp.evaluate(`document.querySelector('.preset-grid button[data-arp="m7"]').click()`);
      await new Promise((r) => setTimeout(r, 300));
      const arpValue = await cdp.evaluate(`(() => {
        const f = Array.from(document.querySelectorAll('.insp-field')).find(x => x.textContent.includes('Arpeggio'));
        return f ? f.querySelector('input').value : null;
      })()`);
      if (arpValue !== '3,7,10') throw new Error(`m7 should write 3,7,10 into the Arpeggio field, got ${arpValue}`);
      // An arpeggio is one note sweeping — unlike the Chord row it must not add any.
      const notesAfter = await cdp.evaluate(`document.querySelectorAll('.track.active .lane .note').length`);
      if (notesAfter !== notesBefore) {
        throw new Error(`an arpeggio preset should not add notes (${notesBefore} -> ${notesAfter})`);
      }
      const badged = await cdp.evaluate(`!!document.querySelector('.track.active .lane .note .arp-badge')`);
      if (!badged) throw new Error('expected the arpeggiated note to show its ♪ badge');
    });

    step('Eraser: deleting a note does not move the selection to a different note', async () => {
      await fresh();
      // state.selected used to be an index, so removing an earlier note
      // shifted it and silently re-pointed the inspector at another note.
      // Runs on its own freshly added track so earlier steps' notes (and the
      // ceiling step's panned pitch window, where off-screen notes render at a
      // clamped row and several can share one style.top) can't confuse the
      // identity comparison below.
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`Array.from(document.querySelectorAll('#file-menu-panel button')).find(b => b.textContent.includes('Add track')).click()`);
      await new Promise((r) => setTimeout(r, 300));
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      // Identify notes by column (style.left) alone, NOT by pitch row: removing
      // a note re-fits the lane's pitch window, which shifts every remaining
      // note's style.top even though nothing about them changed. A note's
      // column is unaffected by a deletion, so it stays a valid identity here.
      const key = `(n => n.style.left)`;
      const byColumn = `(() => { const n = Array.from(document.querySelectorAll('.track.active .lane .note'));
        n.sort((a, b) => parseFloat(a.style.left) - parseFloat(b.style.left)); return n; })()`;
      // Place four notes left-to-right, so array order matches column order.
      // Four, not three: the selected index has to stay *in bounds* after the
      // deletion for the bug to be visible. Selecting the last of three would
      // leave a stale index past the end, which renders as no selection at all
      // — indistinguishable from the acceptable "selection cleared" outcome.
      for (const [dx, dy] of [[20, 30], [120, 50], [220, 70], [320, 90]]) {
        await cdp.evaluate(`{
          const lane = document.querySelector('.track.active .lane');
          const rect = lane.getBoundingClientRect();
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + ${dx}, clientY: rect.top + ${dy} }));
        }`);
        await new Promise((r) => setTimeout(r, 180));
      }
      const columns = await cdp.evaluate(`${byColumn}.map(${key})`);
      if (columns.length !== 4) throw new Error(`expected 4 notes on the fresh track, got ${columns.length}`);
      if (new Set(columns).size !== 4) throw new Error(`expected 4 distinct columns, got ${columns.join(', ')}`);
      // Select the third note, then erase the first (index 0) — the stale index
      // would then land on the fourth.
      const selected = await cdp.evaluate(`(() => { const n = ${byColumn}; n[2].click(); return ${key}(n[2]); })()`);
      await new Promise((r) => setTimeout(r, 150));
      const before = await cdp.evaluate(`(() => { const s = document.querySelector('.track.active .lane .note.selected'); return s ? ${key}(s) : null; })()`);
      if (before !== selected) throw new Error(`clicking a note did not select it (wanted ${selected}, got ${before})`);
      await cdp.evaluate(`document.querySelector('[data-tool="eraser"]').click()`);
      await new Promise((r) => setTimeout(r, 100));
      await cdp.evaluate(`${byColumn}[0].click()`);
      await new Promise((r) => setTimeout(r, 200));
      const after = await cdp.evaluate(`(() => { const s = document.querySelector('.track.active .lane .note.selected'); return s ? ${key}(s) : null; })()`);
      // Following the same note is right; clearing would be acceptable too —
      // silently landing on a *different* note is the bug.
      if (after !== null && after !== selected) {
        throw new Error(`the selection jumped to a different note after erasing another (was ${selected}, now ${after})`);
      }
    });

    step('Rhythm: placing a hit keeps the other rows in that column', async () => {
      await fresh();
      // The rhythm counterpart of the same-pitch rule for notes: only a hit of
      // the same *type* in a column is a duplicate. Filtering on start alone
      // wiped the whole column, making kick+hi-hat on one beat unplaceable.
      // Assert *what is in the column*, not how many hits the lane has. The
      // count-only version could come out right for the wrong reason: against a
      // build where hitsConflict ignores the drum type — the exact bug this
      // step exists to catch — it passed inside the suite, while running the
      // same sequence from a clean page failed as it should. Which of those
      // you get depends on the state the previous steps happened to leave, and
      // a reload here is not the answer either: it strips the state the steps
      // *after* this one inherit, and two of them then failed instead.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      const rhythmLane = `document.querySelector('.track[data-kind="rhythm"] .lane')`;
      const hasLane = await cdp.evaluate(`!!${rhythmLane}`);
      if (!hasLane) throw new Error('expected a rhythm track lane');
      await cdp.evaluate(`${rhythmLane}.click()`); // make the rhythm track active
      await new Promise((r) => setTimeout(r, 150));
      const clickRow = (yOffset) => cdp.evaluate(`{
        const lane = ${rhythmLane};
        const rect = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + 200, clientY: rect.top + ${yOffset} }));
      }`);
      // Name the hits rather than count them: "two hits exist" is satisfied by
      // the wrong two, which is how a count-only assertion can pass against a
      // build that wipes the column.
      const hitNames = `[...document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit')].map(h => (h.getAttribute('aria-label') || '?').split(',')[0]).sort().join('+')`;
      const countHits = `document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length`;
      // Every hit names its own drum, bar and beat ("Kick, bar 2 beat 1"), so
      // group by the position part rather than by pixels — a hit block's rect
      // is not a reliable way to ask "which column is this in".
      const labels = `[...${rhythmLane}.querySelectorAll('.hit')].map(h => h.getAttribute('aria-label') || '?')`;
      const drumsAt = (all, where) => all
        .filter((l) => l.split(',').slice(1).join(',').trim() === where)
        .map((l) => l.split(',')[0].trim()).sort().join('+');
      const start = await cdp.evaluate(countHits);
      const before = await cdp.evaluate(labels);
      await clickRow(8);   // row 0 — kick
      await new Promise((r) => setTimeout(r, 200));
      const afterFirst = await cdp.evaluate(countHits);
      if (afterFirst !== start + 1) throw new Error(`expected one hit to be added, got ${start} -> ${afterFirst}`);
      const afterKick = await cdp.evaluate(labels);
      const kick = afterKick.find((l) => /^Kick/.test(l) && !before.includes(l));
      if (!kick) throw new Error(`the click should have added a kick, lane holds ${JSON.stringify(afterKick)}`);
      const where = kick.split(',').slice(1).join(',').trim();
      await clickRow(25);  // row 1 — snare, same column
      await new Promise((r) => setTimeout(r, 200));
      const both = drumsAt(await cdp.evaluate(labels), where);
      if (!/Kick/.test(both) || !/Snare/.test(both)) {
        throw new Error(`${where} must hold both the kick and the snare, holds ${JSON.stringify(both)}`);
      }
      // Re-clicking the same row+column must still replace, not stack.
      await clickRow(8);
      await new Promise((r) => setTimeout(r, 200));
      const afterRepeat = await cdp.evaluate(countHits);
      if (afterRepeat !== start + 2) {
        throw new Error(`re-placing the same hit type stacked a duplicate (${start + 2} -> ${afterRepeat})`);
      }

      // Same rule on drop: dragging a hit into an occupied column must displace
      // only a hit of its own type, not clear the whole column.
      await cdp.evaluate(`document.querySelector('[data-tool="grab"]').click()`);
      await new Promise((r) => setTimeout(r, 150));
      const dragged = await cdp.evaluate(`(() => {
        const hits = Array.from(document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit'));
        const snare = hits.find((h) => h.className.includes('snare'));
        if (!snare) return false;
        const r = snare.getBoundingClientRect();
        const opts = { bubbles: true, pointerId: 1, clientX: r.left + 3, clientY: r.top + 3 };
        snare.dispatchEvent(new PointerEvent('pointerdown', opts));
        window.dispatchEvent(new PointerEvent('pointermove', { ...opts, clientX: r.left + 3 - 64 }));
        window.dispatchEvent(new PointerEvent('pointerup', { ...opts, clientX: r.left + 3 - 64 }));
        return true;
      })()`);
      if (!dragged) throw new Error('expected a snare hit to drag');
      await new Promise((r) => setTimeout(r, 300));
      const afterDrag = await cdp.evaluate(countHits);
      if (afterDrag !== start + 2) {
        throw new Error(`dragging a hit into another row's column destroyed it (${afterRepeat} -> ${afterDrag})`);
      }
    });

    // Both steps below run on a rhythm track added here: the song's own rhythm
    // lane already holds hundreds of hits, so a marquee over it would sweep up
    // unrelated ones and the counts would mean nothing. A fresh track starts
    // empty and is made active by addRhythmTrack().
    step('Rhythm: pasting a stacked kick+snare keeps both hits', async () => {
      await fresh();
      // The clipboard path keyed hits on their column alone, so one row of a
      // copied stack was dropped and the landing column's other rows cleared.
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`Array.from(document.querySelectorAll('#file-menu-panel button')).find(b => b.textContent.includes('Add rhythm track')).click()`);
      await new Promise((r) => setTimeout(r, 350));
      const lane = `document.querySelector('.track.active .lane')`;
      const countHits = `document.querySelectorAll('.track.active .lane .hit').length`;
      if (await cdp.evaluate(countHits) !== 0) throw new Error('expected the new rhythm track to start empty');
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      for (const y of [8, 25]) {
        await cdp.evaluate(`{
          const l = ${lane};
          const rect = l.getBoundingClientRect();
          l.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + 200, clientY: rect.top + ${y} }));
        }`);
        await new Promise((r) => setTimeout(r, 180));
      }
      const before = await cdp.evaluate(countHits);
      if (before !== 2) throw new Error(`expected a two-row stack, got ${before} hits`);
      await cdp.evaluate(`document.querySelector('[data-tool="grab"]').click()`);
      await new Promise((r) => setTimeout(r, 150));
      await cdp.evaluate(`{
        const l = ${lane};
        const rect = l.getBoundingClientRect();
        const o = { bubbles: true, pointerId: 21, clientY: rect.top + 40 };
        l.dispatchEvent(new PointerEvent('pointerdown', { ...o, clientX: rect.left + 180 }));
        window.dispatchEvent(new PointerEvent('pointermove', { ...o, clientX: rect.left + 230 }));
        window.dispatchEvent(new PointerEvent('pointerup', { ...o, clientX: rect.left + 230 }));
      }`);
      await new Promise((r) => setTimeout(r, 250));
      const picked = await cdp.evaluate(`document.querySelectorAll('.track.active .lane .hit.multi-selected').length`);
      if (picked !== 2) throw new Error(`expected the marquee to select both hits, got ${picked}`);
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }))`);
      await new Promise((r) => setTimeout(r, 150));
      await cdp.evaluate(`{
        const t = document.querySelector('.timeline');
        const rect = t.getBoundingClientRect();
        t.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 22, clientX: rect.left + 600, clientY: rect.top + 5 }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 22, clientX: rect.left + 600, clientY: rect.top + 5 }));
      }`);
      await new Promise((r) => setTimeout(r, 250));
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true }))`);
      await new Promise((r) => setTimeout(r, 350));
      const after = await cdp.evaluate(countHits);
      if (after !== before + 2) {
        throw new Error(`pasting a two-row stack should add both hits (${before} -> ${before + 2}), got ${after}`);
      }
    });

    step('Paste keeps a copied group\'s velocity and pan, not just its notes', async () => {
      await fresh();
      // Two notes on the Lead track, one given a quieter velocity and a pan
      // through the note inspector before the pair is copied as a group.
      // pasteClipboard()'s rhythm branch used to rebuild each pasted hit as a
      // bare {start, type}, silently dropping vel/pan even though
      // copySelection() had already copied them onto the clipboard — this
      // covers both track kinds so that regression (and its tonal-note
      // sibling, which the paste code already handled correctly) stay caught.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-kind="pitch"] .lane');
        const r = lane.getBoundingClientRect();
        for (const x of [40, 120]) {
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + x, clientY: r.top + 40 }));
        }
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="pitch"] .lane .note').length === 2`);
      // Select the earlier note alone to reach its inspector and give it a
      // non-default velocity and pan. Plain click only selects while the pen
      // tool is active (see the note click handler), so the pen tool stays on.
      await cdp.evaluate(`(() => {
        const notes = [...document.querySelectorAll('.track[data-kind="pitch"] .lane .note')]
          .sort((a, b) => parseFloat(a.style.left) - parseFloat(b.style.left));
        notes[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
      })()`);
      await waitFor(`document.querySelectorAll('#inspector .insp-field input[type=range]').length >= 2`);
      await cdp.evaluate(`(() => {
        const [vel, pan] = document.querySelectorAll('#inspector .insp-field input[type=range]');
        vel.value = 0.4; vel.dispatchEvent(new Event('input', { bubbles: true })); vel.dispatchEvent(new Event('change', { bubbles: true }));
        pan.value = 0.6; pan.dispatchEvent(new Event('input', { bubbles: true })); pan.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await new Promise((r) => setTimeout(r, 200));

      // Multi-select both notes and copy the group.
      await cdp.evaluate(`(() => {
        const notes = [...document.querySelectorAll('.track[data-kind="pitch"] .lane .note')]
          .sort((a, b) => parseFloat(a.style.left) - parseFloat(b.style.left));
        notes[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
        notes[1].dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="pitch"] .lane .note.multi-selected').length === 2`);
      const beforePasteLefts = await cdp.evaluate(`[...document.querySelectorAll('.track[data-kind="pitch"] .lane .note')]
        .map((n) => parseFloat(n.style.left))`);
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }))`);
      await new Promise((r) => setTimeout(r, 150));

      // Move the playhead well past both notes, then paste.
      await cdp.evaluate(`(() => {
        const t = document.querySelector('.timeline');
        const rect = t.getBoundingClientRect();
        t.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 30, clientX: rect.left + 600, clientY: rect.top + 5 }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 30, clientX: rect.left + 600, clientY: rect.top + 5 }));
      })()`);
      await new Promise((r) => setTimeout(r, 150));
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true }))`);
      // Read straight off the DOM rather than the (debounced, and never fired
      // by paste itself) autosave draft: velocity is drawn as opacity
      // (renderPitchTrack) and pan is in the note's own aria-label. Identify
      // the pasted pair by which columns are new, rather than assuming they
      // land to the right of both originals — the playhead click's column
      // depends on colPx/LANE_ORIGIN, which this step doesn't know.
      await waitFor(`document.querySelectorAll('.track[data-kind="pitch"] .lane .note').length === 4`);
      const domNotes = await cdp.evaluate(`[...document.querySelectorAll('.track[data-kind="pitch"] .lane .note')]
        .map((n) => ({ left: parseFloat(n.style.left), opacity: parseFloat(n.style.opacity), label: n.getAttribute('aria-label') }))`);
      const beforeSet = new Set(beforePasteLefts);
      const pastedNotes = domNotes.filter((n) => !beforeSet.has(n.left));
      if (pastedNotes.length !== 2) {
        throw new Error(`expected exactly two pasted notes: ${JSON.stringify({ domNotes, beforePasteLefts })}`);
      }
      if (!pastedNotes.some((n) => n.opacity < 0.95)) {
        throw new Error(`pasting a group should keep a copied note's velocity, got ${JSON.stringify(pastedNotes)}`);
      }
      if (!pastedNotes.some((n) => / pan /.test(n.label))) {
        throw new Error(`pasting a group should keep a copied note's pan, got ${JSON.stringify(pastedNotes)}`);
      }

      // Same regression, on rhythm hits: a fresh rhythm track (the song's own
      // kit lane could already hold hundreds of hits) with two stacked hits,
      // one given a non-default velocity and pan through its inspector.
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`Array.from(document.querySelectorAll('#file-menu-panel button')).find(b => b.textContent.includes('Add rhythm track')).click()`);
      await new Promise((r) => setTimeout(r, 350));
      const rLane = `document.querySelector('.track.active .lane')`;
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      for (const y of [8, 25]) {
        await cdp.evaluate(`{
          const l = ${rLane};
          const rect = l.getBoundingClientRect();
          l.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + 200, clientY: rect.top + ${y} }));
        }`);
        await new Promise((r) => setTimeout(r, 180));
      }
      await waitFor(`${rLane}.querySelectorAll('.hit').length === 2`);
      // Plain click only selects while the pen tool is active, same as notes.
      await cdp.evaluate(`${rLane}.querySelector('.hit').dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
      await waitFor(`document.querySelectorAll('#inspector .insp-field input[type=range]').length >= 2`);
      await cdp.evaluate(`(() => {
        const [vel, pan] = document.querySelectorAll('#inspector .insp-field input[type=range]');
        vel.value = 0.4; vel.dispatchEvent(new Event('input', { bubbles: true })); vel.dispatchEvent(new Event('change', { bubbles: true }));
        pan.value = 0.6; pan.dispatchEvent(new Event('input', { bubbles: true })); pan.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await new Promise((r) => setTimeout(r, 200));
      // The marquee drag below needs the grab tool.
      await cdp.evaluate(`document.querySelector('[data-tool="grab"]').click()`);
      await cdp.evaluate(`{
        const l = ${rLane};
        const rect = l.getBoundingClientRect();
        const o = { bubbles: true, pointerId: 31, clientY: rect.top + 40 };
        l.dispatchEvent(new PointerEvent('pointerdown', { ...o, clientX: rect.left + 180 }));
        window.dispatchEvent(new PointerEvent('pointermove', { ...o, clientX: rect.left + 230 }));
        window.dispatchEvent(new PointerEvent('pointerup', { ...o, clientX: rect.left + 230 }));
      }`);
      await new Promise((r) => setTimeout(r, 250));
      await waitFor(`${rLane}.querySelectorAll('.hit.multi-selected').length === 2`);
      const beforePasteHitLefts = await cdp.evaluate(`[...${rLane}.querySelectorAll('.hit')].map((h) => parseFloat(h.style.left))`);
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true }))`);
      await new Promise((r) => setTimeout(r, 150));
      await cdp.evaluate(`{
        const t = document.querySelector('.timeline');
        const rect = t.getBoundingClientRect();
        t.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 32, clientX: rect.left + 600, clientY: rect.top + 5 }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 32, clientX: rect.left + 600, clientY: rect.top + 5 }));
      }`);
      await new Promise((r) => setTimeout(r, 150));
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true }))`);
      // hitAriaLabel() carries both velocity and pan as text, so the DOM alone
      // is enough here too — no need to wait on the autosave draft. Identify
      // the pasted pair by which columns are new (see the note-paste block
      // above for why "the last two by position" isn't safe to assume).
      await waitFor(`${rLane}.querySelectorAll('.hit').length === 4`);
      const domHits = await cdp.evaluate(`[...${rLane}.querySelectorAll('.hit')]
        .map((h) => ({ left: parseFloat(h.style.left), label: h.getAttribute('aria-label') }))`);
      const beforeHitSet = new Set(beforePasteHitLefts);
      const pastedHits = domHits.filter((h) => !beforeHitSet.has(h.left));
      if (pastedHits.length !== 2) {
        throw new Error(`expected exactly two pasted hits: ${JSON.stringify({ domHits, beforePasteHitLefts })}`);
      }
      if (!pastedHits.some((h) => /velocity/.test(h.label))) {
        throw new Error(`pasting a group should keep a copied hit's velocity, got ${JSON.stringify(pastedHits)}`);
      }
      if (!pastedHits.some((h) => / pan /.test(h.label))) {
        throw new Error(`pasting a group should keep a copied hit's pan, got ${JSON.stringify(pastedHits)}`);
      }
    });

    step('Adding a track does not carry the previous track\'s selection into it', async () => {
      await fresh();
      // state.multiSelected is scoped to the active track, but addTrack() set
      // state.activeTrack directly and setActive() then early-returned, so the
      // old track's group stayed selected — and the next nudge copied those
      // items into the new track.
      // Makes its own multi-selection. It used to rely on the hits pasted by
      // the step before still being selected, so what it tested depended on
      // which step ran in front of it.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-kind="pitch"] .lane');
        const r = lane.getBoundingClientRect();
        for (let i = 0; i < 3; i++) {
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 40 + i * 60, clientY: r.top + 40 }));
        }
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="pitch"] .lane .note').length === 3`);
      await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-kind="pitch"] .lane');
        [...lane.querySelectorAll('.note')].forEach((n, i) => {
          n.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: i > 0 }));
        });
      })()`);
      const selected = `document.querySelectorAll('.hit.multi-selected, .note.multi-selected').length`;
      await waitFor(`${selected} > 0`, 3000)
        .catch(() => { throw new Error('this step needs a multi-selection of its own to work with'); });
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`Array.from(document.querySelectorAll('#file-menu-panel button')).find(b => b.textContent.trim().startsWith('Add track')).click()`);
      await new Promise((r) => setTimeout(r, 350));
      const afterAdd = await cdp.evaluate(selected);
      if (afterAdd !== 0) throw new Error(`adding a track kept ${afterAdd} item(s) selected from the previous track`);
      const notesBefore = await cdp.evaluate(`document.querySelectorAll('.track.active .lane .note').length`);
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
      await new Promise((r) => setTimeout(r, 300));
      const notesAfter = await cdp.evaluate(`document.querySelectorAll('.track.active .lane .note').length`);
      if (notesAfter !== notesBefore) {
        throw new Error(`nudging after adding a track pulled items into it (${notesBefore} -> ${notesAfter} notes)`);
      }
    });

    step('Help: the menu button opens help.html in a new tab, not the in-app dialog it used to be', async () => {
      await fresh();
      // The dialog is gone — the Help button now hands off to a separate page
      // (window.open, not a navigation) so the editor and anything unsaved in
      // it stay put. Stub window.open to catch the call rather than actually
      // spawning a tab CDP would then have to juggle.
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`(() => {
        window.__openedWith = null;
        window.open = (url, target) => { window.__openedWith = { url, target }; return null; };
      })()`);
      await cdp.evaluate(`document.getElementById('help-btn').click()`);
      const opened = await cdp.evaluate(`window.__openedWith`);
      if (!opened || !/help\.html$/.test(opened.url) || opened.target !== '_blank') {
        throw new Error(`Help should open help.html in a new tab, called window.open with ${JSON.stringify(opened)}`);
      }
      // The dialog it replaced should be fully gone, not just unopened.
      if (await cdp.evaluate(`!!document.getElementById('help-dialog')`)) {
        throw new Error('the old #help-dialog markup should have been removed, not just left unused');
      }
    });

    step('Version: help.html names the build, from the one place it is written', async () => {
      // Extracted from the source rather than retyped, the same rule
      // auditBundledSongs() follows: a literal here would have to be edited on
      // every release and would silently start comparing a version against
      // itself-from-last-time. Failing to extract throws, since an audit with
      // nothing to compare against passes everything.
      const src = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
      const declared = src.match(/const APP_VERSION = '([^']+)';/);
      if (!declared) throw new Error('could not read APP_VERSION out of index.html — this check would pass vacuously');
      if (!/^\d+\.\d+\.\d+$/.test(declared[1])) {
        throw new Error(`APP_VERSION should be a three-part version, got "${declared[1]}"`);
      }
      // Navigated to directly — help.html reads APP_VERSION back out of
      // index.html itself over fetch(), so this also proves that round trip
      // actually resolves rather than only that the placeholder is in the DOM.
      await goto(APP_URL + '/help.html');
      await waitFor(`document.getElementById('app-version').textContent !== '—'`, 4000);
      const shown = await cdp.evaluate(`(() => {
        const v = document.getElementById('app-version');
        return JSON.stringify({ text: v.textContent.trim(), visible: !!v.getClientRects().length });
      })()`);
      const seen = JSON.parse(shown);
      if (!seen.visible) throw new Error(`the version is in the DOM but not on screen: ${shown}`);
      if (seen.text !== declared[1]) {
        throw new Error(`help.html should show APP_VERSION ${declared[1]}, shows "${seen.text}"`);
      }
      // A song file's `version` is a different number with a different job —
      // the format the loader reads. If the two ever became the same value the
      // check above would still pass, so assert they are not wired together.
      await fresh();
      const songVersion = await cdp.evaluate(
        `(JSON.parse(localStorage.getItem('music-studio-autosave')) || {}).version`);
      if (String(songVersion) === declared[1]) {
        throw new Error(`the song format version and the app version must stay separate, both are ${songVersion}`);
      }
    });

    step('help.html: every reference section is present, plus the Getting Started walkthrough', async () => {
      await goto(APP_URL + '/help.html');
      await waitFor(`!!document.getElementById('getting-started')`);
      const ids = ['getting-started', 'idea-to-song', 'overview', 'tracks', 'chords', 'grooves', 'tools', 'shaping', 'recording', 'arranging',
        'clips', 'selecting', 'note-effects', 'bottom-bar', 'mixing', 'transport', 'saving', 'shortcuts', 'no-mouse', 'about'];
      const missing = await cdp.evaluate(`(${JSON.stringify(ids)}).filter(id => !document.getElementById(id))`);
      if (missing.length) throw new Error(`help.html is missing section(s): ${JSON.stringify(missing)}`);
      const stepCount = await cdp.evaluate(`document.querySelectorAll('#getting-started .steps > li').length`);
      if (stepCount < 4) throw new Error(`Getting Started should walk through several steps, found ${stepCount}`);
      // The idea-to-song walkthrough is the guide's account of how the
      // composing tools fit together, in order. Each step needs its own
      // heading, and every tool it teaches has to be reachable from the TOC
      // and pictured — a section nobody can find is not help.
      const walk = await cdp.evaluate(`(() => {
        const sec = document.getElementById('idea-to-song');
        const steps = [...sec.querySelectorAll('.steps > li')];
        return {
          steps: steps.length,
          untitled: steps.filter(li => !li.querySelector('h3')).length,
          shots: [...sec.querySelectorAll('img.shot')].map(i => i.getAttribute('src').split('/').pop()),
          toc: [...document.querySelectorAll('nav.toc a')].map(a => a.getAttribute('href')),
          noAlt: [...document.querySelectorAll('img.shot')].filter(i => !(i.getAttribute('alt') || '').trim()).length,
        };
      })()`);
      if (walk.steps < 7 || walk.untitled) throw new Error(`From idea to song should be a titled walkthrough of at least 7 steps: ${JSON.stringify(walk)}`);
      for (const f of ['follow-chords.png', 'ghost-notes.png', 'euclid-layer.png', 'variation-dialog.png', 'arrange-dialog.png']) {
        if (!walk.shots.includes(f)) throw new Error(`the walkthrough is missing its picture ${f}: ${JSON.stringify(walk.shots)}`);
      }
      for (const id of ['#idea-to-song', '#chords', '#grooves', '#shaping', '#recording', '#arranging']) {
        if (!walk.toc.includes(id)) throw new Error(`the table of contents has no link to ${id}`);
      }
      if (walk.noAlt) throw new Error(`${walk.noAlt} screenshot(s) have no alt text`);
      const shotCount = await cdp.evaluate(`document.querySelectorAll('img.shot').length`);
      if (shotCount < 4) throw new Error(`expected several screenshots on the guide, found ${shotCount}`);
      // Every image should have actually loaded — a bad path fails silently
      // in the DOM (the <img> just renders broken) unlike a script error.
      const broken = await cdp.evaluate(`[...document.querySelectorAll('img.shot')].filter(img => !img.complete || img.naturalWidth === 0).map(img => img.getAttribute('src'))`);
      if (broken.length) throw new Error(`image(s) failed to load: ${JSON.stringify(broken)}`);
      await fresh();
    });

    step('Interface icons: drawn from GLYPHS, no emoji, and every control still named', async () => {
      await fresh();
      // The point of replacing the emoji was one visual language, so the check
      // is twofold: no pictographic character is left on a control, and nothing
      // lost its accessible name on the way (a glyph is aria-hidden, so a
      // button with no text and no aria-label would be nameless).
      const audit = await cdp.evaluate(`(() => {
        // Codepoint ranges for emoji and the dingbat/misc-symbol blocks they
        // came from, minus the plain geometric characters the UI keeps on
        // purpose: the transport, undo/redo, disclosure triangles, the closes
        // and the +/- steppers. Those read as typography, not as pasted-in
        // pictures, and a stroked play triangle looks worse than the filled one
        // everybody expects. Listing them here is what keeps that a decision
        // rather than an oversight.
        // ✎ was on this list while the song-name button still used it as a
        // ::after; it is a real glyph now, so it comes off — otherwise this
        // check would happily let the old pencil back in.
        const KEEP = '✕⏮■▶↺↶↷▾▸▲▼＋+−-⋯♪…';
        const emoji = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}]/u;
        const strip = (t) => [...t].filter(c => !KEEP.includes(c)).join('');
        const offenders = [];
        const nameless = [];
        // The master strip and the dialogs are in scope too: the first pass at
        // this only covered the toolbar, menu and track headers, and the rename
        // pencil on the song-name button sat outside all three and survived.
        const scope = [
          ...document.querySelectorAll('#file-menu button'),
          ...document.querySelectorAll('.toolbar button'),
          ...document.querySelectorAll('.track-header button'),
          ...document.querySelectorAll('#master-track button'),
          ...document.querySelectorAll('dialog button'),
        ];
        for (const b of scope) {
          const text = b.textContent || '';
          if (emoji.test(strip(text))) offenders.push(text.trim().slice(0, 24));
          const named = text.trim() || b.getAttribute('aria-label') || b.getAttribute('title');
          if (!named) nameless.push(b.id || b.className);
        }
        // A ::before/::after character is invisible to textContent — which is how
        // the pencil and the marker flag hid from the first version of this
        // check. Both are background images now; assert nothing has gone back.
        const pseudo = [];
        for (const el of document.querySelectorAll('*')) {
          for (const which of ['::before', '::after']) {
            const c = getComputedStyle(el, which).content;
            if (c && c !== 'none' && emoji.test(strip(c))) pseudo.push((el.id || el.className || el.tagName) + which + ' ' + c);
          }
        }
        return {
          count: scope.length,
          offenders,
          nameless,
          pseudo,
          // Every menu item should now carry a glyph rather than a character.
          menuItems: document.querySelectorAll('#file-menu .file-menu-item').length,
          menuGlyphs: document.querySelectorAll('#file-menu .file-menu-item svg.glyph-sq').length,
          hidden: [...document.querySelectorAll('svg.glyph')].every(g => g.getAttribute('aria-hidden') === 'true'),
        };
      })()`);
      if (audit.count < 20) throw new Error(`expected to audit the whole toolbar and menu, saw ${audit.count} buttons`);
      if (audit.offenders.length) throw new Error(`emoji left on controls: ${JSON.stringify(audit.offenders)}`);
      if (audit.pseudo.length) throw new Error(`emoji left in CSS content: ${JSON.stringify(audit.pseudo)}`);
      if (audit.nameless.length) throw new Error(`controls with no accessible name: ${JSON.stringify(audit.nameless)}`);
      if (audit.menuItems === 0 || audit.menuGlyphs !== audit.menuItems) {
        throw new Error(`every menu item needs a glyph: ${audit.menuGlyphs}/${audit.menuItems}`);
      }
      if (!audit.hidden) throw new Error('every glyph must stay decorative (aria-hidden)');
      // Each glyph must actually have drawn paths — a typo in a data-glyph name
      // would otherwise produce a silent empty <svg>.
      const empty = await cdp.evaluate(
        `[...document.querySelectorAll('svg.glyph')].filter(g => g.querySelectorAll('path').length === 0).length`);
      if (empty) throw new Error(`${empty} glyph(s) resolved to no paths — check the data-glyph names`);
    });

    step('Icons: waveform picker, per-note toggles and FX headings are glyphed and still labelled', async () => {
      await withSelectedNote();
      // The glyphs are aria-hidden decoration, so the risk isn't that they fail
      // to draw — it's that adding them quietly costs a control its accessible
      // name, or that the picker overflows the fixed-width header. Check
      // both, plus that clicking still writes through to state. The trigger
      // button carries its own accessible name (aria-label) and the current
      // selection's icon+text; the floating listbox behind it is where the
      // glyphs actually live (a native <option> can't carry an SVG, which is
      // the whole reason this isn't a plain <select> — see the trigger's own
      // comment in buildHeader()).
      const wave = await cdp.evaluate(`(() => {
        const t = document.querySelector('.th-osc-trigger');
        if (!t) return { missing: true };
        return {
          tag: t.tagName,
          named: !!t.getAttribute('aria-label'),
          haspopup: t.getAttribute('aria-haspopup'),
          selectedText: t.querySelector('span:not(.th-osc-caret)')?.textContent,
          drawn: t.querySelectorAll('svg.glyph path').length > 0,
          fits: t.scrollWidth <= t.closest('.track-header').clientWidth,
        };
      })()`);
      if (wave.missing) throw new Error('no tonal track waveform picker found');
      if (wave.tag !== 'BUTTON') throw new Error(`waveform picker should be a <button> trigger, got ${wave.tag}`);
      if (!wave.named) throw new Error('waveform trigger needs an aria-label');
      if (wave.haspopup !== 'listbox') throw new Error(`expected aria-haspopup="listbox", got ${wave.haspopup}`);
      if (wave.selectedText !== 'Square') throw new Error(`expected Square shown by default, got ${wave.selectedText}`);
      if (!wave.drawn) throw new Error('the trigger button needs a decorative glyph for the current waveform');
      if (!wave.fits) throw new Error('the waveform trigger overflows the track header');
      // Scope to one track's picker: by this point the song has several tonal
      // tracks, each with its own trigger, so an unscoped query would mix
      // their states together.
      await cdp.evaluate(`document.querySelector('.th-osc-trigger').click()`);
      await waitFor(`!!document.querySelector('.th-osc-menu')`);
      const menuCount = await cdp.evaluate(`document.querySelectorAll('.th-osc-menu button').length`);
      if (menuCount !== 14) throw new Error(`expected 14 waveform options in the menu, got ${menuCount}`);
      const switched = await cdp.evaluate(`(() => {
        [...document.querySelectorAll('.th-osc-menu button')].find(b => b.textContent.trim() === 'Saw').click();
        return document.querySelector('.th-osc-trigger').querySelector('span:not(.th-osc-caret)').textContent;
      })()`);
      if (switched !== 'Saw') throw new Error(`picking Saw should update the trigger's label, got ${switched}`);
      const closedAfterPick = await cdp.evaluate(`!document.querySelector('.th-osc-menu')`);
      if (!closedAfterPick) throw new Error('picking an option should close the waveform menu');

      // Per-note pills: select a note, then confirm each toggle still reads as
      // its own label rather than as an unnamed icon.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`document.querySelector('.note')?.click()`);
      await waitFor(`!!document.querySelector('.inspector .fx-toggle')`);
      const pills = await cdp.evaluate(`(() => {
        const btns = [...document.querySelectorAll('.inspector .fx-toggle')];
        return {
          count: btns.length,
          drawn: btns.every(b => b.querySelectorAll('svg.glyph path').length > 0),
          // The accessible name comes from the pill's text, so assert the
          // actual names. Comparing .textContent against the label element
          // instead would only prove the two agree — which they still do when
          // both are empty, so an unnamed icon-only pill would pass.
          names: btns.map(b => b.textContent.trim()).sort(),
          pressed: btns.filter(b => b.getAttribute('aria-pressed')).length,
        };
      })()`);
      // .every() is true for an empty list, so an inspector that rendered no
      // pills at all would otherwise sail through every check above.
      // Six: Portamento is not a pill any more but one of the pitch movements.
      if (pills.count !== 6) throw new Error(`expected 6 per-note effect pills, got ${pills.count}`);
      const wantPills = ['Bitcrush', 'Chorus', 'Echo', 'Reverb', 'Tremolo', 'Vibrato'];
      if (pills.names.join('|') !== wantPills.join('|')) {
        throw new Error(`per-note pills lost their labels: ${JSON.stringify(pills.names)}`);
      }
      if (!pills.drawn || pills.pressed !== 6) {
        throw new Error(`pills must keep their glyph and aria-pressed: ${JSON.stringify(pills)}`);
      }

      // FX panel: every TRACK_FX_REGISTRY entry is offered, in the fixed
      // registry order, each with a glyphed chip; adding all of them opens
      // all their popovers (any number can be open at once), so the total
      // knob count across all of them is just the sum of every entry's own
      // field count (15 on a rhythm track, 17 on a tonal one once Vibrato's
      // two join in) — asserted below so a field silently added to or
      // dropped from the registry doesn't pass unnoticed. An earlier step
      // may already have opened this panel, in which case clicking the
      // button would close it.
      await waitFor(`!!document.querySelector('.th-fx-panel')`);
      const panelSel = `document.querySelector('.th-fx-panel')`;
      const tonal = await cdp.evaluate(`(${panelSel}).closest('.track').dataset.kind === 'pitch'`);
      for (let i = 0; i < 9; i++) {
        const added = await cdp.evaluate(`(() => {
          const addBtn = (${panelSel}).querySelector('.th-fx-add-btn');
          if (!addBtn) return false;
          addBtn.click();
          const item = document.querySelector('.th-fx-add-menu button');
          if (!item) { addBtn.click(); return false; } // menu was empty — close it back up and stop
          item.click();
          return true;
        })()`);
        if (!added) break;
        await new Promise((r) => setTimeout(r, 60));
      }
      const fx = await cdp.evaluate(`(() => {
        const panel = ${panelSel};
        const chips = [...panel.querySelectorAll('.th-fx-chip')];
        return {
          labels: chips.map(c => c.querySelector('.th-fx-chip-body').getAttribute('aria-label').split(', ').slice(1).join(', ')),
          drawn: chips.every(c => c.querySelectorAll('svg.glyph path').length > 0),
          // Knobs live inside the popover, which now renders in
          // #floating-layer rather than nested under panel — but this
          // track is the only one with any FX added at this point in the
          // run, so a document-wide count is still exactly this track's.
          knobs: document.querySelectorAll('.th-knob').length,
          fits: panel.scrollWidth <= panel.closest('.track-header').clientWidth,
        };
      })()`);
      const wantFx = ['EQ', 'Comp', 'Bitcrush', 'Tremolo', 'Formant', 'Delay', 'Chorus', 'Reverb'].concat(tonal ? ['Vibrato'] : []);
      if (fx.labels.join('|') !== wantFx.join('|')) {
        throw new Error(`unexpected FX chips on a ${tonal ? 'tonal' : 'rhythm'} track: ${JSON.stringify(fx.labels)}`);
      }
      if (!fx.drawn) throw new Error('every FX chip needs a glyph');
      const wantKnobs = tonal ? 17 : 15;
      if (fx.knobs !== wantKnobs) throw new Error(`expected ${wantKnobs} FX knobs across every open popover, got ${fx.knobs}`);
      if (!fx.fits) throw new Error('the FX panel overflows the track header');
      // Leave this track's panel clean for later steps that assume a fresh one.
      await cdp.evaluate(`(${panelSel}).querySelector('.th-fx-reset').click()`);
    });

    step('Accessibility: landmarks, labelled grid and keyboard note selection', async () => {
      await fresh();
      // A populated grid, since half of this is about how notes are named. It
      // used to inherit whichever song an earlier step had loaded.
      await loadExample('Froggy Hop');
      const structure = await cdp.evaluate(`({
        h1: document.querySelectorAll('h1').length,
        main: document.querySelectorAll('main').length,
        aside: document.querySelectorAll('aside').length,
        toolbar: document.querySelectorAll('[role=toolbar]').length,
        skip: !!document.querySelector('.skip-link'),
        live: !!document.querySelector('#a11y-status[aria-live]'),
      })`);
      for (const [k, v] of Object.entries(structure)) {
        if (!v) throw new Error(`missing ${k} — screen readers need the page structure`);
      }
      // Every note and hit is a positioned div; unlabelled they are just boxes.
      const labelled = await cdp.evaluate(`(() => {
        const items = [...document.querySelectorAll('.note, .hit')];
        const lanes = [...document.querySelectorAll('.lane')];
        return {
          total: items.length,
          named: items.filter((n) => n.getAttribute('aria-label')).length,
          lanesNamed: lanes.length > 0 && lanes.every((l) => l.getAttribute('aria-label')),
          tabStops: items.filter((n) => n.tabIndex === 0).length,
        };
      })()`);
      if (labelled.total === 0) throw new Error('expected a populated grid to check');
      if (labelled.named !== labelled.total) throw new Error(`${labelled.total - labelled.named} grid items have no accessible name`);
      if (!labelled.lanesNamed) throw new Error('every lane needs an accessible name');
      // Roving tabindex: exactly one stop. Not "at most one" — zero means the
      // grid cannot be reached with Tab at all, and that passed.
      if (labelled.tabStops !== 1) throw new Error(`expected exactly one grid tab stop, got ${labelled.tabStops}`);

      // Stateful controls have to say what state they are in, or a screen
      // reader user cannot tell which tool is active or which track is muted.
      // This was documented and unverified: removing aria-checked from a tool
      // button left every assertion in this step green.
      const stateful = await cdp.evaluate(`(() => {
        const tools = [...document.querySelectorAll('.tool-group [role="radio"]')];
        const toggles = [...document.querySelectorAll('.track-header [aria-pressed]')];
        return {
          tools: tools.length,
          toolsStated: tools.filter(b => b.getAttribute('aria-checked') !== null).length,
          checked: tools.filter(b => b.getAttribute('aria-checked') === 'true').length,
          group: !!document.querySelector('.tool-group[role="radiogroup"]'),
          toggles: toggles.length,
        };
      })()`);
      if (!stateful.group) throw new Error('the tool buttons should form a radiogroup');
      if (stateful.tools < 3) throw new Error(`expected the three editing tools, got ${stateful.tools}`);
      if (stateful.toolsStated !== stateful.tools) {
        throw new Error(`every tool must report aria-checked, ${stateful.tools - stateful.toolsStated} do not`);
      }
      if (stateful.checked !== 1) {
        throw new Error(`exactly one tool should read aria-checked="true", got ${stateful.checked}`);
      }
      if (stateful.toggles < 2) {
        throw new Error(`Mute/Solo should report aria-pressed, found ${stateful.toggles} such controls`);
      }
      // Keyboard is the only way in without a mouse: Home selects, Shift+arrow steps.
      // Click a real note to make its track active — clicking the row itself
      // doesn't, and by this point an empty added track holds focus.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`document.querySelector('.note').click()`);
      await waitFor(`!!document.querySelector('.note.selected')`);
      const press = (key, shift) => cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, shiftKey: ${!!shift}, bubbles: true }))`);
      await press('Home');
      await new Promise((r) => setTimeout(r, 350));
      const atFirst = await cdp.evaluate(`document.querySelector('#a11y-status').textContent`);
      if (!atFirst) throw new Error('Home should select an item and announce it');
      await press('ArrowRight', true);
      await new Promise((r) => setTimeout(r, 350));
      const stepped = await cdp.evaluate(`document.querySelector('#a11y-status').textContent`);
      if (!stepped || stepped === atFirst) throw new Error(`Shift+Right should move the selection (${atFirst} -> ${stepped})`);
      // Plain arrows must still nudge rather than navigate.
      await press('ArrowRight');
      await new Promise((r) => setTimeout(r, 300));
      const afterNudge = await cdp.evaluate(`document.querySelector('#a11y-status').textContent`);
      if (afterNudge !== stepped) throw new Error('a plain arrow should nudge, not change the selection');
    });

    step('Rhythm patterns: accented hits, a fill on the phrase\'s last bar, a crash after it', async () => {
      await goto(APP_URL); // a blank project, so the insert has the whole song to tile
      await waitFor(`!!document.querySelector('.track')`);
      await cdp.evaluate(`[...document.querySelectorAll('.track-header button')].find(b => (b.title || '').startsWith('Rhythm patterns')).click()`);
      await waitFor(`document.getElementById('pattern-dialog').open`);

      const choices = await cdp.evaluate(`(() => {
        const s = document.getElementById('pattern-fill-every');
        return { value: s.value, count: s.options.length };
      })()`);
      if (choices.value !== '4' || choices.count !== 4) {
        throw new Error(`expected a 4-option phrase length defaulting to 4 bars, got ${JSON.stringify(choices)}`);
      }
      // Every row, not just the ones exercised below: a new groove added to
      // RHYTHM_PATTERNS without a fill or a description would otherwise ship
      // silently, since nothing else in the app requires either.
      const rows = await cdp.evaluate(`[...document.querySelectorAll('#pattern-list .song-item')].map(r => ({
        name: r.querySelector('.song-title').textContent,
        desc: (r.querySelector('.song-desc') || {}).textContent || '',
        buttons: [...r.querySelectorAll('button')].map(b => b.textContent),
      }))`);
      if (rows.length < 12) throw new Error(`expected at least 12 grooves in the library, got ${rows.length}`);
      for (const r of rows) {
        if (!r.desc.trim()) throw new Error(`pattern "${r.name}" has no description`);
        if (!r.buttons.includes('▶ fill')) throw new Error(`pattern "${r.name}" has no fill`);
      }

      // Read the inserted groove back out of the grid's own aria-labels: they
      // carry the drum, the bar and the velocity, which is exactly the three
      // things this step is about — and reading them also keeps the labels
      // honest, since a hit with no label would simply vanish from the count.
      const insertAndRead = async (name) => {
        await cdp.evaluate(`(() => {
          const row = [...document.querySelectorAll('#pattern-list .song-item')].find(r => r.querySelector('.song-title').textContent === ${JSON.stringify(name)});
          [...row.querySelectorAll('button')].find(b => b.textContent === 'Insert').click();
        })()`);
        await new Promise((r) => setTimeout(r, 400));
        const labels = await cdp.evaluate(`[...document.querySelectorAll('.lane .hit')].map(h => h.getAttribute('aria-label'))`);
        const bars = {};
        for (const l of labels) {
          const m = l.match(/bar (\d+)/);
          if (!m) throw new Error(`a hit has no bar in its label: ${l}`);
          // The bar number comes out so two bars can be compared at all; what
          // is left is drum + beat + velocity. Labels name the beat, not the
          // 8th, so this compares bars at beat granularity — enough to tell a
          // fill from a groove bar, and it is the only per-hit description the
          // grid actually exposes.
          (bars[m[1]] = bars[m[1]] || []).push(l.replace(/bar \d+ /, ''));
        }
        // Sorted so a bar is compared by content, not by the order render()
        // happened to emit it in.
        for (const k of Object.keys(bars)) bars[k].sort();
        return { labels, bars };
      };

      const rock = await insertAndRead('Rock');
      // Not `.some(...)`: a single accented hit would pass that while the rest
      // of the groove stayed flat. The point is that most of it is shaded.
      const accented = rock.labels.filter((l) => /velocity/.test(l));
      if (accented.length < rock.labels.length / 3) {
        throw new Error(`only ${accented.length} of ${rock.labels.length} hits carry a velocity — the groove is still flat`);
      }
      // ...and the loud ones must still be *absent*, not stored as vel: 1, or
      // every inserted pattern grows the saved file for nothing.
      if (!rock.labels.some((l) => !/velocity/.test(l))) {
        throw new Error('every hit carries an explicit velocity — full-strength hits should leave it off');
      }
      const barNums = Object.keys(rock.bars).map(Number).sort((a, b) => a - b);
      if (barNums.length < 6) throw new Error(`expected the pattern to tile several bars, got ${barNums.length}`);
      const key = (n) => (rock.bars[n] || []).join('|');
      if (key(1) !== key(2) || key(2) !== key(3)) {
        throw new Error('bars 1-3 of a phrase should be the same groove bar');
      }
      if (key(4) === key(1)) throw new Error('bar 4 should be the fill, not another groove bar');
      if (key(5) === key(4)) throw new Error('bar 5 should be back to the groove');
      const crashBars = rock.labels.filter((l) => /^Crash/.test(l)).map((l) => Number(l.match(/bar (\d+)/)[1]));
      if (!crashBars.includes(5)) throw new Error(`the bar after a fill should open with a crash, crashes landed on ${JSON.stringify(crashBars)}`);
      if (crashBars.some((b) => b <= 4)) throw new Error(`a crash landed before the first fill: ${JSON.stringify(crashBars)}`);

      // Breakbeat already crashes on its own downbeat. The crash-after-fill
      // must go through hitsConflict rather than being appended blindly, or
      // bar 5 gets two crashes stacked in one cell.
      await cdp.evaluate(`[...document.querySelectorAll('.track-header button')].find(b => (b.title || '').startsWith('Rhythm patterns')).click()`);
      await waitFor(`document.getElementById('pattern-dialog').open`);
      const breaks = await insertAndRead('Breakbeat');
      const bar5Crashes = (breaks.bars['5'] || []).filter((l) => /^Crash/.test(l));
      if (bar5Crashes.length !== 1) {
        throw new Error(`expected exactly one crash on bar 5 of Breakbeat, got ${bar5Crashes.length}`);
      }

      // Funk is written on 16ths, which the column unit allows (a column is an
      // eighth, positions re-lattice to 1/6 of one) but the *default grid* does
      // not draw: a hit's block is one grid step wide, so on 1/8 two 16ths
      // would render one on top of the other. The pattern brings its grid with
      // it, the way shuffle brings its swing.
      await cdp.evaluate(`[...document.querySelectorAll('.track-header button')].find(b => (b.title || '').startsWith('Rhythm patterns')).click()`);
      await waitFor(`document.getElementById('pattern-dialog').open`);
      const funk = await insertAndRead('Funk');
      const grid = await cdp.evaluate(`document.getElementById('grid-select').value`);
      if (grid !== '1/16') throw new Error(`inserting Funk should switch the grid to 1/16, got ${grid}`);
      // Sixteen hi-hats in one bar cannot sit on eight eighth-columns, so this
      // is what actually pins the 16th placement — the grid alone would still
      // pass if every `start` had been rounded to a whole column.
      const hats = (funk.bars['1'] || []).filter((l) => /^Hi-hat/.test(l));
      if (hats.length !== 16) throw new Error(`expected 16 hi-hats in Funk's first bar, got ${hats.length}`);

      // Bossa nova declines the crash (crashAfterFill: false) — its fill flips
      // the clave rather than building to anything.
      await cdp.evaluate(`[...document.querySelectorAll('.track-header button')].find(b => (b.title || '').startsWith('Rhythm patterns')).click()`);
      await waitFor(`document.getElementById('pattern-dialog').open`);
      const bossa = await insertAndRead('Bossa Nova');
      if (bossa.labels.some((l) => /^Crash/.test(l))) {
        throw new Error('Bossa Nova opts out of the crash after a fill, but one was inserted');
      }
      if ((bossa.bars['4'] || []).join('|') === (bossa.bars['1'] || []).join('|')) {
        throw new Error('Bossa Nova still needs a fill bar even without the crash');
      }

      // Reggae's one drop is defined by an absence, which no count or spread
      // would catch: beat 1 carries no kick at all. Anything there and this is
      // a slow rock beat with a different hi-hat.
      await cdp.evaluate(`[...document.querySelectorAll('.track-header button')].find(b => (b.title || '').startsWith('Rhythm patterns')).click()`);
      await waitFor(`document.getElementById('pattern-dialog').open`);
      const reggae = await insertAndRead('Reggae (one drop)');
      // Not anchored at the end: an accented kick's label goes on with its
      // velocity ("…beat 1, velocity 60%"), which a `$` never matched — so a
      // kick on one was invisible to this check.
      const onOne = reggae.labels.filter((l) => /^Kick, bar [123] beat 1(,|$)/.test(l));
      if (onOne.length) throw new Error(`the one drop leaves beat 1 empty, found ${onOne.length} kick(s) there`);
      if (!reggae.labels.some((l) => /^Kick, bar 1 beat 3(,|$)/.test(l))) {
        throw new Error('the one drop puts its kick on beat 3');
      }

      // Trap is the only pattern mixing two subdivisions, so it is the only one
      // that can show the lattice really carries both. Measured off the drawn
      // positions rather than asserted from the table: a 16th gap and a triplet
      // gap stand in a 3:2 ratio, and nothing else in the app produces that.
      await cdp.evaluate(`[...document.querySelectorAll('.track-header button')].find(b => (b.title || '').startsWith('Rhythm patterns')).click()`);
      await waitFor(`document.getElementById('pattern-dialog').open`);
      await insertAndRead('Trap');
      const trapGrid = await cdp.evaluate(`document.getElementById('grid-select').value`);
      if (trapGrid !== '1/16T') throw new Error(`inserting Trap should switch the grid to 1/16T, got ${trapGrid}`);
      const gaps = await cdp.evaluate(`(() => {
        const xs = [...document.querySelectorAll('.lane .hit')]
          .filter(h => (h.getAttribute('aria-label') || '').startsWith('Hi-hat, bar 1 '))
          .map(h => parseFloat(h.style.left))
          .sort((a, b) => a - b);
        const g = [];
        for (let i = 1; i < xs.length; i++) g.push(+(xs[i] - xs[i - 1]).toFixed(2));
        return [...new Set(g)].sort((a, b) => a - b);
      })()`);
      if (gaps.length < 2) throw new Error(`Trap's hi-hats sit at one spacing only: ${JSON.stringify(gaps)}`);
      // A zero gap is two hi-hats in one column, which hitsConflict calls a
      // collision — worth its own message rather than an Infinity ratio.
      if (gaps[0] === 0) throw new Error(`two of Trap's hi-hats landed in the same column: ${JSON.stringify(gaps)}`);
      const ratio = gaps[1] / gaps[0];
      if (Math.abs(ratio - 1.5) > 0.05) {
        throw new Error(`Trap should mix triplets with 16ths (a 3:2 gap ratio), measured ${ratio.toFixed(3)} from ${JSON.stringify(gaps)}`);
      }

      // Fills off: every bar identical again, which is what the patterns did
      // before fills existed — and the only setting that keeps a pattern from
      // commenting on an arrangement it is being tiled underneath.
      await cdp.evaluate(`[...document.querySelectorAll('.track-header button')].find(b => (b.title || '').startsWith('Rhythm patterns')).click()`);
      await waitFor(`document.getElementById('pattern-dialog').open`);
      await cdp.evaluate(`(() => {
        const s = document.getElementById('pattern-fill-every');
        s.value = '0';
        s.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      const flat = await insertAndRead('Rock');
      const flatKeys = new Set(Object.values(flat.bars).map((b) => b.join('|')));
      if (flatKeys.size !== 1) {
        throw new Error(`with fills off every bar should be identical, got ${flatKeys.size} distinct bars`);
      }
      if (flat.labels.some((l) => /^Crash/.test(l))) throw new Error('fills off should insert no crashes');

      // The kit is spread across the stereo field on insert (KIT_PAN), so a
      // stamped pattern is a kit in a room rather than ten sounds in one spot.
      // Read off the labels again: hitAriaLabel() names the pan, so a hit
      // placed off-centre without being announced would fail here too.
      const panOf = (labels, drum) => labels
        .filter((l) => l.startsWith(drum + ','))
        .map((l) => (l.match(/pan (L|R|C)(\d*)/) || [])[0] || 'centre');
      const spreadHats = new Set(panOf(flat.labels, 'Hi-hat'));
      if (spreadHats.size !== 1 || !/^pan R/.test([...spreadHats][0])) {
        throw new Error(`hi-hats should all sit right of centre, got ${JSON.stringify([...spreadHats])}`);
      }
      // Kick and snare hold the middle: they carry the pulse, and a song that
      // never touches pan must still serialise without the property at all.
      for (const drum of ['Kick', 'Snare']) {
        const p = new Set(panOf(flat.labels, drum));
        if (p.size !== 1 || [...p][0] !== 'centre') {
          throw new Error(`${drum} should stay centred, got ${JSON.stringify([...p])}`);
        }
      }
      // Two pieces on opposite sides, so this can't pass with everything nudged
      // one way — the crash is left where the hi-hat is right. The crash, off
      // the fill version of Rock, not the shaker this used to check: Rock has
      // no shaker, so the check was skipped on every run, and the flat groove
      // has nothing on the left at all.
      const crash = new Set(panOf(rock.labels, 'Crash'));
      if (crash.size !== 1 || !/^pan L/.test([...crash][0])) {
        throw new Error(`the crash should sit left of centre, got ${JSON.stringify([...crash])}`);
      }

      // And the toggle really turns it off — same pattern, everything centred.
      await cdp.evaluate(`[...document.querySelectorAll('.track-header button')].find(b => (b.title || '').startsWith('Rhythm patterns')).click()`);
      await waitFor(`document.getElementById('pattern-dialog').open`);
      await cdp.evaluate(`(() => {
        const c = document.getElementById('pattern-spread');
        c.checked = false;
        c.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      const centred = await insertAndRead('Rock');
      if (centred.labels.some((l) => /pan /.test(l))) {
        throw new Error(`with the spread off nothing should be panned, got ${JSON.stringify(centred.labels.filter((l) => /pan /.test(l)))}`);
      }
    });

    // The autosave draft is currentSongData()'s own payload, so reading it back
    // is a faithful read-out of everything a save would write — which is what
    // both steps below need, and is also why autosave building its own copy of
    // that field list was worth removing.
    const draft = () => cdp.evaluate(`JSON.parse(localStorage.getItem('music-studio-autosave'))`);
    const loadExample = async (name) => {
      await cdp.evaluate(`(() => {
        document.querySelector('#file-menu-toggle').click();
        [...document.querySelectorAll('#file-menu-panel button')].find(b => b.textContent.includes('Songs')).click();
      })()`);
      await waitFor(`[...document.querySelectorAll('.song-item .song-title')].some(t => t.textContent === ${JSON.stringify(name)})`);
      await cdp.evaluate(`(() => {
        const row = [...document.querySelectorAll('.song-item')].find(r => r.querySelector('.song-title').textContent === ${JSON.stringify(name)});
        [...row.querySelectorAll('button')].find(b => b.textContent === 'Load').click();
      })()`);
      await waitFor(`document.querySelector('#song-name-display').textContent === ${JSON.stringify(name)}`);
      await new Promise((r) => setTimeout(r, 700)); // autosave is debounced
    };

    step('Save: Ctrl+S keeps the song in My songs, and unsaved changes are never replaced without asking', async () => {
      // From the UI review: loading a song, starting a new one or closing the
      // tab used to throw away whatever was in the editor without a word, and
      // saving in the browser was "Save current" at the bottom of the Songs
      // dialog, under every example. withSelectedNote() places a note, so the
      // song now has changes nobody saved.
      await withSelectedNote();
      await cdp.evaluate(`window.__asked = []; window.confirm = (m) => { window.__asked.push(m); return false; };`);
      await cdp.evaluate(`(() => {
        document.querySelector('#file-menu-toggle').click();
        document.getElementById('songs-btn').click();
      })()`);
      await waitFor(`[...document.querySelectorAll('.song-item .song-title')].some(t => t.textContent === 'Techno')`);
      // My songs comes before the examples now.
      const order = await cdp.evaluate(`[...document.querySelectorAll('#songs-dialog h3')].map(h => h.firstChild.textContent.trim())`);
      if (order.indexOf('My songs') < 0 || order.indexOf('My songs') > order.indexOf('Examples')) {
        throw new Error(`My songs should come before Examples: ${JSON.stringify(order)}`);
      }
      await cdp.evaluate(`[...[...document.querySelectorAll('.song-item')].find(r => r.querySelector('.song-title').textContent === 'Techno').querySelectorAll('button')].find(b => b.textContent === 'Load').click()`);
      await new Promise((r) => setTimeout(r, 300));
      const declined = await cdp.evaluate(`({ asked: window.__asked.length, name: document.getElementById('song-name-display').textContent,
        notes: document.querySelectorAll('.track.active .note').length })`);
      if (declined.asked !== 1) throw new Error(`loading over unsaved changes should ask once, asked ${declined.asked} time(s)`);
      if (declined.name !== 'Untitled Song' || declined.notes !== 1) {
        throw new Error(`declining must leave the song as it was: ${JSON.stringify(declined)}`);
      }
      await cdp.evaluate(`document.getElementById('songs-close').click()`);

      // Ctrl+S on a song with no name asks for one, then keeps it in My songs.
      await cdp.evaluate(`window.prompt = () => 'Ctrl S tune';
        window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyS', key: 's', ctrlKey: true, bubbles: true, cancelable: true }));`);
      await waitFor(`!!(JSON.parse(localStorage.getItem('music-studio-songs') || '{}')['Ctrl S tune'])`);
      const saved = await cdp.evaluate(`({ name: document.getElementById('song-name-display').textContent,
        toast: document.getElementById('save-toast').getClientRects().length > 0 })`);
      if (saved.name !== 'Ctrl S tune') throw new Error(`Save should name the song, it reads ${JSON.stringify(saved.name)}`);
      if (!saved.toast) throw new Error('Save should say that it saved');

      // Saved, so a load now asks nothing.
      await cdp.evaluate(`window.__asked = [];`);
      await loadExample('Techno');
      const asked = await cdp.evaluate(`window.__asked.length`);
      if (asked !== 0) throw new Error(`a saved song should load over without a question, asked ${asked} time(s)`);
      // And the menu's Save is the same thing, under the Song heading.
      const menu = await cdp.evaluate(`(() => {
        const b = document.getElementById('save-song-btn');
        return { heading: b.closest('.file-menu-section').querySelector('.file-menu-head').textContent,
                 kbd: b.getAttribute('aria-keyshortcuts') };
      })()`);
      if (menu.heading !== 'Song' || menu.kbd !== 'Control+S') throw new Error(`the menu's Save belongs under Song with its shortcut: ${JSON.stringify(menu)}`);
    });

    step('Unsaved work: a session that ended unsaved comes back at the top of My songs', async () => {
      // The autosave draft used to be written and never read — a safety net
      // only devtools could reach. A reload still opens on the starter tracks,
      // but the draft is moved aside and offered in the Songs dialog.
      await withSelectedNote();
      await waitFor(`JSON.parse(localStorage.getItem('music-studio-autosave-meta') || '{}').dirty === true`);
      await goto(APP_URL);
      await waitFor(`document.querySelectorAll('.track').length >= 5`);
      const boot = await cdp.evaluate(`document.querySelectorAll('.note').length`);
      if (boot !== 0) throw new Error(`a reload should still open on the empty starter tracks, found ${boot} note(s)`);
      await cdp.evaluate(`(() => {
        document.querySelector('#file-menu-toggle').click();
        document.getElementById('songs-btn').click();
      })()`);
      await waitFor(`document.getElementById('songs-recovered').getClientRects().length > 0`);
      const row = await cdp.evaluate(`document.querySelector('#songs-recovered .song-title').textContent`);
      if (row !== 'Unsaved: Untitled Song') throw new Error(`the recovered row should name the song: ${JSON.stringify(row)}`);
      await cdp.evaluate(`[...document.querySelectorAll('#songs-recovered button')].find(b => b.textContent === 'Load').click()`);
      await waitFor(`document.querySelectorAll('.note').length === 1`);
      // Loaded, it is still unsaved — because it is — and the offer is gone.
      await cdp.evaluate(`window.__asked = []; window.confirm = (m) => { window.__asked.push(m); return false; };
        document.querySelector('#file-menu-toggle').click(); document.getElementById('songs-btn').click();`);
      await waitFor(`document.getElementById('songs-dialog').open`);
      if (await cdp.evaluate(`document.getElementById('songs-recovered').getClientRects().length > 0`)) {
        throw new Error('a recovered draft that was loaded should not be offered again');
      }
      await cdp.evaluate(`document.getElementById('new-song-starter').click()`);
      if (await cdp.evaluate(`window.__asked.length`) !== 1) throw new Error('a recovered song is unsaved, so New song should ask first');
    });

    step('Unsaved work: a second unsaved session does not replace the first one\'s', async () => {
      // The recovery slot used to hold one draft, so a later session that
      // also ended unsaved overwrote the earlier one before anyone looked.
      const placeNoteAt = (x) => cdp.evaluate(`(() => {
        document.querySelector('[data-tool="pen"]').click();
        const lane = document.querySelector('.track.active .lane');
        const rect = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + ${x}, clientY: rect.top + 40 }));
      })()`);
      const endSession = async () => {
        await waitFor(`JSON.parse(localStorage.getItem('music-studio-autosave-meta') || '{}').dirty === true`);
        await goto(APP_URL);
        await waitFor(`document.querySelectorAll('.track').length >= 5`);
      };
      await fresh();
      await placeNoteAt(60);
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length === 1`);
      await endSession();
      await placeNoteAt(60); await placeNoteAt(200);
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length === 2`);
      await endSession();
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click(); document.getElementById('songs-btn').click();`);
      await waitFor(`document.getElementById('songs-dialog').open`);
      const rows = await cdp.evaluate(`document.querySelectorAll('#songs-recovered .song-item').length`);
      if (rows !== 2) throw new Error(`both unsaved sessions should be offered back, found ${rows} row(s)`);
      // Discarding one leaves the other.
      await cdp.evaluate(`[...document.querySelectorAll('#songs-recovered .song-item')][1].querySelector('.song-del').click()`);
      await waitFor(`document.querySelectorAll('#songs-recovered .song-item').length === 1`);
      await cdp.evaluate(`[...document.querySelectorAll('#songs-recovered button')].find(b => b.textContent === 'Load').click()`);
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length === 2`);
    });

    step('Unsaved work: edits discarded by a load are not offered back', async () => {
      // A load never rewrote the draft, so it stayed marked unsaved: close the
      // tab after "load anyway and lose them" and the next page offered the
      // discarded edits back as Unsaved. No waiting after the load — the draft
      // has to be right the moment the load is done.
      await withSelectedNote();
      await waitFor(`JSON.parse(localStorage.getItem('music-studio-autosave-meta') || '{}').dirty === true`);
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click(); document.getElementById('songs-btn').click();`);
      await waitFor(`[...document.querySelectorAll('.song-item .song-title')].some(t => t.textContent === 'Techno')`);
      await cdp.evaluate(`[...[...document.querySelectorAll('.song-item')].find(r => r.querySelector('.song-title').textContent === 'Techno').querySelectorAll('button')].find(b => b.textContent === 'Load').click()`);
      // Read in the same poll that sees the load land: in the old code a
      // debounced autosave some 400ms later happened to correct the meta, so
      // the bug was a window — a tab closed inside it — and only a read with
      // no wait in between can see a window.
      await waitFor(`document.getElementById('song-name-display').textContent === 'Techno'
        && (window.__metaAtLoad = localStorage.getItem('music-studio-autosave-meta'), true)`);
      const meta = JSON.parse(await cdp.evaluate(`window.__metaAtLoad`) || '{}');
      if (meta.dirty !== false) throw new Error(`the moment a load is done the draft must stop being unsaved: ${JSON.stringify(meta)}`);
      await goto(APP_URL);
      await waitFor(`document.querySelectorAll('.track').length >= 5`);
      const left = await cdp.evaluate(`localStorage.getItem('music-studio-recovered')`);
      if (left) throw new Error(`a discarded edit should not come back as Unsaved: ${left.slice(0, 120)}…`);
    });

    step('Storage: pre-rename frogger-* keys migrate to music-studio-* without losing them', async () => {
      // The autosave, snap and master-bar keys predate the music-studio-*
      // rename and still carried the Frog vs Toad prefix. A browser updating
      // to this build must keep its draft and view preferences: each old key
      // is copied across when the new name is absent and then removed, and
      // the new name wins when both exist. Migration runs at boot, so each
      // scenario needs its own navigation.
      await fresh();
      // Simulate the pre-rename browser: old keys present, new ones absent.
      await cdp.evaluate(`(() => {
        localStorage.removeItem('music-studio-autosave');
        localStorage.removeItem('music-studio-snap');
        localStorage.removeItem('music-studio-master-collapsed');
        localStorage.setItem('frogger-music-editor-autosave', '{}');
        localStorage.setItem('frogger-music-editor-snap', 'off');
        localStorage.setItem('frogger-master-collapsed', '1');
      })()`);
      await goto(APP_URL);
      await waitFor(`document.querySelectorAll('.track').length >= 5`);
      const migrated = await cdp.evaluate(`(() => ({
        oldGone: ['frogger-music-editor-autosave', 'frogger-music-editor-snap', 'frogger-master-collapsed']
          .every(k => localStorage.getItem(k) === null),
        snap: localStorage.getItem('music-studio-snap'),
        master: localStorage.getItem('music-studio-master-collapsed'),
        autosave: localStorage.getItem('music-studio-autosave') !== null,
        grid: document.getElementById('grid-select').value,
        masterExpanded: document.getElementById('master-collapse').getAttribute('aria-expanded'),
      }))()`);
      if (!migrated.oldGone) throw new Error(`the old keys should be removed once migrated: ${JSON.stringify(migrated)}`);
      if (migrated.snap !== 'off' || migrated.grid !== 'free') {
        throw new Error(`the migrated snap preference should reach the editor: ${JSON.stringify(migrated)}`);
      }
      if (migrated.master !== '1' || migrated.masterExpanded !== 'false') {
        throw new Error(`the migrated master-bar preference should reach the editor: ${JSON.stringify(migrated)}`);
      }
      if (!migrated.autosave) throw new Error(`the draft should live under the new key after migrating: ${JSON.stringify(migrated)}`);
      // When both names exist, the new one wins and the stale old one goes.
      await cdp.evaluate(`(() => {
        localStorage.setItem('music-studio-snap', 'on');
        localStorage.setItem('frogger-music-editor-snap', 'off');
      })()`);
      await goto(APP_URL);
      await waitFor(`document.querySelectorAll('.track').length >= 5`);
      const both = await cdp.evaluate(`(() => ({
        snap: localStorage.getItem('music-studio-snap'),
        oldGone: localStorage.getItem('frogger-music-editor-snap') === null,
      }))()`);
      if (both.snap !== 'on' || !both.oldGone) {
        throw new Error(`the new key should win over a stale old one: ${JSON.stringify(both)}`);
      }
    });

    step('Chords dialog: the key can be set inside it', async () => {
      // The starter layout is Chromatic, where every progression is disabled,
      // and the key used to be set only in the bottom bar — behind this modal.
      await fresh();
      await cdp.evaluate(`[...document.querySelector('#tracks > .track[data-kind="pitch"]').querySelectorAll('.th-tool-btn')].find(b => /progression/i.test(b.title)).click()`);
      await waitFor(`document.getElementById('progression-dialog').open`);
      const inserts = () => cdp.evaluate(`[...document.querySelectorAll('#progression-list button')].filter(b => b.textContent === 'Insert').map(b => b.disabled)`);
      const before = await inserts();
      if (!before.length || !before.every(Boolean)) throw new Error(`on Chromatic every Insert should be disabled: ${JSON.stringify(before)}`);
      await cdp.evaluate(`(() => {
        const sc = document.getElementById('progression-key-scale'); sc.value = 'minor'; sc.dispatchEvent(new Event('change'));
        const r = document.getElementById('progression-key-root'); r.value = '9'; r.dispatchEvent(new Event('change'));
      })()`);
      const after = await inserts();
      if (!after.length || after.some(Boolean)) throw new Error(`with a key set in the dialog, Insert should be enabled: ${JSON.stringify(after)}`);
      const bar = await cdp.evaluate(`[document.getElementById('key-root').value, document.getElementById('key-scale').value]`);
      if (JSON.stringify(bar) !== JSON.stringify(['9', 'minor'])) throw new Error(`the dialog must set the song's key, the bottom bar reads ${JSON.stringify(bar)}`);
    });

    step('Menu and tool panels: grouped under headings, one control beside its button', async () => {
      await fresh();
      const menu = await cdp.evaluate(`[...document.querySelectorAll('#file-menu .file-menu-section')].map(sec => ({
        head: sec.querySelector('.file-menu-head')?.textContent || null,
        items: [...sec.querySelectorAll('.file-menu-item')].map(b => b.id),
      }))`);
      const want = { Song: ['songs-btn', 'save-song-btn'], Notes: ['timing-btn', 'transpose-btn', 'dynamics-btn', 'vary-btn'],
                     Arrangement: ['arrange-btn', 'split-clip-btn', 'heal-clip-btn'], Tracks: ['add-track-btn', 'add-rhythm-track-btn'] };
      for (const [head, ids] of Object.entries(want)) {
        const sec = menu.find(m => m.head === head);
        if (!sec || JSON.stringify(sec.items) !== JSON.stringify(ids)) throw new Error(`menu section ${head} should hold ${ids.join(', ')}: ${JSON.stringify(menu)}`);
      }
      // Add track is also where the next track would go.
      const before = await cdp.evaluate(`document.querySelectorAll('#tracks > .track').length`);
      const inline = await cdp.evaluate(`(() => { const b = document.getElementById('add-track-inline'); const r = b.getBoundingClientRect();
        const last = [...document.querySelectorAll('#tracks > .track')].at(-1).getBoundingClientRect();
        return { shown: r.width > 0, below: r.top >= last.bottom - 1 }; })()`);
      if (!inline.shown || !inline.below) throw new Error(`"Add track" should show under the last track: ${JSON.stringify(inline)}`);
      await cdp.evaluate(`document.getElementById('add-track-inline').click()`);
      await waitFor(`document.querySelectorAll('#tracks > .track').length === ${before + 1}`);
      // Timing: each slider sits in the same block as the button it drives.
      const pairs = await cdp.evaluate(`[['timing-quantize', 'timing-strength'], ['timing-humanize', 'timing-amount']].map(([b, c]) =>
        document.getElementById(b).closest('.tool-action') === document.getElementById(c).closest('.tool-action')
        && !!document.getElementById(b).closest('.tool-action'))`);
      if (JSON.stringify(pairs) !== '[true,true]') throw new Error(`each Timing slider belongs beside its own button: ${JSON.stringify(pairs)}`);
      // Every panel follows the same shape: scope line, then action blocks.
      const shapes = await cdp.evaluate(`['timing', 'transpose', 'dynamics', 'vary'].map(k => {
        const body = document.querySelector('#' + k + '-dialog .songs-body');
        return [k, body.firstElementChild.id === k + '-scope', body.querySelectorAll('.tool-action').length,
                [...body.querySelectorAll('.tool-action')].every(a => a.querySelector('.tool-action-row button') && a.querySelector('.tool-note'))];
      })`);
      for (const [k, scopeFirst, n, ok] of shapes) {
        if (!scopeFirst || n < 2 || !ok) throw new Error(`the ${k} panel should be scope + action blocks with a note each: ${JSON.stringify(shapes)}`);
      }
    });

    step('Song I/O: loading a song does not inherit the previous song\'s track settings', async () => {
      // applySavedMix() only *sets* what the file contains, so anything the
      // previous song left in a sparse per-track map survives on every track id
      // the two share — and every song has a `rhythm`. Neon Cathedral is the
      // one example that uses the FX panel, so it is the one that leaks.
      // The maps come from index.html's own SPARSE_TRACK_MAPS: a hand-written
      // copy here had already fallen behind (no kit, sync, arpRate or formant),
      // which is the drift that list exists to stop.
      const maps = eval(fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8').match(/const SPARSE_TRACK_MAPS = (\[[^\]]*\]);/)[1]);
      // Two sources between them cover comp/filter (Neon Cathedral) and the SID
      // settings plus a non-default kit (Rasterline).
      for (const [source, needs] of [['Neon Cathedral', ['comp', 'filter']], ['Rasterline', ['kit', 'sync', 'arpRate']]]) {
        await fresh();
        await loadExample(source);
        const dirty = await draft();
        const missing = needs.filter((k) => !Object.keys(dirty[k] || {}).length);
        if (missing.length) throw new Error(`${source} should carry ${missing.join('/')} — the check below proves nothing without them`);
        await loadExample('Techno');
        const after = await draft();
        const file = await cdp.evaluate(`fetch('songs/techno.json').then(r => r.json())`);
        for (const k of maps) {
          const got = Object.keys(after[k] || {}).sort();
          const want = Object.keys(file[k] || {}).sort();
          if (got.join(',') !== want.join(',')) {
            throw new Error(`state.${k} after ${source} then Techno is ${JSON.stringify(got)}, the file says ${JSON.stringify(want)}`);
          }
        }
      }
    });

    step('Song I/O: a per-track Duty survives a save, a reload and a load', async () => {
      // Duty was written to every saved file and never read back — it is the
      // one per-track setting that is a bare number instead of an object, so
      // it rode along in no shared loop. Checked through the real Save/Load
      // path rather than by poking state, since the gap was in that path.
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      // The starter layout's first tonal track (Lead) — no need to add one.
      await cdp.evaluate(`(() => {
        const head = document.querySelector('.track[data-kind="pitch"] .track-header');
        [...head.querySelectorAll('.th-tool-btn')].find(b => /Env/.test(b.textContent)).click();
      })()`);
      // The Env panel's Duty picker: the only select offering pulse widths.
      const dutySel = `[...document.querySelectorAll('select')].find(s => [...s.options].some(o => o.textContent === '12.5%'))`;
      await waitFor(`!!(${dutySel})`);
      await cdp.evaluate(`(() => {
        const s = ${dutySel};
        s.value = [...s.options].map(o => o.value).find(v => parseFloat(v) === 0.25);
        s.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      // Until the debounced autosave has the value, not a fixed 700ms: late in
      // a full run the write came after it. The assertion below names the gap.
      await waitFor(`((JSON.parse(localStorage.getItem('music-studio-autosave')) || {}).duty || {}).lead === 0.25`).catch(() => {});
      const saved = await draft();
      // Two entries now, and both matter: `lead` is the one just set by hand,
      // `harmony` is STARTER_TRACKS' own 25% — so this also proves the starter
      // layout's duty reaches the saved file rather than only the UI.
      if ((saved.duty || {}).lead !== 0.25) {
        throw new Error(`the saved payload should carry the Lead track's 25% duty, got ${JSON.stringify(saved.duty)}`);
      }
      if ((saved.duty || {}).harmony !== 0.25) {
        throw new Error(`the starter Harmony track's duty should be saved too, got ${JSON.stringify(saved.duty)}`);
      }
      // Save it under a name through the Songs dialog, reload the page (so
      // nothing survives in memory), then load it back.
      await cdp.evaluate(`(() => {
        document.querySelector('#file-menu-toggle').click();
        [...document.querySelectorAll('#file-menu-panel button')].find(b => b.textContent.includes('Songs')).click();
      })()`);
      await waitFor(`!!document.getElementById('song-name')`);
      await cdp.evaluate(`(() => {
        document.getElementById('song-name').value = 'DutyRoundTrip';
        document.getElementById('song-save-local').click();
      })()`);
      await waitFor(`[...document.querySelectorAll('.song-item .song-title')].some(t => t.textContent === 'DutyRoundTrip')`);
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.track')`);
      await loadExample('DutyRoundTrip');
      await cdp.evaluate(`(() => {
        const head = document.querySelector('.track[data-kind="pitch"] .track-header');
        [...head.querySelectorAll('.th-tool-btn')].find(b => /Env/.test(b.textContent)).click();
      })()`);
      await waitFor(`!!(${dutySel})`);
      const restored = await cdp.evaluate(`(${dutySel}).value`);
      // Cleared before the assertion so a failure still leaves the browser
      // profile clean for the steps after this one.
      await cdp.evaluate(`localStorage.removeItem('music-studio-songs')`);
      if (parseFloat(restored) !== 0.25) {
        throw new Error(`the track's Duty should come back as 25%, the picker shows ${JSON.stringify(restored)}`);
      }
    });

    step('Song I/O: harmonics survive a save, a reload and a load', async () => {
      // Mirrors the Duty step above (a different per-track sparse map, same
      // load path) but through the Songs dialog's save-current-as-local-song
      // flow, not the preset system the other harmonics tests already cover
      // — the two are different mechanisms and this feature only had
      // coverage for one of them.
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      await cdp.evaluate(`document.querySelector('.track[data-kind="pitch"] .th-osc-trigger').click()`);
      await waitFor(`!!document.querySelector('#floating-layer [role="option"]')`);
      await cdp.evaluate(`[...document.querySelectorAll('#floating-layer [role="option"]')].find(o => /^Harmonics$/.test(o.textContent)).click()`);
      await cdp.evaluate(`(() => {
        const head = document.querySelector('.track[data-kind="pitch"] .track-header');
        [...head.querySelectorAll('.th-tool-btn')].find(b => /Env/.test(b.textContent)).click();
      })()`);
      await waitFor(`!!document.querySelector('.harmonics-group')`);
      // Saw quick-start: a recognizable, non-default shape (1/n falloff,
      // even harmonics phase-flipped) to round-trip.
      await cdp.evaluate(`[...document.querySelectorAll('.harmonics-quickstart button')].find(b => b.textContent === 'Saw').click()`);
      // Autosave is debounced: wait for it to carry the shape rather than a
      // fixed 700ms, which late in a full run came before the write.
      await waitFor(`(() => {
        const d = JSON.parse(localStorage.getItem('music-studio-autosave')) || {};
        const t = (d.trackList || []).find(t => t.name === 'Lead');
        return !!t && ((d.harmonics || {})[t.id] || {}).phases?.[1] === 180;
      })()`).catch(() => {});
      const saved = await draft();
      const leadId = (saved.trackList.find(t => t.name === 'Lead') || {}).id;
      const before = (saved.harmonics || {})[leadId];
      if (!before || Math.abs(before.amps[1] - 0.5) > 1e-9 || before.phases[1] !== 180) {
        throw new Error(`the saved payload should carry the Lead track's Saw harmonics, got ${JSON.stringify(before)}`);
      }

      // Save it under a name through the Songs dialog, reload the page (so
      // nothing survives in memory), then load it back.
      await cdp.evaluate(`(() => {
        document.querySelector('#file-menu-toggle').click();
        [...document.querySelectorAll('#file-menu-panel button')].find(b => b.textContent.includes('Songs')).click();
      })()`);
      await waitFor(`!!document.getElementById('song-name')`);
      await cdp.evaluate(`(() => {
        document.getElementById('song-name').value = 'HarmonicsRoundTrip';
        document.getElementById('song-save-local').click();
      })()`);
      await waitFor(`[...document.querySelectorAll('.song-item .song-title')].some(t => t.textContent === 'HarmonicsRoundTrip')`);
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.track')`);
      await loadExample('HarmonicsRoundTrip');
      await cdp.evaluate(`(() => {
        const head = document.querySelector('.track[data-kind="pitch"] .track-header');
        [...head.querySelectorAll('.th-tool-btn')].find(b => /Env/.test(b.textContent)).click();
      })()`);
      await waitFor(`!!document.querySelector('.harmonics-group')`);
      // Confirm the Env panel's own sliders show what was set, not just the
      // underlying state — the same thing the Duty step checks through its
      // picker's .value.
      const ampField = (label) => `[...document.querySelectorAll('.harmonics-group .adsr-field')]
        .find(f => f.querySelector('.adsr-label').textContent === ${JSON.stringify(label)}).querySelector('input[type=range]')`;
      const h1Amp = await cdp.evaluate(`(${ampField('H1 Amp')}).value`);
      const h2Amp = await cdp.evaluate(`(${ampField('H2 Amp')}).value`);
      const h2Phase = await cdp.evaluate(`(${ampField('H2 Phase')}).value`);
      // Cleared before the assertion so a failure still leaves the browser
      // profile clean for the steps after this one.
      await cdp.evaluate(`localStorage.removeItem('music-studio-songs')`);
      if (Math.abs(parseFloat(h1Amp) - 1) > 1e-9 || Math.abs(parseFloat(h2Amp) - 0.5) > 1e-9 || parseFloat(h2Phase) !== 180) {
        throw new Error(`the track's harmonics sliders should come back as Saw's, got H1 Amp=${h1Amp} H2 Amp=${h2Amp} H2 Phase=${h2Phase}`);
      }
    });

    step('Export code: the box opens with working code, Copy writes it to the clipboard, and Close hides both', async () => {
      await fresh();
      // Granting the permission up front is what lets navigator.clipboard.write
      // succeed with no trusted user gesture behind it; if this browser build
      // doesn't expose the permission, the clipboard-content check below is
      // skipped rather than failed, since the button/box assertions still hold
      // either way.
      await cdp.send('Browser.grantPermissions', {
        origin: APP_URL, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
      }).catch(() => {});
      await cdp.evaluate(`(() => {
        document.querySelector('#file-menu-toggle').click();
        document.getElementById('export').click();
      })()`);
      await waitFor(`document.getElementById('exportBox').style.display === 'block'`);
      const code = await cdp.evaluate(`document.getElementById('exportBox').value`);
      if (!/export const TRACKS/.test(code) || !/export const RHYTHM_TRACKS/.test(code)) {
        throw new Error(`Export code box should hold both declarations, got: ${code.slice(0, 80)}...`);
      }
      if (await cdp.evaluate(`document.getElementById('export-box-toolbar').style.display`) !== 'flex') {
        throw new Error('the Copy/Close toolbar should show alongside the code box');
      }
      await cdp.evaluate(`document.getElementById('export-box-copy').click()`);
      await waitFor(`document.getElementById('export-box-copy').textContent === 'Copied!'`, 2000);
      const clipboardText = await cdp.evaluate(`navigator.clipboard.readText().catch(() => null)`);
      // Windows hands clipboard text back with CRLF line ends.
      if (clipboardText !== null && clipboardText.replace(/\r\n/g, '\n') !== code) {
        throw new Error(`clipboard should hold the exported code, got: ${String(clipboardText).slice(0, 80)}...`);
      }
      await cdp.evaluate(`document.getElementById('export-box-close').click()`);
      if (await cdp.evaluate(`document.getElementById('exportBox').style.display`) !== 'none') {
        throw new Error('Close should hide the code box');
      }
      if (await cdp.evaluate(`document.getElementById('export-box-toolbar').style.display`) !== 'none') {
        throw new Error('Close should hide the Copy/Close toolbar too');
      }
    });

    step('Per-note and per-hit pan reach the audio graph; centre inserts no node', async () => {
      await fresh();
      // A panned note looks identical in the DOM, so the DOM alone can't show
      // that pan is applied. Patch createStereoPanner before the page loads
      // and watch what gets built when a note is auditioned.
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          (() => {
            window.__panners = [];
            const orig = BaseAudioContext.prototype.createStereoPanner;
            BaseAudioContext.prototype.createStereoPanner = function () {
              const n = orig.call(this);
              window.__panners.push(n);
              return n;
            };
            window.__panVals = () => window.__panners.map((p) => +p.pan.value.toFixed(3));
          })();
        `,
      });
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      const tonalLane = `document.querySelector('.track[data-kind="pitch"] .lane')`;
      await cdp.evaluate(`(() => {
        const lane = ${tonalLane};
        const r = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 200, clientY: r.top + 60 }));
      })()`);
      await waitFor(`!!document.querySelector('.lane .note')`);

      const panField = `[...document.querySelectorAll('.insp-field')].find(f => f.querySelector('span') && f.querySelector('span').textContent === 'Pan')`;
      await waitFor(`!!(${panField})`);
      const centred = await cdp.evaluate(`(${panField}).querySelector('.insp-velval').textContent`);
      if (centred !== 'C') throw new Error(`a new note should read centred, got ${JSON.stringify(centred)}`);

      // Centre must build no panner at all — the same "no node when neutral"
      // contract a full-velocity drum hit keeps. Counted from zero *after* the
      // note exists, so the channel's own chanPan doesn't muddy it.
      await cdp.evaluate(`window.__panners.length = 0`);
      await cdp.evaluate(`document.querySelector('.lane .note').click()`);
      await new Promise((r) => setTimeout(r, 500));
      const atCentre = await cdp.evaluate(`window.__panVals()`);
      if (atCentre.length !== 0) {
        throw new Error(`a centred note should add no panner, saw ${JSON.stringify(atCentre)}`);
      }

      await cdp.evaluate(`(() => {
        const s = (${panField}).querySelector('input[type=range]');
        s.value = -0.7;
        s.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await new Promise((r) => setTimeout(r, 500));
      const readout = await cdp.evaluate(`(${panField}).querySelector('.insp-velval').textContent`);
      if (readout !== 'L70') throw new Error(`expected the readout to say L70, got ${JSON.stringify(readout)}`);
      const label = await cdp.evaluate(`document.querySelector('.lane .note').getAttribute('aria-label')`);
      if (!/pan L70/.test(label || '')) {
        throw new Error(`a panned note must say so in its accessible name: ${JSON.stringify(label)}`);
      }

      await cdp.evaluate(`window.__panners.length = 0`);
      await cdp.evaluate(`document.querySelector('.lane .note').click()`);
      await new Promise((r) => setTimeout(r, 500));
      const panned = await cdp.evaluate(`window.__panVals()`);
      if (panned.length !== 1 || Math.abs(panned[0] + 0.7) > 1e-6) {
        throw new Error(`auditioning a note panned to -0.7 should build exactly that panner, saw ${JSON.stringify(panned)}`);
      }

      // It must reach the saved song, and centring must delete the property
      // rather than write 0 — otherwise every note grows the file for nothing.
      const savedNote = () => cdp.evaluate(`(() => {
        const k = Object.keys(localStorage).find((k) => k.includes('autosave'));
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find((t) => t.kind !== 'rhythm').id;
        return window.__savedNotes(d, id)[0] || null;
      })()`);
      await waitFor(`(() => {
        const k = Object.keys(localStorage).find((k) => k.includes('autosave'));
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find((t) => t.kind !== 'rhythm').id;
        const n = window.__savedNotes(d, id)[0];
        return n && Math.abs(n.pan + 0.7) < 1e-6;
      })()`, 4000);

      await cdp.evaluate(`(() => {
        const s = (${panField}).querySelector('input[type=range]');
        s.value = 0;
        s.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await new Promise((r) => setTimeout(r, 700));
      const recentred = await savedNote();
      if (!recentred || 'pan' in recentred) {
        throw new Error(`re-centring should remove the property, saved note is ${JSON.stringify(recentred)}`);
      }

      // A drum hit gets the same control, through scheduleDrum()'s one dispatch
      // point rather than the ten individual schedulers — which is why it can
      // be the same two assertions.
      const rhythmLane = RHYTHM_LANE;
      await cdp.evaluate(`(() => {
        const lane = ${rhythmLane};
        const r = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 100, clientY: r.top + 8 }));
      })()`);
      await waitFor(`!!document.querySelector('.hit')`);
      const hitFields = await cdp.evaluate(`[...document.querySelectorAll('.insp-field span:first-child')].map((e) => e.textContent)`);
      if (hitFields.join(',') !== 'Velocity,Pan') {
        throw new Error(`a hit's inspector should offer Velocity and Pan, got ${JSON.stringify(hitFields)}`);
      }
      await cdp.evaluate(`window.__panners.length = 0`);
      await cdp.evaluate(`document.querySelector('.hit').click()`);
      await new Promise((r) => setTimeout(r, 500));
      const hitCentre = await cdp.evaluate(`window.__panVals()`);
      if (hitCentre.length !== 0) {
        throw new Error(`a centred hit should add no panner, saw ${JSON.stringify(hitCentre)}`);
      }
      await cdp.evaluate(`(() => {
        const s = (${panField}).querySelector('input[type=range]');
        s.value = 0.6;
        s.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await new Promise((r) => setTimeout(r, 500));
      const hitLabel = await cdp.evaluate(`document.querySelector('.hit').getAttribute('aria-label')`);
      if (!/pan R60/.test(hitLabel || '')) {
        throw new Error(`a panned hit must say so in its accessible name: ${JSON.stringify(hitLabel)}`);
      }
      await cdp.evaluate(`window.__panners.length = 0`);
      await cdp.evaluate(`document.querySelector('.hit').click()`);
      await new Promise((r) => setTimeout(r, 500));
      const hitPanned = await cdp.evaluate(`window.__panVals()`);
      if (hitPanned.length !== 1 || Math.abs(hitPanned[0] - 0.6) > 1e-6) {
        throw new Error(`auditioning a hit panned to 0.6 should build exactly that panner, saw ${JSON.stringify(hitPanned)}`);
      }
      // And it must be the *only* thing stored on an otherwise untouched hit —
      // full velocity still writes nothing.
      await waitFor(`(() => {
        const k = Object.keys(localStorage).find((k) => k.includes('autosave'));
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find((t) => t.kind === 'rhythm').id;
        const h = window.__savedNotes(d, id)[0];
        return h && Math.abs(h.pan - 0.6) < 1e-6 && !('vel' in h);
      })()`, 4000);
    });

    step('Recording: arm a track, count in, and play notes onto the grid', async () => {
      await goto(APP_URL);
      await waitFor(`document.querySelectorAll('.track').length === 5`);

      // The transport gained two buttons, both glyphed.
      const tp = await cdp.evaluate(`[...document.querySelectorAll('#transport-panel button')].map((b) => ({ id: b.id, svg: b.querySelectorAll('svg').length }))`);
      for (const id of ['record-btn', 'metronome-btn']) {
        const b = tp.find((x) => x.id === id);
        if (!b || b.svg !== 1) throw new Error(`expected a glyphed ${id} in the transport: ${JSON.stringify(tp)}`);
      }
      // Metronome is a remembered preference, not song data.
      await cdp.evaluate(`document.getElementById('metronome-btn').click()`);
      if (await cdp.evaluate(`document.getElementById('metronome-btn').getAttribute('aria-pressed')`) !== 'true') {
        throw new Error('the metronome button should toggle on');
      }
      if (await cdp.evaluate(`localStorage.getItem('music-studio-metronome')`) !== '1') {
        throw new Error('the metronome setting should be remembered per browser');
      }

      // Every track gets an R beside M and S.
      const btns = await cdp.evaluate(`[...document.querySelectorAll('.track')[0].querySelectorAll('.th-btns button')].map((b) => b.textContent)`);
      if (!btns.includes('R')) throw new Error(`expected a record-arm button beside M/S, got ${JSON.stringify(btns)}`);

      const armBass = `(() => {
        const t = [...document.querySelectorAll('.track')].find((t) => (t.querySelector('.th-name') || {}).textContent === 'Bass');
        [...t.querySelectorAll('.th-btns button')].find((b) => b.textContent === 'R').click();
      })()`;
      await cdp.evaluate(armBass);
      await waitFor(`document.querySelectorAll('.th-btns button.r.on').length === 1`);

      const key = (code, type) => cdp.evaluate(`window.dispatchEvent(new KeyboardEvent(${JSON.stringify(type)}, { code, bubbles: true }))`.replace('code,', `code: ${JSON.stringify(code)},`));
      const bassNotes = () => cdp.evaluate(`(() => {
        const k = Object.keys(localStorage).find((k) => k.includes('autosave'));
        const d = JSON.parse(localStorage.getItem(k));
        const id = (d.trackList.find((t) => t.name === 'Bass') || {}).id;
        return window.__savedNotes(d, id).map((n) => ({ start: n.start, len: n.len, freq: n.freq }));
      })()`);

      // Plain Play with a track armed means "listen", not "type into the song":
      // only Record captures. (Stopped is a different case — that is step
      // entry, covered by its own step below.)
      await cdp.evaluate(`document.getElementById('play').click()`);
      await waitFor(`document.body.classList.contains('playing')`, 3000);
      await key('KeyZ', 'keydown');
      await new Promise((r) => setTimeout(r, 150));
      await key('KeyZ', 'keyup');
      await cdp.evaluate(`document.getElementById('stop').click()`);
      await new Promise((r) => setTimeout(r, 400));
      const idle = await bassNotes();
      if (idle.length !== 0) throw new Error(`playing without recording should capture nothing, got ${JSON.stringify(idle)}`);

      // Record: a bar of count-in, then capture.
      await cdp.evaluate(`document.getElementById('record-btn').click()`);
      await waitFor(`document.body.classList.contains('counting-in')`, 2000);
      if (await cdp.evaluate(`document.body.classList.contains('playing')`)) {
        throw new Error('the transport must not roll until the count-in is over');
      }
      // And "not rolling" as the user sees it, not just as a class name: the
      // playhead must still be where it was a beat into the count-in.
      const playheadLeft = () => cdp.evaluate(`document.querySelector('.playhead').style.left`);
      const beforeCount = await playheadLeft();
      await new Promise((r) => setTimeout(r, 400));
      const duringCount = await playheadLeft();
      if (duringCount !== beforeCount) {
        throw new Error(`the playhead must not move during the count-in: ${beforeCount} -> ${duringCount}`);
      }
      await waitFor(`document.body.classList.contains('playing')`, 6000);
      await waitFor(`document.querySelector('.playhead').style.left !== ${JSON.stringify(beforeCount)}`, 3000);

      for (const code of ['KeyZ', 'KeyX', 'KeyC']) {
        await key(code, 'keydown');
        await new Promise((r) => setTimeout(r, 260));
        await key(code, 'keyup');
        await new Promise((r) => setTimeout(r, 60));
      }
      await new Promise((r) => setTimeout(r, 300));
      await cdp.evaluate(`document.getElementById('stop').click()`);
      await new Promise((r) => setTimeout(r, 500));

      const rec = await bassNotes();
      // Three, including one played a hair before the transport's zero — which
      // recording used to round up to beat one and, once it stopped snapping,
      // silently dropped instead.
      if (rec.length !== 3) throw new Error(`expected three recorded notes, got ${JSON.stringify(rec)}`);
      // Z X C are C, D and E of the current octave — the pitches, not just the
      // count, so a mis-wired key map can't pass.
      const freqs = rec.map((n) => Math.round(n.freq));
      if (freqs.join(',') !== '262,294,330') {
        throw new Error(`Z/X/C should record C, D and E, got ${JSON.stringify(freqs)}`);
      }
      // And they must land where they were played, not stacked on one column.
      // (Every note at column 0 is exactly what a stopped audio clock looks
      // like — see the autoplay flag at the top of this file.)
      const starts = rec.map((n) => n.start);
      if (new Set(starts).size !== 3 || Math.max(...starts) === 0) {
        throw new Error(`recorded notes should land on separate columns, got ${JSON.stringify(starts)}`);
      }
      if (starts.some((c, i) => i && c <= starts[i - 1])) {
        throw new Error(`recorded notes should be in the order played, got ${JSON.stringify(starts)}`);
      }
      // Every note is at least one grid step long, however briefly it was hit.
      if (rec.some((n) => n.len < 1)) throw new Error(`a recorded note should never be shorter than the grid: ${JSON.stringify(rec)}`);

      // Disarming hands the letter keys back to the shortcuts.
      await cdp.evaluate(armBass);
      await waitFor(`document.querySelectorAll('.th-btns button.r.on').length === 0`);
      await key('KeyZ', 'keydown');
      await key('KeyZ', 'keyup');
      await new Promise((r) => setTimeout(r, 400));
      const after = await bassNotes();
      if (after.length !== 3) throw new Error(`a disarmed track should ignore note keys, got ${JSON.stringify(after)}`);

      // Metronome is a remembered-per-browser preference (see above), which
      // means turning it on here outlives this step: fresh() reloads the same
      // page, not a new profile, so every later step's playback would click
      // too. Restore it before finishing rather than leaving that for whoever
      // hits it — it surfaced as a later step measuring nonzero output where
      // it expected silence, with nothing about *that* step's own code wrong.
      await cdp.evaluate(`document.getElementById('metronome-btn').click()`);
      if (await cdp.evaluate(`localStorage.getItem('music-studio-metronome')`) !== '0') {
        throw new Error('the metronome should turn back off, not just visually toggle');
      }
    });

    step('Step entry: with the transport stopped, keys write notes at the playhead', async () => {
      await goto(APP_URL);
      await waitFor(`document.querySelectorAll('.track').length === 5`);

      const key = (code, type) => cdp.evaluate(`window.dispatchEvent(new KeyboardEvent(${JSON.stringify(type)}, { code, bubbles: true }))`.replace('code,', `code: ${JSON.stringify(code)},`));
      const tap = async (code) => {
        await key(code, 'keydown');
        await new Promise((r) => setTimeout(r, 40));
        await key(code, 'keyup');
        await new Promise((r) => setTimeout(r, 80));
      };
      const arm = (name) => cdp.evaluate(`(() => {
        const t = [...document.querySelectorAll('.track')].find((t) => (t.querySelector('.th-name') || {}).textContent === ${JSON.stringify(name)});
        [...t.querySelectorAll('.th-btns button')].find((b) => b.textContent === 'R').click();
      })()`);
      const items = (name) => cdp.evaluate(`(() => {
        const k = Object.keys(localStorage).find((k) => k.includes('autosave'));
        const d = JSON.parse(localStorage.getItem(k));
        const id = (d.trackList.find((t) => t.name === ${JSON.stringify(name)}) || {}).id;
        return window.__savedNotes(d, id).map((n) => ({ start: n.start, len: n.len, freq: n.freq, type: n.type }))
          .sort((a, b) => a.start - b.start || (a.freq || 0) - (b.freq || 0));
      })()`);
      const playheadLeft = () => cdp.evaluate(`document.querySelector('.playhead').style.left`);
      // autosave() debounces by 400ms, and items() reads that draft.
      const settle = () => new Promise((r) => setTimeout(r, 700));
      const spoken = () => cdp.evaluate(`document.querySelector('#a11y-status').textContent`);

      await arm('Bass');
      await waitFor(`document.querySelectorAll('.th-btns button.r.on').length === 1`);
      const atStart = await playheadLeft();

      // One key at a time: C, D and E on consecutive grid steps, each a step
      // long. Nothing is playing — this is the whole point of step entry.
      for (const c of ['KeyZ', 'KeyX', 'KeyC']) await tap(c);
      await settle();
      let notes = await items('Bass');
      if (notes.length !== 3) throw new Error(`three taps should write three notes, got ${JSON.stringify(notes)}`);
      if (notes.map((n) => n.start).join(',') !== '0,1,2') {
        throw new Error(`each tap should advance the playhead one grid step, got ${JSON.stringify(notes.map((n) => n.start))}`);
      }
      if (notes.map((n) => Math.round(n.freq)).join(',') !== '262,294,330') {
        throw new Error(`Z/X/C should write C, D and E, got ${JSON.stringify(notes.map((n) => Math.round(n.freq)))}`);
      }
      if (notes.some((n) => n.len !== 1)) throw new Error(`a stepped note should be one grid step long: ${JSON.stringify(notes)}`);
      if (await playheadLeft() === atStart) throw new Error('the playhead should have moved with the entry cursor');
      if (!/C4|D4|E4/.test(await spoken())) throw new Error(`each stepped note should be announced, heard "${await spoken()}"`);

      // Keys held together are a chord: one column, and the cursor moves once.
      for (const c of ['KeyZ', 'KeyC', 'KeyB']) await key(c, 'keydown');
      await new Promise((r) => setTimeout(r, 80));
      for (const c of ['KeyZ', 'KeyC', 'KeyB']) await key(c, 'keyup');
      await settle();
      notes = await items('Bass');
      const chord = notes.filter((n) => n.start === 3);
      if (chord.length !== 3) throw new Error(`a held chord should land on one column, got ${JSON.stringify(notes)}`);
      await tap('KeyX');
      await settle();
      notes = await items('Bass');
      if (!notes.some((n) => n.start === 4) || notes.some((n) => n.start > 4)) {
        throw new Error(`the cursor should advance once for a whole chord, not once per key: ${JSON.stringify(notes.map((n) => n.start))}`);
      }

      // Right arrow leaves a rest; the next note skips that step.
      await key('ArrowRight', 'keydown');
      await new Promise((r) => setTimeout(r, 100));
      await tap('KeyV');   // F
      await settle();
      notes = await items('Bass');
      if (!notes.some((n) => n.start === 6 && Math.round(n.freq) === 349)) {
        throw new Error(`the right arrow should leave a rest, got ${JSON.stringify(notes)}`);
      }
      const before = notes.length;

      // Backspace steps back over the last step and clears it.
      await key('Backspace', 'keydown');
      await settle();
      notes = await items('Bass');
      if (notes.length !== before - 1 || notes.some((n) => n.start === 6)) {
        throw new Error(`Backspace should clear the step it steps back onto, got ${JSON.stringify(notes)}`);
      }
      if (!/Removed 1/.test(await spoken())) throw new Error(`clearing a step should be announced, heard "${await spoken()}"`);
      // And it left the cursor there, so the next note fills the gap it made.
      await tap('KeyN');   // A
      await settle();
      notes = await items('Bass');
      if (!notes.some((n) => n.start === 6 && Math.round(n.freq) === 440)) {
        throw new Error(`Backspace should leave the cursor on the step it cleared, got ${JSON.stringify(notes)}`);
      }

      // The cursor is a way of reading the grid, not only of writing it: every
      // move reports the position *and* what is already there. Without that a
      // screen-reader user can count bars but never find out what is in them.
      await cdp.evaluate(`document.getElementById('rtz').click()`);
      await new Promise((r) => setTimeout(r, 100));
      await key('ArrowRight', 'keydown');   // onto column 1 — D4 from the taps above
      await new Promise((r) => setTimeout(r, 150));
      let heard = await spoken();
      if (!/bar 1/.test(heard) || !/D4/.test(heard)) {
        throw new Error(`the cursor should read out what it lands on, heard "${heard}"`);
      }
      await key('ArrowRight', 'keydown');
      await key('ArrowRight', 'keydown');   // onto column 3 — the chord
      await new Promise((r) => setTimeout(r, 150));
      heard = await spoken();
      if (!/C4, E4, G4/.test(heard)) throw new Error(`a chord should be read low to high, heard "${heard}"`);
      await key('ArrowRight', 'keydown');
      await key('ArrowRight', 'keydown');   // column 5 was left as a rest
      await new Promise((r) => setTimeout(r, 150));
      heard = await spoken();
      if (!/empty/.test(heard)) throw new Error(`an empty step should say so, heard "${heard}"`);

      // End goes to where the part ends — one step past its last note — which
      // is where you would carry on writing, not to the end of the song.
      await key('End', 'keydown');
      await new Promise((r) => setTimeout(r, 150));
      heard = await spoken();
      if (!/bar 1 beat 4/.test(heard) || !/empty/.test(heard)) {
        throw new Error(`End should land one step past the last note, heard "${heard}"`);
      }
      await key('Home', 'keydown');
      await new Promise((r) => setTimeout(r, 150));
      heard = await spoken();
      if (!/bar 1 beat 1/.test(heard) || !/C4/.test(heard)) {
        throw new Error(`Home should return to the first step, heard "${heard}"`);
      }

      // The grid's other dimension: down moves the arm to the next track and
      // says what is under the cursor there.
      await key('ArrowDown', 'keydown');
      await new Promise((r) => setTimeout(r, 250));
      heard = await spoken();
      if (!/^Pad,/.test(heard) || !/empty/.test(heard)) {
        throw new Error(`down should move to the next track and read it, heard "${heard}"`);
      }
      if (await cdp.evaluate(`[...document.querySelectorAll('.track')].findIndex(t => t.querySelector('.th-btns button.r.on')) < 0`)) {
        throw new Error('moving between tracks should keep exactly one armed');
      }
      await key('ArrowUp', 'keydown');
      await new Promise((r) => setTimeout(r, 250));
      heard = await spoken();
      if (!/^Bass,/.test(heard)) throw new Error(`up should move back to the previous track, heard "${heard}"`);

      // Drums step in the same way, from the same row of keys.
      await cdp.evaluate(`document.getElementById('rtz').click()`);
      await arm('Rhythm');
      await waitFor(`document.querySelectorAll('.th-btns button.r.on').length === 1`);
      await tap('KeyZ');
      await tap('KeyX');
      await settle();
      const hits = await items('Rhythm');
      if (hits.length !== 2 || hits[0].type !== 'kick' || hits[1].type !== 'snare') {
        throw new Error(`stepping on a rhythm track should write kit hits, got ${JSON.stringify(hits)}`);
      }
      if (hits.map((h) => h.start).join(',') !== '0,1') {
        throw new Error(`stepped hits should advance the same way notes do, got ${JSON.stringify(hits.map((h) => h.start))}`);
      }
      // Arming the rhythm track moved the arm rather than adding to it, so
      // those two taps reached the kit and nothing else.
      if ((await items('Bass')).length !== before) {
        throw new Error('arming a second track should move the arm, not add to it');
      }
    });

    step('Voice pooling: notes share filter+gain nodes instead of one pair each', async () => {
      await fresh();
      // Pooling shipped, then sat switched off behind a leftover `return null`
      // for long enough that both README and DESIGN had drifted into claiming
      // something the build didn't do. What is asserted here is the invariant
      // itself rather than a node count: several note sources connect into the
      // *same* BiquadFilterNode. Unpooled that ratio is exactly 1:1, so this
      // cannot pass by accident.
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          (() => {
            window.__pool = { conns: 0, ids: [] };
            let nextId = 1;
            const make = BaseAudioContext.prototype.createBiquadFilter;
            BaseAudioContext.prototype.createBiquadFilter = function (...a) {
              const n = make.apply(this, a);
              n.__poolId = nextId++;
              return n;
            };
            const connect = AudioNode.prototype.connect;
            AudioNode.prototype.connect = function (dest, ...rest) {
              // Only a note's own voice source feeds a biquad directly: the
              // channel chain's EQ is fed from a GainNode, and the vibrato/
              // tremolo/FM LFOs connect to AudioParams, not nodes.
              if (dest instanceof BiquadFilterNode
                  && (this instanceof OscillatorNode || this instanceof AudioBufferSourceNode)) {
                window.__pool.conns++;
                window.__pool.ids.push(dest.__poolId);
              }
              return connect.call(this, dest, ...rest);
            };
          })();
        `,
      });
      await goto(APP_URL);
      await waitFor(`document.querySelectorAll('.track').length === 5`);
      await loadExample('Froggy Hop');
      await cdp.evaluate(`document.querySelector('#play').click()`);
      await new Promise((r) => setTimeout(r, 2500));
      await cdp.evaluate(`document.querySelector('#stop').click()`);

      const pool = await cdp.evaluate(`({ conns: window.__pool.conns, distinct: new Set(window.__pool.ids).size })`);
      if (pool.conns < 20) {
        throw new Error(`too few notes scheduled to say anything about pooling: ${JSON.stringify(pool)}`);
      }
      // Unpooled this is 1:1. Pooled, a channel's handful of voices carry the
      // whole part, so the margin is large — but assert a modest one, since the
      // exact ratio depends on how much of the song the lookahead reached.
      if (pool.distinct * 2 > pool.conns) {
        throw new Error(`notes should share pooled filters, got ${pool.distinct} filters for ${pool.conns} notes`);
      }
    });

    step('Noise buffers are seeded: identical across two page loads', async () => {
      await fresh();
      // The reverb tail and the six noise-based drum sounds used to be filled
      // from Math.random(), so they differed on every page load. Checksum the
      // buffers themselves as they are handed to the nodes that play them,
      // across two loads.
      //
      // This asserts the buffers, not the export. An earlier version of this
      // comment claimed that identical buffers meant an identical render; they
      // do not. Two exports of the same song still differ, even back to back in
      // one page load — see TODO.md for what that investigation ruled out.
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          (() => {
            window.__bufSums = {};
            const sum = (buf) => {
              let out = [];
              for (let c = 0; c < buf.numberOfChannels; c++) {
                const d = buf.getChannelData(c);
                let h = 0x811c9dc5;
                // Stride the samples: a full pass over a 2.2s stereo impulse on
                // every assignment is slow, and any seeding bug shifts the whole
                // sequence rather than one sample.
                for (let i = 0; i < d.length; i += 97) {
                  h ^= Math.round(d[i] * 1e6) | 0; h = Math.imul(h, 0x01000193) >>> 0;
                }
                out.push(h.toString(16));
              }
              return out.join('/') + '@' + buf.length;
            };
            const note = (kind, buf) => {
              if (!buf || window.__bufSums[kind]) return;
              try { window.__bufSums[kind] = sum(buf); } catch {}
            };
            const cd = Object.getOwnPropertyDescriptor(ConvolverNode.prototype, 'buffer');
            Object.defineProperty(ConvolverNode.prototype, 'buffer', {
              get() { return cd.get.call(this); },
              set(b) { note('reverb', b); cd.set.call(this, b); },
              configurable: true,
            });
            const bd = Object.getOwnPropertyDescriptor(AudioBufferSourceNode.prototype, 'buffer');
            Object.defineProperty(AudioBufferSourceNode.prototype, 'buffer', {
              get() { return bd.get.call(this); },
              // The two drum noise buffers differ in length (0.1s vs 0.9s), so
              // the key tells them apart without reaching into the app.
              set(b) { if (b) note(b.length > 20000 ? 'crashNoise' : 'noise', b); bd.set.call(this, b); },
              configurable: true,
            });
          })();
        `,
      });

      // Two separate loads: the buffers are built once per page and cached, so
      // asking twice in one session would prove nothing.
      const collect = async () => {
        await goto(APP_URL);
        await waitFor(`!!(${RHYTHM_LANE})`);
        // Place hits and audition them — that builds the noise buffers.
        await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
        // Row 1 is the snare (short noise buffer) and row 8 the crash (long
        // one); the kick on row 0 is a pure oscillator and would build neither.
        // One evaluate per click, re-querying the lane each time: placing a hit
        // re-renders and replaces the lane element, so a second dispatch on the
        // captured reference goes to a detached node whose rect reads all zeros
        // — the row it computes is then whatever the viewport coordinate
        // happens to divide into.
        for (const [row, x] of [[1, 60], [8, 120]]) {
          await cdp.evaluate(`(() => {
            const lane = ${RHYTHM_LANE};
            const r = lane.getBoundingClientRect();
            const rowH = r.height / 10;
            lane.dispatchEvent(new MouseEvent('click', {
              bubbles: true, clientX: r.left + ${x}, clientY: r.top + (${row} + 0.5) * rowH,
            }));
          })()`);
          await new Promise((r) => setTimeout(r, 350));
        }
        await new Promise((r) => setTimeout(r, 500));
        await cdp.evaluate(`[...document.querySelectorAll('.hit')].forEach(h => h.click())`);
        await new Promise((r) => setTimeout(r, 800));
        await cdp.evaluate(`document.querySelector('#play').click()`);
        await new Promise((r) => setTimeout(r, 1500));
        await cdp.evaluate(`document.querySelector('#stop').click()`);
        return cdp.evaluate(`JSON.parse(JSON.stringify(window.__bufSums))`);
      };
      const first = await collect();
      // Both, since a crash was placed: with only one captured, the other was
      // never compared and could be unseeded without this step noticing.
      if (!first.noise || !first.crashNoise) throw new Error(`both drum noise buffers should be captured, got ${JSON.stringify(first)}`);
      const second = await collect();
      for (const key of Object.keys(first)) {
        if (first[key] !== second[key]) {
          throw new Error(`${key} buffer differs between page loads (${first[key]} vs ${second[key]}) — it is not seeded`);
        }
      }
      if (Object.keys(second).length !== Object.keys(first).length) {
        throw new Error(`the two loads captured different buffers: ${JSON.stringify(first)} vs ${JSON.stringify(second)}`);
      }
    });

    step('Waveforms: all fourteen build a distinct sound, none is off in level, and PWM sweeps', async () => {
      await fresh();
      // The DOM can only show that ten buttons exist. What matters is that each
      // one produces different audio — a waveform that silently fell through to
      // `square` would look perfect and sound wrong — so render a note per
      // waveform offline and compare the PCM.
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          (() => {
            window.__waveRenders = [];
            const orig = OfflineAudioContext.prototype.startRendering;
            OfflineAudioContext.prototype.startRendering = function () {
              return orig.call(this).then((buf) => {
                const d = buf.getChannelData(0);
                let h = 0x811c9dc5, peak = 0, sq = 0, n = 0;
                for (let i = 0; i < d.length; i++) {
                  const a = Math.abs(d[i]);
                  if (a > peak) peak = a;
                  // RMS over the sounding part only: the render is padded with
                  // silence after the note, and averaging that in would just
                  // scale every waveform by the same amount anyway — but the
                  // threshold keeps the figure comparable to a hand check.
                  if (a > 1e-4) { sq += d[i] * d[i]; n++; }
                  const v = Math.round(d[i] * 1e5) | 0;
                  h ^= v & 255; h = Math.imul(h, 0x01000193) >>> 0;
                  h ^= (v >> 8) & 255; h = Math.imul(h, 0x01000193) >>> 0;
                }
                window.__waveRenders.push({ hash: h.toString(16), peak, rms: n ? Math.sqrt(sq / n) : 0 });
                return buf;
              });
            };
          })();
        `,
      });
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.track')`);
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`Array.from(document.querySelectorAll('#file-menu-panel button')).find(b => b.textContent.trim().startsWith('Add track')).click()`);
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-kind="pitch"] .lane');
        const r = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 40, clientY: r.top + 60 }));
      })()`);
      await waitFor(`document.querySelectorAll('.lane .note').length === 1`);

      // PWM's sweep is an LFO on the delay that sets the pulse width. Nothing in
      // the DOM or the PCM hash shows whether it is still connected, and a crude
      // duty-over-time metric is too noisy to assert on — so check the wiring,
      // the same way the vibrato step checks an LFO reaches osc.frequency.
      await cdp.evaluate(`(() => {
        window.__delayMod = 0;
        window.__delayParams = new WeakSet();
        const origDelay = BaseAudioContext.prototype.createDelay;
        BaseAudioContext.prototype.createDelay = function (...a) {
          const d = origDelay.apply(this, a);
          window.__delayParams.add(d.delayTime);
          return d;
        };
        const origConnect = AudioNode.prototype.connect;
        AudioNode.prototype.connect = function (dest, ...rest) {
          try { if (dest instanceof AudioParam && window.__delayParams.has(dest)) window.__delayMod++; } catch {}
          return origConnect.call(this, dest, ...rest);
        };
      })()`);

      // The layout check (rows/min-width) was specific to the button grid —
      // the trigger+floating-menu has nothing analogous to assert beyond
      // "it fits", already covered by the Icons test above. Read the menu
      // items' data-value (WAVEFORMS' own internal ids, not the display
      // labels) to drive the loop below — opening the trigger once just to
      // enumerate the values, same as the Icons test already does to count
      // them.
      await cdp.evaluate(`document.querySelector('.th-osc-trigger').click()`);
      await waitFor(`!!document.querySelector('.th-osc-menu')`);
      const optionValues = await cdp.evaluate(
        `[...document.querySelectorAll('.th-osc-menu button')].map(b => b.dataset.value)`);
      await cdp.evaluate(`document.querySelector('.th-osc-trigger').click()`); // close it back up
      if (optionValues.length !== 14) throw new Error(`expected 14 waveform options, got ${optionValues.length}`);

      const results = {};
      const delayMods = {};
      for (const value of optionValues) {
        const before = await cdp.evaluate(`window.__waveRenders.length`);
        // The menu is rebuilt fresh (and closes) on every selection, so each
        // pass through the loop has to reopen it before picking the next one.
        await cdp.evaluate(`document.querySelector('.th-osc-trigger').click()`);
        await waitFor(`!!document.querySelector('.th-osc-menu')`);
        await cdp.evaluate(`document.querySelector('.th-osc-menu button[data-value=${JSON.stringify(value)}]').click()`);
        await new Promise((r) => setTimeout(r, 300));
        await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
        // Reset here, not before the waveform click: clicking a waveform button
        // auditions a note, which spins up the live context and its chorus bus,
        // so counting from there makes the baseline depend on whether that
        // context already existed.
        await cdp.evaluate(`window.__delayMod = 0`);
        await cdp.evaluate(`document.getElementById('export-wav').click()`);
        await waitFor(`window.__waveRenders.length > ${before}`, 90000);
        results[value] = await cdp.evaluate(`window.__waveRenders[${before}]`);
        delayMods[value] = await cdp.evaluate(`window.__delayMod`);
      }
      // Not "PWM is the only one" — the shared chorus bus legitimately sweeps its
      // own delay on every render, so the baseline is non-zero. What must hold
      // is that every other waveform shares one baseline and PWM sits above it.
      // Keyed by the option's own value ('pwm'), not its display label ('PWM'),
      // matching the loop above.
      const baseline = Object.keys(delayMods).filter((n) => n !== 'pwm').map((n) => delayMods[n]);
      if (new Set(baseline).size !== 1) {
        throw new Error(`waveforms other than PWM should all modulate the same number of delays: ${JSON.stringify(delayMods)}`);
      }
      if (delayMods['pwm'] <= baseline[0]) {
        throw new Error(`PWM built no LFO on its pulse-width delay — the sweep is gone: ${JSON.stringify(delayMods)}`);
      }
      // Ten exports have just run through the Export WAV button's busy state.
      // That state used to assign an hourglass straight to textContent, which
      // wiped the button's SVG child — and restoring the text alone never
      // brought it back, so one export left it iconless for the session. The
      // icons step above can't see this: it runs before anything is exported.
      const wavBtn = await cdp.evaluate(`(() => {
        const b = document.getElementById('export-wav');
        return { svgs: b.querySelectorAll('svg').length, text: b.textContent.trim(), disabled: b.disabled };
      })()`);
      if (wavBtn.svgs !== 1 || wavBtn.text !== 'Export WAV' || wavBtn.disabled) {
        throw new Error(`Export WAV should come back out of its busy state intact: ${JSON.stringify(wavBtn)}`);
      }

      const names = Object.keys(results);
      if (names.length !== 14) throw new Error(`rendered ${names.length} waveforms, expected 14`);
      const silent = names.filter((n) => results[n].peak <= 0.001);
      if (silent.length) throw new Error(`waveform(s) produced no sound: ${JSON.stringify(silent)}`);
      // FM at its default Depth of 0 IS a plain sine (addFmModulator returns
      // early), and Harmonics at its default (fundamental only, phase 0) IS a
      // plain sine too — so those hashing alike is correct rather than a
      // fall-through. Asserting it keeps the check honest if that changes.
      if (results['fm'].hash !== results['sine'].hash) {
        throw new Error('FM at depth 0 should be identical to a plain sine');
      }
      if (results['harmonics'].hash !== results['sine'].hash) {
        throw new Error('Harmonics at its default (fundamental only) should be identical to a plain sine');
      }
      const others = names.filter((n) => n !== 'fm' && n !== 'harmonics');
      const hashes = new Set(others.map((n) => results[n].hash));
      if (hashes.size !== others.length) {
        throw new Error(`waveforms are not all distinct: ${JSON.stringify(Object.fromEntries(others.map((n) => [n, results[n].hash])))}`);
      }

      // Switching waveform must not jump the level. Measured on RMS, not peak,
      // and that correction is the point of this block.
      //
      // A peak spread of up to 4.4 dB across pitch previously read to me as
      // "noise and ring aren't levelled", and was filed as audio work; the
      // retraction is in DONE.md.
      // Measuring RMS alongside peak says otherwise: every waveform's RMS is
      // flat across the range (C5 against E4, all ten within 0.05 dB), while
      // peak swings purely from crest factor — the noise loop is 93 samples
      // whose phase against the envelope shifts with playbackRate, and ring
      // mod's peak follows the carrier/modulator beat. Loudness never moved.
      //
      // At equal peak the waveforms' RMS necessarily differs, because that is
      // what crest factor means: a square is 1, a sine 1.41. Measured against
      // square at C5: sine/FM -1.5, NES Tri -2.9, triangle -3.2, PWM/half sine
      // -3.4, noise -4.5, saw -4.7, ring -6.2 dB. Noise sits mid-pack and ring
      // is the quietest by 1.5 dB. So the band is the spread the app
      // inherently has; what it catches is a waveform falling outside it —
      // which is the original bug exactly, a noise buffer ~5 dB hot, whose RMS
      // would have landed above square's.
      // `pluck` gets a lower floor, for the reason its peak gets a wider band
      // below: a struck string decays across the note, so its RMS over the
      // note sits under any sustained tone's. The old DelayNode loop only
      // cleared -7 because it rang flat and so decayed more slowly; tuned
      // correctly and calibrated so the bundled songs keep the balance they
      // were written with (Vowel & String had gone 4dB hot and clipped), it
      // measures about -8.
      for (const n of names) {
        const rel = 20 * Math.log10(results[n].rms / results['square'].rms);
        const floor = n === 'pluck' ? -10 : -7;
        if (rel > 0.5 || rel < floor) {
          throw new Error(`${n} sits ${rel.toFixed(1)} dB (RMS) from Square, outside the ${floor}..+0.5 dB band`);
        }
      }
      // Peak too, loosely: it costs headroom even when loudness is right. Wide
      // on purpose — the crest-factor swing above is real, not a fault.
      //
      // `pluck` is the one waveform here that isn't a repeating cycle: a
      // struck string is loud for an instant and quiet for most of its ~1.6s
      // decay, so its crest factor sits well outside anything a sustained
      // tone can produce — bringing its onset down to this band's ceiling
      // means bringing the whole note down first, which the RMS check above
      // would then fail instead. Measured: a DynamicsCompressor and a static
      // per-sample clip curve, tried in that order, both went for the whole
      // decay rather than just the onset and quieted the note 15+dB. Checked
      // on its own wider band instead of forcing a level fight it can't win.
      for (const n of names.filter((x) => x !== 'pluck')) {
        const rel = 20 * Math.log10(results[n].peak / results['square'].peak);
        if (rel > 1.5 || rel < -6) {
          throw new Error(`${n} peaks ${rel.toFixed(1)} dB from Square, outside the -6..+1.5 dB band`);
        }
      }
      const pluckPeakRel = 20 * Math.log10(results['pluck'].peak / results['square'].peak);
      if (pluckPeakRel > 8 || pluckPeakRel < -6) {
        throw new Error(`pluck peaks ${pluckPeakRel.toFixed(1)} dB from Square, outside its own -6..+8 dB band`);
      }
    });

    step('PWM: the sweep free-runs across notes instead of restarting on each one', async () => {
      await fresh();
      // The wiring check in the step above proves an LFO reaches the pulse-width
      // delay; it cannot tell a per-note LFO from the shared per-track one. Only
      // the audio can, because the difference IS the phase: a per-note LFO
      // starts at 0 every time, so every note begins at the same 50% duty.
      //
      // Duty is readable straight out of the PCM. Saw-minus-delayed-saw is a
      // rectangle whose positive part lasts (1 - duty) of each period, so the
      // fraction of positive samples just after a note's onset gives the duty
      // that note started on. Against the per-note LFO this spread was 0.02 —
      // the same as a plain square's measurement noise — so the threshold below
      // is nowhere near it in either direction.
      await cdp.evaluate(`(() => {
        window.__pwmDuty = null;
        const orig = OfflineAudioContext.prototype.startRendering;
        OfflineAudioContext.prototype.startRendering = function () {
          return orig.call(this).then((buf) => {
            const d = buf.getChannelData(0), sr = buf.sampleRate;
            let peak = 0;
            for (let i = 0; i < d.length; i++) if (Math.abs(d[i]) > peak) peak = Math.abs(d[i]);
            const blk = Math.round(sr * 0.005), env = [];
            for (let i = 0; i + blk <= d.length; i += blk) {
              let m = 0; for (let j = i; j < i + blk; j++) if (Math.abs(d[j]) > m) m = Math.abs(d[j]);
              env.push(m);
            }
            // Onsets: the envelope crossing up through 20% of peak, ignoring
            // re-crossings inside one note.
            const thr = peak * 0.2, onsets = [];
            for (let b = 1; b < env.length; b++) {
              if (env[b] > thr && env[b - 1] <= thr) {
                const s = b * blk;
                if (!onsets.length || s - onsets[onsets.length - 1] > sr * 0.05) onsets.push(s);
              }
            }
            const win = Math.round(sr * 0.03), skip = Math.round(sr * 0.005);
            window.__pwmDuty = onsets.map((s) => {
              let pos = 0, n = 0;
              for (let i = s + skip; i < s + skip + win && i < d.length; i++) { if (d[i] > 0) pos++; n++; }
              return n ? 1 - pos / n : 0.5;
            });
            return buf;
          });
        };
      })()`);
      // Eight short notes at one pitch: long enough a run that a 0.8Hz sweep
      // covers most of a cycle, short enough that each note is well inside it.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      const placed = await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-kind="pitch"] .lane');
        const r = lane.getBoundingClientRect();
        // All eight, inside this lane's own height, counted from a fresh
        // query. It used to place seven and rely on the eighth being left
        // over; +60 landed in the *next* track's lane, which the old
        // whole-document count happily included; and render() rebuilds the
        // lane, so the reference captured above is detached by the end.
        const y = r.top + Math.min(40, r.height / 2);
        for (let i = 0; i < 8; i++) {
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 40 + i * 60, clientY: y }));
        }
        return document.querySelector('.track[data-kind="pitch"] .lane').querySelectorAll('.note').length;
      })()`);
      if (placed !== 8) throw new Error(`expected 8 notes on the PWM track, got ${placed}`);
      await cdp.evaluate(`document.querySelector('.th-osc-trigger').click()`);
      await waitFor(`!!document.querySelector('.th-osc-menu')`);
      await cdp.evaluate(`document.querySelector('.th-osc-menu button[data-value="pwm"]').click()`);
      await new Promise((r) => setTimeout(r, 300));
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`document.getElementById('export-wav').click()`);
      await waitFor(`!!window.__pwmDuty`, 90000);
      const duty = await cdp.evaluate(`window.__pwmDuty`);
      if (duty.length < 6) throw new Error(`only found ${duty.length} note onsets in the render, expected 8`);
      const spread = Math.max(...duty) - Math.min(...duty);
      if (spread < 0.2) {
        throw new Error(`consecutive PWM notes started within ${spread.toFixed(3)} duty of each other — the sweep is restarting per note: ${JSON.stringify(duty)}`);
      }
      // The sweep is PWM_CENTRE +/- PWM_WIDTH, so nothing may land outside it;
      // a note reading near 0 or 1 would mean the delay ran past the period.
      const out = duty.filter((v) => v < 0.2 || v > 0.8);
      if (out.length) throw new Error(`PWM duty left the 25%-75% sweep range: ${JSON.stringify(duty)}`);
    });

    step('Duty: a square track has its own default, and a note can override it', async () => {
      await fresh();
      // setPeriodicWave() takes an opaque PeriodicWave, so the DOM and the node
      // graph both hide which pulse width was used. Patch pulseWave's consumer
      // instead: record every duty that reaches setPeriodicWave via the app's
      // own cache, keyed by the wave object it hands back.
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          (() => {
          window.__duty = [];
          const origCreate = AudioContext.prototype.createPeriodicWave;
          AudioContext.prototype.createPeriodicWave = function (real, imag, ...rest) {
            const w = origCreate.call(this, real, imag, ...rest);
            // A pulse wave's nth harmonic is (2/(n*pi)) * sin(n*pi*duty); the
            // first two give the duty back without needing the app's internals.
            try {
              const a1 = imag[1] / (2 / Math.PI);
              window.__waveDuty = window.__waveDuty || new WeakMap();
              window.__waveDuty.set(w, Math.asin(Math.max(-1, Math.min(1, a1))) / Math.PI);
            } catch {}
            return w;
          };
          const origSet = OscillatorNode.prototype.setPeriodicWave;
          OscillatorNode.prototype.setPeriodicWave = function (w) {
            try { if (window.__waveDuty && window.__waveDuty.has(w)) window.__duty.push(window.__waveDuty.get(w)); } catch {}
            return origSet.call(this, w);
          };
          })();
        `,
      });
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.track')`);
      // The starter layout's Lead track is `square`, so its Envelope panel must
      // offer Duty — this step used to add a track first, from when a new
      // project had no tonal one to work with.
      await cdp.evaluate(`(() => {
        const head = document.querySelector('.track[data-kind="pitch"] .track-header');
        [...head.querySelectorAll('.th-tool-btn')].find(b => /Env/.test(b.textContent)).click();
      })()`);
      await waitFor(`!!document.querySelector('.adsr-select')`);
      const opts = await cdp.evaluate(
        `[...document.querySelector('.adsr-select').options].map(o => o.textContent)`);
      if (opts.join('|') !== 'Square (50%)|12.5%|25%|50%|75%') {
        throw new Error(`unexpected track Duty options: ${JSON.stringify(opts)}`);
      }

      // Set the track to 12.5% and place a note that doesn't override it.
      await cdp.evaluate(`(() => {
        const sel = document.querySelector('.adsr-select');
        sel.value = '0.125'; sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await new Promise((r) => setTimeout(r, 400));
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`window.__duty = []`);
      await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-kind="pitch"] .lane');
        const r = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 200, clientY: r.top + 120 }));
      })()`);
      await new Promise((r) => setTimeout(r, 600));
      const inherited = await cdp.evaluate(`window.__duty.slice()`);
      if (!inherited.some((d) => Math.abs(d - 0.125) < 0.01)) {
        throw new Error(`a note should inherit the track's 12.5% duty, saw ${JSON.stringify(inherited)}`);
      }

      // The inspector's first option must name the track's value, not "50%".
      await waitFor(`!!document.querySelector('.inspector select')`);
      const noteOpts = await cdp.evaluate(`(() => {
        const sel = [...document.querySelectorAll('.inspector select')].find(s => /Track default/.test(s.options[0]?.textContent || ''));
        return sel ? [...sel.options].map(o => o.textContent) : null;
      })()`);
      if (!noteOpts || noteOpts[0] !== 'Track default (12.5%)') {
        throw new Error(`the note's Duty should name the track default: ${JSON.stringify(noteOpts)}`);
      }

      // Overriding on the note must win over the track.
      await cdp.evaluate(`(() => {
        const sel = [...document.querySelectorAll('.inspector select')].find(s => /Track default/.test(s.options[0]?.textContent || ''));
        sel.value = '0.75'; sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await new Promise((r) => setTimeout(r, 400));
      await cdp.evaluate(`window.__duty = []`);
      await cdp.evaluate(`document.querySelector('.lane .note').click()`);
      await new Promise((r) => setTimeout(r, 600));
      const overridden = await cdp.evaluate(`window.__duty.slice()`);
      if (!overridden.some((d) => Math.abs(d - 0.25) < 0.01)) {
        // asin() folds 0.75 onto its supplement, so a 75% pulse reads back as 25%.
        throw new Error(`the note's own 75% duty should win over the track, saw ${JSON.stringify(overridden)}`);
      }

      // A portamento note must inherit the track's Duty too. It has its own
      // scheduler, which for a while kept a hand-written copy of the waveform
      // selection reading note.duty directly — so the track default silently
      // never reached a glided note. Structurally it now shares
      // createVoiceSource(); this checks that rather than assuming it.
      await cdp.evaluate(`(() => {
        const sel = [...document.querySelectorAll('.inspector select')].find(s => /Track default/.test(s.options[0]?.textContent || ''));
        sel.value = ''; sel.dispatchEvent(new Event('change', { bubbles: true })); // back to inheriting
      })()`);
      await new Promise((r) => setTimeout(r, 300));
      await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-kind="pitch"] .lane');
        const n = lane.querySelector('.note').getBoundingClientRect();
        // 1.2 columns along, not 1.5: the grid snap rounds, so aiming at the
        // middle of the next cell lands two columns away and leaves a gap —
        // and a gap means the portamento path never runs.
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true,
          clientX: n.left + n.width * 1.2, clientY: n.top + n.height / 2 }));
      })()`);
      await waitFor(`document.querySelectorAll('.lane .note').length === 2`);
      const pair = await cdp.evaluate(`(() => {
        const ns = [...document.querySelectorAll('.lane .note')]
          .map(n => n.getBoundingClientRect()).sort((a, b) => a.left - b.left);
        return { gap: Math.round(ns[1].left - ns[0].left), width: Math.round(ns[0].width), sameRow: Math.abs(ns[0].top - ns[1].top) < 1 };
      })()`);
      if (pair.gap !== pair.width || !pair.sameRow) {
        throw new Error(`the two notes must be contiguous and on one row for a glide: ${JSON.stringify(pair)}`);
      }
      await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-kind="pitch"] .lane');
        lane.querySelector('.note').click();
      })()`);
      await waitFor(`!!document.querySelector('.inspector .fx-toggle')`);
      await cdp.evaluate(`document.querySelector('.inspector [data-move="porta"]').click()`);
      await new Promise((r) => setTimeout(r, 300));
      // Play, don't preview. Clicking a note auditions it through scheduleTone;
      // schedulePortamentoTone only runs from actual playback, so a preview
      // here would exercise the wrong scheduler and pass whatever the state of
      // the glided path — which is exactly how the first version of this check
      // passed with the bug deliberately put back.
      await cdp.evaluate(`window.__duty = []`);
      await cdp.evaluate(`document.querySelector('#rtz').click()`);
      await cdp.evaluate(`document.querySelector('#play').click()`);
      await new Promise((r) => setTimeout(r, 1500));
      await cdp.evaluate(`document.querySelector('#stop').click()`);
      const portaDuty = await cdp.evaluate(`window.__duty.slice()`);
      if (!portaDuty.some((d) => Math.abs(d - 0.125) < 0.01)) {
        throw new Error(`a portamento note should inherit the track's 12.5% duty, saw ${JSON.stringify(portaDuty)}`);
      }

      // A non-square track must not offer the control at all.
      await cdp.evaluate(`(() => {
        const head = document.querySelector('.track[data-kind="pitch"] .track-header');
        head.querySelector('.th-osc-trigger').click();
      })()`);
      await waitFor(`!!document.querySelector('.th-osc-menu')`);
      await cdp.evaluate(`document.querySelector('.th-osc-menu button[data-value="sine"]').click()`);
      await new Promise((r) => setTimeout(r, 400));
      const afterSine = await cdp.evaluate(`document.querySelectorAll('.adsr-select').length`);
      if (afterSine !== 0) throw new Error('Duty should only show on a square track');
    });

    step('Per-track vibrato reaches the note oscillator, and only on tonal tracks', async () => {
      await fresh();
      // Vibrato cannot be an insert like the other per-track effects — pitch
      // modulation has to reach each note's own oscillator — so the check is
      // that an LFO actually gets connected to an OscillatorNode's frequency,
      // which no DOM assertion can show. Patch connect() before load and
      // record what lands on a `frequency` AudioParam.
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          (() => {
          window.__freqMod = [];
          const origConnect = AudioNode.prototype.connect;
          AudioNode.prototype.connect = function (dest, ...rest) {
            try {
              if (dest instanceof AudioParam && window.__freqParams && window.__freqParams.has(dest)) {
                // Keep the param itself, not its .value: the app sets a
                // note's pitch with setValueAtTime, which leaves .value at the
                // oscillator's 440Hz default. __readFreqMod() below pairs each
                // modulator gain with the frequency actually scheduled, so the
                // assertion can be exact instead of guessing at a range.
                window.__freqMod.push(this.gain ? { gain: this.gain.value, param: dest } : null);
              }
            } catch {}
            return origConnect.call(this, dest, ...rest);
          };
          window.__freqParams = new WeakSet();
          window.__freqSet = new WeakMap();
          const origSVT = AudioParam.prototype.setValueAtTime;
          AudioParam.prototype.setValueAtTime = function (v, t) {
            try { if (window.__freqParams.has(this)) window.__freqSet.set(this, v); } catch {}
            return origSVT.call(this, v, t);
          };
          // Read after the note is scheduled, so the order of "set the pitch"
          // and "connect the LFO" inside scheduleTone() doesn't matter.
          window.__readFreqMod = () => window.__freqMod.map((m) => m && ({
            gain: m.gain, freq: window.__freqSet.get(m.param) ?? m.param.value,
          }));
          const origOsc = AudioContext.prototype.createOscillator;
          AudioContext.prototype.createOscillator = function () {
            const o = origOsc.call(this);
            window.__freqParams.add(o.frequency);
            return o;
          };
          })();
        `,
      });
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.track')`);

      // The rhythm track's "+ Add effect" menu must not offer Vibrato.
      // Reached by its own header rather than "the first track" — the
      // starter layout puts four tonal tracks ahead of it.
      const rhythmHead = `document.querySelector('.track[data-kind="rhythm"] .track-header')`;
      await waitFor(`!!(${rhythmHead}).querySelector('.th-fx-panel')`);
      await cdp.evaluate(`(${rhythmHead}).querySelector('.th-fx-panel').querySelector('.th-fx-add-btn').click()`);
      await waitFor(`!!document.querySelector('.th-fx-add-menu')`);
      const rhythmMenu = await cdp.evaluate(`[...document.querySelectorAll('.th-fx-add-menu button')].map(b => b.textContent.trim())`);
      if (rhythmMenu.includes('Vibrato')) throw new Error(`a rhythm track's add menu must not offer Vibrato: ${JSON.stringify(rhythmMenu)}`);
      if (!rhythmMenu.includes('Tremolo')) throw new Error(`the rhythm add menu lost its other effects: ${JSON.stringify(rhythmMenu)}`);
      await cdp.evaluate(`(${rhythmHead}).querySelector('.th-fx-add-btn').click()`); // close the menu back up

      // A tonal track must offer it. Add a fresh one so its FX panel starts
      // empty (the starter tracks may already be dirtied by earlier steps).
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      const idsBefore = await cdp.evaluate(`[...document.querySelectorAll('.track')].map(t => t.dataset.track)`);
      await cdp.evaluate(`Array.from(document.querySelectorAll('#file-menu-panel button')).find(b => b.textContent.trim().startsWith('Add track')).click()`);
      await waitFor(`document.querySelectorAll('.track').length === ${idsBefore.length} + 1`);
      const newTrackId = await cdp.evaluate(
        `[...document.querySelectorAll('.track')].map(t => t.dataset.track).find(id => !${JSON.stringify(idsBefore)}.includes(id))`);
      // Keyed on the new track's own id rather than "the tonal track with no
      // FX chip yet" — that predicate stops matching this very track the
      // moment the steps below add one, so a live re-query of it would start
      // silently picking a *different*, still-clean starter track instead.
      const newTonalHead = `document.querySelector('.track[data-track="${newTrackId}"] .track-header')`;
      await waitFor(`!!(${newTonalHead}).querySelector('.th-fx-panel')`);
      await cdp.evaluate(`(${newTonalHead}).querySelector('.th-fx-panel').querySelector('.th-fx-add-btn').click()`);
      await waitFor(`!!document.querySelector('.th-fx-add-menu')`);
      const tonalMenu = await cdp.evaluate(`[...document.querySelectorAll('.th-fx-add-menu button')].map(b => b.textContent.trim())`);
      if (!tonalMenu.includes('Vibrato')) throw new Error(`a tonal track's add menu should offer Vibrato: ${JSON.stringify(tonalMenu)}`);
      await cdp.evaluate(`[...document.querySelectorAll('.th-fx-add-menu button')].find(b => b.textContent.trim() === 'Vibrato').click()`);
      await waitFor(`!!document.querySelector('.th-strip-section[data-key="vibrato"]')`);

      // Set a depth, place a note, and confirm an LFO reaches its frequency.
      // 50 cents on a 523.25Hz note => 523.25 * (2^(50/1200) - 1) ~= 15.3Hz.
      // 0 -> 50 at a 1-cent step is 50 presses.
      await cdp.evaluate(`(() => {
        const dial = [...document.querySelector('.th-strip-section[data-key="vibrato"]').querySelectorAll('.th-knob')]
          .find(k => k.querySelector('.th-knob-label').textContent === 'Depth').querySelector('.th-knob-dial');
        dial.focus();
        for (let i = 0; i < 50; i++) dial.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      })()`);
      await new Promise((r) => setTimeout(r, 300));

      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`window.__freqMod = []`);
      // Keyed on the same stable track id as newTonalHead above, rather than
      // matching a `.lane` back to a header — `.lane` elements aren't direct
      // children of `.track-header`, so that indirection is worth avoiding
      // now that the id is already in hand.
      await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-track="${newTrackId}"] .lane');
        const r = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 200, clientY: r.top + 120 }));
      })()`);
      await new Promise((r) => setTimeout(r, 600));
      const mod = await cdp.evaluate(`window.__readFreqMod()`);
      // Exact, not a range: 50 cents of a note at f Hz is f * (2^(50/1200) - 1)
      // deep, so the check works out the expectation from the frequency the
      // app actually used.
      const want = (f) => f * (Math.pow(2, 50 / 1200) - 1);
      if (!mod.some((v) => v && Math.abs(v.gain - want(v.freq)) < 0.5)) {
        throw new Error(`a 50-cent track vibrato should modulate the note's own frequency, saw ${JSON.stringify(mod)}`);
      }

      // The pen-tool click above was an outside click, which now correctly
      // light-dismisses the vibrato popover (Fix 1) — reopen it via its chip
      // before touching the dial again.
      await cdp.evaluate(`(() => {
        const head = ${newTonalHead};
        if (document.querySelector('.th-strip-section[data-key="vibrato"]')) return;
        [...head.querySelectorAll('.th-fx-chip')].find(c => c.querySelector('.th-fx-chip-body').getAttribute('aria-label').split(', ').slice(1).join(', ') === 'Vibrato')
          .querySelector('.th-fx-chip-body').click();
      })()`);
      await waitFor(`!!document.querySelector('.th-strip-section[data-key="vibrato"]')`);

      // At depth 0 nothing must be connected — an untouched track is unchanged.
      await cdp.evaluate(`(() => {
        const dial = [...document.querySelector('.th-strip-section[data-key="vibrato"]').querySelectorAll('.th-knob')]
          .find(k => k.querySelector('.th-knob-label').textContent === 'Depth').querySelector('.th-knob-dial');
        dial.focus();
        for (let i = 0; i < 50; i++) dial.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      })()`);
      await new Promise((r) => setTimeout(r, 300));
      await cdp.evaluate(`window.__freqMod = []`);
      // Counted, so "nothing connected" can't be satisfied by nothing having
      // played: the note has to exist and its click has to audition it.
      await cdp.evaluate(`(() => {
        window.__previewStarts = 0;
        if (!window.__startsPatched) {
          window.__startsPatched = true;
          const real = AudioScheduledSourceNode.prototype.start;
          AudioScheduledSourceNode.prototype.start = function (...a) { window.__previewStarts++; return real.apply(this, a); };
        }
      })()`);
      if (!await cdp.evaluate(`!!document.querySelector('.lane .note')`)) throw new Error('no note to audition at depth 0');
      await cdp.evaluate(`document.querySelector('.lane .note').click()`);
      await new Promise((r) => setTimeout(r, 600));
      if (!(await cdp.evaluate(`window.__previewStarts`) > 0)) throw new Error('clicking the note auditioned nothing, so depth 0 went untested');
      const off = await cdp.evaluate(`window.__freqMod.slice()`);
      if (off.length !== 0) {
        throw new Error(`depth 0 should connect no vibrato LFO at all, saw ${JSON.stringify(off)}`);
      }
    });

    step('FX panel: bypass writes the default value to the audio graph, not the dialled one', async () => {
      await fresh();
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          (() => {
            window.__biquads = [];
            const orig = BaseAudioContext.prototype.createBiquadFilter;
            BaseAudioContext.prototype.createBiquadFilter = function () {
              const n = orig.call(this);
              window.__biquads.push(n);
              return n;
            };
          })();
        `,
      });
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      // The audio graph is built lazily by ensureCtx(), not at page load —
      // window.__biquads is empty until something actually starts audio, so
      // place a note (the same trigger the pan test above uses: previewNote()
      // calls ensureCtx()) before looking at any node it builds.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      const tonalLane = `document.querySelector('.track[data-kind="pitch"] .lane')`;
      await cdp.evaluate(`(() => {
        const lane = ${tonalLane};
        const r = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 200, clientY: r.top + 60 }));
      })()`);
      await waitFor(`!!document.querySelector('.lane .note')`);

      const headSel = `document.querySelector('.track[data-kind="pitch"] .track-header')`;
      await cdp.evaluate(`(${headSel}).querySelector('.th-fx-panel').querySelector('.th-fx-add-btn').click()`);
      await waitFor(`!!document.querySelector('.th-fx-add-menu')`);
      await cdp.evaluate(`[...document.querySelectorAll('.th-fx-add-menu button')].find(b => b.textContent.trim() === 'EQ').click()`);
      await waitFor(`!!document.querySelector('.th-strip-section[data-key="eq"]')`);
      // 0 -> 6 at a 0.5 step is 12 presses.
      await cdp.evaluate(`(() => {
        const dial = [...document.querySelector('.th-strip-section[data-key="eq"]').querySelectorAll('.th-knob')]
          .find(k => k.querySelector('.th-knob-label').textContent === 'Lo').querySelector('.th-knob-dial');
        dial.focus();
        for (let i = 0; i < 12; i++) dial.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      })()`);
      // ensureCtx() builds the song-global master EQ (buildMasterFXChain, its
      // own low/mid/high trio) before it builds any per-track chain, so this
      // track's own low-shelf band is NOT reliably window.__biquads[0] — find
      // it by the one gain value only this dial press can have produced,
      // rather than assuming a fixed index into creation order.
      await waitFor(`window.__biquads.some(b => b.gain.value === 6)`);
      const idx = await cdp.evaluate(`window.__biquads.findIndex(b => b.gain.value === 6)`);

      await cdp.evaluate(`document.querySelector('.th-strip-section[data-key="eq"]').querySelector('.th-fx-chip-bypass').click()`);
      await waitFor(`window.__biquads[${idx}].gain.value === 0`);
      const knobStillSix = await cdp.evaluate(`[...document.querySelector('.th-strip-section[data-key="eq"]').querySelectorAll('.th-knob')]
        .find(k => k.querySelector('.th-knob-label').textContent === 'Lo').querySelector('.th-knob-val').textContent`);
      if (knobStillSix !== '6.0dB') throw new Error(`bypass must not change what the knob displays, Lo now reads ${knobStillSix}`);

      await cdp.evaluate(`document.querySelector('.th-strip-section[data-key="eq"]').querySelector('.th-fx-chip-bypass').click()`);
      await waitFor(`window.__biquads[${idx}].gain.value === 6`);
    });

    // A shared helper for the two steps below: opens the automation lane on
    // the first track, picks `param`, and clicks one point near the top.
    async function drawAutomationPoint(param) {
      await cdp.evaluate(`Array.from(document.querySelectorAll('.track')[0].querySelectorAll('button')).find(b => b.textContent.includes('Auto')).click()`);
      await waitFor(`!!document.querySelector('.automation-lane-el')`);
      await cdp.evaluate(`(() => {
        const sel = document.querySelector('.automation-header select');
        sel.value = ${JSON.stringify(param)};
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitFor(`document.querySelector('.automation-header select').value === ${JSON.stringify(param)}`);
      await cdp.evaluate(`(() => {
        const lane = document.querySelector('.automation-lane-el');
        const rect = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + 1, clientY: rect.top + 6 }));
      })()`);
      await waitFor(`!!document.querySelector('.automation-point')`);
      await cdp.evaluate(`[...document.querySelectorAll('.automation-header button')].find(b => b.title === 'Close automation lane').click()`);
    }

    step('FX panel: an automated send shows its chip even with the knob at zero', async () => {
      // The asymmetry this was written for: the Automation dropdown offers
      // Delay/Chorus/Reverb regardless of which chips exist, so a curve could
      // be audibly moving a send while the panel showed nothing at all —
      // isEffectDefault() is true when the level is still 0.
      await goto(APP_URL);
      await waitFor(`document.querySelectorAll('.track').length === 5`);
      const chipKeys = `[...document.querySelectorAll('.track')[0].querySelectorAll('.th-fx-chip')].map(c => c.dataset.key)`;
      const fresh = await cdp.evaluate(chipKeys);
      if (fresh.length) throw new Error(`a starter track should begin with no chips, got ${JSON.stringify(fresh)}`);

      await drawAutomationPoint('reverb');
      const after = await cdp.evaluate(chipKeys);
      if (!after.includes('sendReverb')) {
        throw new Error(`drawing a Reverb curve should reveal its chip, chips are ${JSON.stringify(after)}`);
      }
      // And the strip section it points at exists, so the curve is reachable.
      const inStrip = await cdp.evaluate(`!!document.querySelector('.th-strip-section[data-key="sendReverb"]')`);
      if (!inStrip) throw new Error('the revealed effect should also have a section in the track strip');
    });

    step('FX panel: removing an effect removes its automation curve too', async () => {
      // Removal is not bypass, and scheduleAutomationForChunk() only gates on
      // isFxBypassed() — so a curve left behind by a removed chip keeps
      // playing with nothing on screen that explains it.
      await goto(APP_URL);
      await waitFor(`document.querySelectorAll('.track').length === 5`);
      await addFxEffect('Delay');
      await drawAutomationPoint('delay');
      const curveSaved = `(() => {
        const d = JSON.parse(localStorage.getItem('music-studio-autosave') || '{}');
        const id = (d.trackList || [])[0] && d.trackList[0].id;
        return !!((((d.automation || {})[id]) || {}).delay || []).length;
      })()`;
      // The autosave, not a fixed 700ms — late in a full run it came after.
      await waitFor(curveSaved).catch(() => {});
      const draft = () => cdp.evaluate(`(() => {
        const k = Object.keys(localStorage).find((k) => k.includes('autosave'));
        const d = JSON.parse(localStorage.getItem(k) || '{}');
        const id = (d.trackList || [])[0] && d.trackList[0].id;
        return { delay: ((d.fxSend || {})[id] || {}).delay, curve: (((d.automation || {})[id]) || {}).delay };
      })()`);
      const withCurve = await draft();
      if (!withCurve.curve || !withCurve.curve.length) {
        throw new Error(`the Delay curve should be in the saved song before removal, got ${JSON.stringify(withCurve)}`);
      }

      await cdp.evaluate(`document.querySelector('.th-strip-section[data-key="sendDelay"] .th-fx-chip-remove').click()`);
      await waitFor(`!${curveSaved}`).catch(() => {});
      const gone = await draft();
      if (gone.curve) {
        throw new Error(`removing the Delay chip should take its curve with it, still saved: ${JSON.stringify(gone)}`);
      }
      const chipsLeft = await cdp.evaluate(`[...document.querySelectorAll('.track')[0].querySelectorAll('.th-fx-chip')].map(c => c.dataset.key)`);
      if (chipsLeft.includes('sendDelay')) {
        throw new Error(`the chip should be gone too, chips are ${JSON.stringify(chipsLeft)}`);
      }
    });

    step('Track header: no two chips draw the same glyph', async () => {
      // Icon-only chips make a shared glyph a real defect: the three sends
      // used to draw one 'send' arrow between them, so D/E/F were three
      // identical pills distinguished only by their letter. Compares the
      // actual path geometry rather than a name, so pointing two registry
      // entries at different keys holding the same art still fails.
      await goto(APP_URL);
      await waitFor(`document.querySelectorAll('.track').length === 5`);
      for (const label of ['EQ', 'Comp', 'Bitcrush', 'Formant', 'Delay', 'Chorus', 'Reverb', 'Vibrato']) await addFxEffect(label);
      const dupes = await cdp.evaluate(`(() => {
        const chips = [...document.querySelectorAll('.track')[0].querySelectorAll('.th-fx-chip')];
        const seen = new Map();
        const out = [];
        for (const c of chips) {
          const d = [...c.querySelectorAll('svg.glyph path')].map(p => p.getAttribute('d')).join('|');
          if (!d) { out.push([c.dataset.key, 'no glyph at all']); continue; }
          if (seen.has(d)) out.push([c.dataset.key, 'same glyph as ' + seen.get(d)]);
          else seen.set(d, c.dataset.key);
        }
        return { dupes: out, n: chips.length };
      })()`);
      if (dupes.n !== 8) throw new Error(`expected eight chips, got ${dupes.n}`);
      if (dupes.dupes.length) throw new Error(`every chip needs its own glyph: ${JSON.stringify(dupes.dupes)}`);

      // Master's five groups are icon+label rather than icon-only, but two
      // identical icons there were just as unhelpful (Comp and Par Comp).
      await cdp.evaluate(`document.querySelector('#master-fx-toggle').click()`);
      await waitFor(`document.querySelectorAll('.th-master-fx-chip').length > 0`);
      const masterDupes = await cdp.evaluate(`(() => {
        const seen = new Map(); const out = [];
        for (const c of document.querySelectorAll('.th-master-fx-chip')) {
          const d = [...c.querySelectorAll('svg.glyph path')].map(p => p.getAttribute('d')).join('|');
          if (seen.has(d)) out.push([c.dataset.key, 'same glyph as ' + seen.get(d)]); else seen.set(d, c.dataset.key);
        }
        return out;
      })()`);
      if (masterDupes.length) throw new Error(`master chips need their own glyphs too: ${JSON.stringify(masterDupes)}`);
    });

    step('Track header: Chords and Patterns are named, and every row under it closes from one corner', async () => {
      // From the UI review: Chords and Patterns were the only header tools
      // without text, Chords drew the same glyph as Transpose and Keep to
      // scale, and the ✕ was a full-width bar on the Auto and Env rows but a
      // small button on the note lane.
      await fresh();
      await waitFor(`document.querySelectorAll('#tracks > .track').length === 5`);
      const tools = await cdp.evaluate(`(() => {
        const names = (kind) => [...document.querySelector('#tracks > .track[data-kind="' + kind + '"] .th-tools').querySelectorAll('button')]
          .map(b => b.textContent.trim()).filter(Boolean);
        const d = (b) => [...b.querySelectorAll('svg.glyph path')].map(p => p.getAttribute('d')).join('|');
        const chords = [...document.querySelector('#tracks > .track[data-kind="pitch"]').querySelectorAll('.th-tool-btn')].find(b => /progression/i.test(b.title));
        return { pitch: names('pitch'), rhythm: names('rhythm'),
                 sharesScale: d(chords) === d(document.getElementById('key-snap')) };
      })()`);
      if (JSON.stringify(tools.pitch) !== JSON.stringify(['Auto', 'Note', 'Env', 'Chords'])) {
        throw new Error(`tonal header tools should read Auto/Note/Env/Chords: ${JSON.stringify(tools.pitch)}`);
      }
      if (JSON.stringify(tools.rhythm) !== JSON.stringify(['Auto', 'Note', 'Patterns'])) {
        throw new Error(`rhythm header tools should read Auto/Note/Patterns: ${JSON.stringify(tools.rhythm)}`);
      }
      if (tools.sharesScale) throw new Error('Chords must not draw the Keep to scale glyph');

      // Open all three rows on the first track, then measure each ✕.
      await cdp.evaluate(`(() => {
        const t = document.querySelector('#tracks > .track[data-kind="pitch"]');
        for (const name of ['Auto', 'Note', 'Env']) [...t.querySelectorAll('.th-tool-btn')].find(b => b.textContent.trim() === name).click();
      })()`);
      await waitFor(`document.querySelectorAll('.automation-header .row-close').length === 3`);
      const closes = await cdp.evaluate(`[...document.querySelectorAll('.automation-header')].map(h => {
        const b = h.querySelector('.row-close'); const hr = h.getBoundingClientRect(); const r = b.getBoundingClientRect();
        return { title: h.querySelector('.automation-title').textContent, w: Math.round(r.width),
                 fromRight: Math.round(hr.right - r.right), fromTop: Math.round(r.top - hr.top), label: b.getAttribute('aria-label') };
      })`);
      if (closes.length !== 3) throw new Error(`expected three rows, got ${JSON.stringify(closes)}`);
      for (const c of closes) {
        if (c.w > 30) throw new Error(`a row's ✕ should be a small button, not a bar: ${JSON.stringify(c)}`);
        if (c.fromRight > 16 || c.fromTop > 12) throw new Error(`a row's ✕ belongs in the top-right corner: ${JSON.stringify(c)}`);
        if (!c.label) throw new Error(`a bare ✕ needs an aria-label: ${JSON.stringify(c)}`);
      }
      // The Env row's title names every group in it — Arpeggio included,
      // which the hand-kept per-waveform titles all left out.
      const env = closes.find(c => /^Envelope/.test(c.title));
      if (!env || !/Arpeggio/.test(env.title)) throw new Error(`the Env row's title should list its groups: ${JSON.stringify(closes)}`);

      // Inserts Reset only when there is something to reset.
      const resetShown = () => cdp.evaluate(`document.querySelector('#tracks > .track[data-kind="pitch"] .th-fx-reset').getClientRects().length > 0`);
      if (await resetShown()) throw new Error('Inserts Reset should be hidden on a track with no inserts');
      await addFxEffect('EQ');
      if (!await resetShown()) throw new Error('Inserts Reset should show once the track has an insert');
    });

    step('Track header: the chip row stays compact with every effect in use', async () => {
      // The whole point of moving editing into the strip: a chip is a letter
      // and an icon, so eight of them wrap onto two-three short lines instead
      // of long ones (152px of every track header before this).
      await goto(APP_URL);
      await waitFor(`document.querySelectorAll('.track').length === 5`);
      for (const label of ['EQ', 'Comp', 'Bitcrush', 'Formant', 'Delay', 'Chorus', 'Reverb', 'Vibrato']) await addFxEffect(label);
      const row = await cdp.evaluate(`(() => {
        const r = document.querySelectorAll('.track')[0].querySelector('.th-fx-chip-row');
        const chips = [...r.querySelectorAll('.th-fx-chip')];
        return { h: Math.round(r.getBoundingClientRect().height), n: chips.length,
                 widest: Math.round(Math.max(...chips.map(c => c.getBoundingClientRect().width))) };
      })()`);
      if (row.n !== 8) throw new Error(`expected eight chips, got ${row.n}`);
      if (row.h > 100) throw new Error(`eight chips should fit in ~three lines, the row is ${row.h}px tall`);
      if (row.widest > 60) throw new Error(`a chip should be a letter and an icon, the widest is ${row.widest}px`);
    });

    step('FX panel: a bypassed send is not re-armed by its own automation curve', async () => {
      await fresh();
      // scheduleAutomationForChunk() has its own call site for the three FX
      // sends, separate from every per-effect bypass path the step above
      // covers — it used to write the raw dialled value straight to the
      // send's gain AudioParam every chunk, ignoring bypass entirely.
      await addFxEffect('Delay');

      // Draw one automation point on this track's Delay send at
      // round2(0.9) — see yToValue(): clicking 6px below the top of a 60px
      // lane on the 0..1 delay range lands exactly there. Nothing else in
      // this session's audio graph has reason to write exactly 0.9 to an
      // AudioParam, so a raw match below is unambiguous evidence of *this*
      // curve reaching the graph.
      await cdp.evaluate(`Array.from(document.querySelectorAll('.track')[0].querySelectorAll('button')).find(b => b.textContent.includes('Auto')).click()`);
      await waitFor(`!!document.querySelector('.automation-lane-el')`);
      await cdp.evaluate(`(() => {
        const sel = document.querySelector('.automation-header select');
        sel.value = 'delay';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitFor(`document.querySelector('.automation-header select').value === 'delay'`);
      await cdp.evaluate(`(() => {
        const lane = document.querySelector('.automation-lane-el');
        const rect = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + 1, clientY: rect.top + 6 }));
      })()`);
      await waitFor(`!!document.querySelector('.automation-point')`);
      const pointLabel = await cdp.evaluate(`document.querySelector('.automation-point').title`);
      if (pointLabel !== '90%') throw new Error(`expected the drawn automation point to read 90%, got ${pointLabel}`);
      await cdp.evaluate(`[...document.querySelectorAll('.automation-header button')].find(b => b.title === 'Close automation lane').click()`);

      // Patch AudioParam's own scheduling methods (not .value=, which the
      // bug never touched) so a chunk's real setValueAtTime/ramp calls are
      // observable regardless of which specific gain node they landed on.
      await cdp.evaluate(`(() => {
        if (AudioParam.prototype.__patchedForVerify) return;
        window.__sendWrites = [];
        const origSet = AudioParam.prototype.setValueAtTime;
        const origRamp = AudioParam.prototype.linearRampToValueAtTime;
        AudioParam.prototype.setValueAtTime = function (v, t) { window.__sendWrites.push(v); return origSet.call(this, v, t); };
        AudioParam.prototype.linearRampToValueAtTime = function (v, t) { window.__sendWrites.push(v); return origRamp.call(this, v, t); };
        AudioParam.prototype.__patchedForVerify = true;
      })()`);
      const has90 = (arr) => arr.some((v) => Math.abs(v - 0.9) < 1e-9);

      // Baseline: send not bypassed yet — the curve must reach the graph,
      // proving the harness (and the curve itself) actually works.
      await cdp.evaluate(`window.__sendWrites = []`);
      await cdp.evaluate(`document.querySelector('#play').click()`);
      await new Promise((r) => setTimeout(r, 600));
      await cdp.evaluate(`document.querySelector('#stop').click()`);
      const before = await cdp.evaluate(`window.__sendWrites.slice()`);
      if (!has90(before)) {
        throw new Error(`expected the Delay send's automation curve to reach the audio graph before bypassing, saw ${JSON.stringify(before)}`);
      }

      // Bypass the send, then replay — Fix 3: the curve must no longer be
      // written at all, not merely written at a different (default) value.
      await cdp.evaluate(`(() => {
        const panel = ${fxPanelSel};
        if (!document.querySelector('.th-strip-section[data-key="sendDelay"]')) {
          [...panel.querySelectorAll('.th-fx-chip')].find(c => c.querySelector('.th-fx-chip-body').getAttribute('aria-label').split(', ').slice(1).join(', ') === 'Delay')
            .querySelector('.th-fx-chip-body').click();
        }
      })()`);
      await waitFor(`!!document.querySelector('.th-strip-section[data-key="sendDelay"]')`);
      await cdp.evaluate(`document.querySelector('.th-strip-section[data-key="sendDelay"]').querySelector('.th-fx-chip-bypass').click()`);
      await waitFor(`document.querySelector('.th-strip-section[data-key="sendDelay"]').querySelector('.th-fx-chip-bypass').getAttribute('aria-pressed') === 'true'`);

      await cdp.evaluate(`window.__sendWrites = []`);
      await cdp.evaluate(`document.querySelector('#play').click()`);
      await new Promise((r) => setTimeout(r, 600));
      await cdp.evaluate(`document.querySelector('#stop').click()`);
      const after = await cdp.evaluate(`window.__sendWrites.slice()`);
      // The replay has to have scheduled something, or "no 0.9 written" is
      // what a Play that did nothing would also produce.
      if (!after.length) throw new Error('the second playback wrote no AudioParam values at all — nothing was checked');
      if (has90(after)) {
        throw new Error(`a bypassed Delay send must not be re-armed by its own automation curve, saw ${JSON.stringify(after)}`);
      }
    });

    step('Envelope & Filter row: full-word labels, icons, and grouped captions', async () => {
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.track')`);
      await cdp.evaluate(`(() => {
        const head = document.querySelector('.track[data-kind="pitch"] .track-header');
        [...head.querySelectorAll('.th-tool-btn')].find(b => /Env/.test(b.textContent)).click();
      })()`);
      await waitFor(`!!document.querySelector('.adsr-lane-el .mfx-cap')`);
      // Scoped to .adsr-lane-el, not a bare .mfx-cap — the master panel's own
      // static "Meter" caption reuses the same class and is present in the
      // DOM (just display:none) on every fresh page load.
      const caps = await cdp.evaluate(`[...document.querySelectorAll('.adsr-lane-el .mfx-cap')].map(c => c.textContent)`);
      // Arpeggio is last and unconditional: the other three groups are there
      // because the starter Lead track is square (Duty) and every tonal track
      // has an envelope and a filter, but a note's arpeggio speed applies
      // whatever the waveform is, so it does not come and go with the picker.
      if (caps.join('|') !== 'Envelope|Filter|Duty|Arpeggio') {
        throw new Error(`expected Envelope/Filter/Duty/Arpeggio group captions (starter Lead track is square), got ${JSON.stringify(caps)}`);
      }
      const labels = await cdp.evaluate(`[...document.querySelectorAll('.adsr-label span')].map(s => s.textContent)`);
      const expected = ['Attack', 'Decay', 'Sustain', 'Release', 'Cutoff', 'Resonance', 'Env Amount'];
      if (JSON.stringify(labels) !== JSON.stringify(expected)) {
        throw new Error(`expected full-word field labels ${JSON.stringify(expected)}, got ${JSON.stringify(labels)}`);
      }
      const iconCount = await cdp.evaluate(`document.querySelectorAll('.adsr-label .glyph').length`);
      if (iconCount !== expected.length) {
        throw new Error(`expected one icon per field (${expected.length}), got ${iconCount}`);
      }
    });

    step('Harmonics panel: quick-start fills, a slider edit reaches the file, and the preview draws', async () => {
      await fresh();
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`document.querySelector('.track[data-kind="pitch"] .th-osc-trigger').click()`);
      await waitFor(`!!document.querySelector('#floating-layer [role="option"]')`);
      await cdp.evaluate(`(() => {
        [...document.querySelectorAll('#floating-layer [role="option"]')].find(o => /^Harmonics$/.test(o.textContent)).click();
      })()`);
      await cdp.evaluate(`(() => {
        const head = document.querySelectorAll('.track[data-kind="pitch"] .track-header')[0];
        [...head.querySelectorAll('.th-tool-btn')].find(b => /Env/.test(b.textContent)).click();
      })()`);
      await waitFor(`!!document.querySelector('.harmonics-group')`);

      const labelCount = await cdp.evaluate(`document.querySelectorAll('.harmonics-group .adsr-label').length`);
      if (labelCount !== 16) throw new Error(`expected 16 harmonics fields (8 amp + 8 phase), got ${labelCount}`);
      const quickBtnNames = await cdp.evaluate(`[...document.querySelectorAll('.harmonics-quickstart button')].map(b => b.textContent)`);
      if (JSON.stringify(quickBtnNames) !== JSON.stringify(['Sine', 'Saw', 'Square', 'Triangle'])) {
        throw new Error(`expected the four quick-start buttons in order, got ${JSON.stringify(quickBtnNames)}`);
      }

      const blankPreview = await cdp.evaluate(`(() => {
        const c = document.querySelector('.harmonics-preview');
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        return d.some((v, i) => i % 4 !== 3 && v !== 0); // any non-alpha channel non-zero
      })()`);
      if (!blankPreview) throw new Error('the preview canvas should already show the default sine, not be blank');

      const amp1 = () => `[...document.querySelectorAll('.harmonics-group .adsr-field')]
        .find(f => f.querySelector('.adsr-label').textContent === 'H1 Amp').querySelector('input[type=range]')`;
      const savedAmps = () => cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return null;
        const d = JSON.parse(localStorage.getItem(k));
        const id = (d.trackList.find(t => t.name === 'Lead') || {}).id;
        return (d.harmonics || {})[id] || null;
      })()`);

      // Untouched, right after switching to Harmonics: absent from the file,
      // same as every other sparse per-track map's default.
      if (await savedAmps() !== null) throw new Error('an untouched Harmonics track should carry no harmonics key yet');

      // Saw quick-start fills all 8 amplitudes with a 1/n falloff.
      await cdp.evaluate(`[...document.querySelectorAll('.harmonics-quickstart button')].find(b => b.textContent === 'Saw').click()`);
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const id = (d.trackList.find(t => t.name === 'Lead') || {}).id;
        const h = (d.harmonics || {})[id];
        return h && Math.abs(h.amps[1] - 0.5) < 1e-9 && h.phases[1] === 180;
      })()`);

      // A direct slider drag reaches the file too.
      await cdp.evaluate(`(() => { const s = ${amp1()}; s.value = 0.4; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const id = (d.trackList.find(t => t.name === 'Lead') || {}).id;
        const h = (d.harmonics || {})[id];
        return h && Math.abs(h.amps[0] - 0.4) < 1e-9;
      })()`);
    });

    step('Presets: harmonics are captured on save and reapplied on load', async () => {
      await fresh();
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      // Dial the Lead track into Harmonics with a non-default amplitude.
      await cdp.evaluate(`document.querySelector('.track[data-kind="pitch"] .th-osc-trigger').click()`);
      await waitFor(`!!document.querySelector('#floating-layer [role="option"]')`);
      await cdp.evaluate(`[...document.querySelectorAll('#floating-layer [role="option"]')].find(o => /^Harmonics$/.test(o.textContent)).click()`);
      await cdp.evaluate(`(() => {
        const head = document.querySelectorAll('.track[data-kind="pitch"] .track-header')[0];
        [...head.querySelectorAll('.th-tool-btn')].find(b => /Env/.test(b.textContent)).click();
      })()`);
      await waitFor(`!!document.querySelector('.harmonics-group')`);
      await cdp.evaluate(`[...document.querySelectorAll('.harmonics-quickstart button')].find(b => b.textContent === 'Square').click()`);
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const id = (d.trackList.find(t => t.name === 'Lead') || {}).id;
        const h = (d.harmonics || {})[id];
        return h && h.amps[2] > 0 && h.amps[1] === 0; // Square: H3 on, H2 off
      })()`);

      // Save it as a preset.
      await cdp.evaluate(`(() => {
        const head = document.querySelectorAll('.track[data-kind="pitch"] .track-header')[0];
        [...head.querySelectorAll('.th-tool-btn.icon')].find(b => b.title.startsWith('Instrument presets')).click();
      })()`);
      await waitFor(`document.getElementById('preset-dialog').open === true`);
      await cdp.evaluate(`(() => {
        const input = document.getElementById('preset-new-name');
        input.value = 'Test Square Harmonics';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('preset-save').click();
      })()`);
      await waitFor(`(() => {
        try { return !!JSON.parse(localStorage.getItem('music-studio-instrument-presets'))['Test Square Harmonics']; }
        catch { return false; }
      })()`);
      const stored = await cdp.evaluate(`JSON.parse(localStorage.getItem('music-studio-instrument-presets'))['Test Square Harmonics'].harmonics`);
      if (!stored || stored.amps[1] !== 0 || stored.amps[2] <= 0) {
        throw new Error(`preset did not capture the Square harmonics: ${JSON.stringify(stored)}`);
      }
      await cdp.evaluate(`document.getElementById('preset-close').click()`);

      // Mutate the *live* track's harmonics to a different shape (Triangle,
      // which — unlike Square — puts H3's phase at 180) and re-read the
      // already-saved preset. This is a regression check on the save
      // mechanism as a whole, not a probe of the by-value copy specifically
      // — saving goes through JSON.stringify into localStorage, which
      // already decouples the stored preset from the live object graph, so
      // this can't distinguish a `.slice()` copy from a shared reference.
      // It still needs to hold: a live edit after save must not be visible
      // in what was already written.
      await cdp.evaluate(`[...document.querySelectorAll('.harmonics-quickstart button')].find(b => b.textContent === 'Triangle').click()`);
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const id = (d.trackList.find(t => t.name === 'Lead') || {}).id;
        const h = (d.harmonics || {})[id];
        return h && h.phases[2] === 180; // Triangle: H3 phase flips, Square's does not
      })()`);
      const stillSaved = await cdp.evaluate(`JSON.parse(localStorage.getItem('music-studio-instrument-presets'))['Test Square Harmonics'].harmonics`);
      if (!stillSaved || stillSaved.amps[1] !== 0 || stillSaved.amps[2] <= 0 || stillSaved.phases[2] !== 0) {
        throw new Error(`mutating the live track after save changed the already-saved preset too: ${JSON.stringify(stillSaved)}`);
      }

      // Reset the track to a plain sawtooth, then reload the preset and
      // confirm the harmonics come back.
      await cdp.evaluate(`document.querySelector('.track[data-kind="pitch"] .th-osc-trigger').click()`);
      await waitFor(`!!document.querySelector('#floating-layer [role="option"]')`);
      await cdp.evaluate(`[...document.querySelectorAll('#floating-layer [role="option"]')].find(o => /^Saw$/.test(o.textContent)).click()`);
      await cdp.evaluate(`(() => {
        const head = document.querySelectorAll('.track[data-kind="pitch"] .track-header')[0];
        [...head.querySelectorAll('.th-tool-btn.icon')].find(b => b.title.startsWith('Instrument presets')).click();
      })()`);
      await waitFor(`document.getElementById('preset-dialog').open === true`);
      await cdp.evaluate(`(() => {
        const row = [...document.querySelectorAll('#preset-list .song-item')].find(r => r.querySelector('.song-title').textContent === 'Test Square Harmonics');
        row.querySelector('button').click(); // "Load"
      })()`);
      await waitFor(`document.getElementById('preset-dialog').open === false`);
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const id = (d.trackList.find(t => t.name === 'Lead') || {}).id;
        return d.waveform[id] === 'harmonics';
      })()`);
      const reapplied = await cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        const d = JSON.parse(localStorage.getItem(k));
        const id = (d.trackList.find(t => t.name === 'Lead') || {}).id;
        return (d.harmonics || {})[id];
      })()`);
      if (!reapplied || reapplied.amps[1] !== 0 || reapplied.amps[2] <= 0) {
        throw new Error(`loading the preset did not restore the Square harmonics: ${JSON.stringify(reapplied)}`);
      }
      // Clean up the test preset so it doesn't leak into other runs' localStorage.
      await cdp.evaluate(`(() => {
        const p = JSON.parse(localStorage.getItem('music-studio-instrument-presets'));
        delete p['Test Square Harmonics'];
        localStorage.setItem('music-studio-instrument-presets', JSON.stringify(p));
      })()`);
    });

    // Selectors and gestures the five master steps below all share. Spelled
    // out once: the strip container class and the 'master' data-track
    // sentinel are the contract these steps test, so they should move in one
    // place if they ever change.
    const masterSec = (key) => `document.querySelector('.inspector .th-strip-section[data-track="master"]${key ? `[data-key="${key}"]` : ''}')`;
    const clickMasterCell = () => cdp.evaluate(`document.querySelector('.mstrip-master-cell').click()`);
    const isMasterSelected = () => cdp.evaluate(`document.querySelector('#master-track').classList.contains('master-selected')`);
    // :not(.automation-header) — an open Automation/Envelope row builds its
    // own .track-header, and those carry no setActive listener.
    const selectFirstTrack = () => cdp.evaluate(`document.querySelector('.track-header:not(.automation-header)').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);

    step('Master FX: five fixed chips render, all dimmed at default', async () => {
      await fresh();
      await cdp.evaluate(`document.querySelector('#master-fx-toggle').click()`);
      await waitFor(`document.querySelector('#master-fx-panel').style.display !== 'none'`);
      const chips = await cdp.evaluate(`[...document.querySelectorAll('.th-master-fx-chip')].map(c => ({
        label: c.querySelector('.th-fx-chip-body span').textContent,
        dimmed: c.classList.contains('bypassed'),
      }))`);
      const labels = chips.map((c) => c.label);
      if (labels.join('|') !== 'EQ|Comp|Par Comp|Sidechain|Downsample') {
        throw new Error(`expected the five fixed master chips in registry order, got ${JSON.stringify(labels)}`);
      }
      if (!chips.every((c) => c.dimmed)) {
        throw new Error(`a freshly loaded song has every master group at default — all five chips should be dimmed, got ${JSON.stringify(chips)}`);
      }
      // No add menu, no remove button — master's chip set is fixed.
      if (await cdp.evaluate(`!!document.querySelector('.master-fx-panel .th-fx-add-btn')`)) {
        throw new Error('master FX panel must not offer an "+ Add effect" button');
      }
      if (await cdp.evaluate(`!!document.querySelector('.th-master-fx-chip .th-fx-chip-remove')`)) {
        throw new Error('master FX chips must not have a remove button');
      }
    });

    step('Master FX: a chip click hands the inspector to the master bus', async () => {
      await fresh();
      await cdp.evaluate(`document.querySelector('.th-master-fx-chip[data-key="eq"] .th-fx-chip-body').click()`);
      await waitFor(`!!${masterSec('eq')}`);
      // The whole point of the change: master's knobs live in the same column
      // as a track's, so all five groups are on screen at once rather than one
      // popover at a time.
      const sections = await cdp.evaluate(`[...document.querySelectorAll('.inspector .th-strip-section[data-track="master"]')]
        .map(s => s.querySelector('.th-strip-title').textContent)`);
      if (sections.join('|') !== 'EQ|Comp|Par Comp|Sidechain|Downsample') {
        throw new Error(`expected all five master groups in the inspector, got ${JSON.stringify(sections)}`);
      }
      if (await cdp.evaluate(`document.querySelector('.inspector .th-strip-name').textContent !== 'Master'`)) {
        throw new Error('the inspector strip head should name the master bus');
      }
      // Retired with this change — there must not be a second surface for the
      // same knob (the rule track FX already follow).
      if (await cdp.evaluate(`!!document.querySelector('.th-master-fx-popover')`)) {
        throw new Error('master FX popovers were retired in favour of the inspector strip, but one rendered');
      }
      // Master's sections carry no letter and no bypass/remove: the five are
      // fixed, so there is no order to name and nothing to take away.
      const extras = await cdp.evaluate(`!!${masterSec()}.querySelector('.th-strip-letter, .th-fx-chip-bypass, .th-fx-chip-remove')`);
      if (extras) throw new Error('master strip sections must have no letter and no bypass/remove buttons');
    });

    step('Master FX: selecting a track takes the inspector back from master', async () => {
      await fresh();
      // Put the column *on* master first. Without this the step read as a
      // pass on a fresh page, where the inspector belongs to the Lead track
      // and there is nothing to take back — it asserted that master was not
      // showing, having never made it show.
      await clickMasterCell();
      await waitFor(`!!${masterSec()}`);
      await selectFirstTrack();
      await waitFor(`!${masterSec()}`);
      const shown = await cdp.evaluate(`document.querySelector('.inspector .th-strip-name').textContent`);
      if (shown === 'Master') throw new Error('clicking a track header should hand the inspector back to that track');
      if (await isMasterSelected()) {
        throw new Error('the master cells should stop looking selected once a track takes the inspector');
      }
      // ...and back again, so the two directions are both covered.
      await clickMasterCell();
      await waitFor(`!!${masterSec()}`);
      if (!await isMasterSelected()) {
        throw new Error('clicking the Master cell should mark the bus selected');
      }
    });

    step('Master FX: the master volume slider does not steal the selection', async () => {
      await fresh();
      // A track's volume slider deliberately does NOT activate its track (it
      // stops the header's own mousedown), so master's must not either — or
      // nudging the master fader throws away whatever the inspector was
      // showing, note selection included.
      await selectFirstTrack();
      await waitFor(`!${masterSec()}`);
      await cdp.evaluate(`document.querySelector('#master-vol').click()`);
      if (await cdp.evaluate(`!!${masterSec()}`)) {
        throw new Error('clicking the master volume slider handed the inspector to the master bus');
      }
      if (await isMasterSelected()) {
        throw new Error('the master volume slider must not mark the bus selected — only the cell around it does');
      }
      // The cell itself still does, which is the whole point of the gesture.
      await clickMasterCell();
      await waitFor(`!!${masterSec()}`);
    });

    step('Master FX: selecting master drops a track-scoped strip focus', async () => {
      await fresh();
      // This bug only exists on the <=760px layout, where the strip opens
      // *only* for whoever stripFocus names. On a wide viewport both owners
      // render regardless and it leaves no trace in the DOM — which is how
      // two earlier drafts of this step passed against the unfixed code.
      //
      // The setup has to happen wide, though: on the narrow layout the only
      // way to give a track a strip focus is to tap one of its header chips,
      // and a freshly loaded track has no effect in use, so it has no chip
      // yet. So: reveal one wide, then narrow, then tap it.
      await selectFirstTrack();
      await waitFor(`!!document.querySelector('.inspector .th-strip-add button')`);
      await cdp.evaluate(`document.querySelector('.inspector .th-strip-add button').click()`);
      await waitFor(`!!document.querySelector('.th-fx-chip[data-track] .th-fx-chip-body')`);
      const chipTrack = await cdp.evaluate(`document.querySelector('.th-fx-chip[data-track]').dataset.track`);

      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 700, height: 900, deviceScaleFactor: 1, mobile: false,
      });
      try {
        await cdp.evaluate(`document.querySelector('.th-fx-chip[data-track="${chipTrack}"] .th-fx-chip-body').click()`);
        await waitFor(`!!document.querySelector('.inspector .th-strip-section[data-track="${chipTrack}"]')`);

        await clickMasterCell();
        // The bug: masterStripOpen is set and the cells draw as selected, but
        // renderInspector() falls through to the track branch, because the
        // stale `<track>::<fx>` focus still satisfies it — so the sheet goes
        // on showing the track's chain under a master-selected bottom bar.
        if (!await isMasterSelected()) {
          throw new Error('clicking the Master cell should mark the bus selected on the narrow layout too');
        }
        if (await cdp.evaluate(`!!document.querySelector('.inspector .th-strip-section[data-track="${chipTrack}"]')`)) {
          throw new Error("the master cells read as selected while the inspector still showed the previous track's strip");
        }
      } finally {
        await cdp.send('Emulation.clearDeviceMetricsOverride', {});
        // Put the track back the way this step found it — later steps and
        // songs share this page load. One round trip: the chip click puts the
        // section on screen synchronously, so the remove is reachable in the
        // same evaluate.
        await cdp.evaluate(`(() => {
          document.querySelector('.th-fx-chip[data-track="${chipTrack}"] .th-fx-chip-body')?.click();
          document.querySelector('.inspector .th-strip-section[data-track="${chipTrack}"] .th-fx-chip-remove')?.click();
        })()`);
      }
    });

    step('Master FX: EQ knob updates state and un-dims its chip', async () => {
      await fresh();
      await cdp.evaluate(`document.querySelector('.th-master-fx-chip[data-key="eq"] .th-fx-chip-body').click()`);
      await waitFor(`!!${masterSec('eq')}`);
      const secSel = masterSec('eq');
      const dialSel = `[...${secSel}.querySelectorAll('.th-knob')]` +
        `.find(k => k.querySelector('.th-knob-label').textContent === 'Lo').querySelector('.th-knob-dial')`;
      // Stash the live element on window (not just re-derived by dialSel each
      // time) so we can compare document.activeElement against this SAME
      // reference after the commit — a synthetic KeyboardEvent dispatched on
      // a captured reference still reaches its listeners even if that element
      // gets detached from the DOM, so this identity check is the only thing
      // in this step that would actually catch a re-render stealing focus.
      await cdp.evaluate(`(() => { window.__testDial = ${dialSel}; window.__testDial.focus(); })()`);
      await cdp.evaluate(`(() => { const d = window.__testDial;
        for (let i = 0; i < 12; i++) d.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })); })()`);
      const val = await cdp.evaluate(`${dialSel}.getAttribute('aria-valuetext')`);
      if (val !== '6.0dB') throw new Error(`expected master EQ Lo to read 6.0dB after 12 steps, got ${val}`);
      const dimmed = await cdp.evaluate(`document.querySelector('.th-master-fx-chip[data-key="eq"]').classList.contains('bypassed')`);
      if (dimmed) throw new Error('EQ chip should stop looking dimmed once a value moves off default');
      if (await cdp.evaluate(`${secSel}.classList.contains('bypassed')`)) {
        throw new Error('the EQ strip section should stop looking dimmed once a value moves off default');
      }
      // Each keyboard commit refreshes the chip row (so the dim state above
      // reflects the new value) — that refresh must NOT rebuild the strip
      // section itself, or the focused dial gets detached and falls back to
      // <body>, silently breaking the global guard that stops arrow keys
      // from reaching nudgeSelection() while a knob has focus.
      const stillFocused = await cdp.evaluate(`document.activeElement === window.__testDial`);
      if (!stillFocused) throw new Error('knob dial lost DOM focus after a keyboard commit — a render() rebuilt the strip out from under it, which would let the next arrow-key press fall through to note-nudging');
      // Reset for later steps/songs sharing this page load.
      await cdp.evaluate(`(() => { const d = window.__testDial;
        for (let i = 0; i < 12; i++) d.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); })()`);
    });

    step('Master FX: Sidechain has a real On/Off toggle, not a bypass button', async () => {
      await fresh();
      await cdp.evaluate(`document.querySelector('.th-master-fx-chip[data-key="sidechain"] .th-fx-chip-body').click()`);
      await waitFor(`!!${masterSec('sidechain')}`);
      const toggleSel = `${masterSec('sidechain')}.querySelector('.th-strip-section-head .icon-btn')`;
      const before = await cdp.evaluate(`${toggleSel}.textContent`);
      if (before !== 'Off') throw new Error(`expected Sidechain to start Off, got ${before}`);
      await cdp.evaluate(`${toggleSel}.click()`);
      await waitFor(`${toggleSel}.textContent === 'On'`);
      const dimmed = await cdp.evaluate(`document.querySelector('.th-master-fx-chip[data-key="sidechain"]').classList.contains('bypassed')`);
      if (dimmed) throw new Error('Sidechain chip should stop looking dimmed once enabled');
      await cdp.evaluate(`${toggleSel}.click()`); // leave it Off for later steps/songs
    });

    step('Track header: a real click on Mute still lands, and on the name still renames', async () => {
      await fresh();
      // The header used to stop `mousedown` on each of its fifteen controls,
      // one line at a time, so that its own mousedown -> setActive -> render
      // could not rebuild a control out from under a click in progress. That
      // is now a single guard on the container, and only a TRUSTED click can
      // tell the two apart: element.click() dispatches no mousedown at all,
      // so every other step in this file would pass with the guard deleted
      // entirely. Hence Input.dispatchMouseEvent, as in the step below.
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);

      const at = async (sel) => {
        const box = await cdp.evaluate(`(() => {
          const el = document.querySelector(${JSON.stringify(sel)});
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`);
        if (!box) throw new Error(`no element for ${sel}`);
        return box;
      };
      const realClick = async ({ x, y }, clickCount = 1) => {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        for (let i = 1; i <= clickCount; i++) {
          await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: i });
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: i });
        }
        await new Promise((r) => setTimeout(r, 150));
      };

      // A button inside the header: the click must survive the header's own
      // mousedown, which activates the track and re-renders.
      const muteSel = '.track-header .th-btns button.m';
      const before = await cdp.evaluate(`document.querySelector('${muteSel}').getAttribute('aria-pressed')`);
      await realClick(await at(muteSel));
      const after = await cdp.evaluate(`document.querySelector('${muteSel}').getAttribute('aria-pressed')`);
      if (after === before) {
        throw new Error(`a real click on Mute was swallowed — the header re-rendered under it (aria-pressed stayed ${before})`);
      }
      await realClick(await at(muteSel)); // leave it unmuted for later steps

      // The track name is interactive without being a form element: it renames
      // on double-click, which needs the span to survive the first mousedown.
      await cdp.evaluate(`window.__renamePrompt = window.prompt; window.prompt = () => 'Renamed';`);
      await realClick(await at('.track-header .th-name'), 2);
      const named = await cdp.evaluate(`document.querySelector('.track-header .th-name').textContent`);
      await cdp.evaluate(`window.prompt = window.__renamePrompt;`);
      if (named !== 'Renamed') {
        throw new Error(`double-clicking the track name should rename it; the header rebuilt under the gesture instead (name is "${named}")`);
      }
    });

    step('FX: a real trusted click through the grid still lands after light-dismiss closes a popover', async () => {
      await fresh();
      // Fix 1 regression test. The bug (light-dismiss rebuilding the DOM on
      // 'pointerdown', detaching the click's real target before 'click'
      // fires) only reproduces with a genuinely trusted click sequence —
      // dispatching pointerdown/click directly via element.dispatchEvent()
      // on a captured reference always reaches that reference's own
      // listeners regardless of what render() did in between, so it can't
      // exercise the browser's real click-retargeting. Input.dispatchMouseEvent
      // goes through Chromium's actual input pipeline (pointerdown ->
      // mousedown -> pointerup -> mouseup -> click, hit-tested for real on
      // whatever the DOM looks like at each step), which is the only way to
      // reproduce it — hence this one step uses it where every other step in
      // this file deliberately doesn't (see the file's own header comment).
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);

      const headSel = `document.querySelector('.track[data-kind="pitch"] .track-header')`;
      await waitFor(`!!(${headSel}).querySelector('.th-fx-panel')`);
      const panelSel = `(${headSel}).querySelector('.th-fx-panel')`;
      // The floating layer to dismiss is now the "+ Add effect" menu: per-track
      // FX popovers were retired in favour of the inspector column's strip, and
      // the add-menu is the remaining per-track member of that layer.
      await cdp.evaluate(`${panelSel}.querySelector('.th-fx-add-btn').click()`);
      await waitFor(`!!document.querySelector('.th-fx-add-menu')`);

      const tonalLaneSel = `document.querySelector('.track[data-kind="pitch"] .lane')`;
      const before = await cdp.evaluate(`document.querySelectorAll('.lane .note').length`);
      // Pick the point from the lane's *visible* intersection with the
      // viewport, not from a fixed offset. The lane is far wider than the
      // window (1024px of lane in a 780px viewport at the default headless
      // size), so `left + 200` can sit under the inspector rather than over
      // the grid — which is exactly what it did, making this step fail for a
      // day as if light-dismiss were eating the click when the click simply
      // never reached the lane.
      //
      // Then verify it: elementFromPoint must land inside the intended lane
      // before a single event is dispatched. A mis-aimed trusted click is
      // indistinguishable from the bug this step exists to catch, so the
      // aim is asserted separately and fails with both rects.
      const aim = await cdp.evaluate(`(() => {
        const lane = ${tonalLaneSel};
        const r = lane.getBoundingClientRect();
        // The lane's own rect is unclipped — 1024px of it in a 780px window —
        // so it reaches out under the inspector. What bounds the *visible*
        // grid is .daw, and within that the sticky track header + gutter
        // cover the left edge, so push in past those too.
        const daw = lane.closest('.daw').getBoundingClientRect();
        const gutterEnd = daw.left
          + parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--header-w'))
          + parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--gutter-w'));
        const x0 = Math.max(r.left, gutterEnd) + 20, x1 = Math.min(r.right, daw.right) - 20;
        const y0 = Math.max(r.top, daw.top) + 12, y1 = Math.min(r.bottom, daw.bottom) - 12;
        const x = Math.round(Math.min(Math.max(r.left + 200, x0), x1));
        const y = Math.round(Math.min(Math.max(r.top + 60, y0), y1));
        const hit = document.elementFromPoint(x, y);
        return {
          x, y, ok: !!(hit && hit.closest('.lane') === lane && x1 > x0 && y1 > y0),
          hit: hit ? (hit.className || hit.tagName) : 'null',
          lane: { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) },
          daw: { left: Math.round(daw.left), top: Math.round(daw.top), right: Math.round(daw.right), bottom: Math.round(daw.bottom) },
          view: { w: innerWidth, h: innerHeight },
        };
      })()`);
      if (!aim.ok) {
        throw new Error(`the click point is not over the tonal lane — it hits "${aim.hit}" at `
          + `(${aim.x}, ${aim.y}); lane ${JSON.stringify(aim.lane)} in viewport ${JSON.stringify(aim.view)}`);
      }
      const x = aim.x, y = aim.y;
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      await new Promise((r) => setTimeout(r, 300));

      const after = await cdp.evaluate(`document.querySelectorAll('.lane .note').length`);
      if (after !== before + 1) {
        throw new Error(`a real click on the grid with a popover open should place exactly one note (light-dismiss must not eat the click), ${before} -> ${after}`);
      }
      const menuStillOpen = await cdp.evaluate(`!!document.querySelector('.th-fx-add-menu')`);
      if (menuStillOpen) throw new Error('the same outside click should also have dismissed the open add-menu');
    });

    // Last on purpose: this step reloads the page to install its createGain
    // patch, which drops the loaded example song every step above depends on.
    step('Track header: it follows every change to its track', async () => {
      await fresh();
      // A header is rebuilt from scratch on every render, so today this is
      // simply true. It is pinned because the obvious optimisation is to stop
      // rebuilding unchanged headers, and the hazard that buys is a value left
      // out of whatever key decides "unchanged": the header then silently
      // stops updating, which reads as the app ignoring a click. (Tried and
      // measured — a cache with a 100% hit rate changed render time by
      // nothing, because the cost is laying the header out, not building it.
      // See DESIGN.md B.4.) One assertion per thing such a key would need.
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      const head = `document.querySelector('.track-header:not(.automation-header)')`;
      // Force a render between each mutation and its check, so a stale header
      // has every chance to show itself: penning a note re-renders everything.
      const churn = async () => {
        await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
        await cdp.evaluate(`(() => {
          const lane = document.querySelector('.lane');
          const r = lane.getBoundingClientRect();
          lane.dispatchEvent(new PointerEvent('pointerdown', { clientX: r.left + 30, clientY: r.top + 30, bubbles: true, pointerId: 1 }));
        })()`);
      };

      const cases = [
        { what: 'mute', act: `${head}.querySelector('.th-btns button.m').click()`,
          read: `${head}.querySelector('.th-btns button.m').getAttribute('aria-pressed')`, want: 'true' },
        { what: 'record-arm', act: `${head}.querySelector('.th-btns button.r').click()`,
          read: `${head}.querySelector('.th-btns button.r').getAttribute('aria-pressed')`, want: 'true' },
        { what: 'collapse', act: `${head}.querySelector('.th-collapse').click()`,
          read: `${head}.querySelector('.th-collapse').getAttribute('aria-expanded')`, want: 'false' },
      ];
      for (const c of cases) {
        await cdp.evaluate(c.act);
        await churn();
        const got = await cdp.evaluate(c.read);
        if (got !== c.want) {
          throw new Error(`the header did not follow a ${c.what} change — headerKey() is missing that value (read ${got}, wanted ${c.want})`);
        }
        await cdp.evaluate(c.act); // put it back
      }

      // The waveform picker's label, and the Inserts chip row: both live in
      // sections the key covers separately from the identity row above.
      await cdp.evaluate(`${head}.querySelector('.th-osc-trigger').click()`);
      await waitFor(`!!document.querySelector('.th-osc-menu button[data-value="sawtooth"]')`);
      await cdp.evaluate(`document.querySelector('.th-osc-menu button[data-value="sawtooth"]').click()`);
      await churn();
      const wave = await cdp.evaluate(`${head}.querySelector('.th-osc-trigger span').textContent`);
      if (wave !== 'Saw') throw new Error(`the header's waveform label went stale after a change (reads "${wave}")`);

      const chipsBefore = await cdp.evaluate(`${head}.querySelectorAll('.th-fx-chip').length`);
      await cdp.evaluate(`${head}.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
      await waitFor(`!!document.querySelector('.inspector .th-strip-add button')`);
      await cdp.evaluate(`document.querySelector('.inspector .th-strip-add button').click()`);
      await churn();
      const chipsAfter = await cdp.evaluate(`${head}.querySelectorAll('.th-fx-chip').length`);
      if (chipsAfter !== chipsBefore + 1) {
        throw new Error(`adding an effect should add a chip to the header; got ${chipsBefore} -> ${chipsAfter}`);
      }

      // And a rename, which is the identity row's own text.
      await cdp.evaluate(`window.__p = window.prompt; window.prompt = () => 'Renamed';`);
      await cdp.evaluate(`${head}.querySelector('.th-name').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
      await cdp.evaluate(`window.prompt = window.__p;`);
      await churn();
      const named = await cdp.evaluate(`${head}.querySelector('.th-name').textContent`);
      if (named !== 'Renamed') throw new Error(`the header kept the old name after a rename (reads "${named}")`);
    });

    step('Many tracks: off-screen rows still report their real height', async () => {
      await fresh();
      // Nothing skips layout here today, so this passes trivially — and that
      // is the point of pinning it. `content-visibility: auto` on `.track` was
      // tried and measured as a 3-4x speed-up (471 -> 155 ms at 48 tracks) and
      // then dropped, because the overlays (playhead, markers, loop region)
      // are sized from `daw.scrollHeight` and a skipped row reports
      // `contain-intrinsic-size` rather than its real height: 3660 vs 4130 px
      // over 17 rows, so the playhead stopped 470px short of the last track
      // and the scrollbar lied. A row's height is max(lane, header) and the
      // header's is content-driven, so the placeholder cannot be set exactly.
      // Any future attempt at that optimisation has to keep this green.
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      for (let i = 0; i < 12; i++) {
        await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
        await cdp.evaluate(`Array.from(document.querySelectorAll('#file-menu-panel button')).find(b => b.textContent.includes('Add track')).click()`);
      }
      // Measured by turning the optimisation off in place and comparing: if a
      // skipped row were reporting contain-intrinsic-size instead of its real
      // height, the scrollable height would move when the skipping stops.
      // (Summing the rows and comparing to scrollHeight was the first attempt
      // and is the wrong test — it fails on the container's own padding,
      // which has nothing to do with what is being asked.)
      const geom = await cdp.evaluate(`(() => {
        const daw = document.getElementById('daw');
        const rows = [...document.querySelectorAll('#tracks .track')];
        const skipped = daw.scrollHeight;
        rows.forEach((r) => { r.style.contentVisibility = 'visible'; });
        void daw.offsetHeight; // force the layout we just asked for
        const forced = daw.scrollHeight;
        rows.forEach((r) => { r.style.contentVisibility = ''; });
        return { rows: rows.length, skipped, forced, clientH: daw.clientHeight,
                 playhead: Math.round(parseFloat(document.querySelector('.playhead').style.height) || 0) };
      })()`);
      if (!(geom.skipped > geom.clientH)) throw new Error('needed enough tracks for .daw to scroll; it does not');
      if (Math.abs(geom.skipped - geom.forced) > 2) {
        throw new Error(`off-screen rows are reporting a placeholder height, not their real one: `
          + `${geom.skipped} skipped vs ${geom.forced} laid out, over ${geom.rows} rows`);
      }
      if (Math.abs(geom.playhead - geom.skipped) > 2) {
        throw new Error(`the playhead should span the whole track stack: ${geom.playhead} vs ${geom.skipped}`);
      }

      // This step leaves a dozen extra tracks behind, and later steps share
      // the page. Reload so it cannot colour anything that runs after it.
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
    });

    step('Instrument presets: a built-in one reaches the track, not just the list', async () => {
      // The built-ins are settings the engine already understands, so the
      // check is that loading one moves the track's real synth state —
      // waveform, envelope, FM — not merely that a row rendered.
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      await cdp.evaluate(`document.querySelector('.track-header:not(.automation-header) .th-tool-btn.icon').click()`);
      await waitFor(`document.querySelectorAll('#builtin-preset-list .song-item').length > 0`);

      const names = await cdp.evaluate(`[...document.querySelectorAll('#builtin-preset-list .song-title')].map(t => t.textContent)`);
      if (!names.includes('Electric piano')) {
        throw new Error(`expected the built-in list to offer an electric piano, got ${JSON.stringify(names)}`);
      }
      // Each row describes itself — the summary is what tells you what a
      // preset does before you load it.
      const desc = await cdp.evaluate(`[...document.querySelectorAll('#builtin-preset-list .song-item')]
        .find(r => r.querySelector('.song-title').textContent === 'Electric piano').querySelector('.song-desc').textContent`);
      if (!/FM/.test(desc)) throw new Error(`the electric piano row should say it is an FM patch, reads "${desc}"`);
      if (await cdp.evaluate(`!!document.querySelector('#builtin-preset-list .song-del')`)) {
        throw new Error('a built-in preset must not offer Delete — it is not stored anywhere to delete from');
      }

      await cdp.evaluate(`[...document.querySelectorAll('#builtin-preset-list .song-item')]
        .find(r => r.querySelector('.song-title').textContent === 'Electric piano')
        .querySelector('button').click()`);
      await waitFor(`document.getElementById('preset-dialog').open === false`);

      const wave = await cdp.evaluate(`document.querySelector('.th-osc-trigger span').textContent`);
      if (wave !== 'FM') throw new Error(`loading the electric piano should switch the track to FM, header reads "${wave}"`);

      await cdp.evaluate(`[...document.querySelectorAll('.track-header:not(.automation-header) .th-tool-btn')]
        .find(b => b.textContent.includes('Env')).click()`);
      await waitFor(`!!document.querySelector('.adsr-lane-el')`);
      const env = await cdp.evaluate(`(() => {
        const vals = {};
        document.querySelectorAll('.adsr-lane-el .adsr-field').forEach((f) => {
          const cap = f.querySelector('.adsr-label'), val = f.querySelector('.adsr-val');
          if (cap && val) vals[cap.textContent.trim()] = val.textContent;
        });
        return vals;
      })()`);
      // Instant attack and real FM depth are what separate this patch from
      // the square-wave default it replaced.
      if (env.Attack !== '0%') throw new Error(`the electric piano should strike instantly, Attack reads ${env.Attack}`);
      if (!env.Depth || env.Depth === '0%') throw new Error(`the electric piano needs FM depth to sound like one, Depth reads ${env.Depth}`);

      // Leave the page as this step found it. Steps share a browser, and the
      // mobile-player step further down measures a viewport it assumes is
      // untouched — it failed here until this reload was added, the same way
      // it failed after the many-tracks step above.
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
    });

    step('Keyboard gutter: keys instead of note names, and pressing one is audible', async () => {
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.track[data-kind="pitch"] .gutter .pkey')`);
      const keys = await cdp.evaluate(`(() => {
        const g = document.querySelector('.track[data-kind="pitch"] .gutter');
        const all = [...g.querySelectorAll('.pkey')];
        return {
          total: all.length,
          white: g.querySelectorAll('.pkey.white').length,
          black: g.querySelectorAll('.pkey.black').length,
          // A key carries no text, so its name has to be somewhere or the
          // gutter is a wall of unlabelled boxes to a screen reader.
          unlabelled: all.filter(k => !k.getAttribute('aria-label')).length,
          // Black keys are shorter — that shape is what reads as a keyboard.
          blackNarrower: (() => {
            const w = g.querySelector('.pkey.white').getBoundingClientRect().width;
            const b = g.querySelector('.pkey.black').getBoundingClientRect().width;
            return b < w;
          })(),
          // A black key is short, and the rest of its row is the white bed it
          // lies on — not the gutter's own dark background, which made the row
          // read as a hole. Measured by sampling the painted colour just
          // inside the row's right edge and comparing it with the same point
          // on a white key: asking for the ::after's own style would pass on a
          // bed that is present but mispositioned, which is exactly the bug
          // that shipped first (a 1px border left it landing short).
          bed: (() => {
            const wk = g.querySelector('.pkey.white');
            const bk = g.querySelector('.pkey.black');
            const w = wk.getBoundingClientRect(), b = bk.getBoundingClientRect();
            const bed = getComputedStyle(bk, '::after');
            // Colour *and* geometry. elementFromPoint cannot see a pseudo-
            // element — it answers with the host, so sampling the painted
            // pixel reported the black key's own colour and the check failed
            // against correct code. Reading the ::after's own style is the
            // only way to see it, and reading only its colour would pass a bed
            // that exists but lands short of the row, which is the bug that
            // shipped first.
            return {
              colour: bed.backgroundColor,
              whiteColour: getComputedStyle(wk).backgroundColor,
              // Where its right edge falls, against where a white key's does.
              endsAt: Math.round(b.left + parseFloat(bed.left) + parseFloat(bed.width)),
              rowEndsAt: Math.round(w.right),
            };
          })(),
          // Only C is labelled, with its octave.
          octaves: [...g.querySelectorAll('.koct')].map(o => o.textContent),
        };
      })()`);
      if (keys.total < 12 || keys.white === 0 || keys.black === 0) {
        throw new Error(`expected a keyboard of white and black keys, got ${JSON.stringify(keys)}`);
      }
      if (keys.unlabelled) throw new Error(`${keys.unlabelled} keys carry no accessible name`);
      if (!keys.blackNarrower) throw new Error('black keys must be shorter than white ones');
      if (keys.bed.colour !== keys.bed.whiteColour) {
        throw new Error(
          `the rest of a black key\u2019s row is the white bed it lies on, so it must be a white key\u2019s ` +
          `own colour, not the gutter\u2019s: ${JSON.stringify(keys.bed)}`);
      }
      if (Math.abs(keys.bed.endsAt - keys.bed.rowEndsAt) > 1) {
        throw new Error(
          `the bed must reach the row\u2019s right edge — short of it, the gutter shows through exactly where ` +
          `the dark slice was being removed from: ${JSON.stringify(keys.bed)}`);
      }
      if (!keys.octaves.length) throw new Error('C should be labelled with its octave');
      // Note names are gone from a tonal gutter — that was the ask.
      const stillNamed = await cdp.evaluate(
        `document.querySelectorAll('.track[data-kind="pitch"] .gutter .glabel').length`);
      if (stillNamed) throw new Error(`the note-name labels should be gone, found ${stillNamed}`);
      // ...but the rhythm gutter still names its ten pieces — a drum has no
      // pitch to draw a key for. The names live on `.dkey` now that pressing
      // one plays that piece (see the Rhythm gutter step, which owns the rest
      // of that control's contract); what matters here is only the contrast
      // with the line above, so this asserts the names are still *written*
      // rather than re-checking the button.
      const drumNames = JSON.parse(await cdp.evaluate(
        `JSON.stringify([...document.querySelectorAll('.track[data-kind="rhythm"] .gutter .dkey')]
          .map(d => d.textContent.trim()))`));
      if (drumNames.length < 10 || drumNames.some((n) => !n)) {
        throw new Error(`the rhythm gutter still needs its piece names, got ${JSON.stringify(drumNames)}`);
      }

      // Pressing a key must reach the audio graph at *that pitch* — a count of
      // oscillators is not enough, since building a channel makes some of its
      // own (the PWM sweep LFO), so "something was created" can be true while
      // the key is silent. Record the frequencies and look for the key's own.
      await cdp.evaluate(`(() => {
        window.__freqs = [];
        const orig = AudioContext.prototype.createOscillator;
        AudioContext.prototype.createOscillator = function () {
          const o = orig.call(this);
          const d = Object.getOwnPropertyDescriptor(AudioParam.prototype, 'value');
          try {
            Object.defineProperty(o.frequency, 'value', {
              get() { return d.get.call(this); },
              set(v) { window.__freqs.push(Math.round(v)); d.set.call(this, v); },
              configurable: true,
            });
          } catch {}
          const os = o.frequency.setValueAtTime.bind(o.frequency);
          o.frequency.setValueAtTime = (v, t) => { window.__freqs.push(Math.round(v)); return os(v, t); };
          return o;
        };
      })()`);
      const pressed = await cdp.evaluate(`(() => {
        const k = document.querySelector('.track[data-kind="pitch"] .gutter .pkey');
        k.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
        // The key carries its own pitch. Parsing it back out of the label was
        // the first attempt and it threw — the label is for a human, and
        // deriving a number from prose is a second place for the two to drift.
        return Math.round(440 * Math.pow(2, (Number(k.dataset.midi) - 69) / 12));
      })()`);
      await new Promise((r) => setTimeout(r, 400));
      const heard = await cdp.evaluate(`window.__freqs.slice()`);
      if (!heard.some((f) => Math.abs(f - pressed) <= 1)) {
        throw new Error(`pressing the key should sound ${pressed} Hz, the graph saw ${JSON.stringify(heard)}`);
      }
      await goto(APP_URL);
    });

    step('Velocity lane: a stem per item, and dragging its head sets the value', async () => {
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.track[data-kind="pitch"] .lane')`);
      // Three notes, so "which is loudest" is a real comparison.
      await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-kind="pitch"] .lane');
        const r = lane.getBoundingClientRect();
        for (let i = 0; i < 3; i++) {
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 40 + i * 70, clientY: r.top + 25 }));
        }
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="pitch"] .note').length === 3`);
      await cdp.evaluate(`(() => {
        const h = document.querySelector('.track[data-kind="pitch"] .track-header');
        [...h.querySelectorAll('.th-tool-btn')].find(b => /^Note$/.test(b.textContent)).click();
      })()`);
      await waitFor(`!!document.querySelector('.vel-lane-el')`);
      const drawn = await cdp.evaluate(`({
        stems: document.querySelectorAll('.vel-stem').length,
        heads: document.querySelectorAll('.vel-head').length,
      })`);
      if (drawn.stems !== 3 || drawn.heads !== 3) {
        throw new Error(`three notes should draw three stems and three heads, got ${JSON.stringify(drawn)}`);
      }

      // Drag one head down and read the value back off the note, not off the
      // element: the lane redrawing is not evidence that anything was stored.
      await cdp.evaluate(`(() => {
        const lane = document.querySelector('.vel-lane-el');
        const lr = lane.getBoundingClientRect();
        const h = document.querySelectorAll('.vel-head')[1];
        h.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1,
          clientX: h.getBoundingClientRect().left + 4, clientY: lr.top + lr.height - 8 }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
      })()`);
      await new Promise((r) => setTimeout(r, 600));
      const saved = await cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return null;
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find(t => t.kind !== 'rhythm').id;
        return window.__savedNotes(d, id).map(n => n.vel ?? 1).sort();
      })()`);
      if (!saved || !saved.some((v) => v < 0.5)) {
        throw new Error(`dragging a head should store a quieter velocity, song has ${JSON.stringify(saved)}`);
      }
      // Full velocity must still serialise as absent, or every song written
      // before this lane existed starts saving differently.
      if (!saved.filter((v) => v === 1).length) {
        throw new Error(`untouched notes should stay at full velocity, got ${JSON.stringify(saved)}`);
      }
      // The drawing has to follow the value, not merely exist. Pair each stem
      // with the velocity beside it and require the order to match: the
      // quietest note must have the shortest stem. Asserting only "the heights
      // differ" passed against a build where every stem was drawn at full
      // height, because the *notes* still differed.
      const paired = await cdp.evaluate(`(() => {
        const lane = document.querySelector('.vel-lane-el');
        const stems = [...lane.querySelectorAll('.vel-stem')].map(s => Math.round(s.getBoundingClientRect().height));
        const vels = [...lane.querySelectorAll('.vel-head')].map(h => Number(h.getAttribute('aria-valuenow')));
        return { stems, vels };
      })()`);
      if (paired.stems.length !== 3 || paired.vels.length !== 3) {
        throw new Error(`expected three stems and three heads, got ${JSON.stringify(paired)}`);
      }
      const quietest = paired.vels.indexOf(Math.min(...paired.vels));
      const loudest = paired.vels.indexOf(Math.max(...paired.vels));
      if (paired.vels[quietest] === paired.vels[loudest]) {
        throw new Error(`the drag should have made one note quieter: ${JSON.stringify(paired)}`);
      }
      if (!(paired.stems[quietest] < paired.stems[loudest])) {
        throw new Error(`the quieter note must draw the shorter stem: ${JSON.stringify(paired)}`);
      }

      // The lane is generic over the per-item values that already exist, so a
      // picker switches it rather than a second lane being built. Pan is
      // signed, which is a different axis, not just a different label.
      const params = await cdp.evaluate(
        `[...document.querySelector('.vel-lane-el').closest('.track').querySelectorAll('select')][0]
          .options.length`);
      if (params < 2) throw new Error(`the lane should offer more than one value, got ${params}`);
      await cdp.evaluate(`(() => {
        const sel = document.querySelector('.vel-lane-el').closest('.track').querySelector('select');
        sel.value = 'pan'; sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitFor(`!!document.querySelector('.vel-zero')`);
      const panAxis = await cdp.evaluate(`(() => {
        const row = document.querySelector('.vel-lane-el').closest('.track');
        return {
          labels: [...row.querySelectorAll('.gutter .glabel')].map(g => g.textContent.trim()),
          heads: row.querySelectorAll('.vel-head').length,
        };
      })()`);
      if (panAxis.heads !== 3) throw new Error(`switching value should keep one head per note: ${JSON.stringify(panAxis)}`);
      if (!panAxis.labels.join(' ').match(/[LR]|C/)) {
        throw new Error(`the pan axis should be labelled in pan terms, got ${JSON.stringify(panAxis.labels)}`);
      }
      // ...and dragging now writes pan, not velocity.
      await cdp.evaluate(`(() => {
        const lane = document.querySelector('.vel-lane-el');
        const lr = lane.getBoundingClientRect();
        const h = document.querySelectorAll('.vel-head')[0];
        h.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1,
          clientX: h.getBoundingClientRect().left + 4, clientY: lr.top + lr.height - 8 }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }));
      })()`);
      await new Promise((r) => setTimeout(r, 600));
      const wrote = await cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find(t => t.kind !== 'rhythm').id;
        return window.__savedNotes(d, id).filter(n => n.pan != null).length;
      })()`);
      if (!wrote) throw new Error('dragging on the Pan lane should store a pan, not a velocity');
      await goto(APP_URL);
    });

    step('Slip: Free places without snapping, and the grid still sets the length', async () => {
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.track[data-kind="pitch"] .lane')`);
      // Read the note out of the DOM, not the autosave draft: autosave is
      // debounced 400ms, so a read straight after the click returns the
      // *previous* step's song — which is exactly how the first version of
      // this failed, reporting a start of 31 for a click 1.4 columns in.
      const penAt = async (offset) => {
        const before = await cdp.evaluate(`document.querySelectorAll('.track[data-kind="pitch"] .note').length`);
        await cdp.evaluate(`(() => {
          const lane = document.querySelector('.track[data-kind="pitch"] .lane');
          const r = lane.getBoundingClientRect();
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + ${offset}, clientY: r.top + 25 }));
        })()`);
        await waitFor(`document.querySelectorAll('.track[data-kind="pitch"] .note').length === ${before + 1}`);
        return cdp.evaluate(`(() => {
          const lane = document.querySelector('.track[data-kind="pitch"] .lane');
          const cells = lane.querySelectorAll('.cell');
          const px = cells[1].getBoundingClientRect().left - cells[0].getBoundingClientRect().left;
          const notes = [...lane.querySelectorAll('.note')];
          const n = notes[notes.length - 1].getBoundingClientRect();
          const lr = lane.getBoundingClientRect();
          return { start: Math.round((n.left - lr.left) / px * 100) / 100, len: Math.round(n.width / px * 100) / 100 };
        })()`);
      };
      // A column is one eighth wide; 1.4 columns in is deliberately off-grid.
      const colPx = await cdp.evaluate(`(() => {
        const cells = document.querySelectorAll('.track[data-kind="pitch"] .lane .cell');
        return Math.round(cells[1].getBoundingClientRect().left - cells[0].getBoundingClientRect().left);
      })()`);
      const snapped = await penAt(Math.round(colPx * 1.4));
      if (!snapped || Math.abs(snapped.start - 1) > 0.01) {
        throw new Error(`with the grid on, a click 1.4 columns in should snap to 1, got ${JSON.stringify(snapped)}`);
      }
      await cdp.evaluate(`(() => {
        const g = document.getElementById('grid-select');
        g.value = 'free'; g.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await new Promise((r) => setTimeout(r, 300));
      const free = await penAt(Math.round(colPx * 3.4));
      if (!free) throw new Error('nothing was placed with Free on');
      // Off-grid by a real margin, not by float noise: MICRO is 1/6 of a
      // column, so a genuine unsnapped landing is at least ~0.16 off.
      if (Math.abs(free.start - Math.round(free.start)) < 0.1) {
        throw new Error(`with Free on, a click 3.4 columns in should land off the grid, got ${JSON.stringify(free)}`);
      }
      // The grid is still the note length — Free is about snapping, not about
      // how long a new note is, and conflating the two is the obvious mistake.
      if (Math.abs(free.len - snapped.len) > 1e-6) {
        throw new Error(`Free should not change the length a new note takes: ${JSON.stringify({ snapped, free })}`);
      }
      // Editor state, not song content: it must not ride along in the file.
      const inSong = await cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        const d = JSON.parse(localStorage.getItem(k));
        return 'snap' in d || 'snapOn' in d;
      })()`);
      if (inSong) throw new Error('the snap setting belongs to the browser, not to the song');
      await cdp.evaluate(`localStorage.removeItem('music-studio-snap')`);
      await goto(APP_URL);
    });

    step('Timing: quantize moves by its strength, and 0% moves nothing', async () => {
      // Capture and correction are separate now — recording keeps the timing
      // it was played with, and this is what tidies it afterwards. The
      // assertions are the two ends plus proportionality, because those are
      // deterministic: humanize is random, so anything asserting "it landed
      // off the grid" would pass or fail on a dice roll.
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.track[data-kind="pitch"] .lane')`);
      // Re-queried per click: each placement replaces the lane, and a click on
      // the old one lands wherever the viewport coordinate happens to divide.
      for (let i = 0; i < 4; i++) {
        await cdp.evaluate(`(() => {
          const lane = document.querySelector('.track[data-kind="pitch"] .lane');
          const r = lane.getBoundingClientRect();
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 40 + ${i} * 70, clientY: r.top + 25 }));
        })()`);
      }
      await waitFor(`document.querySelectorAll('.track[data-kind="pitch"] .note').length === 4`);
      // Nothing selected, so Timing acts on the whole track — the pen leaves
      // the last note selected, and a selection narrows it to that one note.
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

      const starts = async () => cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find(t => t.kind !== 'rhythm').id;
        return window.__savedNotes(d, id).map(n => n.start).sort((a, b) => a - b);
      })()`);
      // Total distance from the grid. `grid` is 1 (an eighth) on a fresh page.
      const err = (list) => list.reduce((sum, st) => sum + Math.abs(st - Math.round(st)), 0);

      const openTiming = async () => {
        await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
        await cdp.evaluate(`document.getElementById('timing-btn').click()`);
        await waitFor(`document.getElementById('timing-dialog').open === true`);
      };
      const run = async (id, value, slider) => {
        await cdp.evaluate(`(() => {
          const s = document.getElementById('${slider}');
          s.value = '${value}'; s.dispatchEvent(new Event('input', { bubbles: true }));
          document.getElementById('${id}').click();
        })()`);
        // The draft is written on a 400ms debounce, so a fixed sleep races it
        // on a loaded machine and the read below sees the previous operation's
        // notes. The meta's `at` is stamped by the same write as the draft and
        // this click's own render() has already rescheduled the debounce, so a
        // stamp from after the click guarantees a draft of this operation.
        const at = Date.now();
        await waitFor(`(JSON.parse(localStorage.getItem('music-studio-autosave-meta') || '{}').at || 0) >= ${at}`);
      };

      await openTiming();
      // Scatter them first, so there is an error to correct at all — without
      // one, the 0% and 50% checks below hold for any quantize, including one
      // that ignores its strength. Humanize is random and a note can land back
      // on the grid, so it is rerun until something is off it rather than
      // asserted on one roll (four notes all staying put is ~1 in 10,000 a
      // roll; five rolls make it a non-event).
      let scattered = [];
      for (let tries = 0; tries < 5 && !(err(scattered) > 0); tries++) {
        await run('timing-humanize', '1', 'timing-amount');
        scattered = await starts();
        if (scattered.length !== 4) throw new Error(`humanize should not lose notes, got ${JSON.stringify(scattered)}`);
      }
      if (!(err(scattered) > 0)) throw new Error(`five rounds of humanize left every note on the grid: ${JSON.stringify(scattered)}`);

      // Strength 0 is the sharp end: a quantize that ignores its strength
      // would snap everything here, and nothing else in this step would notice.
      await run('timing-quantize', '0', 'timing-strength');
      const atZero = await starts();
      if (JSON.stringify(atZero) !== JSON.stringify(scattered)) {
        throw new Error(`quantize at 0% must move nothing: ${JSON.stringify(scattered)} -> ${JSON.stringify(atZero)}`);
      }

      // Half strength moves each note half the distance to its grid target —
      // not all the way. Asserted per note with a MICRO-lattice tolerance,
      // because quantizing re-lattices the result and a note sitting 1/6
      // below a grid line can round onto it; a quantize that ignores its
      // strength moves the full distance and fails this on every note.
      await run('timing-quantize', '0.5', 'timing-strength');
      const half = await starts();
      if (half.length !== scattered.length) {
        throw new Error(`quantize at 50% should not lose notes: ${JSON.stringify(scattered)} -> ${JSON.stringify(half)}`);
      }
      for (let i = 0; i < half.length; i++) {
        const want = (scattered[i] + Math.round(scattered[i])) / 2; // grid is 1
        if (Math.abs(half[i] - want) > 1 / 6 + 1e-9) {
          throw new Error(`quantize at 50% should move each note half way to the grid: ${JSON.stringify(scattered)} -> ${JSON.stringify(half)}`);
        }
      }

      // Full strength puts every note on a grid line.
      await run('timing-quantize', '1', 'timing-strength');
      const full = await starts();
      if (full.length !== 4) throw new Error(`quantize should not lose notes, got ${JSON.stringify(full)}`);
      if (err(full) > 1e-6) {
        throw new Error(`quantize at 100% should land every note on the grid: ${JSON.stringify(full)}`);
      }

      // Quantizing two same-pitch notes onto one grid line is a collision the
      // app never allows anywhere else, so it must merge them. The notes this
      // used to place sat on separate grid lines already, so quantize never
      // moved them together and the check could not fail. Here: two short
      // notes placed off-grid (Free) at 20.0 and 20.5, then quantized on a
      // 1/4 grid, where both land on 20.
      const setGridTo = (v) => cdp.evaluate(`(() => { const g = document.getElementById('grid-select'); g.value = '${v}'; g.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      // With the dialog closed: it is modal, and the lane behind it is inert.
      await cdp.evaluate(`document.getElementById('timing-close').click()`);
      await setGridTo('1/16T');
      await setGridTo('free');
      // Re-queried per click: each placement re-renders and replaces the lane.
      for (const col of [20.05, 20.55]) {
        await cdp.evaluate(`(() => {
          const lane = document.querySelector('.track[data-kind="pitch"] .lane');
          const r = lane.getBoundingClientRect();
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + ${col} * r.width / 64, clientY: r.top + 200 }));
        })()`);
      }
      await new Promise((r) => setTimeout(r, 700));
      const sameRow = `(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find(t => t.kind !== 'rhythm').id;
        const notes = window.__savedNotes(d, id).filter(n => n.start >= 19 && n.start < 22);
        return { n: notes.length, freqs: [...new Set(notes.map(n => n.freq))].length, starts: notes.map(n => n.start) };
      })()`;
      const placed = await cdp.evaluate(sameRow);
      if (placed.n !== 2 || placed.freqs !== 1) throw new Error(`the setup should place two notes of one pitch near column 20, got ${JSON.stringify(placed)}`);
      await setGridTo('1/4');
      await openTiming();
      await run('timing-quantize', '1', 'timing-strength');
      await new Promise((r) => setTimeout(r, 400));
      const merged = await cdp.evaluate(sameRow);
      if (merged.n !== 1) throw new Error(`quantize put two notes of one pitch on one column and kept both: ${JSON.stringify(merged)}`);

      await cdp.evaluate(`document.getElementById('timing-close').click()`);
      await goto(APP_URL);
    });

    step('Transport: every button centres its symbol, and Record is filled like Play/Stop', async () => {
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);

      // Centring is the kind of thing you otherwise only have an opinion
      // about. The glyph-carrying buttons are the ones at risk: a plain
      // character is centred by the button's own text centring, while an
      // inline SVG sits on the text baseline instead.
      const off = await cdp.evaluate(`(() => {
        const out = [];
        document.querySelectorAll('#transport-panel .tp-btn').forEach((b) => {
          const g = b.querySelector('.glyph');
          if (!g) return;
          const br = b.getBoundingClientRect(), gr = g.getBoundingClientRect();
          const dx = (gr.left + gr.width / 2) - (br.left + br.width / 2);
          const dy = (gr.top + gr.height / 2) - (br.top + br.height / 2);
          if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
            out.push({ id: b.id, dx: Math.round(dx * 10) / 10, dy: Math.round(dy * 10) / 10 });
          }
        });
        return out;
      })()`);
      if (off.length) {
        throw new Error(`transport glyphs are off-centre in their buttons: ${JSON.stringify(off)}`);
      }

      // Record sits between ▶ and ■, which are solid shapes; a stroked ring
      // among them reads as a different kind of control.
      const rec = await cdp.evaluate(`(() => {
        const p = document.querySelector('#record-btn .glyph path');
        if (!p) return null;
        const cs = getComputedStyle(p);
        return { fill: cs.fill, stroke: cs.stroke };
      })()`);
      if (!rec) throw new Error('the Record button should carry a glyph');
      if (rec.fill === 'none') throw new Error(`the Record dot should be filled to match Play and Stop, got fill: ${rec.fill}`);

      // ...and the rest of the icon set stays stroked, so "filled" is a
      // property of that one glyph rather than a change to all of them.
      const strokedStillStroked = await cdp.evaluate(`(() => {
        const p = document.querySelector('#metronome-btn .glyph path');
        return p ? getComputedStyle(p).fill : null;
      })()`);
      if (strokedStillStroked !== 'none') {
        throw new Error(`only Record opts into a fill; the metronome should still be stroked, got fill: ${strokedStillStroked}`);
      }
    });

    step('Mobile: the page becomes a player, with a way back to the editor', async () => {
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      if (await cdp.evaluate(`!document.getElementById('player').hidden`)) {
        throw new Error('the player must stay hidden on a desktop-width viewport');
      }

      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 420, height: 820, deviceScaleFactor: 1, mobile: true,
      });
      try {
        await waitFor(`document.body.classList.contains('player-mode')`);
        // The editor is hidden as a whole rather than control by control, so
        // this checks the pieces a user could otherwise still poke at.
        const visible = await cdp.evaluate(`(() => {
          const shown = (sel) => { const el = document.querySelector(sel); return !!el && el.getClientRects().length > 0; };
          return { toolbar: shown('.toolbar'), grid: shown('.editor-layout'), hscroll: shown('#hscroll'), player: shown('#player') };
        })()`);
        if (!visible.player) throw new Error('the player should be on screen at 420px');
        if (visible.toolbar || visible.grid || visible.hscroll) {
          throw new Error(`the editor should be hidden in player mode, got ${JSON.stringify(visible)}`);
        }

        await waitFor(`document.querySelectorAll('#player-list button').length > 0`);
        const head = await cdp.evaluate(`({
          song: document.getElementById('player-song').textContent,
          total: document.getElementById('player-total').textContent,
        })`);
        if (!head.song) throw new Error('the player should name the current song');
        if (!/^\d+:\d\d$/.test(head.total)) throw new Error(`expected a mm:ss total, got "${head.total}"`);

        // Tapping the middle of the position bar seeks to about halfway.
        await cdp.evaluate(`(() => {
          const bar = document.getElementById('player-progress');
          const r = bar.getBoundingClientRect();
          bar.dispatchEvent(new PointerEvent('pointerdown', {
            clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, pointerId: 1,
          }));
        })()`);
        const seeked = await cdp.evaluate(`parseFloat(document.getElementById('player-fill').style.width)`);
        if (!(seeked > 30 && seeked < 70)) {
          throw new Error(`tapping the middle of the position bar should seek to about halfway, fill is ${seeked}%`);
        }

        // The transport stays put while the list scrolls. Measured as a real
        // scroll, because the failure mode this replaced looked fine in a
        // screenshot: the list simply grew and pushed the card off the top,
        // taking Play and the position bar with it exactly when a song is
        // playing and you are looking for the next one.
        // Force a viewport short enough that the list definitely overflows,
        // rather than relying on the bundled song count to fill 820px — that
        // would make the assertion pass or fail on how many .json files
        // happen to be in songs/, which is not what is under test here.
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: 420, height: 520, deviceScaleFactor: 1, mobile: true,
        });
        // Retry the whole measurement rather than any single read. The resize
        // is applied by the browser, not by this call returning, so anything
        // read straight after it can land before the relayout — and patching
        // one assertion at a time just moved the flake: first `canScroll` was
        // false, then `scrollTop` clamped to 0 on a list that was not
        // scrollable *yet*. Setting scrollTop is idempotent, so re-running the
        // whole probe until it takes is both simpler and actually stable. It
        // also covers the list still being filled in from songs/index.json.
        let scrolled = null;
        const scrollDeadline = Date.now() + 5000;
        while (Date.now() < scrollDeadline) {
          scrolled = await cdp.evaluate(`(() => {
            const list = document.getElementById('player-list');
            if (!list) return null;
            const cardTop = () => Math.round(document.getElementById('player-card').getBoundingClientRect().top);
            const before = cardTop();
            list.scrollTop = 400; // past the end is fine — it clamps
            return { before, after: cardTop(), listScrolled: list.scrollTop,
                     canScroll: list.scrollHeight > list.clientHeight };
          })()`);
          if (scrolled && scrolled.listScrolled > 0) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        if (!scrolled || !scrolled.canScroll) {
          throw new Error('the song list should be its own scrolling box (scrollHeight > clientHeight), so the page does not grow instead');
        }
        if (!(scrolled.listScrolled > 0)) throw new Error('the song list did not scroll at all');
        if (scrolled.before !== scrolled.after) {
          throw new Error(`the player card must not move when the list scrolls (top ${scrolled.before} -> ${scrolled.after})`);
        }
        // ...and the page behind it isn't a second scrolling surface.
        const pageScrolls = await cdp.evaluate(`document.documentElement.scrollHeight > window.innerHeight + 1`);
        if (pageScrolls) throw new Error('player mode should fit the viewport exactly — the page itself must not scroll too');
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: 420, height: 820, deviceScaleFactor: 1, mobile: true,
        });

        // The way back out, and that it is remembered.
        await cdp.evaluate(`document.getElementById('player-editor-link').click()`);
        await waitFor(`!document.body.classList.contains('player-mode')`);
        if (!await cdp.evaluate(`document.querySelector('.toolbar').getClientRects().length > 0`)) {
          throw new Error('opting into the editor should bring the toolbar back');
        }
        await goto(APP_URL);
        await waitFor(`!!document.querySelector('.th-osc-trigger')`);
        if (await cdp.evaluate(`document.body.classList.contains('player-mode')`)) {
          throw new Error('the editor opt-in should be remembered across a reload');
        }
        // ...and a way back in again, from the menu. Without it the only
        // route to the player was clearing site data, saved songs included.
        await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
        // Rendered, not the property: `.hidden` read true on desktop while a
        // class rule's `display: flex` kept the button on screen regardless.
        if (!await cdp.evaluate(`document.getElementById('player-mode-btn').getClientRects().length > 0`)) {
          throw new Error('the menu should offer "Back to the player" on a phone that opted into the editor');
        }
        await cdp.evaluate(`document.getElementById('player-mode-btn').click()`);
        await waitFor(`document.body.classList.contains('player-mode')`);
        if (await cdp.evaluate(`localStorage.getItem('music-studio-mobile-editor')`) !== null) {
          throw new Error('going back to the player should forget the editor opt-in');
        }
        await goto(APP_URL);
        await waitFor(`document.getElementById('player')?.hidden === false`);
        await cdp.send('Emulation.clearDeviceMetricsOverride', {});
        await goto(APP_URL);
        await waitFor(`!!document.querySelector('.th-osc-trigger')`);
        await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
        if (await cdp.evaluate(`document.getElementById('player-mode-btn').getClientRects().length > 0`)) {
          throw new Error('"Back to the player" should not show on a desktop-width editor');
        }
        await cdp.evaluate(`localStorage.removeItem('music-studio-mobile-editor')`);
      } finally {
        await cdp.send('Emulation.clearDeviceMetricsOverride', {});
      }
    });

    step('MIDI input: a played note lands on the armed track with its velocity', async () => {
      await fresh();
      // No hardware needed and none wanted: Web MIDI is an interface, so a
      // stub that answers requestMIDIAccess() with one fake input exercises
      // every line the real thing would — the message parsing, the velocity
      // mapping, the routing to the armed track — while staying deterministic.
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          (() => {
            const input = { name: 'Fake Keys', onmidimessage: null };
            const access = {
              inputs: new Map([['fake', input]]),
              onstatechange: null,
            };
            navigator.requestMIDIAccess = () => Promise.resolve(access);
            // The app attaches its handler to input.onmidimessage; this is how
            // the test plays a key.
            window.__midi = (bytes) => input.onmidimessage({ data: bytes });
          })();
        `,
      });
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);

      await cdp.evaluate(`document.getElementById('midi-input-btn').click()`);
      await waitFor(`document.getElementById('midi-input-btn').getAttribute('aria-pressed') === 'true'`);
      const label = await cdp.evaluate(`document.querySelector('#midi-input-btn .file-menu-label').textContent`);
      if (!label.includes('Fake Keys')) throw new Error(`the menu item should name the connected device, got "${label}"`);

      // Nothing armed yet: a played note must do nothing, exactly as the
      // letter keys do. Without this the next assertion could pass for the
      // wrong reason.
      await cdp.evaluate(`window.__midi([0x90, 60, 100]); window.__midi([0x80, 60, 0]);`);
      if (await cdp.evaluate(`document.querySelectorAll('.lane .note').length`) !== 0) {
        throw new Error('a MIDI note with no track armed should not place anything');
      }

      // Arm the first tonal track and step-enter a note at two velocities.
      await cdp.evaluate(`document.querySelector('.track-header .th-btns button.r').click()`);
      await waitFor(`!!document.querySelector('.track-header .th-btns button.r.on')`);
      await cdp.evaluate(`window.__midi([0x90, 60, 127]); window.__midi([0x80, 60, 0]);`);
      await cdp.evaluate(`window.__midi([0x90, 64, 51]); window.__midi([0x90, 64, 0]);`); // note-on vel 0 = note off
      await waitFor(`document.querySelectorAll('.lane .note').length === 2`);

      // Read the autosaved draft rather than the app's own `state`: it lives in
      // module scope and is not on window, and going through the saved file
      // proves the velocity survives serialisation too.
      const armed = () => cdp.evaluate(`document.querySelector('.track-header .th-btns button.r.on').closest('.track').dataset.track`);
      // autosave() is debounced, so the draft lags the DOM by a moment — wait
      // for it to carry the expected count rather than reading it straight
      // after the last message and finding yesterday's copy.
      const savedItems = async (expected) => {
        const id = await armed();
        const read = `window.__savedNotes(JSON.parse(localStorage.getItem('music-studio-autosave')) || {}, ${JSON.stringify(id)})`;
        await waitFor(`(${read}).length === ${expected}`);
        return cdp.evaluate(read);
      };
      const notes = (await savedItems(2)).map(n => ({ freq: Math.round(n.freq), vel: n.vel })).sort((a, b) => a.freq - b.freq);
      // 127 -> 1, and 51/127 = 0.401… -> 0.40 on the sliders' own 0.05 step.
      if (notes.length !== 2) throw new Error(`expected two recorded notes, got ${JSON.stringify(notes)}`);
      // Full may be stored as absent — the rule every other per-item default
      // keeps — so this must not pin the explicit 1.
      if ((notes[0].vel ?? 1) !== 1) throw new Error(`velocity 127 should land at full level, got ${JSON.stringify(notes[0])}`);
      if (Math.abs(notes[1].vel - 0.4) > 1e-9) {
        throw new Error(`velocity 51 should map to 0.40 (the Velocity slider's own step), got ${JSON.stringify(notes[1])}`);
      }
      if (notes[0].freq !== 262 || notes[1].freq !== 330) {
        throw new Error(`expected middle C and E above it, got ${JSON.stringify(notes)}`);
      }

      // A rhythm track takes the same messages through the General MIDI map,
      // and a note that maps to no kit piece is dropped rather than folded
      // onto the nearest one.
      // Picked from the DOM rather than from `state`, and by the row's own
      // data-kind rather than by a control that happens to be on a rhythm
      // track: this used to look for the gutter's `.glabel.rhy` labels, which
      // stopped existing the day those labels became playable `.dkey` buttons.
      // That is the second time a step keyed on "has the thing only a rhythm
      // track has" broke on an unrelated change — a `.track` row states its
      // kind precisely so nothing has to infer it.
      // Named rather than clicked blind: when the old selector stopped
      // matching, this step died on `null.click` and said nothing about which
      // track it had failed to find — which is most of what made it look like
      // an app bug rather than a stale selector.
      const armRhythm = `(() => {
        const row = document.querySelector('.track[data-kind="rhythm"]');
        if (!row) throw new Error('no .track[data-kind="rhythm"] — a rhythm row must state its kind');
        const r = row.querySelector('.th-btns button.r');
        if (!r) throw new Error('the rhythm track has no arm button');
        r.click();
      })()`;
      await cdp.evaluate(armRhythm);
      await waitFor(`document.querySelectorAll('.track-header .th-btns button.r.on').length === 1`);
      await cdp.evaluate(`window.__midi([0x99, 38, 64]); window.__midi([0x89, 38, 0]);`);  // GM snare
      await cdp.evaluate(`window.__midi([0x99, 21, 100]); window.__midi([0x89, 21, 0]);`); // maps to nothing
      const hits = (await savedItems(1)).map(h => ({ type: h.type, vel: h.vel === undefined ? 'absent' : h.vel }));
      if (hits.length !== 1 || hits[0].type !== 'snare') {
        throw new Error(`GM note 38 should place exactly one snare and note 21 nothing, got ${JSON.stringify(hits)}`);
      }
      if (Math.abs(hits[0].vel - 0.5) > 1e-9) {
        throw new Error(`velocity 64 should map to 0.50, got ${JSON.stringify(hits[0])}`);
      }
      // Dropped, but not silently: the note number is what mapping it takes.
      const said = await cdp.evaluate(`document.getElementById('a11y-status').textContent`);
      if (!said.includes('MIDI note 21')) {
        throw new Error(`an unmapped drum note should be announced with its number, got "${said}"`);
      }

      // Learn: press Learn beside Shaker, hit the pad, and from then on note
      // 21 plays a shaker — and only on this browser, not in the song.
      await cdp.evaluate(`document.getElementById('drum-pads-btn').click()`);
      await waitFor(`document.getElementById('drum-pads-dialog').open`);
      await cdp.evaluate(`document.querySelector('#drum-pads-list button[aria-label="Learn a pad for Shaker"]').click()`);
      await cdp.evaluate(`window.__midi([0x99, 21, 100]); window.__midi([0x89, 21, 0]);`);
      await waitFor(`JSON.parse(localStorage.getItem('music-studio-drum-pads') || '{}')['21'] === 'shaker'`);
      if ((await savedItems(1)).length !== 1) throw new Error('the pad hit while learning should not be recorded');
      await cdp.evaluate(`window.__midi([0x99, 21, 100]); window.__midi([0x89, 21, 0]);`);
      const learned = (await savedItems(2)).map(h => h.type).sort();
      if (JSON.stringify(learned) !== '["shaker","snare"]') {
        throw new Error(`a learned pad should play its sound, got ${JSON.stringify(learned)}`);
      }
      await cdp.evaluate(`document.getElementById('drum-pads-reset').click()`);
      if (await cdp.evaluate(`localStorage.getItem('music-studio-drum-pads')`) !== null) {
        throw new Error('Back to General MIDI should forget the learned pads');
      }
    });

    step('Rhythm: a hit carries a velocity that reaches the audio graph and the saved file', async () => {
      await fresh();
      // A quiet hit looks identical in the DOM to a loud one apart from an
      // opacity, so the DOM alone cannot show that velocity is actually
      // applied. Patch createGain before the page loads and record every
      // `.value =` assignment: the ten drum schedulers all use
      // setValueAtTime, so what lands in this array is exactly the velocity
      // stage scheduleDrum inserts, and nothing else.
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          (() => {
          window.__velGains = [];
          // No drum scheduler makes a lowpass — they use bandpass and highpass
          // only — so a lowpass created while a hit plays is unambiguously the
          // velocity tone filter scheduleDrum inserts.
          window.__velTone = [];
          const origBq = AudioContext.prototype.createBiquadFilter;
          AudioContext.prototype.createBiquadFilter = function () {
            const f = origBq.call(this);
            const td = Object.getOwnPropertyDescriptor(BiquadFilterNode.prototype, 'type');
            // Chain through whatever is already on this param, falling back to
            // the prototype — never straight to the prototype. More than one
            // step installs a biquad recorder, they all run on every new
            // document, and a defineProperty that ignores the descriptor
            // already there *replaces* it: the later recorder works and every
            // earlier one silently stops filling its array. That is exactly
            // how this one went quiet and took the Drum kits step down with a
            // verdict about the app.
            const fd = Object.getOwnPropertyDescriptor(f.frequency, 'value')
              || Object.getOwnPropertyDescriptor(AudioParam.prototype, 'value');
            let isLow = false;
            try {
              Object.defineProperty(f, 'type', {
                get() { return td.get.call(this); },
                set(v) { isLow = v === 'lowpass'; td.set.call(this, v); },
                configurable: true,
              });
              Object.defineProperty(f.frequency, 'value', {
                get() { return fd.get.call(this); },
                set(v) {
                  if (isLow) window.__velTone.push(Math.round(v));
                  // Kits are told apart by their filter frequencies, so record them all.
                  (window.__bqFreqs = window.__bqFreqs || []).push(Math.round(v));
                  fd.set.call(this, v);
                },
                configurable: true,
              });
            } catch {}
            return f;
          };
          const origCreate = AudioContext.prototype.createGain;
          AudioContext.prototype.createGain = function () {
            const g = origCreate.call(this);
            const d = Object.getOwnPropertyDescriptor(AudioParam.prototype, 'value');
            try {
              Object.defineProperty(g.gain, 'value', {
                get() { return d.get.call(this); },
                set(v) { window.__velGains.push(v); d.set.call(this, v); },
                configurable: true,
              });
            } catch {}
            return g;
          };
          })();
        `,
      });
      await goto(APP_URL);
      await waitFor(`!!(${RHYTHM_LANE})`);

      // Pen a hit; it should select itself so its velocity is editable at once.
      // Clicking into the lane also makes that track active, which is what the
      // nudge at the end of this step then acts on.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`(() => {
        const lane = ${RHYTHM_LANE};
        const r = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 100, clientY: r.top + 8 }));
      })()`);
      await waitFor(`!!document.querySelector('.inspector input[type=range]')`);
      const placed = await cdp.evaluate(`(() => {
        const insp = document.querySelector('.inspector');
        return {
          cap: insp.querySelector('.insp-cap')?.textContent,
          vel: insp.querySelector('.insp-velval')?.textContent,
          selected: document.querySelectorAll('.hit.selected').length,
          del: insp.querySelector('.insp-del')?.textContent,
        };
      })()`);
      if (placed.cap !== 'Selected hit' || placed.vel !== '100%' || placed.selected !== 1) {
        throw new Error(`penning a hit should select it and show a full Velocity: ${JSON.stringify(placed)}`);
      }
      if (!/hit/i.test(placed.del || '')) throw new Error(`the delete button should say hit: ${placed.del}`);

      const lowered = await cdp.evaluate(`(() => {
        const s = document.querySelector('.inspector input[type=range]');
        s.value = 0.3;
        s.dispatchEvent(new Event('change', { bubbles: true }));
        const hit = document.querySelector('.hit.selected');
        return { opacity: hit?.style.opacity, label: hit?.getAttribute('aria-label') };
      })()`);
      // 0.4 + 0.6 * 0.3 — the same mapping tonal notes use for velocity.
      if (lowered.opacity !== '0.58') throw new Error(`velocity should dim the hit: ${JSON.stringify(lowered)}`);
      if (!/velocity 30%/.test(lowered.label || '')) {
        throw new Error(`a reduced velocity must be in the accessible name: ${lowered.label}`);
      }

      // Preview path (previewHit -> scheduleDrum).
      await cdp.evaluate(`window.__velGains = []; window.__velTone = []`);
      await cdp.evaluate(`document.querySelector('.hit.selected').click()`);
      await new Promise((r) => setTimeout(r, 400));
      const previewed = await cdp.evaluate(`window.__velGains.slice()`);
      if (!previewed.some((v) => Math.abs(v - 0.3) < 1e-6)) {
        throw new Error(`previewing a 30% hit should build a 0.3 gain stage, saw ${JSON.stringify(previewed)}`);
      }
      // Velocity is tone as well as level: a soft hit is duller, not just
      // quieter, which is the difference between a player and a machine.
      const softTone = await cdp.evaluate(`window.__velTone.slice()`);
      if (!softTone.length) throw new Error('a soft hit should be filtered as well as attenuated, but no lowpass was built');
      if (!softTone.every((hz) => hz > 900 && hz < 18000)) {
        throw new Error(`a 30% hit should land well inside the tone range, saw ${JSON.stringify(softTone)}`);
      }

      // Playback path (playOnce -> scheduleDrum) — a different call site, so
      // exercise it too rather than assuming the preview covers both.
      await cdp.evaluate(`window.__velGains = []`);
      await cdp.evaluate(`document.querySelector('#play').click()`);
      await new Promise((r) => setTimeout(r, 900));
      const played = await cdp.evaluate(`window.__velGains.slice()`);
      await cdp.evaluate(`document.querySelector('#stop').click()`);
      if (!played.some((v) => Math.abs(v - 0.3) < 1e-6)) {
        throw new Error(`playback should apply the hit's velocity, saw ${JSON.stringify(played)}`);
      }

      // At full velocity no stage is inserted at all, so an untouched song
      // builds exactly the graph it did before hits had a velocity.
      await cdp.evaluate(`(() => {
        const s = document.querySelector('.inspector input[type=range]');
        s.value = 1; s.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await new Promise((r) => setTimeout(r, 300));
      await cdp.evaluate(`window.__velGains = []; window.__velTone = []`);
      await cdp.evaluate(`document.querySelector('.hit.selected').click()`);
      await new Promise((r) => setTimeout(r, 400));
      const full = await cdp.evaluate(`window.__velGains.slice()`);
      if (full.length !== 0) throw new Error(`a full-velocity hit should add no gain stage, saw ${JSON.stringify(full)}`);
      const fullTone = await cdp.evaluate(`window.__velTone.slice()`);
      if (fullTone.length !== 0) throw new Error(`a full-velocity hit should add no tone filter either, saw ${JSON.stringify(fullTone)}`);

      // ...and it must not leave `vel: 1` behind in the song data either.
      const serialized = await cdp.evaluate(`(() => {
        const hit = [...document.querySelectorAll('.hit')].length;
        const s = document.querySelector('.inspector input[type=range]');
        s.value = 0.45; s.dispatchEvent(new Event('change', { bubbles: true }));
        return hit;
      })()`);
      if (serialized !== 1) throw new Error(`expected exactly one hit, got ${serialized}`);
      // The autosave key by name, not "whichever key mentions trackList": the
      // saved-songs key mentions it too, nested one level deeper, so the fuzzy
      // lookup started reading the wrong object as soon as another step saved
      // a song.
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find(t => t.kind === 'rhythm').id;
        const h = window.__savedNotes(d, id)[0];
        return h && Math.abs(h.vel - 0.45) < 1e-6;
      })()`, 4000);
      // And back at full the property goes. This is the half the comment above
      // promised and nothing checked: a regression that saved `vel: 1` on a
      // reset passed.
      await cdp.evaluate(`(() => { const s = document.querySelector('.inspector input[type=range]'); s.value = 1; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      const savedHit = `(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        const d = JSON.parse(localStorage.getItem(k));
        return window.__savedNotes(d, d.trackList.find(t => t.kind === 'rhythm').id)[0];
      })()`;
      await waitFor(`(() => { const h = ${savedHit}; return h && !('vel' in h); })()`, 4000)
        .catch(async () => { throw new Error(`back at full velocity the hit should carry no vel at all, saved ${JSON.stringify(await cdp.evaluate(savedHit))}`); });

      // A single selected hit must nudge — this path used to assume a tonal
      // note and would have read len/freq off a hit.
      const nudged = await cdp.evaluate(`(() => {
        const before = document.querySelector('.hit.selected')?.style.left;
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        return { before, after: document.querySelector('.hit.selected')?.style.left };
      })()`);
      if (!nudged.before || nudged.before === nudged.after) {
        throw new Error(`a selected hit should nudge with the arrow keys: ${JSON.stringify(nudged)}`);
      }
    });

    step('Rhythm gutter: the piece names are keys that play their own kit', async () => {
      // A kit is a table of frequencies its ten schedulers read, so the list
      // of filter frequencies one press produces fingerprints which kit it
      // came from. Installed here rather than borrowed from the velocity
      // step's recorder, so this step still means what it means under --only.
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          window.__kitFreqs = [];
          const orig = AudioContext.prototype.createBiquadFilter;
          AudioContext.prototype.createBiquadFilter = function () {
            const f = orig.call(this);
            // Chain, don't replace — see the same note on the velocity step's
            // recorder. This wrapper runs *outside* that one, so the param it
            // is handed already carries that step's accessor.
            const d = Object.getOwnPropertyDescriptor(f.frequency, 'value')
              || Object.getOwnPropertyDescriptor(AudioParam.prototype, 'value');
            try {
              Object.defineProperty(f.frequency, 'value', {
                get() { return d.get.call(this); },
                set(v) { window.__kitFreqs.push(Math.round(v)); d.set.call(this, v); },
                configurable: true,
              });
            } catch {}
            return f;
          };
        })()`,
      });
      // The default headless viewport is 756px, which is *under* the 760px
      // player-mode breakpoint: the whole editor is hidden there, so every
      // element in it reports zero client rects and the kit menu never places
      // (renderFloatingLayer() checks exactly that). The DOM assertions below
      // would still have passed, because a hidden element is a present one —
      // the vacuous pass this suite exists to prevent. Hence both the width
      // and the guard right after the load.
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1200, height: 900, deviceScaleFactor: 1, mobile: false,
      });
      try {
        await runGutterChecks();
      } finally {
        await cdp.send('Emulation.clearDeviceMetricsOverride', {});
      }

      async function runGutterChecks() {
      await fresh();
      if (await cdp.evaluate(`document.body.classList.contains('player-mode')`)) {
        throw new Error('the editor is in player mode — every assertion here would pass against a hidden editor');
      }

      const CELLS = `[...document.querySelectorAll('.track[data-kind="rhythm"] .gutter .dkey')]`;
      // Count first: `every` over an empty list is true, so a gutter that
      // built no buttons at all would pass every assertion below it.
      const g = JSON.parse(await cdp.evaluate(`JSON.stringify({
        count: ${CELLS}.length,
        tags: [...new Set(${CELLS}.map(c => c.tagName))],
        drums: ${CELLS}.map(c => c.dataset.drum),
        labels: ${CELLS}.map(c => c.getAttribute('aria-label') || ''),
        tabbable: ${CELLS}.filter(c => c.tabIndex !== -1).length,
      })`));
      if (g.count !== 10) throw new Error(`expected the ten kit pieces in the gutter, got ${g.count}`);
      if (JSON.stringify(g.tags) !== '["BUTTON"]') {
        throw new Error(`a piece name has to be a control, not a label: ${JSON.stringify(g.tags)}`);
      }
      // The gutter has to stay in step with the lane's rows, which are drawn
      // in RHYTHM_ROWS order — a gutter off by one names every piece wrong.
      const rows = ['kick', 'snare', 'rim', 'hihat', 'openhat', 'shaker', 'tom', 'clap', 'crash', 'ride'];
      if (JSON.stringify(g.drums) !== JSON.stringify(rows)) {
        throw new Error(`gutter is out of step with the lane rows: ${JSON.stringify(g.drums)}`);
      }
      if (g.labels.length !== 10 || g.labels.some((l) => !/play on/.test(l))) {
        throw new Error(`every piece needs a name saying what pressing it does: ${JSON.stringify(g.labels)}`);
      }
      // -1 on purpose: ten Tab stops per rhythm track would swamp the note
      // roving tabindex, the same trade buildKeyCell() makes for semitones.
      if (g.tabbable) throw new Error(`${g.tabbable} drum cell(s) joined the tab order`);

      // pointerdown rather than click — that is what lets a drag down the
      // column play each piece in turn, the way dragging the keys glissandos.
      const pressSnare = `(() => {
        const c = ${CELLS}[1];
        c.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, buttons: 1 }));
        c.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
      })()`;

      // Put the track on a non-default kit, or both readings below would come
      // out as retro and the comparison could not tell them apart.
      // The rhythm track's picker is found by its section caption rather than
      // by the class, which the waveform picker shares — see the kit step.
      await cdp.evaluate(`[...document.querySelectorAll('.track-header')]
        .filter(h => /^Kit$/.test(h.querySelector('.th-osc-section > .th-section-label')?.textContent.trim() || ''))[0]
        .querySelector('.th-osc-trigger').click()`);
      await waitFor(`!!document.querySelector('#floating-layer .th-osc-menu [data-value="eighties"]')`);
      await cdp.evaluate(`document.querySelector('#floating-layer .th-osc-menu [data-value="eighties"]').click()`);
      // Make the rhythm track the active one for the first reading. Without
      // this the step passes against the bug it is aimed at: a fresh page
      // already has a *tonal* track active, so both readings would resolve the
      // same wrong kit and match each other. The two readings have to differ
      // in exactly the value the old code read.
      await cdp.evaluate(`document.querySelector('.track[data-kind="rhythm"] .track-header')
        .dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
      await waitFor(`document.querySelector('.track.active')?.dataset.kind === 'rhythm'`);
      // Warm-up: the first sound builds the channel chain, whose own filters
      // would otherwise land in the first fingerprint and not the second.
      await cdp.evaluate(pressSnare);
      await new Promise((r) => setTimeout(r, 350));

      await cdp.evaluate(`window.__kitFreqs = []`);
      await cdp.evaluate(pressSnare);
      await new Promise((r) => setTimeout(r, 350));
      const active = await cdp.evaluate(`window.__kitFreqs.slice()`);
      if (!active.length) throw new Error('pointerdown on a piece name scheduled nothing');

      // The kit has to come from the track whose gutter was pressed, not from
      // whatever is active: previewHit() used to read state.activeTrack, and
      // these cells deliberately do not activate their own track. A tonal
      // track has no kit entry, so under the old code this second press would
      // fall back to retro and the two fingerprints would diverge.
      await cdp.evaluate(`document.querySelector('.track[data-kind="pitch"] .track-header')
        .dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
      await waitFor(`document.querySelector('.track.active')?.dataset.kind === 'pitch'`);
      await cdp.evaluate(`window.__kitFreqs = []`);
      await cdp.evaluate(pressSnare);
      await new Promise((r) => setTimeout(r, 350));
      const tonalActive = await cdp.evaluate(`window.__kitFreqs.slice()`);
      if (JSON.stringify(tonalActive) !== JSON.stringify(active)) {
        throw new Error('the gutter auditioned a different kit once a tonal track was active — '
          + `it is reading the active track, not its own: ${JSON.stringify(active)} vs ${JSON.stringify(tonalActive)}`);
      }
      }
    });

    step('Drum kits: the rhythm track picks one, and it changes the sound', async () => {
      // A kit is parameters the ten schedulers read, so the check is that
      // choosing one moves numbers that actually reach the audio graph — and
      // that the song remembers it. Kits differ in their filter frequencies,
      // so recording those fingerprints which kit a hit came from.
      //
      // Installs its own recorder rather than borrowing the velocity step's
      // `__bqFreqs`, which is what it used to do. That made the step mean
      // nothing under --only (the array was never filled, so it failed against
      // perfectly good code) and left it hostage to a step three hundred lines
      // away: when a *third* recorder was added between the two, this one's
      // array went quiet and the failure read as "auditioning a hit builds no
      // filters", i.e. as a bug in the app. Same rule as fresh() — a step run
      // alone has to mean what it means in the suite.
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          window.__drumFreqs = [];
          const orig = AudioContext.prototype.createBiquadFilter;
          AudioContext.prototype.createBiquadFilter = function () {
            const f = orig.call(this);
            // Chain through what is already there — see the velocity step.
            const d = Object.getOwnPropertyDescriptor(f.frequency, 'value')
              || Object.getOwnPropertyDescriptor(AudioParam.prototype, 'value');
            try {
              Object.defineProperty(f.frequency, 'value', {
                get() { return d.get.call(this); },
                set(v) { window.__drumFreqs.push(Math.round(v)); d.set.call(this, v); },
                configurable: true,
              });
            } catch {}
            return f;
          };
        })()`,
      });
      await goto(APP_URL);
      await waitFor(`!!(${RHYTHM_LANE})`);
      // The rhythm track's trigger is the *last* .th-osc-trigger — rhythm
      // tracks always sort after every tonal one — and both pickers now share
      // that class, so scope by the header rather than by the class alone.
      const KIT_TRIGGER = `[...document.querySelectorAll('.track-header')]
        .filter(h => /^Kit$/.test(h.querySelector('.th-osc-section > .th-section-label')?.textContent.trim() || ''))[0]
        .querySelector('.th-osc-trigger')`;
      await waitFor(`!!(${KIT_TRIGGER})`);
      const openKitMenu = async () => {
        await cdp.evaluate(`(${KIT_TRIGGER}).click()`);
        await waitFor(`!!document.querySelector('#floating-layer .th-osc-menu')`);
      };
      await openKitMenu();
      const options = await cdp.evaluate(
        `[...document.querySelectorAll('#floating-layer .th-osc-menu button')].map(b => b.dataset.value)`);
      if (!(options.includes('retro') && options.includes('eighties') && options.includes('acoustic'))) {
        throw new Error(`expected retro/eighties/acoustic kits, got ${JSON.stringify(options)}`);
      }
      // Each kit draws its own glyph — the whole reason this is a listbox and
      // not a <select>. Three options must mean three *different* pictures,
      // and asserting the count first is what stops `every` passing on an
      // empty list.
      const kitGlyphs = await cdp.evaluate(`(() => {
        const gs = [...document.querySelectorAll('#floating-layer .th-osc-menu button svg')]
          .map(g => [...g.querySelectorAll('path')].map(p => p.getAttribute('d')).join('|'));
        return { count: gs.length, distinct: new Set(gs).size, empty: gs.filter(g => !g).length };
      })()`);
      if (kitGlyphs.count !== 3 || kitGlyphs.distinct !== 3 || kitGlyphs.empty) {
        throw new Error(`each kit needs its own glyph: ${JSON.stringify(kitGlyphs)}`);
      }
      // ...and every option still spells its name out beside the glyph.
      const named = await cdp.evaluate(
        `[...document.querySelectorAll('#floating-layer .th-osc-menu button span')].map(s => s.textContent.trim())`);
      if (named.length !== 3 || named.some((n) => !n)) {
        throw new Error(`a glyph is decoration, never the only name: ${JSON.stringify(named)}`);
      }
      const selectedKit = await cdp.evaluate(
        `document.querySelector('#floating-layer .th-osc-menu button.selected')?.dataset.value`);
      if (selectedKit !== 'retro') {
        throw new Error(`a fresh rhythm track should start on the default kit, got ${JSON.stringify(selectedKit)}`);
      }
      await cdp.evaluate(`(${KIT_TRIGGER}).click()`); // close again
      await new Promise((r) => setTimeout(r, 200));

      // Findability, not just presence. The first version of this shipped a
      // half-width dropdown captioned "Osc" on a track that has no
      // oscillator, and the control was reported as missing. It has to be
      // captioned Kit and sit in the same box, at the same width, as the
      // tonal track's waveform picker.
      const placed = await cdp.evaluate(`(() => {
        const cap = (h) => h.querySelector('.th-osc-section > .th-section-label')?.textContent.trim();
        const heads = [...document.querySelectorAll('.track-header')];
        const kitHead = heads.find(h => cap(h) === 'Kit');
        const tonal = heads.find(h => cap(h) === 'Osc');
        return {
          captions: heads.map(cap),
          kitW: Math.round(kitHead.querySelector('.th-osc-trigger').getBoundingClientRect().width),
          waveW: Math.round(tonal.querySelector('.th-osc-trigger').getBoundingClientRect().width),
        };
      })()`);
      if (!placed.captions.includes('Kit')) {
        throw new Error(`a rhythm track's picker should be captioned Kit: ${JSON.stringify(placed.captions)}`);
      }
      // Same control, same slot, same box — so now it is the same width to
      // the pixel, not merely close.
      if (placed.kitW !== placed.waveW) {
        throw new Error(`the kit picker should be the same box as the waveform picker: ${JSON.stringify(placed)}`);
      }

      // Pen *one* hit and then audition that same hit under each kit. The
      // first version of this penned a fresh hit per kit, which passed against
      // deliberately broken code: the second click landed on the cell the
      // first one filled and removed the hit instead of placing one, so the
      // two recordings differed because one of them was silence — nothing to
      // do with kits at all.
      await cdp.evaluate(`(() => {
        const lane = ${RHYTHM_LANE};
        const r = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 60, clientY: r.top + 26 }));
      })()`);
      await waitFor(`document.querySelectorAll('.hit').length === 1`);

      const auditionAndRecord = async () => {
        await cdp.evaluate(`window.__drumFreqs = []`);
        await cdp.evaluate(`document.querySelector('.hit').click()`);
        await new Promise((r) => setTimeout(r, 350));
        const hits = await cdp.evaluate(`document.querySelectorAll('.hit').length`);
        if (hits !== 1) throw new Error(`auditioning should leave the hit alone, saw ${hits}`);
        return cdp.evaluate(`window.__drumFreqs.slice()`);
      };
      const before = await auditionAndRecord();
      if (!before.length) throw new Error('auditioning a hit should build filters to record');
      await openKitMenu();
      await cdp.evaluate(`document.querySelector('#floating-layer .th-osc-menu button[data-value="eighties"]').click()`);
      await new Promise((r) => setTimeout(r, 300));
      // The trigger has to follow the choice, or the header is lying about
      // what the track sounds like.
      const shown = await cdp.evaluate(`(${KIT_TRIGGER}).querySelector('span').textContent.trim()`);
      if (shown !== 'Eighties') throw new Error(`the trigger should show the chosen kit, shows ${JSON.stringify(shown)}`);
      const after = await auditionAndRecord();
      // Same drum, so the same number of filters — what must move is the
      // values. Requiring equal length is what stops "one run made no sound"
      // from reading as "the kit changed".
      if (before.length !== after.length) {
        throw new Error(`the same drum should build the same filters either way: ${JSON.stringify(before)} vs ${JSON.stringify(after)}`);
      }
      if (JSON.stringify(before) === JSON.stringify(after)) {
        throw new Error(`switching kit should change the filters reaching the graph, both runs saw ${JSON.stringify(before)}`);
      }

      // ...and the choice belongs to the song, not to the browser. Waited for
      // rather than read once: autosave is debounced 400ms, so a plain read
      // after the 350ms this step already waits sees the *previous* draft and
      // fails on a kit map that is about to be written correctly.
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        try {
          const kit = JSON.parse(localStorage.getItem(k)).kit;
          return !!kit && Object.values(kit).includes('eighties');
        } catch { return false; }
      })()`, 4000);

      // ...and it survives the *file* path too, not only the autosave draft.
      // Those are the same payload today (both go through currentSongData()),
      // which is exactly why this is worth pinning: the one time they drifted,
      // a per-track setting was written to every file and silently dropped on
      // load, and nothing said so. Save through the app's own button, capture
      // what it hands to Blob, and feed that back through the real file input.
      await cdp.evaluate(`(() => {
        window.__savedSong = null;
        const OrigBlob = Blob;
        window.Blob = function (parts, opts) {
          if (opts && opts.type === 'application/json') window.__savedSong = String(parts[0]);
          return new OrigBlob(parts, opts);
        };
        URL.createObjectURL = () => 'blob:stub';
        URL.revokeObjectURL = () => {};
      })()`);
      await cdp.evaluate(`document.getElementById('save-file').click()`);
      await waitFor(`!!window.__savedSong`);
      const savedFile = await cdp.evaluate(`window.__savedSong`);
      const savedKit = JSON.parse(savedFile).kit;
      if (!savedKit || !Object.values(savedKit).includes('eighties')) {
        throw new Error(`Save file should carry the kit, wrote ${JSON.stringify(savedKit)}`);
      }
      // Back to a fresh page (default kit), then load that exact file.
      await goto(APP_URL);
      await waitFor(`!!(${KIT_TRIGGER})`);
      if (await cdp.evaluate(`(${KIT_TRIGGER}).querySelector('span').textContent.trim()`) !== 'Retro') {
        throw new Error('a fresh page should be back on the default kit before the load is meaningful');
      }
      await cdp.evaluate(`(() => {
        const input = document.getElementById('load-file-input');
        const f = new File([${JSON.stringify(savedFile)}], 'kit-roundtrip.json', { type: 'application/json' });
        const dt = new DataTransfer(); dt.items.add(f);
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitFor(`(${KIT_TRIGGER}) && (${KIT_TRIGGER}).querySelector('span').textContent.trim() === 'Eighties'`, 4000)
        .catch(() => { throw new Error('the saved kit should come back when the file is loaded'); });
    });

    // Sets the song's key/scale through the real controls and waits for the
    // lane to redraw, so every step below starts from a stated key rather than
    // from whatever the previous one left.
    async function setKey(root, scaleId) {
      await cdp.evaluate(`(() => {
        const r = document.getElementById('key-scale');
        r.value = ${JSON.stringify(scaleId)};
        r.dispatchEvent(new Event('change', { bubbles: true }));
        const k = document.getElementById('key-root');
        k.value = ${JSON.stringify(String(root))};
        k.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitFor(`document.getElementById('key-root').value === ${JSON.stringify(String(root))}`);
    }

    // Keep to scale is a per-browser preference, so it survives fresh() and a
    // step that toggles it is really asserting what the *previous* step left
    // behind. Set it, don't flip it.
    async function setKeepToScale(on) {
      await cdp.evaluate(`(() => {
        const b = document.getElementById('key-snap');
        if ((b.getAttribute('aria-pressed') === 'true') !== ${on}) b.click();
      })()`);
      await waitFor(`document.getElementById('key-snap').getAttribute('aria-pressed') === ${JSON.stringify(String(on))}`);
    }

    step('Key & scale: the lane shades what is outside it, and chromatic shades nothing', async () => {
      await fresh();
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      // Chromatic is the identity case: a song that never picked a key must
      // build exactly the class list it built before scales existed, or every
      // row would carry a marking that means nothing.
      const before = await cdp.evaluate(
        `document.querySelectorAll('.track[data-kind="pitch"] .cell.off-scale, .track[data-kind="pitch"] .cell.tonic').length`);
      if (before !== 0) throw new Error(`chromatic should mark no rows, found ${before}`);

      await setKey(0, 'major');
      // Count *rows*, not cells: seven of every twelve semitones are in a major
      // scale, so five of twelve rows shade and one of twelve is the tonic.
      // Asserting the ratio rather than a raw number keeps this independent of
      // the lane's pitch window, which changes with the notes on the track.
      const rows = await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-kind="pitch"] .lane');
        const seen = new Map();
        for (const c of lane.querySelectorAll('.cell')) {
          const r = c.style.gridRow;
          if (seen.has(r)) continue;
          seen.set(r, c.classList.contains('tonic') ? 'tonic' : c.classList.contains('off-scale') ? 'off' : 'in');
        }
        const v = [...seen.values()];
        return { total: v.length, off: v.filter(x => x === 'off').length, tonic: v.filter(x => x === 'tonic').length };
      })()`);
      if (rows.total < 12) throw new Error(`expected at least an octave of rows, got ${rows.total}`);
      // Five of every twelve are outside a major scale, one of every twelve is
      // the tonic — allow the window's partial octave at each end.
      const octaves = rows.total / 12;
      if (Math.abs(rows.off - octaves * 5) > 5) {
        throw new Error(`a major scale should leave ~5 of every 12 rows outside it: ${JSON.stringify(rows)}`);
      }
      if (Math.abs(rows.tonic - octaves) > 1) {
        throw new Error(`exactly one row per octave is the tonic: ${JSON.stringify(rows)}`);
      }
      // The keyboard says the same thing, or the gutter and the lane disagree
      // about which notes belong to the song.
      const keys = await cdp.evaluate(`(() => {
        const g = document.querySelector('.track[data-kind="pitch"] .gutter');
        return {
          total: g.querySelectorAll('.pkey').length,
          off: g.querySelectorAll('.pkey.off-scale').length,
          tonic: g.querySelectorAll('.pkey.tonic').length,
        };
      })()`);
      if (keys.total !== rows.total || keys.off !== rows.off || keys.tonic !== rows.tonic) {
        throw new Error(`the gutter must mark the same rows as the lane: ${JSON.stringify({ rows, keys })}`);
      }

      // And the tonic follows the root — in A major the marked row is an A.
      await setKey(9, 'major');
      const tonicNames = await cdp.evaluate(`(() => {
        const g = document.querySelector('.track[data-kind="pitch"] .gutter');
        return [...g.querySelectorAll('.pkey.tonic')].map(k => k.title);
      })()`);
      if (!tonicNames.length || !tonicNames.every(n => /^A\d/.test(n))) {
        throw new Error(`in A major every tonic key should be an A, got ${JSON.stringify(tonicNames)}`);
      }
    });

    step('Key & scale: it travels with the song and resets between songs', async () => {
      await fresh();
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      await setKey(2, 'minor');
      await waitFor(`(() => {
        const k = Object.keys(localStorage).find((k) => k.includes('autosave'));
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        return d.key === 2 && d.scale === 'minor';
      })()`, 4000);
      // Loading a song that predates keys must not inherit the one on screen —
      // the same "restore, don't merge" rule the per-track maps live by, and
      // the one that let song A's settings survive into song B.
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`Array.from(document.querySelectorAll('#file-menu-panel button')).find(b => b.textContent.includes('Songs')).click()`);
      await waitFor(`document.querySelectorAll('.song-item').length > 0`);
      await cdp.evaluate(`
        const row = Array.from(document.querySelectorAll('.song-item')).find(r => r.querySelector('.song-title')?.textContent === 'Froggy Hop');
        row.querySelector('button').click();
      `);
      await waitFor(`document.querySelector('#song-name-display').textContent === 'Froggy Hop'`);
      const after = await cdp.evaluate(`({
        root: document.getElementById('key-root').value,
        scale: document.getElementById('key-scale').value,
        marked: document.querySelectorAll('.cell.off-scale').length,
      })`);
      if (after.scale !== 'chromatic' || after.root !== '0' || after.marked !== 0) {
        throw new Error(`a song with no key must load as chromatic C, got ${JSON.stringify(after)}`);
      }
    });

    step('Keep to scale: a placed note moves to the nearest scale tone, and playing is left alone', async () => {
      await fresh();
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      await setKey(0, 'major');
      await setKeepToScale(false);
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      // Off: every row is placeable, so clicking each of an octave's rows
      // gives twelve distinct pitches.
      const placeOctave = () => cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-kind="pitch"] .lane');
        const r = lane.getBoundingClientRect();
        for (let i = 0; i < 12; i++) {
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true,
            clientX: r.left + 40 + i * 40, clientY: r.top + 6 + i * 11 }));
        }
      })()`);
      const pitches = () => cdp.evaluate(
        `[...document.querySelectorAll('.track.active .lane .note')].map(n => n.getAttribute('aria-label').split(',')[0])`);
      await placeOctave();
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length === 12`);
      const free = await pitches();
      if (free.some(p => p.includes('#')) === false) {
        throw new Error(`with keep-to-scale off, clicking every row should reach the black keys: ${JSON.stringify(free)}`);
      }

      await fresh();
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      await setKey(0, 'major');
      await setKeepToScale(true);
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await placeOctave();
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length > 0`);
      const snapped = await pitches();
      // Not "no sharps" — that is true of an empty lane too. Assert that notes
      // landed AND that not one of them is outside C major.
      if (snapped.length < 6) throw new Error(`expected the clicks to place notes, got ${snapped.length}`);
      const outside = snapped.filter(p => p.includes('#'));
      if (outside.length) {
        throw new Error(`keep-to-scale should leave nothing outside C major, got ${JSON.stringify(outside)}`);
      }
      // The setting is a per-browser preference, not song content — it must not
      // ride along in the file the way the key itself does.
      // autosave() is debounced, so the draft may not exist yet — wait for it
      // rather than reading a null and blaming the feature.
      await waitFor(`!!Object.keys(localStorage).find((k) => k.includes('autosave'))`, 4000);
      const inSong = await cdp.evaluate(`(() => {
        const k = Object.keys(localStorage).find((k) => k.includes('autosave'));
        return JSON.parse(localStorage.getItem(k)).keepToScale;
      })()`);
      if (inSong !== undefined) throw new Error('keep-to-scale is a working preference and must stay out of the song');
    });

    step('In-key chords: the palette offers the chord this key builds on the note', async () => {
      await fresh();
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      await setKey(0, 'major');
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      // Place a D (the second degree of C major) by clicking its own key in
      // the gutter's lane row, found by name rather than by pixel arithmetic.
      await cdp.evaluate(`(() => {
        const g = document.querySelector('.track[data-kind="pitch"] .gutter');
        const keys = [...g.querySelectorAll('.pkey')];
        const d = keys.find(k => /^D4$/.test(k.title));
        const lane = document.querySelector('.track[data-kind="pitch"] .lane');
        const r = lane.getBoundingClientRect(), kr = d.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 60, clientY: kr.top + 4 }));
      })()`);
      await waitFor(`!!document.querySelector('.track.active .lane .note')`);
      await waitFor(`!!${CHORD_TOGGLE}`);
      await openPalette('chord');
      const inKey = await cdp.evaluate(
        `[...document.querySelectorAll('.preset-grid button.in-key')].map(b => b.textContent)`);
      // The second degree of a major scale carries a minor triad, so the label
      // has to be lower-case "ii" — upper-case would mean the qualities are
      // coming from somewhere other than the scale.
      if (inKey.join(',') !== 'ii,ii7') {
        throw new Error(`on D in C major the in-key buttons should read ii and ii7, got ${JSON.stringify(inKey)}`);
      }
      await cdp.evaluate(`document.querySelector('.preset-grid button.in-key').click()`);
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length === 3`);
      const chord = await cdp.evaluate(
        `[...document.querySelectorAll('.track.active .lane .note')].map(n => n.getAttribute('aria-label').split(',')[0]).sort()`);
      if (chord.join(' ') !== 'A4 D4 F4') {
        throw new Error(`ii in C major is D-F-A, got ${JSON.stringify(chord)}`);
      }
      // Chromatic has no degrees, so the in-key buttons must be absent rather
      // than present and wrong.
      await setKey(0, 'chromatic');
      await cdp.evaluate(`document.querySelector('.track.active .lane .note').click()`);
      await waitFor(`!!${CHORD_TOGGLE}`);
      await openPalette('chord');
      const none = await cdp.evaluate(`document.querySelectorAll('.preset-grid button.in-key').length`);
      if (none !== 0) throw new Error(`chromatic has no degrees, so no in-key buttons: found ${none}`);
    });

    step('Chord progressions: written in the song key, and the same degrees follow it', async () => {
      await fresh();
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      await setKey(0, 'major');
      const openProgressions = () => cdp.evaluate(`(() => {
        const t = document.querySelector('.track[data-kind="pitch"]');
        [...t.querySelectorAll('.th-tool-btn')].find(b => /progression/i.test(b.title)).click();
      })()`);
      await openProgressions();
      await waitFor(`document.getElementById('progression-dialog').open`);
      const listed = await cdp.evaluate(
        `[...document.querySelectorAll('#progression-list .song-title')].map(t => t.textContent)`);
      if (listed.length < 5) throw new Error(`expected the built-in progressions, got ${JSON.stringify(listed)}`);
      await cdp.evaluate(`(() => {
        const row = [...document.querySelectorAll('#progression-list .song-item')]
          .find(r => r.querySelector('.song-title').textContent === 'I–V–vi–IV');
        [...row.querySelectorAll('button')].find(b => b.textContent === 'Insert').click();
      })()`);
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length > 0`);
      // The first bar of I-V-vi-IV in C major is a C triad: C-E-G, and every
      // note of every bar has to be inside the scale or the chords are not
      // coming from it.
      const notes = await cdp.evaluate(`(() => {
        return [...document.querySelectorAll('.track.active .lane .note')]
          .map(n => ({ label: n.getAttribute('aria-label').split(',')[0], left: parseFloat(n.style.left) }))
          .sort((a, b) => a.left - b.left || a.label.localeCompare(b.label));
      })()`);
      if (notes.some(n => n.label.includes('#'))) {
        throw new Error(`a progression in C major must contain no sharps: ${JSON.stringify(notes.slice(0, 12))}`);
      }
      const firstBar = notes.filter(n => n.left === notes[0].left).map(n => n.label.replace(/\d/, '')).sort();
      if (firstBar.join('') !== 'CEG') {
        throw new Error(`bar 1 of I–V–vi–IV in C major is C-E-G, got ${JSON.stringify(firstBar)}`);
      }
      // Same degrees, different key: in A minor the very same progression has
      // to come out as A-C-E, which is what proves the qualities are read from
      // the scale rather than stored in the table.
      await fresh();
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      await setKey(9, 'minor');
      await openProgressions();
      await waitFor(`document.getElementById('progression-dialog').open`);
      await cdp.evaluate(`(() => {
        const row = [...document.querySelectorAll('#progression-list .song-item')]
          .find(r => r.querySelector('.song-title').textContent === 'I–V–vi–IV');
        [...row.querySelectorAll('button')].find(b => b.textContent === 'Insert').click();
      })()`);
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length > 0`);
      const minorFirst = await cdp.evaluate(`(() => {
        const ns = [...document.querySelectorAll('.track.active .lane .note')]
          .map(n => ({ label: n.getAttribute('aria-label').split(',')[0], left: parseFloat(n.style.left) }));
        const x = Math.min(...ns.map(n => n.left));
        return ns.filter(n => n.left === x).map(n => n.label.replace(/\\d/, '')).sort();
      })()`);
      if (minorFirst.join('') !== 'ACE') {
        throw new Error(`bar 1 of the same degrees in A minor is A-C-E, got ${JSON.stringify(minorFirst)}`);
      }
    });

    // Opens the Chords dialog from a starter track addressed by name, and puts
    // a named progression into it — the precondition both steps below need.
    const pitchRowByName = (name) => `[...document.querySelectorAll('#tracks > .track[data-kind="pitch"]')]
      .find(t => t.querySelector('.th-name')?.textContent === ${JSON.stringify(name)})`;
    const openChordsOn = async (name) => {
      await cdp.evaluate(`[...${pitchRowByName(name)}.querySelectorAll('.th-tool-btn')].find(b => /progression/i.test(b.title)).click()`);
      await waitFor(`document.getElementById('progression-dialog').open`);
    };
    const activatePitch = (name) => cdp.evaluate(
      `${pitchRowByName(name)}.querySelector('.track-header').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
    const insertRow = (listId, title) => cdp.evaluate(`(() => {
      const row = [...document.querySelectorAll('#${listId} .song-item')]
        .find(r => r.querySelector('.song-title').textContent === ${JSON.stringify(title)});
      [...row.querySelectorAll('button')].find(b => b.textContent === 'Insert').click();
    })()`);
    // Pitch name + left edge of every note in a named track, in time order.
    const notesOf = (name) => cdp.evaluate(`[...${pitchRowByName(name)}.querySelectorAll('.lane .note')]
      .map(n => ({ label: n.getAttribute('aria-label').split(',')[0], left: parseFloat(n.style.left) }))
      .sort((a, b) => a.left - b.left || a.label.localeCompare(b.label))`);

    step('Follow chords: a bass and an arpeggio follow the chords another track plays', async () => {
      await fresh();
      await setKey(0, 'major');
      await openChordsOn('Harmony');
      await insertRow('progression-list', 'I–V–vi–IV');
      await waitFor(`${pitchRowByName('Harmony')}.querySelectorAll('.lane .note').length > 0`);
      await openChordsOn('Bass');
      // The empty tracks are offered too, but the one to follow by default is
      // the one that has chords in it.
      const source = await cdp.evaluate(`document.getElementById('follow-source').selectedOptions[0]?.textContent`);
      if (source !== 'Harmony') throw new Error(`the Bass track should default to following Harmony, got ${JSON.stringify(source)}`);
      const rows = await cdp.evaluate(`[...document.querySelectorAll('#follow-list .song-title')].map(t => t.textContent)`);
      if (rows.length < 8) throw new Error(`expected the built-in parts, got ${JSON.stringify(rows)}`);
      await insertRow('follow-list', 'Roots');
      await waitFor(`${pitchRowByName('Bass')}.querySelectorAll('.lane .note').length > 0`);
      // One held root per bar, and the roots of I–V–vi–IV in C are C G A F —
      // in the bass register, not wherever the chords were voiced.
      const roots = await notesOf('Bass');
      const firstFour = roots.slice(0, 4).map(n => n.label);
      if (firstFour.map(l => l.replace(/\d/, '')).join(' ') !== 'C G A F') {
        throw new Error(`the roots of I–V–vi–IV in C are C G A F, got ${JSON.stringify(firstFour)}`);
      }
      if (!firstFour.every(l => /[A-G]#?[12]$/.test(l))) {
        throw new Error(`a bass should sit in octaves 1–2, got ${JSON.stringify(firstFour)}`);
      }
      const lefts = new Set(roots.map(n => n.left));
      if (lefts.size !== roots.length) throw new Error(`Roots writes one note at a time, got stacked notes: ${JSON.stringify(roots.slice(0, 8))}`);
      // Same track again, a different part: replaces rather than stacks, and
      // alternates root and fifth — C/G under the C chord.
      await openChordsOn('Bass');
      await insertRow('follow-list', 'Root–fifth');
      await waitFor(`${pitchRowByName('Bass')}.querySelectorAll('.lane .note').length > ${roots.length}`);
      const rf = await notesOf('Bass');
      const bar1 = rf.slice(0, 4).map(n => n.label.replace(/\d/, '')).join(' ');
      if (bar1 !== 'C G C G') throw new Error(`Root–fifth under a C chord is C G C G, got ${JSON.stringify(rf.slice(0, 4))}`);
      if (new Set(rf.map(n => n.left)).size !== rf.length) throw new Error('inserting over a part must replace it, not stack under it');
      // The arpeggio reads the chord's quality: bar 3 is vi, so A-C-E-A.
      await openChordsOn('Lead');
      await insertRow('follow-list', 'Arp up');
      await waitFor(`${pitchRowByName('Lead')}.querySelectorAll('.lane .note').length > 0`);
      const arp = await notesOf('Lead');
      const bar3 = arp.slice(16, 20).map(n => n.label.replace(/\d/, '')).join(' ');
      if (bar3 !== 'A C E A') throw new Error(`Arp up over vi in C is A C E A, got ${JSON.stringify(arp.slice(16, 20))}`);
      // The figure starts over on every chord change. Up-down is six notes
      // long against eight eighths a bar, so a sequence that ran on across
      // the change would open bar 2 in the middle of its figure.
      await openChordsOn('Lead');
      await insertRow('follow-list', 'Arp up-down');
      await waitFor(`${pitchRowByName('Lead')}.querySelectorAll('.lane .note').length > 0`);
      const updn = await notesOf('Lead');
      const bar2 = updn.slice(8, 14).map(n => n.label.replace(/\d/, '')).join(' ');
      if (bar2 !== 'G B D G D B') throw new Error(`Arp up-down over V in C restarts as G B D G D B, got ${JSON.stringify(updn.slice(8, 14))}`);
    });

    step('Follow chords: the notes decide the chord — an inversion, a chord outside the key, a pentatonic key', async () => {
      // Places a note by clicking the lane where the gutter's own key for that
      // pitch sits, so the pitch is read off the keyboard rather than
      // re-derived from the window arithmetic.
      const place = (name, midi, col) => cdp.evaluate(`(() => {
        const row = ${pitchRowByName(name)};
        const key = row.querySelector('.pkey[data-midi="${midi}"]');
        const lane = row.querySelector('.lane');
        const k = key.getBoundingClientRect(), l = lane.getBoundingClientRect();
        const colPx = l.width / parseInt(lane.style.gridTemplateColumns.split('(')[1], 10);
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: l.left + colPx * ${col} + 2, clientY: k.top + k.height / 2 }));
      })()`);
      const firstRoot = async (part) => {
        await openChordsOn('Bass');
        const src = await cdp.evaluate(`document.getElementById('follow-source').selectedOptions[0]?.textContent`);
        if (src !== 'Harmony') throw new Error(`Bass should follow Harmony, got ${src}`);
        await insertRow('follow-list', part);
        await waitFor(`${pitchRowByName('Bass')}.querySelectorAll('.lane .note').length > 0`);
        return (await notesOf('Bass')).map(n => n.label.replace(/\d/, ''));
      };
      // The chord at each of `cols`, one grid step long each.
      const chord = async (midis, cols = [0]) => {
        await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
        for (const c of cols) {
          for (const m of midis) {
            const before = await cdp.evaluate(`${pitchRowByName('Harmony')}.querySelectorAll('.lane .note').length`);
            await place('Harmony', m, c);
            await waitFor(`${pitchRowByName('Harmony')}.querySelectorAll('.lane .note').length === ${before + 1}`);
          }
        }
      };
      // E-G-C with no key: C major in first inversion, so the root is C — not
      // an E chord with a sharpened fifth.
      await fresh();
      await chord([64, 67, 72]);
      const inv = await firstRoot('Roots');
      if (inv[0] !== 'C') throw new Error(`E-G-C is a C chord, the bass played ${inv[0]}`);
      // G-B-D in C minor is the major V the key does not own — the root is G,
      // and the arpeggio has to play the B natural that is sounding.
      await fresh();
      await setKey(0, 'minor');
      // Four eighths of it (two quarter-note strikes), so the arpeggio below
      // has room for its whole figure.
      await cdp.evaluate(`(() => { const g = document.getElementById('grid-select'); g.value = '1/4'; g.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await chord([67, 71, 74], [0, 2]);
      const v = await firstRoot('Roots');
      if (v[0] !== 'G') throw new Error(`G-B-D in C minor is rooted on G, the bass played ${v[0]}`);
      await openChordsOn('Lead');
      await insertRow('follow-list', 'Arp up');
      await waitFor(`${pitchRowByName('Lead')}.querySelectorAll('.lane .note').length > 0`);
      const arp = (await notesOf('Lead')).slice(0, 4).map(n => n.label.replace(/\d/, '')).join(' ');
      if (arp !== 'G B D G') throw new Error(`Arp up over G-B-D is G B D G whatever the key, got ${arp}`);
      // A plain C-E-G in C major pentatonic, where every-other-scale-tone is
      // not a triad at all: still a C chord.
      await fresh();
      await setKey(0, 'majPenta');
      await cdp.evaluate(`(() => { const g = document.getElementById('grid-select'); g.value = '1/4'; g.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await chord([60, 64, 67], [0, 2]);
      const p = await firstRoot('Root–fifth');
      if (p.slice(0, 2).join(' ') !== 'C G') throw new Error(`Root–fifth under C-E-G in C pentatonic is C G, got ${p.slice(0, 2).join(' ')}`);
    });

    step('Follow chords: with nothing to follow, the parts say so instead of writing silence', async () => {
      await fresh();
      await openChordsOn('Bass');
      const state = await cdp.evaluate(`({
        noteShown: !document.getElementById('follow-note').hidden,
        disabled: [...document.querySelectorAll('#follow-list button')].every(b => b.disabled),
        count: document.querySelectorAll('#follow-list button').length,
      })`);
      if (!state.count) throw new Error('the part list rendered no buttons at all');
      if (!state.noteShown || !state.disabled) throw new Error(`an empty source must disable the parts and say why: ${JSON.stringify(state)}`);
      // Picking an empty track on purpose keeps the pick, and says why the
      // parts are off — it used to snap straight back to the default.
      await fresh();
      await setKey(0, 'major');
      await openChordsOn('Harmony');
      await insertRow('progression-list', 'I–V–vi–IV');
      await waitFor(`${pitchRowByName('Harmony')}.querySelectorAll('.lane .note').length > 0`);
      await openChordsOn('Bass');
      const picked = await cdp.evaluate(`(() => {
        const sel = document.getElementById('follow-source');
        sel.value = 'pad';
        sel.dispatchEvent(new Event('change'));
        return { value: sel.value, note: !document.getElementById('follow-note').hidden,
                 disabled: [...document.querySelectorAll('#follow-list button')].every(b => b.disabled) };
      })()`);
      if (picked.value !== 'pad' || !picked.note || !picked.disabled) throw new Error(`choosing the empty Pad must stick and explain itself: ${JSON.stringify(picked)}`);
      await cdp.evaluate(`document.getElementById('progression-close').click()`);
      // A source whose chords all lie before the playhead: Insert says so and
      // leaves the dialog open, rather than closing on a click that did nothing.
      const bars = await cdp.evaluate(`parseInt(document.getElementById('len-bars').textContent, 10)`);
      await cdp.evaluate(`(() => {
        document.querySelector('#file-menu-toggle').click();
        document.getElementById('arrange-btn').click();
        document.getElementById('arrange-bar').value = '${bars + 1}';
        document.getElementById('arrange-count').value = '2';
        document.getElementById('arrange-insert').click(); // two empty bars after the chords
        document.getElementById('arrange-close').click();
      })()`);
      await cdp.evaluate(`(() => {
        const cell = document.querySelectorAll('.tl-ruler .ruler-cell')[${bars * 8}];
        const r = cell.getBoundingClientRect();
        const at = { bubbles: true, clientX: r.left + 1, clientY: r.top + 2, pointerId: 1, button: 0 };
        cell.dispatchEvent(new PointerEvent('pointerdown', at)); window.dispatchEvent(new PointerEvent('pointerup', at));
      })()`); // the first of the empty bars
      await openChordsOn('Bass');
      await cdp.evaluate(`(() => { const sel = document.getElementById('follow-source'); sel.value = 'harmony'; sel.dispatchEvent(new Event('change')); })()`);
      await insertRow('follow-list', 'Roots');
      const after = await cdp.evaluate(`({ open: document.getElementById('progression-dialog').open, note: document.getElementById('follow-note').textContent,
        notes: ${pitchRowByName('Bass')}.querySelectorAll('.lane .note').length })`);
      if (!after.open || !/no chords from bar/.test(after.note) || after.notes) throw new Error(`Insert with nothing to follow must say so and stay open: ${JSON.stringify(after)}`);
    });

    step('Ghost notes: other tracks show in the active roll, clicks go through, and the toggle hides them', async () => {
      await fresh();
      await setKey(0, 'major');
      await openChordsOn('Harmony');
      await insertRow('progression-list', 'I–V–vi–IV');
      await waitFor(`${pitchRowByName('Harmony')}.querySelectorAll('.lane .note').length > 0`);
      await activatePitch('Lead');
      await waitFor(`${pitchRowByName('Lead')}.classList.contains('active')`);
      const ghosts = await cdp.evaluate(`(() => {
        const g = [...${pitchRowByName('Lead')}.querySelectorAll('.ghost-note')];
        return { n: g.length, pe: g.map(x => getComputedStyle(x).pointerEvents), hidden: g.every(x => x.getAttribute('aria-hidden') === 'true'),
          elsewhere: document.querySelectorAll('.track:not(.active) .ghost-note').length };
      })()`);
      if (!ghosts.n) throw new Error('the active track shows none of the Harmony track\'s notes');
      if (ghosts.pe.some(p => p !== 'none') || !ghosts.hidden) throw new Error(`ghosts must be inert and hidden from AT: ${JSON.stringify(ghosts)}`);
      if (ghosts.elsewhere) throw new Error(`only the active track draws ghosts, found ${ghosts.elsewhere} elsewhere`);
      // A click on top of a ghost places a note on the active track.
      const before = await cdp.evaluate(`${pitchRowByName('Lead')}.querySelectorAll('.lane .note').length`);
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`(() => {
        const g = ${pitchRowByName('Lead')}.querySelector('.ghost-note').getBoundingClientRect();
        const target = document.elementFromPoint(g.left + 2, g.top + g.height / 2);
        target.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: g.left + 2, clientY: g.top + g.height / 2 }));
      })()`);
      await waitFor(`${pitchRowByName('Lead')}.querySelectorAll('.lane .note').length === ${before + 1}`);
      // An undo on the other track has to reach the ghosts even though nothing
      // about the Lead track itself changed — the row-reuse cache must see it.
      // The note commits to history on a debounce, and a disabled button
      // swallows the click, so wait for it rather than clicking into nothing.
      await waitFor(`!document.getElementById('undo-btn').disabled`);
      for (let i = 0; i < 3 && await cdp.evaluate(`${pitchRowByName('Harmony')}.querySelectorAll('.lane .note').length > 0`); i++) {
        await cdp.evaluate(`document.getElementById('undo-btn').click()`);
      }
      await waitFor(`${pitchRowByName('Harmony')}.querySelectorAll('.lane .note').length === 0`);
      await activatePitch('Lead');
      const after = await cdp.evaluate(`${pitchRowByName('Lead')}.querySelectorAll('.ghost-note').length`);
      if (after) throw new Error(`undoing the progression left ${after} ghosts behind`);
      await cdp.evaluate(`document.getElementById('redo-btn').click()`);
      await waitFor(`${pitchRowByName('Lead')}.querySelectorAll('.ghost-note').length > 0`);
      // The toggle: off hides them, and it is remembered per browser.
      await cdp.evaluate(`document.getElementById('ghost-notes').click()`);
      await waitFor(`${pitchRowByName('Lead')}.querySelectorAll('.ghost-note').length === 0`);
      const pressed = await cdp.evaluate(`document.getElementById('ghost-notes').getAttribute('aria-pressed')`);
      if (pressed !== 'false') throw new Error(`the toggle should report aria-pressed=false when off, got ${pressed}`);
      const stored = await cdp.evaluate(`localStorage.getItem('music-studio-ghost-notes')`);
      if (stored !== 'off') throw new Error(`the ghost-notes preference was not remembered: ${stored}`);
    });

    step('Tap tempo: the tempo follows the taps, a pause starts a new count, and a click is not a second tap', async () => {
      await fresh();
      // Taps are timed inside the page, so the spacing is the page's clock
      // and not a round trip over the protocol each time.
      const tap = (gapMs, count, how) => cdp.evaluate(`(async () => {
        const b = document.getElementById('tap-tempo');
        for (let i = 0; i < ${count}; i++) {
          if (i) await new Promise(r => setTimeout(r, ${gapMs}));
          if (${JSON.stringify(how)} === 'pointer') {
            b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
            // What a real press sends next: a click with detail 1. It must not
            // count again, or every interval after the first is ~0ms.
            b.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
          } else {
            b.click(); // detail 0 — the keyboard's Enter/Space
          }
        }
        return Number(document.getElementById('tempo').value);
      })()`);
      const near = (got, want, tol, what) => {
        if (Math.abs(got - want) > tol) throw new Error(`${what}: expected about ${want} BPM, got ${got}`);
      };
      near(await tap(400, 5, 'pointer'), 150, 8, 'five taps 400ms apart');
      // A pause past the reset: one tap alone must leave the tempo where it is.
      await new Promise(r => setTimeout(r, 2300));
      const afterOne = await tap(0, 1, 'pointer');
      if (afterOne !== await cdp.evaluate(`Number(document.getElementById('tempo').value)`) || Math.abs(afterOne - 150) > 8) {
        throw new Error(`a single tap after a pause must not change the tempo, got ${afterOne}`);
      }
      await new Promise(r => setTimeout(r, 2300));
      near(await tap(600, 4, 'keyboard'), 100, 6, 'four keyboard taps 600ms apart');
      // Mid-playback the transport re-anchors: halving the tempo 1.5 s into a
      // song used to jump the playhead back by half of everything played since
      // the chunk began, and put recorded notes in the wrong columns with it.
      await cdp.evaluate(`(() => { const t = document.getElementById('tempo'); t.value = '120'; t.dispatchEvent(new Event('change')); })()`);
      await cdp.evaluate(`document.getElementById('play').click()`);
      await new Promise(r => setTimeout(r, 1500));
      const jump = await cdp.evaluate(`(async () => {
        const ph = () => parseFloat(document.querySelector('.playhead').style.left);
        const lane = document.querySelector('.lane');
        const colPx = lane.getBoundingClientRect().width / parseInt(lane.style.gridTemplateColumns.split('(')[1], 10);
        const before = ph();
        const t = document.getElementById('tempo'); t.value = '60'; t.dispatchEvent(new Event('change'));
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        return (ph() - before) / colPx;
      })()`);
      await cdp.evaluate(`document.getElementById('stop').click()`);
      if (jump < -0.5 || jump > 1) throw new Error(`changing the tempo mid-playback moved the playhead by ${jump.toFixed(2)} columns`);
      // It is a song value like any other: it reaches the autosaved song.
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        return k && JSON.parse(localStorage.getItem(k)).tempo === 60;
      })()`);
    });

    step('Euclidean layer: hits spread evenly, only its own piece is replaced, and the cycle runs across bars', async () => {
      await fresh();
      const openPatterns = () => cdp.evaluate(`document.querySelector('.track[data-kind="rhythm"] .track-header')
        && [...document.querySelector('.track[data-kind="rhythm"]').querySelectorAll('.th-tool-btn')].find(b => (b.title || '').startsWith('Rhythm patterns')).click()`);
      await openPatterns();
      await waitFor(`document.getElementById('pattern-dialog').open`);
      // A groove underneath, so there is something the layer must leave alone.
      await cdp.evaluate(`(() => {
        const row = [...document.querySelectorAll('#pattern-list .song-item')].find(r => r.querySelector('.song-title').textContent === 'Rock');
        [...row.querySelectorAll('button')].find(b => b.textContent === 'Insert').click();
      })()`);
      const saved = () => cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return null;
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find(t => t.kind === 'rhythm').id;
        return window.__savedNotes(d, id);
      })()`);
      await waitFor(`(() => { const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined); return !!k; })()`);
      await new Promise(r => setTimeout(r, 600));
      const rock = await saved();
      const rockKicks = rock.filter(h => h.type === 'kick').map(h => h.start);
      if (!rockKicks.length) throw new Error('the Rock pattern put no kicks down to test against');
      // The tresillo on the tom: E(3,8) on eighths is x..x..x., bar after bar.
      const setLayer = (piece, k, n, rot, stepId) => cdp.evaluate(`(() => {
        const set = (id, v) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); };
        set('euclid-piece', ${JSON.stringify(piece)}); set('euclid-hits', ${k}); set('euclid-steps', ${n});
        set('euclid-rotate', ${rot}); set('euclid-step', ${JSON.stringify(stepId)});
        return { on: [...document.querySelectorAll('#euclid-view span')].map(s => s.classList.contains('on') ? 'x' : '.').join(''),
                 text: document.getElementById('euclid-text').textContent };
      })()`);
      await openPatterns();
      await waitFor(`document.getElementById('pattern-dialog').open`);
      const view = await setLayer('tom', 3, 8, 0, '1/8');
      if (view.on !== 'x..x..x.') throw new Error(`E(3,8) is the tresillo x..x..x., the view drew ${view.on}`);
      // The textbook rotation, not merely an even spread: Bresenham's one-liner
      // gives x.x.xx.x for E(5,8), the cinquillo is x.xx.xx.
      const cinq = await setLayer('tom', 5, 8, 0, '1/8');
      if (cinq.on !== 'x.xx.xx.') throw new Error(`E(5,8) is the cinquillo x.xx.xx., the view drew ${cinq.on}`);
      await setLayer('tom', 3, 8, 0, '1/8');
      await cdp.evaluate(`document.getElementById('euclid-insert').click()`);
      await new Promise(r => setTimeout(r, 700));
      const after = await saved();
      const toms = after.filter(h => h.type === 'tom').map(h => h.start).sort((a, b) => a - b);
      if (toms.slice(0, 6).join(',') !== '0,3,6,8,11,14') throw new Error(`the tresillo on eighths lands on 0,3,6 of every bar, got ${toms.slice(0, 6)}`);
      const kicksAfter = after.filter(h => h.type === 'kick').map(h => h.start);
      if (kicksAfter.join(',') !== rockKicks.join(',')) throw new Error('a layer on the tom must leave the kicks exactly where they were');
      // Five steps against a bar of eight: E(2,5) is x.x.., and the second
      // cycle starts at column 5, not back at the bar line.
      await openPatterns();
      await waitFor(`document.getElementById('pattern-dialog').open`);
      const two = await setLayer('rim', 3, 16, 0, '1/8');
      if (!/spans 2 bars/.test(two.text)) throw new Error(`16 eighths is exactly two bars of 4/4, not a drift: ${two.text}`);
      const drift = await setLayer('rim', 2, 5, 0, '1/8');
      if (!/drifts/.test(drift.text)) throw new Error(`a 5-step cycle on a bar of 8 should say it drifts: ${drift.text}`);
      await cdp.evaluate(`document.getElementById('euclid-insert').click()`);
      await new Promise(r => setTimeout(r, 700));
      const rims = (await saved()).filter(h => h.type === 'rim').map(h => h.start).sort((a, b) => a - b);
      if (rims.slice(0, 6).join(',') !== '0,2,5,7,10,12') throw new Error(`E(2,5) runs on across the bar as 0,2,5,7,10,12, got ${rims.slice(0, 6)}`);
      // A selected hit that a layer replaces lets go of the selection, rather
      // than leaving the inspector editing a hit that is no longer in the song.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-kind="rhythm"] .lane');
        const r = lane.getBoundingClientRect();
        const colPx = r.width / parseInt(lane.style.gridTemplateColumns.split('(')[1], 10);
        // The rim row's own place in the gutter, not a tenth of the lane —
        // the lane is taller than its ten rows.
        const rim = document.querySelector('.track[data-kind="rhythm"] .gutter').children[2].getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + colPx * 1 + 2, clientY: rim.top + rim.height / 2 }));
      })()`); // the rim row, column 1 — a column E(2,5) leaves empty
      await waitFor(`[...document.querySelectorAll('.insp-cap')].some(c => c.textContent === 'Selected hit')`);
      const picked = await cdp.evaluate(`document.querySelector('.hit.selected')?.getAttribute('aria-label') || ''`);
      if (!/^Rim/.test(picked)) throw new Error(`the click should have selected a rim hit, got ${JSON.stringify(picked)}`);
      await openPatterns();
      await waitFor(`document.getElementById('pattern-dialog').open`);
      await setLayer('rim', 2, 5, 0, '1/8');
      await cdp.evaluate(`document.getElementById('euclid-insert').click()`);
      await new Promise(r => setTimeout(r, 300));
      const stillSelected = await cdp.evaluate(`[...document.querySelectorAll('.insp-cap')].some(c => c.textContent === 'Selected hit')`);
      if (stillSelected) throw new Error('the replaced hit is still selected in the inspector');
      // The inspector already hid a stale selection; the nudge did not. → on
      // a hit that is no longer in the song moved it onto the layer's rim at
      // column 2, and hitsConflict() then deleted the *real* one.
      const rimsBefore = (await saved()).filter(h => h.type === 'rim').length;
      await cdp.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true }))`);
      await new Promise(r => setTimeout(r, 600));
      const rimsAfter = (await saved()).filter(h => h.type === 'rim').length;
      if (rimsAfter !== rimsBefore) throw new Error(`a nudge after the layer changed the rim count ${rimsBefore} -> ${rimsAfter}: it moved a hit that was no longer in the song`);
    });

    // The song as the page saved it: every item as {s, e, v} per track (a hit
    // has no end), the markers, and every automation curve's points.
    const SONG_RAW = `(d) => {
      const tracks = {};
      for (const t of d.trackList) {
        tracks[t.id] = window.__savedNotes(d, t.id).map(n => ({ s: n.start, e: typeof n.len === 'number' ? n.start + n.len : null, v: String(n.type || n.freq) }));
      }
      const curves = {};
      for (const [t, byParam] of Object.entries(d.automation || {})) {
        for (const [p, pts] of Object.entries(byParam)) curves[t + '|' + p] = pts.map(q => [q.col, q.value]);
      }
      return { cols: d.cols, tracks, markers: (d.markers || []).map(m => m.col + '|' + m.name).sort(), curves };
    }`;
    const savedRaw = () => cdp.evaluate(`(() => {
      const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
      return k ? (${SONG_RAW})(JSON.parse(localStorage.getItem(k))) : null;
    })()`);
    const fileRaw = (file) => cdp.evaluate(`fetch('songs/${file}').then(r => r.json()).then(d => (${SONG_RAW})(d))`);
    // automationValueAt(), restated: flat before the first point and after the
    // last, linear between, and a step where two points share a column.
    const curveAt = (pts, c) => {
      if (c <= pts[0][0]) return pts[0][1];
      const last = pts[pts.length - 1];
      if (c >= last[0]) return last[1];
      for (let i = 0; i < pts.length - 1; i++) {
        const [ac, av] = pts[i], [bc, bv] = pts[i + 1];
        if (c >= ac && c <= bc) return av + (bv - av) * (c - ac) / ((bc - ac) || 1);
      }
      return null;
    };
    const r6 = (x) => Math.round(x * 6) / 6;
    const itemKey = (it, withEnd) => r6(it.s) + '|' + (withEnd && it.e != null ? r6(it.e) : '') + '|' + it.v;
    // Compares what the page saved against the file after an edit, described
    // by two maps: `item(s, e)` says where an item of the file must now be (or
    // null if it must be gone), and `source(c)` says which column of the file
    // a column of the edited song must sound like — the automation is checked
    // by *value*, sampled at every half column, because an edit adds anchor
    // points and what matters is that the curve still plays the same.
    const sameAsFile = (got, file, { cols, item, source, markers, withEnd = true, extra = {} }, what) => {
      if (got.cols !== cols) throw new Error(`${what}: length ${got.cols}, expected ${cols}`);
      const wantMarkers = [...file.markers.map(k => { const [c, ...n] = k.split('|'); const m = source.marker(Number(c)); return m == null ? null : m + '|' + n.join('|'); }).filter(Boolean), ...(markers || [])].sort();
      if (JSON.stringify(got.markers) !== JSON.stringify(wantMarkers)) throw new Error(`${what}: markers ${JSON.stringify(got.markers)}, expected ${JSON.stringify(wantMarkers)}`);
      const ids = Object.keys(file.tracks);
      if (!ids.length) throw new Error(`${what}: the reference has no tracks`);
      for (const t of ids) {
        const want = [...file.tracks[t].map(it => item(it)).filter(Boolean), ...(extra[t] || [])].map(it => itemKey(it, withEnd)).sort();
        const have = (got.tracks[t] || []).map(it => itemKey(it, withEnd)).sort();
        if (JSON.stringify(have) !== JSON.stringify(want)) {
          const missing = want.filter(k => !have.includes(k)).slice(0, 4), extraGot = have.filter(k => !want.includes(k)).slice(0, 4);
          throw new Error(`${what}: track ${t} (${have.length} vs ${want.length}) — missing ${JSON.stringify(missing)}, unexpected ${JSON.stringify(extraGot)}`);
        }
      }
      const keys = Object.keys(file.curves);
      if (Object.keys(got.curves).sort().join() !== keys.sort().join()) throw new Error(`${what}: curves ${Object.keys(got.curves)} vs ${keys}`);
      for (const k of keys) {
        for (let c = 0; c < cols; c++) {
          const want = curveAt(file.curves[k], source.col(c + 0.5)), have = curveAt(got.curves[k], c + 0.5);
          if (Math.abs(want - have) > 1e-3) throw new Error(`${what}: curve ${k} at column ${c + 0.5} plays ${have}, should play ${want}`);
        }
      }
    };
    // The maps for the three edits. An insert at `a` of `d` columns: starts
    // from `a` on move, an end past `a` moves (a note ringing across the point
    // sustains through the new bars), and the new bars sound like column `a`.
    const insertMap = (a, d, cols) => ({
      cols,
      item: (it) => ({ ...it, s: it.s < a ? it.s : it.s + d, e: it.e == null ? null : it.e <= a ? it.e : it.e + d }),
      source: { col: (c) => (c < a ? c : c < a + d ? a : c - d), marker: (c) => (c < a ? c : c + d) },
    });
    const deleteMap = (a, cut, cols) => ({
      cols,
      item: (it) => (it.s >= a && it.s < a + cut ? null
        : { ...it, s: it.s < a ? it.s : it.s - cut, e: it.e == null ? null : it.e <= a ? it.e : it.e <= a + cut ? a : it.e - cut }),
      source: { col: (c) => (c < a ? c : c + cut), marker: (c) => (c >= a && c < a + cut ? null : c < a ? c : c - cut) },
    });
    const openArrange = async () => {
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`document.getElementById('arrange-btn').click()`);
      await waitFor(`document.getElementById('arrange-dialog').open`);
    };
    const waitSavedCols = (cols) => waitFor(`(() => {
      const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
      return k && JSON.parse(localStorage.getItem(k)).cols === ${cols};
    })()`);
    const arrangeBars = (bar, count, which) => cdp.evaluate(`(() => {
      document.getElementById('arrange-bar').value = '${bar}';
      document.getElementById('arrange-count').value = '${count}';
      document.getElementById('arrange-${which}').click();
    })()`);

    step('Arrange: inserting and deleting bars moves every track, its clips, the automation and the markers together', async () => {
      await fresh();
      await loadExample('Cinematic');
      const file = await fileRaw('cinematic.json');
      if (Object.keys(file.curves).length < 2 || file.markers.length < 4) throw new Error('Cinematic no longer has the automation and markers this step needs');
      // Two bars at bar 3: everything from column 16 on moves 16 later, a note
      // ringing across 16 sustains through them, and every curve holds its
      // value there.
      await openArrange();
      await arrangeBars(3, 2, 'insert');
      await waitSavedCols(file.cols + 16);
      sameAsFile(await savedRaw(), file, insertMap(16, 16, file.cols + 16), 'after inserting 2 bars at bar 3');
      const lenText = await cdp.evaluate(`document.getElementById('len-bars').textContent`);
      if (lenText !== `${(file.cols + 16) / 8} bars`) throw new Error(`the Length display did not follow: ${lenText}`);
      // Deleting the same two bars gives the file back — lengths included,
      // which is what an insert that left crossing notes alone could not do.
      await arrangeBars(3, 2, 'delete');
      await waitSavedCols(file.cols);
      sameAsFile(await savedRaw(), file, insertMap(0, 0, file.cols), 'after deleting them again');
      // With a clip boundary in the way. The delete left the playhead at
      // column 16; split the active track's clip there, then open a bar at
      // bar 2.
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`document.getElementById('split-clip-btn').click()`);
      await openArrange();
      await arrangeBars(2, 1, 'insert');
      await waitSavedCols(file.cols + 8);
      sameAsFile(await savedRaw(), file, insertMap(8, 8, file.cols + 8), 'after a split and an insert at bar 2');
      // The notes alone cannot show where the windows went: a split hands
      // *both* halves a copy of all the material, so a second window left
      // behind at 16 shows the very notes the first one should have. The
      // windows themselves have to be where the bar moved them.
      const windows = await cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        const d = JSON.parse(localStorage.getItem(k));
        const split = Object.values(d.tracks).find(p => p.length > 1);
        return split ? split.map(c => [c.start, c.len]) : null;
      })()`);
      if (!windows) throw new Error('the split did not leave a track with two clips, so this proved nothing about windows');
      if (JSON.stringify(windows) !== JSON.stringify([[0, 24], [24, null]])) {
        throw new Error(`a split at 16 and a bar inserted at 8 leave windows [0,24) and [24,…), got ${JSON.stringify(windows)}`);
      }
      await arrangeBars(2, 1, 'delete');
      await waitSavedCols(file.cols);
      sameAsFile(await savedRaw(), file, insertMap(0, 0, file.cols), 'after deleting bar 2 again');
      // Deleting bars that hold music takes that music with it, and nothing else.
      await arrangeBars(9, 1, 'delete');
      await waitSavedCols(file.cols - 8);
      sameAsFile(await savedRaw(), file, deleteMap(64, 8, file.cols - 8), 'after deleting bar 9');
      // Undo puts all of it back — the markers too, which the undo snapshot
      // did not carry until Arrange started moving them.
      await cdp.evaluate(`document.getElementById('arrange-close').click()`);
      await cdp.evaluate(`document.getElementById('undo-btn').click()`);
      await waitSavedCols(file.cols);
      sameAsFile(await savedRaw(), file, insertMap(0, 0, file.cols), 'after undoing the delete');
      // No room: 72 bars is the ceiling, and a refused insert changes nothing.
      // A bar past the end is not one Delete can take, and says so.
      await openArrange();
      await arrangeBars(1, 40, 'insert');
      const status = await cdp.evaluate(`document.getElementById('arrange-status').textContent`);
      if (!/No room/.test(status)) throw new Error(`an insert past the maximum length should say so, got ${JSON.stringify(status)}`);
      await arrangeBars(file.cols / 8 + 1, 1, 'delete');
      const past = await cdp.evaluate(`document.getElementById('arrange-status').textContent`);
      if (!/no bar/.test(past)) throw new Error(`deleting the bar after the end should say there is no such bar, got ${JSON.stringify(past)}`);
      if ((await savedRaw()).cols !== file.cols) throw new Error('a refused edit still changed the length');
    });

    step('Arrange: sections come from the markers, and Duplicate/Copy to end/Delete move the whole song', async () => {
      await fresh();
      await loadExample('Cinematic');
      const file = await fileRaw('cinematic.json');
      await openArrange();
      const names = await cdp.evaluate(`[...document.querySelectorAll('#arrange-sections .song-title')].map(t => t.textContent)`);
      if (names.join(',') !== 'Intro,Theme,Bridge,Theme II,Climax,Outro') throw new Error(`the sections should be the song's markers in order, got ${JSON.stringify(names)}`);
      const press = (section, label, nth = 0) => cdp.evaluate(`(() => {
        const row = [...document.querySelectorAll('#arrange-sections .song-item')].filter(r => r.querySelector('.song-title').textContent === ${JSON.stringify(section)})[${nth}];
        [...row.querySelectorAll('button')].find(b => b.textContent === ${JSON.stringify(label)}).click();
      })()`);
      // Theme is columns 64-128. Duplicated, a second Theme occupies 128-192,
      // everything from the Bridge on moves 64 later, and the copy *sounds*
      // like the Theme: its automation plays the Theme's values, including
      // where the Theme starts mid-ramp.
      await press('Theme', 'Duplicate');
      await waitSavedCols(file.cols + 64);
      const inTheme = (it) => it.s >= 64 && it.s < 128;
      const extra = Object.fromEntries(Object.entries(file.tracks).map(([t, list]) => [t, list.filter(inTheme).map(it => ({ ...it, s: it.s + 64, e: null }))]));
      const dupMap = {
        cols: file.cols + 64, withEnd: false, extra, markers: ['128|Theme'],
        item: (it) => ({ ...it, s: it.s < 128 ? it.s : it.s + 64 }),
        source: { col: (c) => (c < 128 ? c : c < 192 ? c - 64 : c - 64), marker: (c) => (c < 128 ? c : c + 64) },
      };
      sameAsFile(await savedRaw(), file, dupMap, 'after duplicating Theme');
      const names2 = await cdp.evaluate(`[...document.querySelectorAll('#arrange-sections .song-title')].map(t => t.textContent)`);
      if (names2.join(',') !== 'Intro,Theme,Theme,Bridge,Theme II,Climax,Outro') throw new Error(`the duplicate should list as its own section: ${JSON.stringify(names2)}`);
      // Delete the copy: the file comes back (by start — a copy's notes were
      // trimmed where they met the original's).
      await press('Theme', 'Delete', 1);
      await waitSavedCols(file.cols);
      sameAsFile(await savedRaw(), file, { ...insertMap(0, 0, file.cols), withEnd: false }, 'after deleting the copy again');
      // Copy to end appends after the last bar, whatever came before.
      await press('Intro', 'Copy to end');
      await waitSavedCols(file.cols + 64);
      const end = await savedRaw();
      if (!end.markers.includes(`${file.cols}|Intro`)) throw new Error(`Copy to end should put an Intro marker at column ${file.cols}: ${JSON.stringify(end.markers)}`);
      for (const [t, list] of Object.entries(file.tracks)) {
        const intro = list.filter(it => it.s < 64).length;
        const tail = (end.tracks[t] || []).filter(it => it.s >= file.cols).length;
        if (intro !== tail) throw new Error(`track ${t}: the Intro has ${intro} items but the copy at the end has ${tail}`);
      }
      // One undo takes the copy back off, markers included.
      await cdp.evaluate(`document.getElementById('arrange-close').click()`);
      await cdp.evaluate(`document.getElementById('undo-btn').click()`);
      await waitSavedCols(file.cols);
      sameAsFile(await savedRaw(), file, { ...insertMap(0, 0, file.cols), withEnd: false }, 'after undoing Copy to end');
    });

    const sectionTitles = () => cdp.evaluate(`[...document.querySelectorAll('#arrange-sections .song-title')].map(t => t.textContent).join(',')`);
    const selectOptions = (id) => cdp.evaluate(`[...document.getElementById('${id}').options].map(o => o.textContent)`);
    const choose = async (id, text) => {
      const miss = await cdp.evaluate(`(() => {
        const sel = document.getElementById('${id}');
        const o = [...sel.options].find(o => o.textContent === ${JSON.stringify(text)});
        if (!o) return [...sel.options].map(o => o.textContent).join(' / ');
        sel.value = o.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        return null;
      })()`);
      if (miss) throw new Error(`#${id} has no ${JSON.stringify(text)}, only: ${miss}`);
    };
    const moveSection = async (what, to) => {
      await choose('arrange-move-what', what);
      await choose('arrange-move-to', to);
      await cdp.evaluate(`document.getElementById('arrange-move').click()`);
    };
    const waitSavedMarker = (m) => waitFor(`(() => {
      const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
      return k && JSON.parse(localStorage.getItem(k)).markers.some(x => x.col + '|' + x.name === ${JSON.stringify(m)});
    })()`);
    // Section [a, b) moved to start at `to`: the map for where the file's
    // columns went, and its inverse for which column each one now sounds like.
    const moveMap = (a, b, to, cols) => {
      const len = b - a, lo = Math.min(a, to), hi = Math.max(b, to + len);
      const fwd = (x) => (x < lo || x >= hi ? x : x >= a && x < b ? x - a + to : to < a ? x + len : x - len);
      const back = (c) => (c < lo || c >= hi ? c : c >= to && c < to + len ? c - to + a : to < a ? c - len : c + len);
      return { cols, withEnd: false, item: (it) => ({ ...it, s: fwd(it.s) }), source: { col: back, marker: fwd } };
    };

    step('Arrange: Move puts a section after another in one go, and the song keeps its length', async () => {
      await fresh();
      await loadExample('Cinematic');
      const file = await fileRaw('cinematic.json');
      await openArrange();
      const titles = sectionTitles, options = selectOptions, move = moveSection;
      // Only the places the Bridge is not already in.
      await choose('arrange-move-what', 'Bridge');
      const targets = (await options('arrange-move-to')).join(' / ');
      if (targets !== 'to the start / after Intro / after Theme II / after Climax / after Outro') {
        throw new Error(`the Bridge can go anywhere but where it is (after Theme, after itself): ${targets}`);
      }
      // Later, past one section: the Bridge and Theme II trade places.
      await move('Bridge', 'after Theme II');
      await waitSavedMarker('192|Bridge');
      sameAsFile(await savedRaw(), file, moveMap(128, 192, 192, file.cols), 'after moving the Bridge after Theme II');
      if ((await titles()) !== 'Intro,Theme,Theme II,Bridge,Climax,Outro') throw new Error(`the section list should follow the move: ${await titles()}`);
      const still = await cdp.evaluate(`document.getElementById('arrange-move-what').selectedOptions[0].textContent`);
      if (still !== 'Bridge') throw new Error(`the moved section should stay chosen, so it can be moved on: ${still}`);
      // One undo is one move.
      await cdp.evaluate(`document.getElementById('arrange-close').click()`);
      await cdp.evaluate(`document.getElementById('undo-btn').click()`);
      await waitSavedMarker('128|Bridge');
      sameAsFile(await savedRaw(), file, moveMap(0, 0, 0, file.cols), 'after undoing the move');
      // Earlier, past two sections — where the two maps stop being each other's
      // inverse, so a source/destination mix-up cannot pass.
      await openArrange();
      await move('Climax', 'after Intro');
      await waitSavedMarker('64|Climax');
      sameAsFile(await savedRaw(), file, moveMap(256, 320, 64, file.cols), 'after moving the Climax after the Intro');
      // At the 72-bar ceiling: the copy is briefly in the song beside its
      // original, and that must not read as "no room" for a move.
      await arrangeBars(49, 24, 'insert');
      await waitSavedCols(576);
      await move('Intro', 'after Climax');
      await waitSavedMarker('64|Intro');
      if ((await savedRaw()).cols !== 576) throw new Error('a move at the length ceiling changed the length');
      if ((await titles()) !== 'Climax,Intro,Theme,Bridge,Theme II,Outro') throw new Error(`a move at the length ceiling did not happen: ${await titles()}`);
      // Two sections with one name say which bar each starts on. Back under
      // the ceiling first, so the duplicate has room.
      await arrangeBars(65, 8, 'delete');
      await waitSavedCols(512);
      await cdp.evaluate(`[...document.querySelectorAll('#arrange-sections .song-item')].find(r => r.querySelector('.song-title').textContent === 'Theme').querySelector('button').click()`);
      await waitSavedCols(576);
      const named = (await options('arrange-move-what')).join(' / ');
      if (!named.includes('Theme (bar 17)') || !named.includes('Theme (bar 25)')) throw new Error(`two sections called Theme should be told apart by bar: ${named}`);
    });

    step('Arrange: Move keeps its edges — a curve end it carries, a chord ringing into the gap, music before the first marker', async () => {
      await fresh();
      // Cinematic has a curve point on every section boundary and no note
      // crossing one, which is exactly where a move's edges go wrong unseen.
      // This copy has a Horn curve starting inside the Intro, a Strings curve
      // ending inside the Climax, and the Strings' last Intro chord ringing a
      // bar into the Theme — in pitches the Climax does not open with, so a
      // same-pitch trim cannot hide a drone.
      const data = await cdp.evaluate(`fetch('songs/cinematic.json').then(r => r.json())`);
      data.songName = 'Cinematic edges';
      data.automation.horn.gain = [{ col: 32, value: 0 }, { col: 160, value: 1 }];
      data.automation.strings.gain = [{ col: 0, value: 0 }, { col: 288, value: 1 }];
      const chord = data.tracks.strings.filter(n => n.start === 48);
      if (chord.length !== 3 || chord.some(n => n.len !== 16)) throw new Error('Cinematic no longer has the three-note, two-bar Strings chord at column 48 this step rings across the Theme');
      for (const n of chord) n.len = 24;
      const loadData = async (d) => {
        await cdp.evaluate(`(() => {
          const input = document.getElementById('load-file-input');
          const f = new File([${JSON.stringify(JSON.stringify(d))}], 'edges.json', { type: 'application/json' });
          const dt = new DataTransfer(); dt.items.add(f);
          input.files = dt.files;
          input.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await waitFor(`(() => {
          const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
          return k && JSON.parse(localStorage.getItem(k)).songName === ${JSON.stringify(d.songName)};
        })()`);
        return cdp.evaluate(`(${SONG_RAW})(${JSON.stringify(d)})`);
      };
      const file = await loadData(data);
      const status = () => cdp.evaluate(`document.getElementById('arrange-status').textContent`);
      // The Intro holds the Horn curve's first point: the Theme closing up
      // behind it has to keep its ramp, not run flat from the moved point.
      await openArrange();
      await moveSection('Intro', 'after Theme');
      await waitSavedMarker('64|Intro');
      sameAsFile(await savedRaw(), file, moveMap(0, 64, 64, file.cols), 'after moving the Intro, which holds the Horn curve\'s first point');
      if ((await status()) !== 'Moved Intro after Theme') throw new Error(`the status line should say what the move did: ${JSON.stringify(await status())}`);
      await cdp.evaluate(`document.getElementById('arrange-close').click()`);
      await cdp.evaluate(`document.getElementById('undo-btn').click()`);
      await waitSavedMarker('0|Intro');
      // The Climax holds the Strings curve's last point, and goes in where the
      // chord at 48 rings across: the chord rings on a bar into it, as it did
      // into the Theme, and not under all eight.
      await openArrange();
      await moveSection('Climax', 'after Intro');
      await waitSavedMarker('64|Climax');
      sameAsFile(await savedRaw(), file, moveMap(256, 320, 64, file.cols), 'after moving the Climax, which holds the Strings curve\'s last point');
      const ends = (await savedRaw()).tracks.strings.filter(it => it.s === 48).map(it => it.e);
      if (ends.length !== 3 || ends.some(e => e !== 72)) throw new Error(`the chord ringing into the gap should keep its end at 72, got ${JSON.stringify(ends)}`);
      // Music before the first marker is no section: the front is after it,
      // and nothing goes to column 0 to take it in.
      const pickup = { ...data, songName: 'Cinematic pickup', markers: data.markers.filter(m => m.name !== 'Intro') };
      await cdp.evaluate(`document.getElementById('arrange-close').click()`);
      const file2 = await loadData(pickup);
      await openArrange();
      await choose('arrange-move-what', 'Bridge');
      const targets = (await selectOptions('arrange-move-to')).join(' / ');
      if (targets !== 'before Theme / after Theme II / after Climax / after Outro') throw new Error(`with unmarked music first, the front is "before Theme": ${targets}`);
      await moveSection('Climax', 'before Theme');
      await waitSavedMarker('64|Climax');
      sameAsFile(await savedRaw(), file2, moveMap(256, 320, 64, file2.cols), 'after moving the Climax before the Theme');
      if ((await sectionTitles()) !== 'Climax,Theme,Bridge,Theme II,Outro') throw new Error(`sections after the move: ${await sectionTitles()}`);
      // A choice survives another edit made with the panel open: Duplicate
      // the Theme and the Bridge moves on to bar 33, and is still the one chosen.
      await choose('arrange-move-what', 'Bridge');
      await choose('arrange-move-to', 'after Outro');
      await cdp.evaluate(`[...document.querySelectorAll('#arrange-sections .song-item')].find(r => r.querySelector('.song-title').textContent === 'Theme').querySelector('button').click()`);
      await waitSavedCols(file2.cols + 64);
      const chosen = await cdp.evaluate(`['arrange-move-what', 'arrange-move-to'].map(id => document.getElementById(id).selectedOptions[0].textContent).join(' ')`);
      if (chosen !== 'Bridge after Outro') throw new Error(`the chosen section and place should follow the Duplicate, got ${JSON.stringify(chosen)}`);
    });

    step('Arrange: Move carries clip structure and what a window hides, and cuts nothing hidden', async () => {
      // Move and Duplicate used to copy what trackNotes() showed: the section's
      // clip boundaries were lost in the copy, what a trimmed window hid in it
      // was not copied, and the cut then took the originals — so hidden
      // material in a moved section was gone for good, with nothing on screen
      // to say so. And material hidden by a window *outside* the section went
      // with the cut too.
      await fresh();
      const R = `document.querySelector('.track[data-kind="rhythm"]')`;
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      // A kick on each of the first sixteen columns (bars 1 and 2).
      await cdp.evaluate(`(() => {
        for (let i = 0; i < 16; i++) {
          const lane = ${R}.querySelector('.lane');
          const r = lane.getBoundingClientRect();
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 4 + i * 16, clientY: r.top + 8 }));
        }
      })()`);
      await waitFor(`${R}.querySelectorAll('.lane .hit').length === 16`);
      await cdp.evaluate(`document.querySelector('.track[data-kind="rhythm"] .track-header').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
      const seek = (col) => cdp.evaluate(`(() => {
        const cell = document.querySelectorAll('.ruler-cell')[${col}];
        const r = cell.getBoundingClientRect();
        const at = { bubbles: true, pointerId: 3, clientX: r.left + 1, clientY: r.top + 6 };
        cell.dispatchEvent(new PointerEvent('pointerdown', at));
        window.dispatchEvent(new PointerEvent('pointerup', at));
      })()`);
      // Sections: bar 1, and bars 2 to the end.
      await seek(0); await cdp.evaluate(`document.getElementById('add-marker').click()`);
      await seek(8); await cdp.evaluate(`document.getElementById('add-marker').click()`);
      // Split at column 4 and pull the left clip's end in to column 2: it now
      // hides kicks 2 and 3 inside bar 1, and — like every split half — holds
      // bar 2's kicks hidden past its end.
      await seek(4);
      await cdp.evaluate(`document.getElementById('file-menu-toggle').click(); document.getElementById('split-clip-btn').click()`);
      await waitFor(`${R}.querySelectorAll('.lane .clip').length === 2`);
      await cdp.evaluate(`document.querySelector('[data-tool="grab"]').click()`);
      await waitFor(`!!${R}.querySelector('.lane .clip .clip-edge.end')`);
      await cdp.evaluate(`(() => {
        const edge = ${R}.querySelectorAll('.lane .clip')[0].querySelector('.clip-edge.end');
        const r = edge.getBoundingClientRect();
        const x = r.left + 3, y = r.top + 10;
        edge.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 41, clientX: x, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 41, clientX: x - 32, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 41, clientX: x - 32, clientY: y }));
      })()`);
      await waitFor(`${R}.querySelectorAll('.lane .hit').length === 14`);
      const rhythm = () => cdp.evaluate(`(() => {
        const d = JSON.parse(localStorage.getItem('music-studio-autosave'));
        return JSON.stringify(d.tracks.rhythm.map(c => [c.start, c.len, c.notes.map(n => n.start)]));
      })()`);
      await new Promise((r) => setTimeout(r, 600));
      const before = JSON.parse(await rhythm());
      if (JSON.stringify(before.map(c => [c[0], c[1]])) !== '[[0,2],[4,null]]') throw new Error(`setup: expected windows [0,2) and [4,end): ${JSON.stringify(before)}`);

      const moveFirstTo = (last) => cdp.evaluate(`(() => {
        const w = document.getElementById('arrange-move-what'); w.selectedIndex = ${last ? 0 : 1}; w.dispatchEvent(new Event('change', { bubbles: true }));
        const t = document.getElementById('arrange-move-to'); t.selectedIndex = ${last ? 't.options.length - 1' : 0}; t.dispatchEvent(new Event('change', { bubbles: true }));
        document.getElementById('arrange-move').click();
      })()`);
      const savedMarkers = (cols) => waitFor(`JSON.stringify(JSON.parse(localStorage.getItem('music-studio-autosave')).markers.map(m => m.col).sort((a, b) => a - b)) === ${JSON.stringify(JSON.stringify(cols))}`);

      // 1. Bar 1 to the end of the song (8 bars, so it lands at 56).
      await openArrange();
      await moveFirstTo(true);
      await savedMarkers([0, 56]);
      await new Promise((r) => setTimeout(r, 600));
      const after = JSON.parse(await rhythm());
      // Bar 2 closed up to the start; bar 1's two windows arrived at 56 with
      // the hole between them.
      const windows = after.map(c => [c[0], c[1]]);
      if (JSON.stringify(windows.filter(w => w[0] >= 56)) !== '[[56,2],[60,4]]') {
        throw new Error(`the moved section should keep its own two windows and the hole between them: ${JSON.stringify(after)}`);
      }
      // The window at 56 still holds the kicks it hid inside the section, so
      // pulling its edge back out gives them back — and, lying wholly inside
      // the section, it brought its hidden tail (bar 2's kicks) along too.
      const w56 = after.find(c => c[0] === 56);
      if (!w56[2].includes(58) || !w56[2].includes(59)) throw new Error(`what the trimmed window hid must travel with it: ${JSON.stringify(w56)}`);
      if (w56[2].filter(s => s >= 64).length !== 8) throw new Error(`a clip wholly inside the section travels whole, hidden tail included: ${JSON.stringify(w56)}`);

      // 2. Undo, then the other way round: bars 2 on to the start. The
      // window [0,2) is outside that section, but hides bar 2's kicks inside
      // it — nothing of the section shows them, and the cut used to take them.
      await cdp.evaluate(`document.getElementById('undo-btn').click()`);
      await savedMarkers([0, 8]);
      await moveFirstTo(false);
      await savedMarkers([0, 56]);
      await new Promise((r) => setTimeout(r, 600));
      const back = JSON.parse(await rhythm());
      const trimmed = back.find(c => c[1] === 2);
      if (!trimmed || trimmed[0] !== 56) throw new Error(`bar 1's trimmed window should now sit at 56: ${JSON.stringify(back)}`);
      // All sixteen: bar 1's (a split half holds the whole material) and bar
      // 2's hidden tail, eight columns past the window's edge as before.
      if (JSON.stringify(trimmed[2]) !== JSON.stringify(Array.from({ length: 16 }, (_, i) => 56 + i))) {
        throw new Error(`the window's hidden material must survive a move of the section it lies under, at the same distance from its edge: ${JSON.stringify(trimmed)}`);
      }
    });

    step('Arrange: a moved section leaves no stacked hidden hits, heals as it did, and copies a hole as a hole', async () => {
      // Three findings from reviewing the clip-structure change, each walked
      // through by hand before it was fixed.
      const R = `document.querySelector('.track[data-kind="rhythm"]')`;
      const KEY = 'music-studio-autosave';
      const setup = async (kicks, markers) => {
        await fresh();
        await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
        await cdp.evaluate(`(() => {
          for (let i = 0; i < ${kicks}; i++) {
            const lane = ${R}.querySelector('.lane');
            const r = lane.getBoundingClientRect();
            lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 4 + i * 16, clientY: r.top + 8 }));
          }
        })()`);
        await waitFor(`${R}.querySelectorAll('.lane .hit').length === ${kicks}`);
        for (const col of markers) {
          await seekCol(col);
          await cdp.evaluate(`document.getElementById('add-marker').click()`);
        }
        await seekCol(4);
        await cdp.evaluate(`document.getElementById('file-menu-toggle').click(); document.getElementById('split-clip-btn').click()`);
        await waitFor(`${R}.querySelectorAll('.lane .clip').length === 2`);
        await cdp.evaluate(`document.querySelector('[data-tool="grab"]').click()`);
        await waitFor(`!!${R}.querySelector('.lane .clip .clip-edge.end')`);
      };
      const seekCol = (col) => cdp.evaluate(`(() => {
        const cell = document.querySelectorAll('.ruler-cell')[${col}];
        const r = cell.getBoundingClientRect();
        const at = { bubbles: true, pointerId: 3, clientX: r.left + 1, clientY: r.top + 6 };
        cell.dispatchEvent(new PointerEvent('pointerdown', at));
        window.dispatchEvent(new PointerEvent('pointerup', at));
      })()`);
      const dragEdge = (clipIndex, which, cols) => cdp.evaluate(`(() => {
        const edge = ${R}.querySelectorAll('.lane .clip')[${clipIndex}].querySelector('.clip-edge.${which}');
        const r = edge.getBoundingClientRect();
        const x = r.left + 3, y = r.top + 10;
        edge.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 51, clientX: x, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 51, clientX: x + ${cols} * 16, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 51, clientX: x + ${cols} * 16, clientY: y }));
      })()`);
      // Picks the section by its marker's number and the destination by its option's text.
      const move = async (bar, to) => {
        const miss = await cdp.evaluate(`(() => {
          const w = document.getElementById('arrange-move-what');
          const o = [...w.options].find(o => o.textContent === 'Marker ${bar}');
          if (!o) return 'what: ' + [...w.options].map(o => o.textContent).join(' / ');
          w.value = o.value; w.dispatchEvent(new Event('change', { bubbles: true }));
          const t = document.getElementById('arrange-move-to');
          const d = [...t.options].find(o => o.textContent.includes(${JSON.stringify(to)}));
          if (!d) return 'to: ' + [...t.options].map(o => o.textContent).join(' / ');
          t.value = d.value; t.dispatchEvent(new Event('change', { bubbles: true }));
          document.getElementById('arrange-move').click();
          return null;
        })()`);
        if (miss) throw new Error(`no such option — ${miss}`);
      };
      const rhythm = async () => {
        await new Promise((r) => setTimeout(r, 600));
        return cdp.evaluate(`JSON.parse(localStorage.getItem('${KEY}')).tracks.rhythm.map(c => ({ s: c.start, l: c.len, src: c.source, n: c.notes.map(n => n.start) }))`);
      };

      // 1. Kicks on bars 1–3, the left half trimmed to two columns: it hides
      // everything from column 2 on. Moving bar 2 away closes bar 3 up behind
      // it, and putting the lifted bar-2 kicks back beside that stacked two on
      // every column of bar 2.
      await setup(24, [0, 8, 16]);
      await dragEdge(0, 'end', -2);
      await waitFor(`${R}.querySelectorAll('.lane .hit').length === 22`);
      await openArrange();
      await move(2, 'after Marker 3');
      await waitFor(`(JSON.parse(localStorage.getItem('${KEY}')) || { markers: [] }).markers.some(m => m.col === 56)`);
      const one = await rhythm();
      const trimmed = one.find(c => c.l === 2);
      if (!trimmed) throw new Error(`the trimmed window should still be there: ${JSON.stringify(one)}`);
      const dup = trimmed.n.filter((c, i) => trimmed.n.indexOf(c) !== i);
      if (dup.length) throw new Error(`a clip must not hold two kicks on one column after a move — stacked on ${JSON.stringify(dup)}`);
      if (trimmed.n.length !== 24) throw new Error(`the trimmed clip should still hold all 24 kicks: ${JSON.stringify(trimmed)}`);

      // 2. Undo, and move bar 1 — both halves of the split are in it — to the
      // end. The two copies came from one clip, so heal has to still see that.
      await cdp.evaluate(`document.getElementById('undo-btn').click()`);
      await waitFor(`(JSON.parse(localStorage.getItem('${KEY}')) || { markers: [] }).markers.some(m => m.col === 8)`);
      await move(1, 'after Marker 3');
      await waitFor(`(JSON.parse(localStorage.getItem('${KEY}')) || { markers: [] }).markers.some(m => m.col === 56)`);
      const two = (await rhythm()).filter(c => c.s >= 56);
      if (two.length !== 2 || two[0].src !== two[1].src) throw new Error(`the two halves of a split should still share a source after a move: ${JSON.stringify(two)}`);

      // 3. A section this track has no clip in, moved to a boundary that falls
      // inside one of its clips: the copy is a hole, not a stretch of that clip.
      await setup(8, [0, 8, 16, 24]);
      await dragEdge(1, 'start', 16);           // the right half now starts at 20
      await openArrange();
      await move(2, 'after Marker 3');          // bar 2 to column 24, inside [20, end)
      await waitFor(`(JSON.parse(localStorage.getItem('${KEY}')) || { markers: [] }).markers.filter(m => m.col === 16).length === 1
        && (JSON.parse(localStorage.getItem('${KEY}')) || { markers: [] }).markers.some(m => m.col === 8)`);
      const three = await rhythm();
      const covering = three.filter(c => c.s < 24 && (c.l == null || c.s + c.l > 16));
      if (covering.length) throw new Error(`bar 3 now holds the moved empty section, so no window should cover it: ${JSON.stringify(three.map(c => [c.s, c.l]))}`);
    });

    step('Arrange: a section is whole bars, and a copy on a split track lands in one window', async () => {
      await fresh();
      // The playhead onto column `col` through the ruler, the way a click does.
      const seekRuler = (col) => cdp.evaluate(`(() => {
        const cell = document.querySelectorAll('.tl-ruler .ruler-cell')[${col}];
        const r = cell.getBoundingClientRect();
        // Just inside the cell's left edge: seekTo() rounds to the nearest
        // column, so the middle of cell 8 is column 9.
        const at = { bubbles: true, clientX: r.left + 1, clientY: r.top + r.height / 2, pointerId: 1, button: 0 };
        cell.dispatchEvent(new PointerEvent('pointerdown', at));
        window.dispatchEvent(new PointerEvent('pointerup', at));
      })()`);
      // A part on the Lead, cut into two clips at bar 2 below — so the gap a
      // duplicate opens at bar 2 has no window in it.
      await setKey(0, 'major');
      await openChordsOn('Harmony');
      await insertRow('progression-list', 'I–V–vi–IV');
      await waitFor(`${pitchRowByName('Harmony')}.querySelectorAll('.lane .note').length > 0`);
      await openChordsOn('Lead');
      await insertRow('follow-list', 'Arp up');
      await waitFor(`${pitchRowByName('Lead')}.querySelectorAll('.lane .note').length > 0`);
      // A marker on bar 1 and one three eighths into bar 2: the second section
      // still starts on its bar, so duplicating the first adds exactly a bar.
      await cdp.evaluate(`document.getElementById('add-marker').click()`);
      await seekRuler(11);
      await cdp.evaluate(`document.getElementById('add-marker').click()`);
      await seekRuler(8);
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`document.getElementById('split-clip-btn').click()`);
      await openArrange();
      const secs = await cdp.evaluate(`[...document.querySelectorAll('#arrange-sections .song-desc')].map(d => d.textContent)`);
      if (secs.length !== 2 || !/^Bars 1–1 /.test(secs[0]) || !/^Bars 2–/.test(secs[1])) {
        throw new Error(`a marker three eighths into bar 2 starts its section at bar 2: ${JSON.stringify(secs)}`);
      }
      const before = await cdp.evaluate(`document.getElementById('len-bars').textContent`);
      await cdp.evaluate(`[...document.querySelectorAll('#arrange-sections .song-item')][0].querySelector('button').click()`);
      const after = await cdp.evaluate(`document.getElementById('len-bars').textContent`);
      if (!/^\d+ bars$/.test(after) || parseInt(after, 10) !== parseInt(before, 10) + 1) {
        throw new Error(`duplicating a one-bar section adds exactly one bar: ${before} -> ${after}`);
      }
      // The Lead's copy of bar 1 went into the gap at bar 2 as one window, not
      // a window per note.
      await new Promise(r => setTimeout(r, 600));
      const lead = await cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        return JSON.parse(localStorage.getItem(k)).tracks.lead.map(c => [c.start, c.len]);
      })()`);
      if (lead.length !== 3) throw new Error(`the Lead should have its two clips plus one for the copy, got ${JSON.stringify(lead)}`);
    });

    step('Variation: neighbour tones stay in the key, octave jumps are octaves, and thinning keeps the downbeats', async () => {
      await fresh();
      await setKey(0, 'major');
      await openChordsOn('Harmony');
      await insertRow('progression-list', 'I–V–vi–IV');
      await waitFor(`${pitchRowByName('Harmony')}.querySelectorAll('.lane .note').length > 0`);
      // A one-note-at-a-time line to vary, so no two notes can collide and
      // every note's fate is readable by its start column alone.
      await openChordsOn('Lead');
      await insertRow('follow-list', 'Arp up');
      await waitFor(`${pitchRowByName('Lead')}.querySelectorAll('.lane .note').length > 0`);
      const leadByStart = () => cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return null;
        const d = JSON.parse(localStorage.getItem(k));
        const out = {};
        for (const n of window.__savedNotes(d, 'lead')) out[n.start] = Math.round(12 * Math.log2(n.freq / 440) + 69);
        return out;
      })()`);
      await new Promise(r => setTimeout(r, 600));
      const before = await leadByStart();
      const starts = Object.keys(before);
      if (starts.length < 16) throw new Error(`expected an arpeggio to vary, got ${starts.length} notes`);
      const vary = async (id, amount) => {
        await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
        await cdp.evaluate(`document.getElementById('vary-btn').click()`);
        await waitFor(`document.getElementById('vary-dialog').open`);
        await cdp.evaluate(`(() => {
          const a = document.getElementById('vary-amount'); a.value = '${amount}'; a.dispatchEvent(new Event('input'));
          document.getElementById('${id}').click();
          document.getElementById('vary-close').click();
        })()`);
        await new Promise(r => setTimeout(r, 600));
      };
      const inC = (m) => [0, 2, 4, 5, 7, 9, 11].includes(((m % 12) + 12) % 12);
      // 0% is a no-op, whichever button.
      await vary('vary-neighbour', 0);
      if (JSON.stringify(await leadByStart()) !== JSON.stringify(before)) throw new Error('Neighbour tones at 0% changed the part');
      // 100%: every note one scale step from where it was, up or down, and
      // still in C major. Both directions have to turn up, or it is a
      // transpose with extra steps.
      await vary('vary-neighbour', 1);
      const nb = await leadByStart();
      if (Object.keys(nb).length !== starts.length) throw new Error('Neighbour tones must not add or drop notes');
      let ups = 0, downs = 0;
      for (const st of starts) {
        const d = nb[st] - before[st];
        if (!inC(nb[st])) throw new Error(`note at ${st} left the key: ${before[st]} -> ${nb[st]}`);
        if (d < -2 || d > 2 || d === 0) throw new Error(`note at ${st} should move one scale step, moved ${d} semitones`);
        if (d > 0) ups++; else downs++;
      }
      if (!ups || !downs) throw new Error(`neighbour tones should go both ways, got ${ups} up and ${downs} down`);
      await vary('vary-octave', 1);
      const oc = await leadByStart();
      for (const st of starts) {
        if (Math.abs(oc[st] - nb[st]) !== 12) throw new Error(`note at ${st} should jump an octave, ${nb[st]} -> ${oc[st]}`);
      }
      // Thinning the kit: everything off the downbeat goes at 100%, and every
      // downbeat hit stays.
      const openPatterns = () => cdp.evaluate(`[...document.querySelector('.track[data-kind="rhythm"]').querySelectorAll('.th-tool-btn')].find(b => (b.title || '').startsWith('Rhythm patterns')).click()`);
      await openPatterns();
      await waitFor(`document.getElementById('pattern-dialog').open`);
      await cdp.evaluate(`(() => {
        const row = [...document.querySelectorAll('#pattern-list .song-item')].find(r => r.querySelector('.song-title').textContent === 'Rock');
        [...row.querySelectorAll('button')].find(b => b.textContent === 'Insert').click();
      })()`);
      await new Promise(r => setTimeout(r, 600));
      const hits = () => cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find(t => t.kind === 'rhythm').id;
        return window.__savedNotes(d, id).map(h => h.start + '|' + h.type).sort();
      })()`);
      const kit = await hits();
      // Pitch variations have nothing to act on here, and say so.
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`document.getElementById('vary-btn').click()`);
      await waitFor(`document.getElementById('vary-dialog').open`);
      const disabled = await cdp.evaluate(`document.getElementById('vary-neighbour').disabled && document.getElementById('vary-octave').disabled && !document.getElementById('vary-thin').disabled`);
      await cdp.evaluate(`document.getElementById('vary-close').click()`);
      if (!disabled) throw new Error('on a rhythm track only Thin out should be offered');
      await vary('vary-thin', 1);
      const thinned = await hits();
      const downbeats = kit.filter(k => Number(k.split('|')[0]) % 8 === 0);
      if (!downbeats.length) throw new Error('Rock has no downbeat hits to keep');
      if (JSON.stringify(thinned) !== JSON.stringify(downbeats)) {
        throw new Error(`thinning at 100% keeps exactly the downbeats: kept ${thinned.length}, expected ${downbeats.length}`);
      }
    });

    step('Duplicate track: the copy carries the part and the whole voice, independently', async () => {
      await fresh();
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-kind="pitch"] .lane');
        const r = lane.getBoundingClientRect();
        for (const [dx, dy] of [[30, 30], [130, 50]]) {
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + dx, clientY: r.top + dy }));
        }
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="pitch"] .lane .note').length >= 2`);
      // Give the track a non-default voice, so "carries the whole voice" has
      // something to carry beyond the notes.
      await addFxEffect('Delay');
      await stepKnob('sendDelay', 'Delay', 'ArrowUp', 25);
      const before = await cdp.evaluate(`document.querySelectorAll('.track').length`);
      // addFxEffect() left the strip pointed at this same track, so its Track
      // section is the one on screen.
      await clickTrackAction('Duplicate track');
      await waitFor(`document.querySelectorAll('.track').length === ${before} + 1`);
      // Directly below the original, not appended at the end.
      const names = await cdp.evaluate(`[...document.querySelectorAll('.track .th-name')].map(n => n.textContent)`);
      if (names[1] !== names[0] + ' copy') {
        throw new Error(`the copy belongs directly below its original: ${JSON.stringify(names)}`);
      }
      // Wait for the draft to *contain the copy*, not merely to exist:
      // autosave() is debounced, and an earlier step's song is still sitting
      // in that key until it fires. Waiting on the key alone read Froggy Hop's
      // 355 notes and blamed the duplication for them.
      const savedTracks = `(() => {
        const k = Object.keys(localStorage).find((k) => k.includes('autosave'));
        if (!k) return null;
        const d = JSON.parse(localStorage.getItem(k));
        const ids = d.trackList.filter(t => t.kind !== 'rhythm');
        return { d, ids: ids.map(t => t.id), names: ids.map(t => t.name) };
      })()`;
      await waitFor(`(() => { const s = ${savedTracks}; return !!s && s.names.some(n => n.endsWith(' copy')); })()`, 6000);
      const copied = await cdp.evaluate(`(() => {
        const k = Object.keys(localStorage).find((k) => k.includes('autosave'));
        const d = JSON.parse(localStorage.getItem(k));
        const ids = d.trackList.filter(t => t.kind !== 'rhythm').map(t => t.id);
        return {
          notes: window.__savedNotes(d, ids[0]).length,
          copyNotes: window.__savedNotes(d, ids[1]).length,
          send: (d.fxSend || {})[ids[1]],
        };
      })()`);
      if (copied.notes < 2 || copied.copyNotes !== copied.notes) {
        throw new Error(`the copy should hold the same part: ${JSON.stringify(copied)}`);
      }
      if (!copied.send || Math.abs(copied.send.delay - 0.5) > 1e-6) {
        throw new Error(`the copy should carry the track's inserts, got ${JSON.stringify(copied.send)}`);
      }
      // The two parts must be separate objects, or editing one edits both —
      // the failure that makes a "copy" worse than useless.
      await cdp.evaluate(`(() => {
        const n = document.querySelectorAll('.track[data-kind="pitch"]')[1].querySelector('.lane .note');
        n.click();
      })()`);
      await waitFor(`!!document.querySelector('.lane .note.selected')`);
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))`);
      // Same debounce again: poll for the two parts to differ rather than
      // sleeping a guessed interval and reading once. Never diverging within
      // the timeout IS the failure this step is here to catch.
      const diverged = `(() => {
        const s = ${savedTracks};
        if (!s) return false;
        const a = window.__savedNotes(s.d, s.ids[0]).map(n => n.freq).sort().join(',');
        const b = window.__savedNotes(s.d, s.ids[1]).map(n => n.freq).sort().join(',');
        return a !== b;
      })()`;
      await waitFor(diverged, 6000).catch(() => {
        throw new Error('nudging a note in the copy also moved the original — the parts are shared, not copied');
      });
    });

    step('Track actions: Duplicate/Remove sit in the inspector, and a declined confirm changes nothing', async () => {
      await fresh();
      // Gone from the track header. They used to be two 22px squares one along
      // from Mute/Solo/Arm, which is what made them so easy to hit by mistake;
      // that row is the three toggles and nothing else now.
      const headerBtns = await cdp.evaluate(
        `[...document.querySelectorAll('.track')[1].querySelectorAll('.th-btns button')].map(b => b.textContent)`);
      if (headerBtns.join('') !== 'MSR') {
        throw new Error(`the track header's button row should be Mute/Solo/Arm only, got ${JSON.stringify(headerBtns)}`);
      }
      // This browser's window is 750px, where .inspector is a bottom sheet that
      // stays shut until a chip is tapped. The strip is what this step is
      // about, so widen past the 760px breakpoint — and click a track
      // afterwards, since nothing re-renders the inspector on a resize alone.
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1200, height: 900, deviceScaleFactor: 1, mobile: false,
      });
      try {
        // mousedown, not click: the header activates its track on mousedown
        // (buildHeader), so element.click() alone never reaches it.
        await cdp.evaluate(`document.querySelectorAll('.track')[1].querySelector('.th-top')`
          + `.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
        await waitFor(`!!document.querySelector('.inspector .th-strip-actions')`);
        // Both in the strip, named rather than left as a bare mark.
        const labels = await cdp.evaluate(
          `[...document.querySelectorAll('.inspector .th-strip-actions button')].map(b => b.textContent.replace(/^[^A-Za-z]+/, ''))`);
        if (labels.join('|') !== 'Duplicate track|Remove track') {
          throw new Error(`unexpected Track section in the inspector: ${JSON.stringify(labels)}`);
        }
        // Saying no leaves the song alone — the whole point of asking. Both
        // buttons, since removeTrack() used to skip the question entirely for a
        // track with no notes in it, which is what a fresh page is made of.
        const before = await cdp.evaluate(`document.querySelectorAll('.track').length`);
        const name = await cdp.evaluate(`document.querySelectorAll('.track')[1].querySelector('.th-name').textContent`);
        await clickTrackAction('Duplicate track', false);
        await clickTrackAction('Remove track', false);
        const after = await cdp.evaluate(`document.querySelectorAll('.track').length`);
        if (after !== before) throw new Error(`a declined confirm still changed the track list: ${before} -> ${after}`);
        // And saying yes still does the thing. Duplicate first, then Remove the
        // copy: duplicateTrack() activates it, so the strip is already the
        // copy's — which both covers the accepted path on each button and
        // leaves the song the way this step found it.
        await clickTrackAction('Duplicate track');
        await waitFor(`document.querySelectorAll('.track').length === ${before} + 1`);
        const trackNames = `[...document.querySelectorAll('.track .th-name')].map(n => n.textContent)`;
        if (!await cdp.evaluate(`${trackNames}.includes(${JSON.stringify(name + ' copy')})`)) {
          throw new Error(`an accepted Duplicate added no copy of "${name}": ${JSON.stringify(await cdp.evaluate(trackNames))}`);
        }
        await clickTrackAction('Remove track');
        await waitFor(`document.querySelectorAll('.track').length === ${before}`);
        if (await cdp.evaluate(`${trackNames}.includes(${JSON.stringify(name + ' copy')})`)) {
          throw new Error(`"${name} copy" is still in the track list after an accepted Remove`);
        }
      } finally {
        await cdp.send('Emulation.clearDeviceMetricsOverride', {});
      }
    });

    step('Tracks: the last rhythm track can be removed, the last track cannot, and a song may have no drums', async () => {
      await fresh();
      const activate = (sel) => cdp.evaluate(`document.querySelector(${JSON.stringify(sel)}).querySelector('.th-top')`
        + `.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
      const actions = `[...document.querySelectorAll('.inspector .th-strip-actions button')].map(b => b.textContent.replace(/^[^A-Za-z]+/, ''))`;
      const rhythmCount = `document.querySelectorAll('.track[data-kind="rhythm"]').length`;
      if (await cdp.evaluate(rhythmCount) !== 1) throw new Error('the starter layout should have exactly one rhythm track');
      // It used to be the one track with no Remove at all.
      await activate('.track[data-kind="rhythm"]');
      await waitFor(`${actions}.includes('Remove track')`);
      await clickTrackAction('Remove track');
      await waitFor(`${rhythmCount} === 0`);
      await new Promise((r) => setTimeout(r, 700)); // autosave is debounced
      const saved = await draft();
      if (saved.trackList.some((t) => t.kind === 'rhythm')) throw new Error('the saved song still lists a rhythm track');
      // Still one track left over, though: remove down to it and the button goes.
      while (await cdp.evaluate(`document.querySelectorAll('.track').length`) > 1) {
        const n = await cdp.evaluate(`document.querySelectorAll('.track').length`);
        await activate('.track');
        await waitFor(`${actions}.includes('Remove track')`);
        await clickTrackAction('Remove track');
        await waitFor(`document.querySelectorAll('.track').length === ${n - 1}`);
      }
      await activate('.track');
      await waitFor(`${actions}.length > 0`);
      if ((await cdp.evaluate(actions)).includes('Remove track')) throw new Error('the only track left still offers Remove');
      // A song saved without drums loads without drums — the loader used to add
      // an empty rhythm track to any song that lacked one.
      await loadExample('Cedar Nocturne');
      await waitFor(`document.querySelectorAll('.track').length === 3`);
      if (await cdp.evaluate(rhythmCount) !== 0) throw new Error('Cedar Nocturne loaded with a rhythm track');
    });

    step('Transpose: scale steps move inside the key, semitones do not, and Fit repairs a take', async () => {
      await fresh();
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      await setKey(0, 'major');
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      // A C major triad, placed by finding each pitch's own key in the gutter
      // rather than by pixel arithmetic.
      const placeAt = (name, x) => cdp.evaluate(`(() => {
        const g = document.querySelector('.track[data-kind="pitch"] .gutter');
        const k = [...g.querySelectorAll('.pkey')].find(k => k.title === ${JSON.stringify(name)});
        const lane = document.querySelector('.track[data-kind="pitch"] .lane');
        const r = lane.getBoundingClientRect(), kr = k.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + ${x}, clientY: kr.top + 4 }));
      })()`);
      const pitches = () => cdp.evaluate(
        `[...document.querySelectorAll('.track.active .lane .note')].map(n => n.getAttribute('aria-label').split(',')[0]).sort()`);
      for (const [name, x] of [['C4', 30], ['E4', 30], ['G4', 30]]) await placeAt(name, x);
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length === 3`);
      if ((await pitches()).join(' ') !== 'C4 E4 G4') {
        throw new Error(`expected a C major triad to start from, got ${JSON.stringify(await pitches())}`);
      }

      // Deselect first, or the dialog acts on the one note the pen left
      // selected — which is correct behaviour and the wrong thing to measure
      // here. With nothing selected the scope widens to the whole track.
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitFor(`!document.querySelector('.lane .note.selected')`);

      const openTranspose = async () => {
        await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
        await cdp.evaluate(`document.getElementById('transpose-btn').click()`);
        await waitFor(`document.getElementById('transpose-dialog').open`);
      };
      const press = (id) => cdp.evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
      const close = () => cdp.evaluate(`document.getElementById('transpose-close').click()`);

      // One scale step up: C-E-G becomes D-F-A. Not C#-F-G# — that is the
      // whole difference between moving inside a key and moving off it, and
      // the intervals change (2, 1, 2 semitones) because the scale says so.
      await openTranspose();
      await press('transpose-step-up');
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length === 3`);
      const stepped = await pitches();
      if (stepped.join(' ') !== 'A4 D4 F4') {
        throw new Error(`one scale step up from C-E-G in C major is D-F-A, got ${JSON.stringify(stepped)}`);
      }
      // A semitone is still a semitone — the two operations must not have
      // collapsed into one.
      await press('transpose-semi-up');
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length === 3`);
      const semi = await pitches();
      if (semi.join(' ') !== 'A#4 D#4 F#4') {
        throw new Error(`a semitone up from D-F-A is D#-F#-A#, got ${JSON.stringify(semi)}`);
      }
      // ...and Fit puts that back inside the key, which is the repair a take
      // needs now that recording never corrects pitch on the way in.
      await press('transpose-fit');
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length === 3`);
      const fitted = await pitches();
      if (fitted.some(p => p.includes('#'))) {
        throw new Error(`Fit to the scale should leave nothing outside C major, got ${JSON.stringify(fitted)}`);
      }
      if (fitted.length !== 3) throw new Error(`Fit must not lose a voice: ${JSON.stringify(fitted)}`);
      await close();

      // The arrow keys use the same walk. With Keep to scale on, up is a scale
      // step; Alt is the chromatic escape hatch.
      await setKeepToScale(true);
      await cdp.evaluate(`(() => {
        const ns = [...document.querySelectorAll('.track.active .lane .note')];
        ns.sort((a, b) => parseFloat(b.style.top) - parseFloat(a.style.top));
        ns[0].click();
      })()`);
      await waitFor(`!!document.querySelector('.lane .note.selected')`);
      const selected = () => cdp.evaluate(
        `document.querySelector('.track.active .lane .note.selected').getAttribute('aria-label').split(',')[0]`);
      const midi = (n) => {
        const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
        const m = n.match(/^([A-G]#?)(\d)$/);
        return names.indexOf(m[1]) + (parseInt(m[2], 10) + 1) * 12;
      };
      const arrow = async (opts) => {
        await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({ key: 'ArrowUp', bubbles: true, ...opts })}))`);
        await new Promise((r) => setTimeout(r, 200));
        return selected();
      };
      // Both presses start from the *same* note, and it is deliberately one
      // where the two answers differ: D is a whole tone below E in C major, so
      // a scale step is 2 semitones and Alt is 1. Measured from a note where
      // the scale step happens to be a semitone anyway (E, B) this step passes
      // against a build with no escape hatch at all — which is exactly what it
      // did before, and what running the injection caught.
      const low = await selected();
      if (midi(low) % 12 !== 2) throw new Error(`this step needs to start on a D, got ${low}`);
      const afterAlt = await arrow({ altKey: true });
      if (midi(afterAlt) - midi(low) !== 1) {
        throw new Error(`Alt+Up must stay chromatic: ${low} -> ${afterAlt}`);
      }
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }))`);
      await new Promise((r) => setTimeout(r, 200));
      if (await selected() !== low) throw new Error('Alt+Down should come straight back');
      const afterStep = await arrow({});
      if (midi(afterStep) - midi(low) !== 2) {
        throw new Error(`a scale step from ${low} in C major is 2 semitones, landed on ${afterStep}`);
      }

      // A collision must cost a note its move, never its existence. Two notes
      // a semitone apart in the same column both want the same pitch when
      // fitted; the lower one gets it and the other stays put.
      await fresh();
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      await setKey(0, 'major');
      // Keep to scale is a per-browser preference and this step turned it on
      // above, so it survives the reload — and with it on, C#4 would snap to
      // C4 on the way in and there would be no collision to fit.
      await setKeepToScale(false);
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      for (const name of ['C4', 'C#4']) await placeAt(name, 30);
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length === 2`);
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await openTranspose();
      await press('transpose-fit');
      await new Promise((r) => setTimeout(r, 300));
      const survived = await pitches();
      if (survived.length !== 2) {
        throw new Error(`fitting a colliding pair must keep both notes, got ${JSON.stringify(survived)}`);
      }
    });

    step('Tool panels: Transpose & co. stay open without blocking the roll, and follow the selection', async () => {
      await fresh();
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      const scope = `document.getElementById('transpose-scope').textContent`;
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`document.getElementById('transpose-btn').click()`);
      await waitFor(`document.getElementById('transpose-dialog').open`);
      if (await cdp.evaluate(`document.getElementById('transpose-dialog').matches(':modal')`)) {
        throw new Error('Transpose opened modal — the piano roll is unreachable behind it');
      }
      if (!/all 0 notes/.test(await cdp.evaluate(scope))) throw new Error(`empty track, scope reads "${await cdp.evaluate(scope)}"`);
      // A point on the roll well clear of the panel must be the roll itself, not
      // a backdrop — and a click there must place a note with the panel open.
      const reached = await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track.active .lane');
        const r = lane.getBoundingClientRect(), x = r.left + 30, y = r.top + 60;
        if (!document.elementFromPoint(x, y)?.closest('.lane')) return false;
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
        return true;
      })()`);
      if (!reached) throw new Error('the roll under the open panel is covered');
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length === 1`);
      // The scope line is not only painted on open: it follows the selection.
      await waitFor(`/the 1 selected note/.test(${scope})`);
      const before = await cdp.evaluate(`document.querySelector('.track.active .lane .note').getAttribute('aria-label').split(',')[0]`);
      await cdp.evaluate(`document.getElementById('transpose-oct-up').click()`);
      await waitFor(`document.querySelector('.track.active .lane .note').getAttribute('aria-label').split(',')[0] !== ${JSON.stringify(before)}`);
      if (!await cdp.evaluate(`document.getElementById('transpose-dialog').open`)) throw new Error('pressing a button closed the panel');
      // Escape inside the panel closes it; Escape on the page clears the selection.
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitFor(`/all 1 note/.test(${scope})`);
      await cdp.evaluate(`document.getElementById('transpose-dialog').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await waitFor(`!document.getElementById('transpose-dialog').open`);
      // The same for every tool the menu opens this way.
      for (const id of ['timing', 'dynamics', 'vary', 'arrange']) {
        await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
        await cdp.evaluate(`document.getElementById('${id}-btn').click()`);
        await waitFor(`document.getElementById('${id}-dialog').open`);
        if (await cdp.evaluate(`document.getElementById('${id}-dialog').matches(':modal')`)) throw new Error(`${id} opened modal`);
        await cdp.evaluate(`document.getElementById('${id}-close').click()`);
      }
    });

    step('Overdub: recording round a loop layers laps instead of replacing them', async () => {
      await fresh();
      await waitFor(`document.querySelectorAll('.track').length === 5`);
      // A short song at a fast tempo, so two laps take seconds rather than
      // most of a minute. Both go through the real controls: the length
      // buttons and the loop's own reset, not state pokes.
      await cdp.evaluate(`(() => {
        const t = document.getElementById('tempo');
        t.value = 240; t.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await cdp.evaluate(`(() => {
        const minus = document.getElementById('len-minus');
        for (let i = 0; i < 64 && !/^2 bars/.test(document.getElementById('len-bars').textContent); i++) minus.click();
      })()`);
      await waitFor(`/^2 bars/.test(document.getElementById('len-bars').textContent)`);
      await cdp.evaluate(`document.getElementById('loop-reset').click()`);
      await cdp.evaluate(`(() => {
        const l = document.getElementById('loop');
        if (!l.checked) l.click();
      })()`);
      await waitFor(`document.getElementById('loop').checked`);

      const armBass = `(() => {
        const t = [...document.querySelectorAll('.track')].find((t) => (t.querySelector('.th-name') || {}).textContent === 'Bass');
        [...t.querySelectorAll('.th-btns button')].find((b) => b.textContent === 'R').click();
      })()`;
      await cdp.evaluate(armBass);
      await waitFor(`document.querySelectorAll('.th-btns button.r.on').length === 1`);
      const key = (code, type) => cdp.evaluate(
        `window.dispatchEvent(new KeyboardEvent(${JSON.stringify(type)}, { code: ${JSON.stringify(code)}, bubbles: true }))`);
      const bassNotes = () => cdp.evaluate(`(() => {
        const k = Object.keys(localStorage).find((k) => k.includes('autosave'));
        if (!k) return [];
        const d = JSON.parse(localStorage.getItem(k));
        const id = (d.trackList.find((t) => t.name === 'Bass') || {}).id;
        return window.__savedNotes(d, id);
      })()`);

      await cdp.evaluate(`document.getElementById('record-btn').click()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);
      // Lap one: one pitch. Then wait out the rest of the lap and play a
      // *different* pitch on lap two — different, so a lap that wiped the
      // previous one is visible as a missing note rather than as a tie.
      await key('KeyZ', 'keydown');
      await new Promise((r) => setTimeout(r, 200));
      await key('KeyZ', 'keyup');
      await waitFor(`(() => {
        const k = Object.keys(localStorage).find((k) => k.includes('autosave'));
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const id = (d.trackList.find((t) => t.name === 'Bass') || {}).id;
        return window.__savedNotes(d, id).length === 1;
      })()`, 6000);
      const lapOne = (await bassNotes()).map((n) => n.freq);

      // Wait for the playhead to wrap — the transport must still be rolling,
      // which is the half of "overdub" that is about the recorder not
      // stopping at the loop's end.
      const headLeft = () => cdp.evaluate(`parseFloat(document.querySelector('.playhead').style.left)`);
      const before = await headLeft();
      await waitFor(`parseFloat(document.querySelector('.playhead').style.left) < ${before}`, 8000)
        .catch(() => { throw new Error('the transport should keep rolling round the loop while recording'); });
      if (!await cdp.evaluate(`document.body.classList.contains('playing')`)) {
        throw new Error('recording stopped at the end of the loop instead of going round');
      }
      await key('KeyX', 'keydown');
      await new Promise((r) => setTimeout(r, 200));
      await key('KeyX', 'keyup');
      await new Promise((r) => setTimeout(r, 400));

      // A key held *across* the seam. Its keyup lands on a column earlier than
      // its keydown, so the raw difference is negative — which used to be
      // floored to a single grid step, filing a note held through a lap down
      // to a stab. Press in the last quarter of the lap, release after the
      // wrap, and require a length longer than one step.
      const lanePx = await cdp.evaluate(`document.querySelector('.lane').getBoundingClientRect().width`);
      await waitFor(`parseFloat(document.querySelector('.playhead').style.left) > ${lanePx * 0.7}`, 8000);
      await key('KeyC', 'keydown');
      const heldAt = await headLeft();
      await waitFor(`parseFloat(document.querySelector('.playhead').style.left) < ${heldAt}`, 8000);
      await new Promise((r) => setTimeout(r, 120));
      await key('KeyC', 'keyup');
      await new Promise((r) => setTimeout(r, 400));
      await cdp.evaluate(`document.getElementById('stop').click()`);
      await new Promise((r) => setTimeout(r, 600));

      const items = await bassNotes();
      const after = items.map((n) => n.freq);
      if (after.length < 2) {
        throw new Error(`lap two should add to lap one, not replace it: ${JSON.stringify({ lapOne, after })}`);
      }
      if (!lapOne.every((f) => after.includes(f))) {
        throw new Error(`lap one's note must survive lap two: ${JSON.stringify({ lapOne, after })}`);
      }
      if (new Set(after).size < 3) {
        throw new Error(`three laps played three different pitches, so all three should be there: ${JSON.stringify(after)}`);
      }
      const grid = await cdp.evaluate(`(() => {
        const k = Object.keys(localStorage).find((k) => k.includes('autosave'));
        return JSON.parse(localStorage.getItem(k)).grid;
      })()`);
      const held = items.reduce((a, b) => (b.len > a.len ? b : a), items[0]);
      if (held.len <= grid) {
        throw new Error(`a note held across the loop's seam must outlast one grid step: ${JSON.stringify(items)}`);
      }
    });

    step('Dynamics: velocity is shaped without moving a note, and full stays absent', async () => {
      await fresh();
      await waitFor(`document.querySelectorAll('.track').length === 5`);
      // Stamp in a groove, which is exactly the case this exists for: every
      // hit lands at the pattern's own level and the part reads as a machine.
      await cdp.evaluate(`(() => {
        const t = [...document.querySelectorAll('.track')].find(t => t.dataset.kind === 'rhythm');
        [...t.querySelectorAll('.th-tool-btn')].find(b => /pattern/i.test(b.title)).click();
      })()`);
      await waitFor(`document.getElementById('pattern-dialog').open`);
      await cdp.evaluate(`(() => {
        const row = [...document.querySelectorAll('#pattern-list .song-item')]
          .find(r => r.querySelector('.song-title').textContent === 'Rock');
        [...row.querySelectorAll('button')].find(b => b.textContent === 'Insert').click();
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length > 8`);

      const hits = () => cdp.evaluate(`(() => {
        const k = Object.keys(localStorage).find((k) => k.includes('autosave'));
        if (!k) return null;
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find(t => t.kind === 'rhythm').id;
        return window.__savedNotes(d, id).map(h => ({ start: h.start, type: h.type, vel: h.vel }));
      })()`);
      await waitFor(`(() => {
        const k = Object.keys(localStorage).find((k) => k.includes('autosave'));
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find(t => t.kind === 'rhythm').id;
        return window.__savedNotes(d, id).length > 8;
      })()`, 6000);
      const before = await hits();

      const openDynamics = async () => {
        await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
        await cdp.evaluate(`document.getElementById('dynamics-btn').click()`);
        await waitFor(`document.getElementById('dynamics-dialog').open`);
      };
      await openDynamics();
      await cdp.evaluate(`document.getElementById('dynamics-vary').click()`);
      await new Promise((r) => setTimeout(r, 600));
      const after = await hits();

      // Nothing may move. This is the promise the dialog makes in so many
      // words, and the one that makes pressing it cheap.
      const place = (l) => l.map(h => `${h.start}:${h.type}`).sort().join(',');
      if (place(after) !== place(before)) {
        throw new Error('Vary must not move a hit or change what it is — only how hard it lands');
      }
      // Something must actually change, or the button is a decoration.
      const levels = (l) => l.map(h => (h.vel == null ? 1 : h.vel)).join(',');
      if (levels(after) === levels(before)) {
        throw new Error('Vary changed no velocity at all');
      }
      // It must be a *reroll*, not one offset applied to everything. Two
      // presses giving different results proves nothing — a fixed subtraction
      // does that too, which is what running that injection showed. What
      // separates them is whether the items moved by different amounts.
      const vel = (h) => (h.vel == null ? 1 : h.vel);
      const deltas = after.map((h, i) => Math.round((vel(h) - vel(before[i])) * 100));
      if (new Set(deltas).size < 3) {
        throw new Error(`Vary must move items by different amounts, saw ${JSON.stringify([...new Set(deltas)])}`);
      }
      await cdp.evaluate(`document.getElementById('dynamics-vary').click()`);
      await new Promise((r) => setTimeout(r, 600));
      const third = await hits();
      if (place(third) !== place(before)) throw new Error('Vary moved a hit on the second press');

      // Accent reads the meter. Compare each hit against *itself* rather than
      // on-beat against off-beat: a groove already lands harder on the beat,
      // so an accent that had the test backwards still left the on-beat hits
      // louder in absolute terms and the step passed. What it cannot fake is
      // the direction each hit moved.
      const preAccent = await hits();
      await cdp.evaluate(`document.getElementById('dynamics-accent').click()`);
      await new Promise((r) => setTimeout(r, 600));
      const accented = await hits();
      const beat = 2; // eighths per beat at 4/4
      let raised = 0, lowered = 0;
      accented.forEach((h, i) => {
        const d = vel(h) - vel(preAccent[i]);
        const onBeat = h.start % beat === 0;
        if (onBeat && d < -1e-9) throw new Error(`an on-beat hit got quieter: ${JSON.stringify(h)}`);
        if (!onBeat && d > 1e-9) throw new Error(`an off-beat hit got louder: ${JSON.stringify(h)}`);
        if (onBeat && d > 1e-9) raised++;
        if (!onBeat && d < -1e-9) lowered++;
      });
      if (!raised || !lowered) {
        throw new Error(`accenting should raise on-beat hits and lower the others, raised ${raised} lowered ${lowered}`);
      }
      // Full velocity is stored as absent everywhere else, and this must not
      // be the one place that writes 1 onto every item.
      if (accented.some(h => h.vel === 1)) {
        throw new Error('a full-velocity hit must serialise as absent, not as vel: 1');
      }
    });

    step('PWM: every note gives back its tap on the shared sweep, so the graph does not grow', async () => {
      await fresh();
      // The shared sweep LFO outlives every note, so a note's tap on it has to
      // come off when the note ends. It did not: the disconnect took the wrong
      // end of the connection (`width.disconnect()` drops width's own output,
      // not the LFO's), so every pwm note left its tap in place and kept the
      // width node alive with it. The graph grew by two nodes per note for as
      // long as the page was open and the sweep had to feed all of them every
      // render quantum — audible as rasping and stuttering a minute into a
      // pwm-heavy song, and invisible in an offline render, which computes
      // every sample however long it takes.
      //
      // Counting connections is the only way to see this: the DOM says
      // nothing, and the audio is correct until the CPU gives out.
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          (() => {
            const live = new Map();
            const oc = AudioNode.prototype.connect, od = AudioNode.prototype.disconnect;
            AudioNode.prototype.connect = function (...a) {
              live.set(this, (live.get(this) || 0) + 1);
              return oc.apply(this, a);
            };
            AudioNode.prototype.disconnect = function (...a) {
              const had = live.get(this) || 0;
              live.set(this, Math.max(0, had - (a.length ? 1 : had)));
              return od.apply(this, a);
            };
            // The busiest oscillator's outstanding fan-out. The sweep LFO is
            // the only oscillator anything else connects to repeatedly.
            window.__maxOscFanOut = () => {
              let m = 0;
              for (const [n, c] of live) if (n instanceof OscillatorNode && c > m) m = c;
              return m;
            };
          })();
        `,
      });
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('#file-menu-toggle')`);
      // A bundled song whose lead is a pwm part — 193 notes of it.
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`Array.from(document.querySelectorAll('#file-menu-panel button')).find(b => b.textContent.includes('Songs')).click()`);
      await waitFor(`document.querySelectorAll('.song-item').length > 0`);
      await cdp.evaluate(`
        const row = Array.from(document.querySelectorAll('.song-item')).find(r => r.querySelector('.song-title')?.textContent === 'The Fitting Bay');
        row.querySelector('button').click();
      `);
      await waitFor(`document.querySelector('#song-name-display').textContent === 'The Fitting Bay'`);
      await cdp.evaluate(`document.getElementById('play').click()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);

      // Sample across more than one scheduling chunk. The *peak* proves
      // nothing — a chunk legitimately holds a lookahead's worth of taps at
      // once, leaked or not. What separates them is whether the count ever
      // comes back down: released taps return to nearly nothing between
      // chunks, a leak only ever climbs.
      const samples = [];
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 500));
        samples.push(await cdp.evaluate(`window.__maxOscFanOut()`));
      }
      await cdp.evaluate(`document.getElementById('stop').click()`);
      const peak = Math.max(...samples);
      const floor = Math.min(...samples);
      if (peak < 5) {
        throw new Error(`this step is only meaningful while pwm notes are sounding, saw ${JSON.stringify(samples)}`);
      }
      if (floor > 5) {
        throw new Error(
          `taps on the shared sweep are never released — the fan-out only climbs ` +
          `(low ${floor}, high ${peak}): ${JSON.stringify(samples)}`);
      }
      // And the last word must not be the high-water mark: a leak's final
      // sample is its largest.
      if (samples[samples.length - 1] >= peak) {
        throw new Error(`the fan-out ended at its maximum, which is what a leak looks like: ${JSON.stringify(samples)}`);
      }
    });

    step('Seeking takes back what was scheduled, instead of layering it under the new position', async () => {
      await fresh();
      // Playback commits SCHEDULE_LOOKAHEAD_BARS of notes to the graph with
      // future start times. Seeking used to start a new chunk without taking
      // those back, so the old position kept playing underneath the new one —
      // eight bars of it, and dragging the ruler could stack several layers.
      //
      // Measured as the user hears it rather than as the code does it: put
      // notes at the very start, play them, then seek to an empty stretch. If
      // what was scheduled has been taken back the output is silent; if it is
      // still playing, it is not. A tap on the destination is the only way to
      // ask — the DOM cannot tell you what is still sounding.
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          (() => {
            let tap = null;
            const oc = AudioNode.prototype.connect;
            AudioNode.prototype.connect = function (dest, ...rest) {
              const r = oc.call(this, dest, ...rest);
              try {
                const c = this.context;
                if (c && dest === c.destination && !(c instanceof OfflineAudioContext)) {
                  if (!tap || tap.context !== c) {
                    tap = c.createAnalyser();
                    tap.fftSize = 2048;
                  }
                  oc.call(this, tap);
                }
              } catch { /* not tappable */ }
              return r;
            };
            window.__level = () => {
              if (!tap) return -1;
              const buf = new Float32Array(tap.fftSize);
              tap.getFloatTimeDomainData(buf);
              let sum = 0;
              for (const v of buf) sum += v * v;
              return Math.sqrt(sum / buf.length);
            };
          })();
        `,
      });
      await goto(APP_URL);
      await waitFor(`!!document.querySelector('.th-osc-trigger')`);
      // Drum hits, spread across the first bars — and drums specifically.
      // Two earlier versions of this step proved nothing: one put a chord at
      // bar 1, which had finished sounding before the seek, so both builds
      // were silent; the other used tonal notes, which go through the voice
      // pool, and the *new* generation stealing a pooled voice re-envelopes
      // its gain and silences the old note as a side effect. Drums are never
      // pooled, so nothing masks a hit that was scheduled and not taken back.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      // Query .lane fresh before *every* click rather than once outside the
      // loop: onRhythmCellClick() re-renders on each hit, which replaces the
      // .lane element entirely, so a cached reference goes stale (detached
      // from the document) after the first click. A click dispatched on a
      // detached node still fires its listener, but that listener's own
      // getBoundingClientRect() then reads all-zero, so every column after
      // the first was computed against clientX alone with nothing subtracted
      // — the 30 hits landed at column 0 and then ~21..49 instead of 0..29,
      // reaching all the way into the "empty" stretch this step seeks into
      // and making the step measure a real, newly-scheduled hit rather than
      // anything left over from before the seek.
      await cdp.evaluate(`(() => {
        for (let i = 0; i < 30; i++) {
          const lane = document.querySelector('.track[data-kind="rhythm"] .lane');
          const r = lane.getBoundingClientRect();
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true,
            clientX: r.left + 4 + i * 16, clientY: r.top + 8 }));
        }
      })()`);
      // One click per column: the lane is 16px a column here, so a tighter
      // spacing would land two clicks in one and replace rather than add.
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length >= 25`);
      // And confirm they actually landed where intended: the step's "empty
      // stretch" assumption is only true if every hit stayed in the first
      // few bars, which is exactly what the stale-lane bug above defeated.
      const hitCols = await cdp.evaluate(`JSON.stringify([...document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit')].map(h => parseFloat(h.style.left) / 16))`);
      const maxCol = Math.max(...JSON.parse(hitCols));
      if (!(maxCol < 40)) {
        throw new Error(`hits should stay within the first bars, not reach the "empty" stretch this step seeks into: max column ${maxCol}`);
      }
      await cdp.evaluate(`document.getElementById('play').click()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);

      // Peak over a window, not one instantaneous reading: a part has gaps
      // between its notes, and a single sample can land in one.
      const peakLevel = async (ms) => {
        let peak = 0;
        const end = Date.now() + ms;
        while (Date.now() < end) {
          const v = await cdp.evaluate(`window.__level()`);
          if (v > peak) peak = v;
          await new Promise((r) => setTimeout(r, 25));
        }
        return peak;
      };
      const sounding = await peakLevel(900);
      if (!(sounding > 0.005)) {
        throw new Error(`the part should be audible before the seek, peak ${sounding}`);
      }

      // Seek far ahead, into the empty stretch, through the ruler itself.
      await cdp.evaluate(`(() => {
        const cells = [...document.querySelectorAll('.ruler-cell')];
        const cell = cells[Math.floor(cells.length * 0.75)];
        const r = cell.getBoundingClientRect();
        cell.dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true, pointerId: 7, clientX: r.left + 1, clientY: r.top + 6 }));
        window.dispatchEvent(new PointerEvent('pointerup', {
          bubbles: true, pointerId: 7, clientX: r.left + 1, clientY: r.top + 6 }));
      })()`);
      // Past the 10ms fade and any release tail, and well inside the eight bars
      // the old generation would otherwise have kept playing.
      // A step that did not actually seek proves nothing, so say so outright.
      const moved = await cdp.evaluate(`parseFloat(document.querySelector('.playhead').style.left)`);
      if (!(moved > 600)) throw new Error(`the seek did not move the playhead: ${moved}px`);
      await new Promise((r) => setTimeout(r, 250));
      const after = await peakLevel(900);
      await cdp.evaluate(`document.getElementById('stop').click()`);
      if (after > 0.002) {
        throw new Error(
          `after seeking into an empty stretch the output should be silent, ` +
          `but it is still playing what was scheduled before the seek (level ${after} vs ${sounding} before)`);
      }
    });

    step('Clips: every track draws its clip as a block, and the block does not eat the lane', async () => {
      await fresh();
      // Phase 2 of the clip model (TODO.md): the block is a read-only view of
      // where a clip begins and ends. Every track currently holds exactly one
      // clip spanning the song, so the assertion is one block per lane at the
      // full width — a second block would mean clipsOf() invented one, and a
      // short one would mean clipEnd() lost the unbounded case.
      const blocks = await cdp.evaluate(`JSON.stringify(
        [...document.querySelectorAll('.track[data-kind] .lane')].map(l => ({
          kind: l.closest('.track').dataset.kind,
          clips: l.querySelectorAll('.clip').length,
          // offsetWidth, not style.width: a .lane is a CSS grid sized by its
          // template columns and carries no inline width to read.
          spans: [...l.querySelectorAll('.clip')].map(c =>
            Math.round(parseFloat(c.style.width) / l.offsetWidth * 100)),
        })))`);
      const rows = JSON.parse(blocks);
      if (rows.length < 5) throw new Error(`expected the starter layout's lanes, got ${rows.length}`);
      // Assert the count and the values, not a property over the list: .every()
      // is true of an empty list, so "all blocks are full width" would pass on
      // a build that drew no blocks at all.
      const wrong = rows.filter(r => r.clips !== 1);
      if (wrong.length) throw new Error(`every lane should draw exactly one clip block, got ${JSON.stringify(rows)}`);
      const short = rows.filter(r => r.spans[0] < 99);
      if (short.length) throw new Error(`an unbounded clip should span the whole lane, got ${JSON.stringify(rows)}`);

      // The part that actually matters. The block covers the entire lane, so
      // if it took pointer events every placement in the app would land on it
      // instead of on the grid.
      //
      // Asked through elementFromPoint rather than by dispatching a click:
      // a synthetic MouseEvent aimed at .lane is delivered to that element's
      // listener directly, with no hit-testing on the way, so it lands exactly
      // the same whether the block swallows pointer events or not. That first
      // version of this assertion passed against a build with pointer-events
      // deliberately removed — a step aimed at code it never reaches, which is
      // the failure mode this file's own notes call out. elementFromPoint does
      // the real hit test.
      const onTop = await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-kind="rhythm"] .lane');
        // Into view first. The rhythm track is the fifth row, ~1170px down,
        // and the headless viewport is 600px tall — elementFromPoint takes
        // *viewport* coordinates, so without this it is asked about a point
        // below the fold and answers with nothing at all. That is how the
        // first version of this assertion passed against a build with
        // pointer-events deliberately removed: it was not testing a wrong
        // thing, it was testing nothing.
        lane.closest('.track').scrollIntoView({ block: 'center' });
        const r = lane.getBoundingClientRect();
        // Down the middle of the lane, not near its top edge: the toolbar is
        // sticky and covers the first ~100px of the scrollport, so a point at
        // r.top + 8 hits the toolbar and answers the wrong question — which is
        // the second way this one assertion managed to test nothing.
        const stack = document.elementsFromPoint(r.left + 4 * 16 + 4, r.top + r.height / 2);
        return JSON.stringify(stack.slice(0, 4).map(e => e.className || e.tagName));
      })()`);
      const stack = JSON.parse(onTop);
      // Both guards are load-bearing, and both are here because the assertion
      // silently passed without them: an empty stack (point off-viewport) and
      // a stack that never reaches the lane (point over the toolbar) each read
      // as "the block did not take the click" while proving nothing at all.
      if (!stack.length) throw new Error('the hit test found nothing — the point was off-viewport, so this proves nothing');
      if (!stack.some(c => /\blane\b/.test(c))) {
        throw new Error(`the hit test never reached the lane, so it proves nothing: ${onTop}`);
      }
      if (/\bclip\b/.test(stack[0])) {
        throw new Error(`the clip block must not take pointer events — a point over the lane hit '${stack[0]}' (stack ${onTop})`);
      }
      // ...and the lane still resolves a placement at the clicked column.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-kind="rhythm"] .lane');
        const r = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true,
          clientX: r.left + 4 * 16 + 4, clientY: r.top + 8 }));
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length === 1`);
      const at = await cdp.evaluate(
        `parseFloat(document.querySelector('.track[data-kind="rhythm"] .lane .hit').style.left) / 16`);
      if (Math.abs(at - 4) > 1e-6) {
        throw new Error(`a click over the clip block should still place at the clicked column 4, landed at ${at}`);
      }
      // And it must sit behind the notes, or a part would be drawn over by its
      // own container.
      const order = await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-kind="rhythm"] .lane');
        const z = (sel) => getComputedStyle(lane.querySelector(sel)).zIndex;
        return JSON.stringify({ clip: z('.clip'), hit: z('.hit') });
      })()`);
      const { clip, hit } = JSON.parse(order);
      if (!(Number(clip) < Number(hit))) {
        throw new Error(`the clip block must draw behind the part it holds, got ${order}`);
      }
    });

    step('Clips: the block names the bars it covers, on every lane, under every tool', async () => {
      await fresh();
      await waitFor(`!!document.querySelector('.track[data-kind="rhythm"] .lane .clip')`);
      // Without a label a clip spanning its whole lane is indistinguishable
      // from the lane, which is how the feature managed to be invisible on a
      // song nobody had split yet. Every lane, not just the one this file
      // usually pokes: a label built on one code path and not another is the
      // shape of bug that reads as "clips only work on drums".
      const labels = JSON.parse(await cdp.evaluate(
        `JSON.stringify([...document.querySelectorAll('.track .lane .clip')].map(c => c.dataset.label || ''))`));
      if (labels.length < 5) throw new Error(`expected one clip per lane, got ${JSON.stringify(labels)}`);
      const bad = labels.filter(l => !/^bar 1–\d+$/.test(l));
      if (bad.length) throw new Error(`every clip should name its bar range, got ${JSON.stringify(labels)}`);
      // Drawn, not merely stored. The label is a ::before keyed on
      // [data-label], so an attribute nothing styles would satisfy the check
      // above while showing the user nothing at all.
      const shown = await cdp.evaluate(`(() => {
        const c = document.querySelector('.track[data-kind="rhythm"] .lane .clip');
        const s = getComputedStyle(c, '::before');
        return JSON.stringify({ content: s.content, display: s.display });
      })()`);
      if (!shown.includes('bar 1') || shown.includes('"display":"none"')) {
        throw new Error(`the label must actually render, got ${shown}`);
      }
      // It is decoration on an aria-hidden block, so it must not be the only
      // place the pen can no longer reach: the label takes no pointer events.
      const events = await cdp.evaluate(
        `getComputedStyle(document.querySelector('.track[data-kind="rhythm"] .lane .clip'), '::before').pointerEvents`);
      if (events !== 'none') throw new Error(`the clip label must not take pointer events, got ${events}`);
      // The tool decides the handles, never the label. Under the pen a clip has
      // none at all — that is what keeps a whole-track grip, a 7px band, from
      // eating most of the 11px top semitone row on every lane in the song.
      const handleCount = `JSON.stringify({
        edges: document.querySelectorAll('.track .lane .clip-edge').length,
        grips: document.querySelectorAll('.track .lane .clip-grip').length,
      })`;
      const underPen = await cdp.evaluate(handleCount);
      if (underPen !== JSON.stringify({ edges: 0, grips: 0 })) {
        throw new Error(`the pen tool should build no clip handles, got ${underPen}`);
      }
      // Under Grab every clip has them, lone whole-track clips included — which
      // is the point: the feature is reachable on a song nobody has split.
      await grabTool();
      const underGrab = await cdp.evaluate(handleCount);
      if (underGrab !== JSON.stringify({ edges: labels.length * 2, grips: labels.length })) {
        throw new Error(`Grab should give each of the ${labels.length} clips two edges and a grip, got ${underGrab}`);
      }
      // ...and the naming is untouched by any of that.
      const afterGrab = JSON.parse(await cdp.evaluate(
        `JSON.stringify([...document.querySelectorAll('.track .lane .clip')].map(c => c.dataset.label || ''))`));
      if (JSON.stringify(afterGrab) !== JSON.stringify(labels)) {
        throw new Error(`the tool must not change what a clip is called, ${JSON.stringify(labels)} -> ${JSON.stringify(afterGrab)}`);
      }
    });

    step('Clips: splitting cuts the window in two and keeps the whole part on both sides', async () => {
      await fresh();
      // Phase 3. The interesting claim is not that two blocks appear — it is
      // that a split is a *window* operation: each half keeps the entire
      // content and merely shows its own part of it. That is what makes the
      // trim in phase 4 able to give material back, so it is asserted here
      // rather than left until the feature that depends on it.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      // Six hits, one per column from 0..5 — re-querying the lane each time,
      // since placing one re-renders and replaces the element.
      await cdp.evaluate(`(() => {
        for (let i = 0; i < 6; i++) {
          const lane = document.querySelector('.track[data-kind="rhythm"] .lane');
          const r = lane.getBoundingClientRect();
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true,
            clientX: r.left + 4 + i * 16, clientY: r.top + 8 }));
        }
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length === 6`);
      // Activate the rhythm track and put the playhead in the middle of them.
      await cdp.evaluate(`document.querySelector('.track[data-kind="rhythm"] .th-name').click()`);
      await cdp.evaluate(`(() => {
        const cells = [...document.querySelectorAll('.ruler-cell')];
        const r = cells[3].getBoundingClientRect();
        cells[3].dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true, pointerId: 3, clientX: r.left + 1, clientY: r.top + 6 }));
        window.dispatchEvent(new PointerEvent('pointerup', {
          bubbles: true, pointerId: 3, clientX: r.left + 1, clientY: r.top + 6 }));
      })()`);
      await cdp.evaluate(`document.getElementById('file-menu-toggle').click()`);
      await cdp.evaluate(`document.getElementById('split-clip-btn').click()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip').length === 2`);
      // autosave() is debounced, so wait for the draft to carry the split
      // rather than reading it the instant the DOM shows two blocks.
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const t = d && d.trackList && d.trackList.find(t => t.kind === 'rhythm');
        return !!t && (d.tracks[t.id] || []).length === 2;
      })()`);

      // The saved song is the honest place to look: what the windows show
      // must be unchanged (all six hits, same columns), while each clip must
      // still be holding all six in its own content.
      const shape = await cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find(t => t.kind === 'rhythm').id;
        const clips = d.tracks[id];
        return JSON.stringify({
          clips: clips.map(c => ({ start: c.start, len: c.len, held: c.notes.length })),
          sameSource: new Set(clips.map(c => c.source)).size === 1,
          visible: window.__savedNotes(d, id).map(n => n.start).sort((a, b) => a - b),
        });
      })()`);
      const s = JSON.parse(shape);
      if (s.clips.length !== 2) throw new Error(`a split should leave two clips, got ${shape}`);
      // Windows meet exactly at the cut, and the right half's offset has moved
      // into the content by as much as the left half is long.
      const [l, r] = s.clips;
      if (!(l.start === 0 && l.len === 3)) throw new Error(`left window wrong: ${shape}`);
      if (!(r.start === 3)) throw new Error(`right window wrong: ${shape}`);
      if (!s.sameSource) throw new Error(`both halves came from one clip and must share its source: ${shape}`);
      // The claim that matters: neither half threw material away.
      if (!(l.held === 6 && r.held === 6)) {
        throw new Error(`each half must keep the whole part so a trim can give it back, got ${shape}`);
      }
      // ...and yet nothing changed about what is heard or drawn.
      if (JSON.stringify(s.visible) !== JSON.stringify([0, 1, 2, 3, 4, 5])) {
        throw new Error(`splitting must not change what the windows show, got ${shape}`);
      }
      const drawn = await cdp.evaluate(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length`);
      if (drawn !== 6) throw new Error(`splitting must not change the drawn part, got ${drawn} hits`);
    });

    step('Clips: an edit after a split keeps what the other window hides', async () => {
      await fresh();
      // The trap phase 1's setTrackNotes() walked straight into: `items` comes
      // from trackNotes(), which returns only what the windows *show*, so
      // emptying every clip before refiling would silently drop everything
      // they hide. With one unbounded clip nothing was hidden and it could not
      // bite; the moment a split creates a second window it destroys exactly
      // the material trimming is supposed to be able to give back.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`(() => {
        for (let i = 0; i < 6; i++) {
          const lane = document.querySelector('.track[data-kind="rhythm"] .lane');
          const r = lane.getBoundingClientRect();
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true,
            clientX: r.left + 4 + i * 16, clientY: r.top + 8 }));
        }
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length === 6`);
      await cdp.evaluate(`document.querySelector('.track[data-kind="rhythm"] .th-name').click()`);
      await cdp.evaluate(`(() => {
        const cells = [...document.querySelectorAll('.ruler-cell')];
        const r = cells[3].getBoundingClientRect();
        cells[3].dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true, pointerId: 3, clientX: r.left + 1, clientY: r.top + 6 }));
        window.dispatchEvent(new PointerEvent('pointerup', {
          bubbles: true, pointerId: 3, clientX: r.left + 1, clientY: r.top + 6 }));
      })()`);
      await cdp.evaluate(`document.getElementById('file-menu-toggle').click()`);
      await cdp.evaluate(`document.getElementById('split-clip-btn').click()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip').length === 2`);

      // Now edit: erase one visible hit, which routes through setTrackNotes().
      await cdp.evaluate(`document.querySelector('[data-tool="eraser"]').click()`);
      // Picking the tool re-renders and replaces the hit elements, so query
      // them after it — and use .click(), the pattern the other erase steps
      // use, rather than a hand-built MouseEvent.
      await new Promise((r) => setTimeout(r, 150));
      await cdp.evaluate(`(() => {
        const hits = [...document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit')];
        hits.sort((a, b) => parseFloat(a.style.left) - parseFloat(b.style.left));
        hits[0].click();
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length === 5`);
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const t = d && d.trackList && d.trackList.find(t => t.kind === 'rhythm');
        return !!t && window.__savedNotes(d, t.id).length === 5;
      })()`);

      const after = await cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find(t => t.kind === 'rhythm').id;
        return JSON.stringify({
          held: d.tracks[id].map(c => c.notes.length),
          visible: window.__savedNotes(d, id).map(n => n.start).sort((a, b) => a - b),
        });
      })()`);
      const a = JSON.parse(after);
      if (JSON.stringify(a.visible) !== JSON.stringify([1, 2, 3, 4, 5])) {
        throw new Error(`erasing one visible hit should leave the other five, got ${after}`);
      }
      // The right clip hides columns 0-2 and must still be holding them: it
      // was not edited, so an edit on its neighbour must not have cost it
      // anything. Five in the left (it lost the erased one), six in the right.
      if (JSON.stringify(a.held) !== JSON.stringify([5, 6])) {
        throw new Error(`an edit must only replace what a window shows, not what it hides, got ${after}`);
      }
    });

    step('Clips: trimming an edge hides material without destroying it, and pulling it back returns it', async () => {
      await fresh();
      // Phase 4, and the whole reason the clip model exists. A trim must move
      // the *window*: what it hides has to stop drawing and stop sounding, the
      // material has to survive in the file, and dragging the edge back out
      // has to bring exactly it back. Anything less is "a group of notes you
      // can drag" wearing this feature's name.
      const sixHits = async () => {
        await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
        await cdp.evaluate(`(() => {
          for (let i = 0; i < 6; i++) {
            const lane = document.querySelector('.track[data-kind="rhythm"] .lane');
            const r = lane.getBoundingClientRect();
            lane.dispatchEvent(new MouseEvent('click', { bubbles: true,
              clientX: r.left + 4 + i * 16, clientY: r.top + 8 }));
          }
        })()`);
        await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length === 6`);
      };
      const drawnCols = () => cdp.evaluate(
        `JSON.stringify([...document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit')]
           .map(h => parseFloat(h.style.left) / 16).sort((a, b) => a - b))`);
      // Drags the right edge of the first clip by `cols` columns (negative
      // pulls it in, positive pushes it back out).
      const dragEnd = async (cols, pointerId) => {
        await grabTool();
        return cdp.evaluate(`(() => {
        const edge = document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip')[0]
          .querySelector('.clip-edge.end');
        const r = edge.getBoundingClientRect();
        const x = r.left + 3, y = r.top + 10;
        edge.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: ${pointerId}, clientX: x, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: ${pointerId}, clientX: x + ${cols} * 16, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: ${pointerId}, clientX: x + ${cols} * 16, clientY: y }));
      })()`);
      };

      await sixHits();
      // The tool decides, not the clip count. sixHits() leaves the pen active,
      // and under the pen a clip has no handles at all — which is what keeps a
      // whole-track grip from eating the top 7px of an 11px semitone row on
      // every track in the song.
      const underPen = await cdp.evaluate(
        `document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip-edge, .track[data-kind="rhythm"] .lane .clip-grip').length`);
      if (underPen !== 0) throw new Error(`the pen tool should build no clip handles, got ${underPen}`);
      // Under Grab it has them, lone whole-track clip and all — that is what
      // makes the feature visible on a song nobody has split yet.
      await grabTool();
      const underGrab = await cdp.evaluate(`JSON.stringify({
        clips: document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip').length,
        edges: document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip-edge').length,
        grips: document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip-grip').length,
      })`);
      if (underGrab !== JSON.stringify({ clips: 1, edges: 2, grips: 1 })) {
        throw new Error(`a lone whole-track clip should carry both edges and a grip under Grab, got ${underGrab}`);
      }

      await cdp.evaluate(`document.querySelector('.track[data-kind="rhythm"] .th-name').click()`);
      await cdp.evaluate(`(() => {
        const cells = [...document.querySelectorAll('.ruler-cell')];
        const r = cells[3].getBoundingClientRect();
        cells[3].dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true, pointerId: 3, clientX: r.left + 1, clientY: r.top + 6 }));
        window.dispatchEvent(new PointerEvent('pointerup', {
          bubbles: true, pointerId: 3, clientX: r.left + 1, clientY: r.top + 6 }));
      })()`);
      await cdp.evaluate(`document.getElementById('file-menu-toggle').click()`);
      await cdp.evaluate(`document.getElementById('split-clip-btn').click()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip').length === 2`);
      if (JSON.parse(await drawnCols()).length !== 6) throw new Error('the split itself should change nothing that is drawn');

      // Pull the left clip's right edge in by two columns.
      await dragEnd(-2, 9);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length === 4`);
      const hidden = JSON.parse(await drawnCols());
      if (JSON.stringify(hidden) !== JSON.stringify([0, 3, 4, 5])) {
        throw new Error(`trimming should hide exactly the items past the new edge, drawn ${JSON.stringify(hidden)}`);
      }
      // The material must still be in the file — that is the difference
      // between hiding and deleting, and it is invisible from the DOM.
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const t = d && d.trackList && d.trackList.find(t => t.kind === 'rhythm');
        return !!t && (d.tracks[t.id] || []).length === 2 && d.tracks[t.id][0].len === 1;
      })()`);
      const kept = await cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find(t => t.kind === 'rhythm').id;
        return JSON.stringify({
          held: d.tracks[id].map(c => c.notes.length),
          visible: window.__savedNotes(d, id).map(n => n.start).sort((a, b) => a - b),
        });
      })()`);
      const k = JSON.parse(kept);
      if (JSON.stringify(k.held) !== JSON.stringify([6, 6])) {
        throw new Error(`a trim must hide material, not delete it — the clips hold ${kept}`);
      }
      if (JSON.stringify(k.visible) !== JSON.stringify([0, 3, 4, 5])) {
        throw new Error(`what sounds must match what is drawn, got ${kept}`);
      }

      // ...and the edge back out returns exactly what it hid.
      await dragEnd(2, 11);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length === 6`);
      const back = JSON.parse(await drawnCols());
      if (JSON.stringify(back) !== JSON.stringify([0, 1, 2, 3, 4, 5])) {
        throw new Error(`pulling the edge back out must return what it hid, drawn ${JSON.stringify(back)}`);
      }

      // Clips do not overlap on a track, so an edge stops at its neighbour.
      // Asserted with a drag far past it, because the two drags above stay
      // inside the clip's own room and never reach the clamp at all — a first
      // version of this step left the rule uncovered without looking like it.
      await dragEnd(10, 13);
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const t = d && d.trackList && d.trackList.find(t => t.kind === 'rhythm');
        return !!t && d.tracks[t.id].length === 2;
      })()`);
      const clamped = await cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find(t => t.kind === 'rhythm').id;
        return JSON.stringify(d.tracks[id].map(c => ({ start: c.start, len: c.len })));
      })()`);
      const [first, second] = JSON.parse(clamped);
      if (first.start + first.len > second.start) {
        throw new Error(`an edge must stop at its neighbour rather than overlap it, got ${clamped}`);
      }
      // Nothing doubled: an overlap would have drawn the same column twice.
      const afterClamp = JSON.parse(await drawnCols());
      if (JSON.stringify(afterClamp) !== JSON.stringify([0, 1, 2, 3, 4, 5])) {
        throw new Error(`clamping at the neighbour must leave the part as it was, drawn ${JSON.stringify(afterClamp)}`);
      }
    });

    step('Clips: moving one takes its material with it, hidden material included', async () => {
      await fresh();
      // Phase 5. The claim worth asserting is not that the block slides — it is
      // that what the window *hides* slides by the same amount. That is what
      // keeps window and contents in the same relationship, so a trim after a
      // move still reveals what sat beyond that edge rather than whatever now
      // happens to lie at those columns. It is invisible from the DOM, so the
      // saved song is where it has to be checked.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`(() => {
        for (let i = 0; i < 6; i++) {
          const lane = document.querySelector('.track[data-kind="rhythm"] .lane');
          const r = lane.getBoundingClientRect();
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true,
            clientX: r.left + 4 + i * 16, clientY: r.top + 8 }));
        }
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length === 6`);

      // Under the pen there is no grip to grab — see the trim step for the rule
      // and why the top of the lane depends on it.
      const gripsUnderPen = await cdp.evaluate(
        `document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip-grip').length`);
      if (gripsUnderPen !== 0) throw new Error(`the pen tool should build no clip grip, got ${gripsUnderPen}`);

      await cdp.evaluate(`document.querySelector('.track[data-kind="rhythm"] .th-name').click()`);
      await cdp.evaluate(`(() => {
        const cells = [...document.querySelectorAll('.ruler-cell')];
        const r = cells[3].getBoundingClientRect();
        cells[3].dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true, pointerId: 3, clientX: r.left + 1, clientY: r.top + 6 }));
        window.dispatchEvent(new PointerEvent('pointerup', {
          bubbles: true, pointerId: 3, clientX: r.left + 1, clientY: r.top + 6 }));
      })()`);
      await cdp.evaluate(`document.getElementById('file-menu-toggle').click()`);
      await cdp.evaluate(`document.getElementById('split-clip-btn').click()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip').length === 2`);

      const dragGrip = async (which, cols, pointerId) => {
        await grabTool();
        return cdp.evaluate(`(() => {
        const grip = document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip')[${which}]
          .querySelector('.clip-grip');
        const r = grip.getBoundingClientRect();
        const x = r.left + 10, y = r.top + 3;
        grip.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: ${pointerId}, clientX: x, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: ${pointerId}, clientX: x + ${cols} * 16, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: ${pointerId}, clientX: x + ${cols} * 16, clientY: y }));
      })()`);
      };
      const drawnCols = () => cdp.evaluate(
        `JSON.stringify([...document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit')]
           .map(h => parseFloat(h.style.left) / 16).sort((a, b) => a - b))`);
      const savedClips = () => cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find(t => t.kind === 'rhythm').id;
        return JSON.stringify(d.tracks[id].map(c => ({
          start: c.start, len: c.len, notes: c.notes.map(n => n.start).sort((a, b) => a - b) })));
      })()`);

      // Move the right clip four columns later.
      await dragGrip(1, 4, 21);
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const t = d && d.trackList && d.trackList.find(t => t.kind === 'rhythm');
        return !!t && d.tracks[t.id].length === 2 && d.tracks[t.id][1].start === 7;
      })()`);
      const drawn = JSON.parse(await drawnCols());
      if (JSON.stringify(drawn) !== JSON.stringify([0, 1, 2, 7, 8, 9])) {
        throw new Error(`the moved clip's part should sit four columns later, drawn ${JSON.stringify(drawn)}`);
      }
      const moved = JSON.parse(await savedClips());
      if (moved[0].start !== 0 || JSON.stringify(moved[0].notes) !== JSON.stringify([0, 1, 2, 3, 4, 5])) {
        throw new Error(`moving one clip must not disturb its neighbour, got ${JSON.stringify(moved)}`);
      }
      // The assertion this step exists for: every item the moved clip holds
      // shifted by four, not only the three its window was showing.
      if (JSON.stringify(moved[1].notes) !== JSON.stringify([4, 5, 6, 7, 8, 9])) {
        throw new Error(`hidden material must move with its clip, got ${JSON.stringify(moved)}`);
      }

      // And the relationship survived: trimming the moved clip's left edge
      // back out reveals what used to sit before it, at its new place.
      await grabTool();
      await cdp.evaluate(`(() => {
        const edge = document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip')[1]
          .querySelector('.clip-edge.start');
        const r = edge.getBoundingClientRect();
        const x = r.left + 3, y = r.top + 10;
        edge.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 23, clientX: x, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 23, clientX: x - 3 * 16, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 23, clientX: x - 3 * 16, clientY: y }));
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length === 9`);
      // Wait for the *trim* to reach the draft before the next drag reads it.
      // Without this the clamp check below waited on `start !== 4` while the
      // draft still said 7 from the move — true on the previous state, so it
      // returned instantly and the assertion ran against a stale song in both
      // the real and the broken build. It passed either way, proving nothing.
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const t = d && d.trackList && d.trackList.find(t => t.kind === 'rhythm');
        return !!t && d.tracks[t.id].length === 2 && d.tracks[t.id][1].start === 4;
      })()`);
      const revealed = JSON.parse(await drawnCols());
      if (JSON.stringify(revealed) !== JSON.stringify([0, 1, 2, 4, 5, 6, 7, 8, 9])) {
        throw new Error(`trimming the moved clip open should reveal its own carried material, drawn ${JSON.stringify(revealed)}`);
      }

      // Clips do not overlap: dragged hard left, the moved clip stops against
      // its neighbour instead of sliding through it.
      await dragGrip(1, -20, 25);
      // Wait for the drag to have *settled* rather than for the clamped value
      // itself: waiting for the right answer turns a real failure into a bare
      // timeout message that names no symptom.
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const t = d && d.trackList && d.trackList.find(t => t.kind === 'rhythm');
        return !!t && d.tracks[t.id][1].start !== 4;
      })()`);
      const clamped = JSON.parse(await savedClips());
      if (clamped[1].start < clamped[0].start + clamped[0].len) {
        throw new Error(`a moved clip must stop at its neighbour rather than slide through it, got ${JSON.stringify(clamped)}`);
      }
    });

    step('Clips: healing is split run backwards, and refuses across a gap', async () => {
      await fresh();
      // Phase 6. The strong claim is the round trip: split then heal has to
      // give back the original clip exactly — window, source and material —
      // or the two operations are not inverses and every later edit inherits
      // whatever they disagreed about.
      const sixHitsOnRhythm = async () => {
        await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
        await cdp.evaluate(`(() => {
          for (let i = 0; i < 6; i++) {
            const lane = document.querySelector('.track[data-kind="rhythm"] .lane');
            const r = lane.getBoundingClientRect();
            lane.dispatchEvent(new MouseEvent('click', { bubbles: true,
              clientX: r.left + 4 + i * 16, clientY: r.top + 8 }));
          }
        })()`);
        await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length === 6`);
        await cdp.evaluate(`document.querySelector('.track[data-kind="rhythm"] .th-name').click()`);
      };
      const seekTo = (col) => cdp.evaluate(`(() => {
        const cells = [...document.querySelectorAll('.ruler-cell')];
        const r = cells[${col}].getBoundingClientRect();
        cells[${col}].dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true, pointerId: 3, clientX: r.left + 1, clientY: r.top + 6 }));
        window.dispatchEvent(new PointerEvent('pointerup', {
          bubbles: true, pointerId: 3, clientX: r.left + 1, clientY: r.top + 6 }));
      })()`);
      const menu = (id) => cdp.evaluate(
        `document.getElementById('file-menu-toggle').click(); document.getElementById('${id}').click()`);
      const clipCount = () => cdp.evaluate(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip').length`);
      const drawnCols = () => cdp.evaluate(
        `JSON.stringify([...document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit')]
           .map(h => parseFloat(h.style.left) / 16).sort((a, b) => a - b))`);
      const savedClips = () => cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find(t => t.kind === 'rhythm').id;
        return JSON.stringify(d.tracks[id].map(c => ({
          start: c.start, len: c.len, source: c.source,
          notes: c.notes.map(n => n.start).sort((a, b) => a - b) })));
      })()`);
      // Waits for the draft to *change* from a snapshot taken before the
      // action, rather than for a particular value. Waiting for a value is
      // how this step first went wrong: "one clip" was true of the state
      // before the split as well, so the wait returned instantly and the
      // assertion read a song two operations out of date — and waiting for
      // the *right* value instead would turn every real failure into a bare
      // timeout naming no symptom.
      const settledChange = async (prev) => {
        await waitFor(`(() => {
          const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
          if (!k) return false;
          return localStorage.getItem(k) !== ${JSON.stringify(prev)};
        })()`);
      };
      const rawDraft = () => cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        return k ? localStorage.getItem(k) : '';
      })()`);
      const settled = (n) => waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const t = d && d.trackList && d.trackList.find(t => t.kind === 'rhythm');
        return !!t && d.tracks[t.id].length === ${n};
      })()`);

      await sixHitsOnRhythm();
      // Wait for the six hits to reach the draft, not merely for "one clip" —
      // that was true at boot too, so the baseline could otherwise be captured
      // from an empty song and the round-trip comparison below would be
      // between two different things.
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const t = d && d.trackList && d.trackList.find(t => t.kind === 'rhythm');
        return !!t && window.__savedNotes(d, t.id).length === 6;
      })()`);
      const original = await savedClips();

      await seekTo(3);
      await menu('split-clip-btn');
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip').length === 2`);
      await settled(2);
      await menu('heal-clip-btn');
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip').length === 1`);
      await settled(1);
      const healed = await savedClips();
      if (healed !== original) {
        throw new Error(`split then heal must return the original clip exactly.\n  was:  ${original}\n  now:  ${healed}`);
      }

      // A gap is a silence somebody put there on purpose, so adjacency has to
      // be exact: split, pull the left clip's edge in, and healing must refuse
      // rather than quietly closing the hole.
      await seekTo(3);
      await menu('split-clip-btn');
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip').length === 2`);
      await grabTool();
      await cdp.evaluate(`(() => {
        const edge = document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip')[0]
          .querySelector('.clip-edge.end');
        const r = edge.getBoundingClientRect();
        const x = r.left + 3, y = r.top + 10;
        edge.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 31, clientX: x, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 31, clientX: x - 16, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 31, clientX: x - 16, clientY: y }));
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length === 5`);
      await menu('heal-clip-btn');
      await new Promise((r) => setTimeout(r, 250));
      if (await clipCount() !== 2) {
        throw new Error('healing across a gap must refuse — the silence between two clips is deliberate');
      }
      const spoken = await cdp.evaluate(`document.getElementById('a11y-status').textContent`);
      if (!/nothing to heal/i.test(spoken)) {
        throw new Error(`a refused heal has to say so rather than do nothing silently, announced: "${spoken}"`);
      }

      // Edited apart, the boundary decides whose copy survives on each side —
      // and healing must not change what is heard or drawn.
      await fresh();
      await sixHitsOnRhythm();
      await seekTo(3);
      await menu('split-clip-btn');
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip').length === 2`);
      await cdp.evaluate(`document.querySelector('[data-tool="eraser"]').click()`);
      await new Promise((r) => setTimeout(r, 150));
      // Erase inside the *right* clip's range, not the left's. In the left's,
      // that clip's material happens to coincide with the correct answer, so
      // "take the whole left clip" and "take each side's own" produce the same
      // result and the boundary rule goes untested — which is exactly how a
      // first version of this step passed against a build that ignored the
      // boundary entirely. Column 4 belongs to the right clip, whose copy is
      // current there while the left clip's hidden copy is stale.
      await cdp.evaluate(`(() => {
        const hits = [...document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit')];
        hits.sort((a, b) => parseFloat(a.style.left) - parseFloat(b.style.left));
        hits[4].click();
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length === 5`);
      const beforeHeal = await drawnCols();
      const draftBeforeHeal = await rawDraft();
      await menu('heal-clip-btn');
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip').length === 1`);
      const afterHeal = await drawnCols();
      if (afterHeal !== beforeHeal) {
        throw new Error(`healing must not change what is drawn.\n  before: ${beforeHeal}\n  after:  ${afterHeal}`);
      }
      await settledChange(draftBeforeHeal);
      const merged = JSON.parse(await savedClips());
      if (JSON.stringify(merged[0].notes) !== JSON.stringify([0, 1, 2, 3, 5])) {
        throw new Error(`each side's own copy should survive on its own side of the boundary, got ${JSON.stringify(merged)}`);
      }
    });

    step('Clips: a recorded take becomes its own clip, and takes the ground it lands on', async () => {
      await fresh();
      // Phase 7, on the Pro Tools reading: a pass becomes a clip of its own,
      // and where it lands on occupied ground the old clips get out of the way
      // rather than sounding underneath it.
      // Put real material on the track first. It gives the take occupied
      // ground to land on — which is the case worth testing — and it is also
      // what puts a draft in localStorage at all: a freshly loaded page has
      // not autosaved, so reading the baseline before any edit finds nothing.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`(() => {
        for (let i = 0; i < 8; i++) {
          const t = [...document.querySelectorAll('.track')].find(t => (t.querySelector('.th-name') || {}).textContent === 'Bass');
          const lane = t.querySelector('.lane');
          const r = lane.getBoundingClientRect();
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true,
            clientX: r.left + 4 + i * 16, clientY: r.top + 40 }));
        }
      })()`);
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const t = d && d.trackList && d.trackList.find(t => t.name === 'Bass');
        return !!t && window.__savedNotes(d, t.id).length === 8;
      })()`);

      const armBass = `(() => {
        const t = [...document.querySelectorAll('.track')].find((t) => (t.querySelector('.th-name') || {}).textContent === 'Bass');
        [...t.querySelectorAll('.th-btns button')].find((b) => b.textContent === 'R').click();
      })()`;
      await cdp.evaluate(armBass);
      await waitFor(`document.querySelectorAll('.th-btns button.r.on').length === 1`);
      const key = (code, type) => cdp.evaluate(
        `window.dispatchEvent(new KeyboardEvent(${JSON.stringify(type)}, { code: ${JSON.stringify(code)}, bubbles: true }))`);
      const bassClips = () => cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        const d = JSON.parse(localStorage.getItem(k));
        const id = (d.trackList.find(t => t.name === 'Bass') || {}).id;
        return JSON.stringify((d.tracks[id] || []).map(c => ({
          start: c.start, len: c.len, source: c.source, held: c.notes.length })));
      })()`);
      const rawDraft = () => cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        return k ? localStorage.getItem(k) : '';
      })()`);
      const recordPass = async (play, atCol = null) => {
        if (atCol == null) await cdp.evaluate(`document.getElementById('rtz').click()`);
        else await cdp.evaluate(`(() => {
          const cells = [...document.querySelectorAll('.ruler-cell')];
          const cell = cells[${atCol}];
          const r = cell.getBoundingClientRect();
          cell.dispatchEvent(new PointerEvent('pointerdown', {
            bubbles: true, pointerId: 41, clientX: r.left + 1, clientY: r.top + 6 }));
          window.dispatchEvent(new PointerEvent('pointerup', {
            bubbles: true, pointerId: 41, clientX: r.left + 1, clientY: r.top + 6 }));
        })()`);
        await cdp.evaluate(`document.getElementById('record-btn').click()`);
        await waitFor(`document.body.classList.contains('counting-in')`, 3000);
        await waitFor(`document.body.classList.contains('playing')`, 8000);
        if (play) {
          for (const code of ['KeyZ', 'KeyX', 'KeyC']) {
            await key(code, 'keydown');
            await new Promise((r) => setTimeout(r, 240));
            await key(code, 'keyup');
            await new Promise((r) => setTimeout(r, 60));
          }
        } else {
          await new Promise((r) => setTimeout(r, 500));
        }
        await cdp.evaluate(`document.getElementById('stop').click()`);
        await new Promise((r) => setTimeout(r, 600));
      };

      // A pass that captured nothing must not claim any timeline. This is why
      // a take is gathered when the pass *ends*: a clip opened on hitting
      // record would have shoved the rest of the track aside before a single
      // note was played.
      const before = JSON.parse(await bassClips());
      const priorSources = new Set(before.map(c => c.source));
      await recordPass(false);
      const afterSilence = JSON.parse(await bassClips());
      if (JSON.stringify(afterSilence) !== JSON.stringify(before)) {
        throw new Error(`recording nothing must leave the track alone.\n  was: ${JSON.stringify(before)}\n  now: ${JSON.stringify(afterSilence)}`);
      }

      // A real pass becomes a clip of its own, with its own source.
      const draftBeforeTake = await rawDraft();
      await recordPass(true);
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        return localStorage.getItem(k) !== ${JSON.stringify(draftBeforeTake)};
      })()`);
      const afterTake = JSON.parse(await bassClips());
      // A take is identified by its *source*, not by holding material: the
      // displaced remnant of what was there holds its own eight notes too, so
      // "the clip with notes in it" matches both. A first version of this
      // assertion used exactly that and reported the correct behaviour as a
      // failure.
      const takes = afterTake.filter(c => !priorSources.has(c.source));
      if (takes.length !== 1) {
        throw new Error(`the pass should have become exactly one new clip, got ${JSON.stringify(afterTake)}`);
      }
      if (afterTake.length < 2) {
        throw new Error(`the take should sit beside what was there, not replace the track, got ${JSON.stringify(afterTake)}`);
      }
      const take = takes[0];
      if (take.held !== 3) {
        throw new Error(`the take's clip should hold exactly what the pass captured, got ${JSON.stringify(take)}`);
      }
      if (take.len == null || take.len <= 0) {
        throw new Error(`a take's clip must have real bounds, got ${JSON.stringify(take)}`);
      }
      // What it landed on kept its material — displaced, not deleted.
      const remnant = afterTake.filter(c => priorSources.has(c.source));
      if (!remnant.length || !remnant.some(c => c.held === 8)) {
        throw new Error(`the material the take landed on should be moved aside, not thrown away, got ${JSON.stringify(afterTake)}`);
      }

      // Clips never overlap on a track — the invariant every phase shares.
      const noOverlap = (list, label) => {
        const sorted = [...list].sort((a, b) => a.start - b.start);
        for (let i = 0; i < sorted.length - 1; i++) {
          const end = sorted[i].len == null ? Infinity : sorted[i].start + sorted[i].len;
          if (end > sorted[i + 1].start) {
            throw new Error(`${label}: clips must not overlap, got ${JSON.stringify(sorted)}`);
          }
        }
      };
      noOverlap(afterTake, 'after one take');

      // A second pass over the same ground displaces the first rather than
      // layering under it. Nothing may still be covering the new take.
      const draftBeforeSecond = await rawDraft();
      await recordPass(true);
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        return localStorage.getItem(k) !== ${JSON.stringify(draftBeforeSecond)};
      })()`);
      const afterSecond = JSON.parse(await bassClips());
      noOverlap(afterSecond, 'after two takes');
      const known = new Set([...priorSources, take.source]);
      const second = afterSecond.filter(c => !known.has(c.source));
      if (second.length !== 1) {
        throw new Error(`the second pass is its own clip, not the first one grown, got ${JSON.stringify(afterSecond)}`);
      }
      // Whatever is left of the first take must be out of the second's way —
      // taking the ground is the whole point of the Pro Tools reading.
      const firstLeft = afterSecond.filter(c => c.source === take.source);
      const s2 = second[0], s2end = s2.len == null ? Infinity : s2.start + s2.len;
      for (const c of firstLeft) {
        const e = c.len == null ? Infinity : c.start + c.len;
        if (c.start < s2end && e > s2.start) {
          throw new Error(`the earlier take must give up the ground, got ${JSON.stringify(afterSecond)}`);
        }
      }

      // A take landing in the *middle* of a clip splits it around itself.
      // Both passes above started at column 0, so they only ever trimmed a
      // clip's start — the branch that splits, and the one that trims a
      // clip's end, went unexercised and an injection into them proved
      // nothing. Punching in partway covers them.
      const draftBeforeThird = await rawDraft();
      const midSources = new Set(afterSecond.map(c => c.source));
      await recordPass(true, 12);
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        return localStorage.getItem(k) !== ${JSON.stringify(draftBeforeThird)};
      })()`);
      const afterThird = JSON.parse(await bassClips());
      noOverlap(afterThird, 'after a punch-in');
      const third = afterThird.filter(c => !midSources.has(c.source));
      if (third.length !== 1) {
        throw new Error(`a punched-in pass is one new clip, got ${JSON.stringify(afterThird)}`);
      }
      const t3 = third[0];
      const before3 = afterThird.filter(c => midSources.has(c.source) && c.start < t3.start);
      const after3 = afterThird.filter(c => midSources.has(c.source) && c.start >= t3.start + t3.len);
      if (!before3.length || !after3.length) {
        throw new Error(`a clip the take lands inside is split around it, leaving material either side, got ${JSON.stringify(afterThird)}`);
      }
    });

    step('Clips: a block is drawn in its own track\'s colour, as a wash rather than the colour', async () => {
      await fresh();
      await waitFor(`!!document.querySelector('.track[data-kind] .lane .clip')`);
      // One track, one colour (TODO.md, the Pro Tools reading). The claim is
      // not "the block is coloured" but "it is coloured *the same as its own
      // track*", so every row is compared against the one place that colour
      // already shows in text: the track's name in its header, which
      // renderTracks() paints from trackColor(). A block reading its colour
      // from anywhere else — the active track, the first track, the grey
      // trackColor() falls back to — passes any check that only asks whether
      // it is coloured at all.
      const rows = JSON.parse(await cdp.evaluate(`JSON.stringify(
        [...document.querySelectorAll('.track[data-kind]')].map(row => {
          const clip = row.querySelector('.lane .clip');
          const name = row.querySelector('.th-name');
          const cs = clip && getComputedStyle(clip);
          return {
            track: name ? name.textContent : '',
            ink: name ? getComputedStyle(name).color : '',
            label: clip ? clip.dataset.label || '' : '',
            body: cs ? cs.backgroundColor : '',
            edge: cs ? cs.borderLeftColor : '',
            cap: cs ? cs.boxShadow : '',
            text: clip ? getComputedStyle(clip, '::before').color : '',
          };
        }))`));
      if (rows.length < 5) throw new Error(`expected the starter layout's lanes, got ${rows.length}`);
      // A computed colour to {rgb, a}. Two spellings have to come out the same:
      // an inline `#rrggbb` computes to `rgb(47, 243, 255)`, while a color-mix()
      // computes to `color(srgb 0.184314 0.952941 1 / 0.07)` — 0..1 floats in a
      // different function — so comparing the strings would report every track
      // as mismatched no matter what the colours were. Channels are rounded to
      // 0..255 on both paths and compared there.
      //
      // color-mix(in srgb, C n%, transparent) resolves to C's own channels at
      // alpha n/100: the mix is with a fully transparent black, so
      // un-premultiplying gives C back exactly. That is what makes "the same
      // colour as the name, at a fraction of its alpha" an exact comparison
      // rather than an eyeballed one.
      const rgba = (s) => {
        const srgb = /^color\(srgb ([^)]+)\)/.exec(s || '');
        const legacy = /^rgba?\(([^)]+)\)/.exec(s || '');
        if (!srgb && !legacy) return null;
        const p = (srgb ? srgb[1] : legacy[1]).split(/[\s,/]+/).filter(Boolean).map(parseFloat);
        const scale = srgb ? 255 : 1;
        return { rgb: p.slice(0, 3).map(v => Math.round(v * scale)).join(','), a: p.length > 3 ? p[3] : 1 };
      };
      for (const r of rows) {
        const ink = rgba(r.ink), body = rgba(r.body), edge = rgba(r.edge), text = rgba(r.text);
        if (!ink || !body) throw new Error(`could not read the colours of ${JSON.stringify(r)}`);
        if (!r.label) throw new Error(`expected a labelled whole-song clip on ${r.track}, got ${JSON.stringify(r)}`);
        for (const [what, got] of [['body', body], ['edge', edge], ['label', text]]) {
          if (!got || got.rgb !== ink.rgb) {
            throw new Error(`the clip ${what} on ${r.track} should be that track's own colour ${r.ink}, got ${JSON.stringify(r)}`);
          }
        }
        // A wash, not the colour. The notes sitting on top of the block already
        // carry this hue at full strength, so a body anywhere near it would
        // compete with its own contents — which is the whole design question
        // the TODO entry said had to be settled before colouring anything.
        if (!(body.a > 0.02 && body.a < 0.15)) {
          throw new Error(`the clip body must stay a wash of ${r.ink}, got alpha ${body.a} on ${r.track}`);
        }
        // And the edges stay drawn harder than the body, the rule that was
        // already true in white: they are what trimming and splitting grab.
        if (!(edge.a > body.a * 2)) {
          throw new Error(`the clip edge should read harder than its body, got ${edge.a} vs ${body.a} on ${r.track}`);
        }
        if (!(text.a > body.a * 2)) {
          throw new Error(`the clip label should read harder than its body, got ${text.a} vs ${body.a} on ${r.track}`);
        }
        // The top cap is an inset shadow rather than a child element, so it is
        // the one piece of the block a colour change can silently miss.
        const cap = rgba(r.cap);
        if (!cap || cap.rgb !== ink.rgb) {
          throw new Error(`the clip's top cap should follow the track's colour, got ${r.cap} on ${r.track}`);
        }
      }
      // The premise the loop above rests on, asserted rather than assumed: if
      // the starter tracks ever came out one colour, every per-row equality
      // check would still pass while the lanes showed a single wash and the
      // feature did nothing. Same trap as .every() on an empty list — check the
      // values are there before checking a property of them.
      const inks = new Set(rows.map(r => r.ink));
      const bodies = new Set(rows.map(r => r.body));
      if (inks.size < 3) throw new Error(`expected the starter tracks to differ in colour, got ${[...inks]}`);
      if (bodies.size !== inks.size) {
        throw new Error(`each distinct track colour should give a distinct wash, got ${[...bodies]} for ${[...inks]}`);
      }
    });

    step('Row reuse: untouched rows are kept, and everything a row draws still rebuilds it', async () => {
      await fresh();
      // The step DESIGN.md B.4 demands before the row-reuse work can be
      // defended, and it has to assert *both* halves. Half a step here is
      // worse than none: "rows are reused" alone passes a build that never
      // updates anything, and "rows rebuild" alone passes a build that reuses
      // nothing and has simply not made the change.
      //
      // A rebuild is detected by element *identity* across renders, not by a
      // tag: a reused row is the same element, so a marker survives on it and
      // proves nothing. Stashing the nodes and comparing with === is what
      // distinguishes them.
      const stash = () => cdp.evaluate(`(() => {
        window.__rows = [...document.querySelectorAll('#tracks > .track')];
        return window.__rows.length;
      })()`);
      // Returns, per row index, whether that element survived the render.
      const kept = () => cdp.evaluate(`JSON.stringify(
        [...document.querySelectorAll('#tracks > .track')].map((el, i) => el === window.__rows[i]))`);
      const rowIndexOf = (name) => cdp.evaluate(
        `[...document.querySelectorAll('#tracks > .track')].findIndex(
           el => (el.querySelector('.th-name') || {}).textContent === ${JSON.stringify(name)})`);

      // Collapse state is remembered per browser, so a previous run of this
      // step leaves rows folded and fresh() restores them that way — the same
      // cross-run contamination the metronome once caused. Expand everything
      // first, and fold nothing permanently at the end.
      const expandAll = () => cdp.evaluate(`(() => {
        for (const t of document.querySelectorAll('#tracks > .track.collapsed')) {
          const b = t.querySelector('.th-collapse');
          if (b) b.click();
        }
      })()`);
      await expandAll();
      await new Promise((r) => setTimeout(r, 200));

      const n = await stash();
      if (n < 5) throw new Error(`expected the starter layout's rows, got ${n}`);
      const bassRow = await rowIndexOf('Bass');
      if (bassRow < 0) throw new Error('could not find the Bass row');

      // Both halves are asserted by the same mutation rather than separately,
      // which is stronger: a track-local change has to rebuild the row that
      // draws it *and* leave every other row exactly where it was. Asserting
      // only the first passes a build that reuses nothing and has therefore
      // not made this change at all; asserting only the second passes a build
      // that never updates anything.
      //
      // (An earlier version tried "a render that changes nothing keeps every
      // row" as its first half, driven by a zoom in followed by a zoom out.
      // That is two renders that each change something and happen to end where
      // they started — it rebuilt every row and said so.)
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      const onBass = (expr) => `(() => {
        const t = [...document.querySelectorAll('#tracks > .track')][${bassRow}];
        ${expr}
      })()`;
      const mutations = [
        ['mute', true, onBass(`[...t.querySelectorAll('.th-btns button')].find(b => b.textContent === 'M').click();`)],
        // Solo is deliberately not local: audible() reads anySolo(), so soloing
        // one track changes how every other row draws itself.
        ['solo', false, onBass(`[...t.querySelectorAll('.th-btns button')].find(b => b.textContent === 'S').click();`)],
        // Activating is not local either — the row that *was* active loses its
        // class and has to be rebuilt too. Done before arming on purpose:
        // setRecTrack() activates as well ("you are about to type into this
        // track"), so arming an already-active track is the local case, and
        // arming a different one would legitimately touch two rows.
        // A real mousedown on the header, not a click on .th-name: the header
        // activates on mousedown and excludes .th-name from that guard on
        // purpose (double-click renames it, and a render on the first mousedown
        // would replace the span before the second click landed).
        ['activate', false, onBass(`t.querySelector('.track-header').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));`)],
        ['arm', true, onBass(`[...t.querySelectorAll('.th-btns button')].find(b => b.textContent === 'R').click();`)],
        // Volume is deliberately absent from this list. Its slider writes
        // state.gains and updates its own readout without calling render() at
        // all, so a drag does not pay for a rebuild — there is nothing here for
        // row reuse to get right. `gains` is still in the signature, because
        // undo and song loading change it *and* render.
        ['a placed note', true, onBass(`const l = t.querySelector('.lane'); const r = l.getBoundingClientRect();
           l.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 20, clientY: r.top + 40 }));`)],
        // Last of the row-local ones: collapsing hides the lane, so anything
        // reaching for it has to have run already.
        ['collapse', true, onBass(`t.querySelector('.th-collapse').click();`)],
        ['the grid', false, `(() => {
           const g = document.getElementById('grid-select');
           g.value = [...g.options].map(o => o.value).find(v => v !== g.value);
           g.dispatchEvent(new Event('change', { bubbles: true }));
         })()`],
        ['the zoom', false, `document.getElementById('zoom-in').click();`],
        // The resize handle on a note is drawn only in Grab mode, so the tool
        // is an input a row draws from. Found by the bundled audit during a
        // code review: no other mutation here switches tools *without* also
        // changing the selection, so the gap hid behind a rebuild it did not
        // cause.
        ['the tool', false, `document.querySelector('[data-tool="grab"]').click();`],
      ];
      for (const [what, local, expr] of mutations) {
        await stash();
        await cdp.evaluate(expr);
        await new Promise((r) => setTimeout(r, 220));
        const after = JSON.parse(await kept());
        if (after.length !== n) throw new Error(`${what} changed the row count, which none of these should: ${after.length}`);
        if (after[bassRow] !== false) {
          throw new Error(`changing ${what} must rebuild the row that draws it, kept = ${JSON.stringify(after)}`);
        }
        if (local) {
          const others = after.filter((_, i) => i !== bassRow);
          if (others.some(k => !k)) {
            throw new Error(`changing ${what} on one track must leave the other rows in place, kept = ${JSON.stringify(after)}`);
          }
        }
      }

      // Leave nothing folded behind, for the same reason it had to be undone
      // at the start.
      await expandAll();

      // And the fourth condition, which is not about values at all: undo and
      // song loading replace note objects with equal-valued copies, and a row
      // whose listeners close over the old ones goes on pointing at objects no
      // longer in the song. Nothing throws — clicks simply stop landing — so
      // this is asserted here rather than trusted.
      await fresh();
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      const leadRow = await rowIndexOf('Lead');
      const place = (row, x) => cdp.evaluate(`(() => {
        const t = [...document.querySelectorAll('#tracks > .track')][${row}];
        const l = t.querySelector('.lane'); const r = l.getBoundingClientRect();
        l.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + ${x}, clientY: r.top + 40 }));
      })()`);
      await place(leadRow, 20);
      await waitFor(`document.querySelectorAll('#tracks > .track')[${leadRow}].querySelectorAll('.note').length === 1`);
      // Past commitHistory()'s 400 ms debounce, so the two placements become
      // two undo steps rather than one. Coalesced, the undo below removes the
      // Lead note as well — Lead's *values* then change and the row rebuilds
      // for an ordinary reason, which is not what this is asking about. A
      // first version of this did exactly that and reported the identity
      // check as covered when it was not.
      await new Promise((r) => setTimeout(r, 700));
      const bass2 = await rowIndexOf('Bass');
      await place(bass2, 20);
      await waitFor(`document.querySelectorAll('#tracks > .track')[${bass2}].querySelectorAll('.note').length === 1`);
      // Let the undo checkpoint settle, then undo the Bass note. That restores
      // state.tracks wholesale from JSON, so the *Lead* row's notes are now
      // different objects holding identical values.
      await new Promise((r) => setTimeout(r, 700));
      await stash();
      await cdp.evaluate(`document.getElementById('undo-btn').click()`);
      await waitFor(`document.querySelectorAll('#tracks > .track')[${bass2}].querySelectorAll('.note').length === 0`);
      const afterUndo = JSON.parse(await kept());
      if (afterUndo[leadRow] !== false) {
        throw new Error(
          'an undo replaces every note object with an equal-valued copy, so a row whose values did not change ' +
          'must still be rebuilt — otherwise its handlers keep pointing at objects no longer in the song. ' +
          `kept = ${JSON.stringify(afterUndo)}`);
      }
    });

    step('Row reuse: closing an extra lane keeps every other row', async () => {
      await fresh();
      // A code review found this the day row reuse landed, and it is as bad as
      // it sounds: the reconcile paired a static snapshot of #tracks against
      // the wanted list by index and called replaceWith(), which *moves* an
      // already-attached node — so from the first shrink onwards the snapshot
      // no longer described where anything was, and the loop deleted the rows
      // it had just relocated. Five tracks became one. Growth was safe (it ends
      // in appends), which is why nothing else in the suite noticed.
      const rows = () => cdp.evaluate(`document.querySelectorAll('#tracks > .track').length`);
      const before = await rows();
      if (before < 5) throw new Error(`expected the starter layout, got ${before}`);
      const toggleVelOnFirst = () => cdp.evaluate(`(() => {
        const t = document.querySelectorAll('#tracks > .track')[0];
        [...t.querySelectorAll('button')].find(b => b.textContent.trim() === 'Note').click();
      })()`);
      // The first track, not the last: closing the last row's extra lane only
      // ever removes from the end, which the broken version handled fine.
      await toggleVelOnFirst();
      await waitFor(`document.querySelectorAll('#tracks > .track').length === ${before + 1}`);
      await toggleVelOnFirst();
      await new Promise((r) => setTimeout(r, 250));
      const after = await rows();
      if (after !== before) {
        throw new Error(`closing an extra lane must leave the other rows alone: ${before} rows before, ${after} after`);
      }
    });

    step('Clips: an operation that copies the material drops the selection with it', async () => {
      await fresh();
      // Also from that review. splitClipAt() hands each half a *copy* of the
      // material, but state.selected and state.multiSelected hold the item
      // objects themselves — so after a split they name objects no longer in
      // the song. A nudge then moved the ghosts back in alongside the copies:
      // two selected notes became four.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`(() => {
        for (let i = 0; i < 2; i++) {
          const lane = document.querySelector('.track[data-kind="rhythm"] .lane');
          const r = lane.getBoundingClientRect();
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true,
            clientX: r.left + 4 + i * 16, clientY: r.top + 8 }));
        }
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length === 2`);
      // Select both, then split between them and nudge.
      await cdp.evaluate(`(() => {
        for (const h of document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit')) {
          h.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
        }
      })()`);
      await new Promise((r) => setTimeout(r, 150));
      await cdp.evaluate(`(() => {
        const cells = [...document.querySelectorAll('.ruler-cell')];
        const r = cells[4].getBoundingClientRect();
        cells[4].dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true, pointerId: 3, clientX: r.left + 1, clientY: r.top + 6 }));
        window.dispatchEvent(new PointerEvent('pointerup', {
          bubbles: true, pointerId: 3, clientX: r.left + 1, clientY: r.top + 6 }));
      })()`);
      await cdp.evaluate(`document.getElementById('file-menu-toggle').click();
                          document.getElementById('split-clip-btn').click()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip').length === 2`);
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
      await new Promise((r) => setTimeout(r, 300));
      const hits = await cdp.evaluate(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length`);
      if (hits !== 2) {
        throw new Error(`nudging after a split must not resurrect the pre-copy objects — expected 2 hits, got ${hits}`);
      }
    });

    step('Clips: a note placed in a gap between clips is audible, not filed out of sight', async () => {
      await fresh();
      // Third from the review. setTrackNotes() filed an item that no window
      // covers into the last clip without growing that clip, so trackNotes()
      // never returned it again: placing a note in a gap looked like the click
      // had not registered at all, while the note sat in the file unreachable.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`(() => {
        for (let i = 0; i < 6; i++) {
          const lane = document.querySelector('.track[data-kind="rhythm"] .lane');
          const r = lane.getBoundingClientRect();
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true,
            clientX: r.left + 4 + i * 16, clientY: r.top + 8 }));
        }
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length === 6`);
      await cdp.evaluate(`(() => {
        const cells = [...document.querySelectorAll('.ruler-cell')];
        const r = cells[3].getBoundingClientRect();
        cells[3].dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true, pointerId: 3, clientX: r.left + 1, clientY: r.top + 6 }));
        window.dispatchEvent(new PointerEvent('pointerup', {
          bubbles: true, pointerId: 3, clientX: r.left + 1, clientY: r.top + 6 }));
      })()`);
      await cdp.evaluate(`document.getElementById('file-menu-toggle').click();
                          document.getElementById('split-clip-btn').click()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip').length === 2`);
      // Open a gap by pulling the second clip's start to the right.
      await grabTool();
      await cdp.evaluate(`(() => {
        const edge = document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip')[1]
          .querySelector('.clip-edge.start');
        const r = edge.getBoundingClientRect();
        const x = r.left + 3, y = r.top + 10;
        edge.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 51, clientX: x, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 51, clientX: x + 2 * 16, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 51, clientX: x + 2 * 16, clientY: y }));
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length === 4`);
      // Back to the pen. grabTool() leaves the tool held, and the lane's click
      // handler returns early under anything but Pen — so without this the
      // placement below silently does nothing and the step reports the bug it
      // is meant to catch. Handing the tool back was missed when clip handles
      // were gated on Grab, because this is the one clip step that drags a
      // handle *and* then places something.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await new Promise((r) => setTimeout(r, 150));
      const before = await cdp.evaluate(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length`);
      // Place a hit inside the gap, on a drum row nothing else uses.
      await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-kind="rhythm"] .lane');
        const r = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true,
          clientX: r.left + 4 * 16 + 4, clientY: r.top + 60 }));
      })()`);
      await new Promise((r) => setTimeout(r, 300));
      const after = await cdp.evaluate(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length`);
      if (after !== before + 1) {
        throw new Error(`a hit placed in a gap between clips must be drawn and sounding, went ${before} -> ${after}`);
      }
    });

    step('Clips: trimming a selected item out of view lets go of it', async () => {
      await fresh();
      // From the drift hunt. The selection holds the item *object*, so once a
      // trim closes the window on it the object is no longer in trackNotes() —
      // and nothing reconciled after a trim. Delete then silently removed
      // nothing and the arrow keys moved hidden material under a closed window.
      // The predicate was wrong, not just the call site: "did we copy?" misses
      // trimming entirely, where "is it still in the song?" catches both.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`(() => {
        for (let i = 0; i < 6; i++) {
          const lane = document.querySelector('.track[data-kind="rhythm"] .lane');
          const r = lane.getBoundingClientRect();
          lane.dispatchEvent(new MouseEvent('click', { bubbles: true,
            clientX: r.left + 4 + i * 16, clientY: r.top + 8 }));
        }
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length === 6`);
      await cdp.evaluate(`(() => {
        const cells = [...document.querySelectorAll('.ruler-cell')];
        const r = cells[3].getBoundingClientRect();
        cells[3].dispatchEvent(new PointerEvent('pointerdown', {
          bubbles: true, pointerId: 3, clientX: r.left + 1, clientY: r.top + 6 }));
        window.dispatchEvent(new PointerEvent('pointerup', {
          bubbles: true, pointerId: 3, clientX: r.left + 1, clientY: r.top + 6 }));
      })()`);
      await cdp.evaluate(`document.getElementById('file-menu-toggle').click();
                          document.getElementById('split-clip-btn').click()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip').length === 2`);
      // Select the last hit, then trim the right clip's end past it.
      await cdp.evaluate(`(() => {
        const hits = [...document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit')];
        hits.sort((a, b) => parseFloat(a.style.left) - parseFloat(b.style.left));
        hits[hits.length - 1].click();
      })()`);
      await waitFor(`!!document.querySelector('.track[data-kind="rhythm"] .lane .hit.selected')`);
      await grabTool();
      await cdp.evaluate(`(() => {
        const edge = document.querySelectorAll('.track[data-kind="rhythm"] .lane .clip')[1]
          .querySelector('.clip-edge.end');
        const r = edge.getBoundingClientRect();
        const x = r.left + 3, y = r.top + 10;
        edge.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 61, clientX: x, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 61, clientX: r.left - 100 * 16, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 61, clientX: r.left - 100 * 16, clientY: y }));
      })()`);
      await new Promise((r) => setTimeout(r, 300));
      const drawn = await cdp.evaluate(`document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length`);
      if (drawn >= 6) throw new Error(`the trim should have hidden something, still ${drawn} hits`);

      // Asserted through what a stale selection *does*, not through the DOM: a
      // hidden item is not drawn at all, so counting `.hit.selected` is zero
      // either way and proves nothing. A first version of this checked exactly
      // that and passed against the unreconciled build. The real symptom is
      // that arrow keys go on nudging the item nobody can see.
      const saved = () => cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        const d = JSON.parse(localStorage.getItem(k));
        const id = d.trackList.find(t => t.kind === 'rhythm').id;
        return JSON.stringify(d.tracks[id].map(c => c.notes.map(n => n.start).sort((a, b) => a - b)));
      })()`);
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const t = d && d.trackList && d.trackList.find(t => t.kind === 'rhythm');
        return !!t && d.tracks[t.id].length === 2 && d.tracks[t.id][1].len != null;
      })()`);
      const beforeNudge = await saved();
      for (let i = 0; i < 3; i++) {
        await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
        await new Promise((r) => setTimeout(r, 80));
      }
      await new Promise((r) => setTimeout(r, 600));
      const afterNudge = await saved();
      if (afterNudge !== beforeNudge) {
        throw new Error(`arrow keys must not move material a closed window is hiding.\n  before: ${beforeNudge}\n  after:  ${afterNudge}`);
      }
    });

    step('Hard sync: live playback uses the worklet, not the sawtooth fallback', async () => {
      // The offline render awaits the worklet module (renderSongToWav's
      // Promise.all), so the Waveforms step above already proves the processor
      // works — a fallback there would make `sync` hash identically to
      // `sawtooth` and fail its distinctness check.
      //
      // Live playback does not await. The fallback is deliberate and has to
      // stay (a source cannot be bypassed while it loads the way an insert
      // can), but a fallback that becomes permanent — a renamed file, a bad
      // path, a service worker that never cached it — would be inaudible as a
      // bug: the track would simply play a sawtooth forever. So this asks the
      // live graph directly.
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `
          (() => {
            window.__worklets = [];
            const Real = window.AudioWorkletNode;
            if (!Real) return;
            window.AudioWorkletNode = function (ctx, name, opts) {
              window.__worklets.push(name);
              return new Real(ctx, name, opts);
            };
            window.AudioWorkletNode.prototype = Real.prototype;
          })();
        `,
      });
      await fresh();
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      // Put the Lead track on Hard sync through the picker the user uses.
      await cdp.evaluate(`document.querySelector('.track[data-kind="pitch"] .th-osc-trigger').click()`);
      await waitFor(`!!document.querySelector('#floating-layer [role="option"]')`);
      await cdp.evaluate(`(() => {
        const opt = [...document.querySelectorAll('#floating-layer [role="option"]')]
          .find(o => /hard sync/i.test(o.textContent));
        if (!opt) throw new Error('no Hard sync option in the waveform picker');
        opt.click();
      })()`);
      await new Promise((r) => setTimeout(r, 200));
      await cdp.evaluate(`(() => {
        const lane = document.querySelector('.track[data-kind="pitch"] .lane');
        const r = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 8, clientY: r.top + 40 }));
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="pitch"] .lane .note').length === 1`);
      await cdp.evaluate(`document.getElementById('play').click()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);
      // The module load is a promise; give it a moment, then look for a note
      // that actually used it.
      await waitFor(`(window.__worklets || []).includes('hardsync-processor')`, 6000).catch(() => {
        throw new Error(
          'a Hard sync track played without ever constructing the hardsync worklet — ' +
          'the fallback has become permanent, which is silent: it just plays a sawtooth');
      });
      await cdp.evaluate(`document.getElementById('stop').click()`);
    });

    step('SID rates: arpeggio speed and the sync sweep reach the audio and the file', async () => {
      await fresh();
      // Both are per-track voice settings in SPARSE_TRACK_MAPS, so the rule
      // that matters is the one every entry there follows: absent means the
      // default, and a track that never touched them serialises without the
      // keys and sounds exactly as it did before they existed.
      const openEnv = () => cdp.evaluate(`(() => {
        const head = document.querySelectorAll('.track[data-kind="pitch"] .track-header')[0];
        [...head.querySelectorAll('.th-tool-btn')].find(b => /Env/.test(b.textContent)).click();
      })()`);
      const saved = () => cdp.evaluate(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return '{}';
        const d = JSON.parse(localStorage.getItem(k));
        const id = (d.trackList.find(t => t.name === 'Lead') || {}).id;
        return JSON.stringify({ arpRate: (d.arpRate || {})[id] ?? null, sync: (d.sync || {})[id] ?? null });
      })()`);
      const slider = (label) => `[...document.querySelectorAll('.adsr-lane-el .adsr-field')]
        .find(f => f.querySelector('.adsr-label').textContent === ${JSON.stringify(label)})
        .querySelector('input[type=range]')`;

      await openEnv();
      await waitFor(`!!document.querySelector('.adsr-lane-el .mfx-cap')`);

      // Untouched: neither key is in the file at all.
      // Loose equality on purpose: a page nobody has edited has not autosaved
      // at all, so both read as undefined rather than null. Both mean absent,
      // which is what this asserts.
      const clean = JSON.parse(await saved());
      if (clean.arpRate != null || clean.sync != null) {
        throw new Error(`an untouched track must carry neither key — absent is the default: ${JSON.stringify(clean)}`);
      }

      // Arpeggio speed is there whatever the waveform is.
      await cdp.evaluate(`(() => { const s = ${slider('Speed')}; s.value = 50;
        s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const id = (d.trackList.find(t => t.name === 'Lead') || {}).id;
        return Math.abs(((d.arpRate || {})[id] || 0) - 0.02) < 1e-9;
      })()`);
      // Dragged back to the default position it clears rather than storing
      // 1/33, so a track put back is byte-identical to one never touched.
      await cdp.evaluate(`(() => { const s = ${slider('Speed')}; s.value = 33;
        s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const id = (d.trackList.find(t => t.name === 'Lead') || {}).id;
        return (d.arpRate || {})[id] == null;
      })()`);

      // Sweep belongs to hard sync alone. Checked on an **FM** track, not the
      // square one it starts as: the field sits inside the modulator group,
      // which a square track does not build at all, so asking there tests a
      // guard that is already false for another reason — an injection making
      // Sweep unconditional passed against exactly that version of this check.
      const pickWave = async (re) => {
        await cdp.evaluate(`document.querySelector('.track[data-kind="pitch"] .th-osc-trigger').click()`);
        await waitFor(`!!document.querySelector('#floating-layer [role="option"]')`);
        await cdp.evaluate(`(() => {
          [...document.querySelectorAll('#floating-layer [role="option"]')]
            .find(o => ${re}.test(o.textContent)).click();
        })()`);
      };
      const hasField = (label) => cdp.evaluate(
        `[...document.querySelectorAll('.adsr-lane-el .adsr-label')].some(l => l.textContent === ${JSON.stringify(label)})`);
      await pickWave('/^FM$/');
      await waitFor(`[...document.querySelectorAll('.adsr-lane-el .adsr-label')].some(l => l.textContent === 'Depth')`);
      if (await hasField('Sweep')) throw new Error('Sweep should not be offered on an FM track — it has Depth for that job');

      await pickWave('/hard sync/i');
      await waitFor(`[...document.querySelectorAll('.adsr-lane-el .adsr-label')].some(l => l.textContent === 'Sweep')`);
      // Ratio comes with it: hard sync borrows the same modulator ratio FM and
      // ring modulation use, so the control follows the waveform.
      const hasRatio = await cdp.evaluate(
        `[...document.querySelectorAll('.adsr-lane-el .adsr-label')].some(l => l.textContent === 'Ratio')`);
      if (!hasRatio) throw new Error('a hard-sync track should offer the Ratio it actually uses');

      await cdp.evaluate(`(() => { const s = ${slider('Sweep')}; s.value = 6;
        s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const id = (d.trackList.find(t => t.name === 'Lead') || {}).id;
        return ((d.sync || {})[id] || {}).sweep === 6;
      })()`);

      // And the speed reaches the *scheduler*, not just the file. An arpeggio
      // is scheduled as one setValueAtTime per step across the note, so the
      // count of those events is the rate made observable — twice the steps at
      // twice the speed. Asserted because a version of this step that only
      // checked the stored number passed against a scheduler still reading the
      // hardcoded constant.
      // A note, at the very start so it sounds inside the window below, with an
      // arpeggio on it — without one the scheduler takes its other branch and
      // sets the pitch exactly once however fast the setting says to walk.
      await cdp.evaluate(`(() => {
        document.querySelector('[data-tool="pen"]').click();
        const lane = document.querySelector('.track[data-kind="pitch"] .lane');
        const r = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + 2, clientY: r.top + 40 }));
      })()`);
      await waitFor(`document.querySelectorAll('.track[data-kind="pitch"] .lane .note').length === 1`);

      await cdp.evaluate(`(() => {
        window.__pitchEvents = 0;
        const real = AudioParam.prototype.setValueAtTime;
        AudioParam.prototype.setValueAtTime = function (...a) { window.__pitchEvents++; return real.apply(this, a); };
      })()`);
      const stepsAt = async (hz) => {
        await cdp.evaluate(`(() => { const s = ${slider('Speed')}; s.value = ${hz};
          s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
        await new Promise((r) => setTimeout(r, 150));
        await cdp.evaluate(`window.__pitchEvents = 0; document.getElementById('play').click()`);
        await waitFor(`document.body.classList.contains('playing')`, 8000);
        await new Promise((r) => setTimeout(r, 500));
        const n = await cdp.evaluate(`window.__pitchEvents`);
        await cdp.evaluate(`document.getElementById('stop').click()`);
        await new Promise((r) => setTimeout(r, 250));
        return n;
      };
      // Baseline first, with no arpeggio on the note: the counter sees every
      // setValueAtTime, and the envelope and filter schedule the same handful
      // whatever the arpeggio does. Subtracting it is what turns the reading
      // into "steps the arpeggio scheduled" — comparing the raw totals damps a
      // fivefold difference into less than double and reads as a failure.
      const base = await stepsAt(33);
      await cdp.evaluate(`document.querySelector('.track[data-kind="pitch"] .lane .note').click()`);
      await openPalette('arp');
      await cdp.evaluate(`document.querySelector('.preset-grid button[data-arp]').click()`);
      await waitFor(`(() => {
        const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
        if (!k) return false;
        const d = JSON.parse(localStorage.getItem(k));
        const id = (d.trackList.find(t => t.name === 'Lead') || {}).id;
        const n = window.__savedNotes(d, id)[0];
        return !!(n && n.arp && n.arp.length);
      })()`);
      const slow = await stepsAt(10);
      const fast = await stepsAt(50);
      const slowSteps = slow - base, fastSteps = fast - base;
      if (!(slowSteps > 0 && fastSteps > slowSteps * 3)) {
        throw new Error(
          `the arpeggio speed must reach the scheduler, not just the file — ` +
          `baseline ${base} events, 10 Hz ${slow} (${slowSteps} stepped), 50 Hz ${fast} (${fastSteps} stepped)`);
      }
    });

    step('Rasterline: the bundled song carries the SID voices through a load', async () => {
      // The bundled-song audit is static — it reads the file and asks whether
      // every field is one the loader would accept. It cannot know whether the
      // loader then *uses* them. This is the round trip: a song on disk whose
      // lead is `sync` with a sweep, whose bass is `sawtri` and whose chord
      // voice sets arpRate, loaded through the Songs menu and played until the
      // worklet either appears or does not.
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          window.__w = [];
          const R = window.AudioWorkletNode;
          if (!R) return;
          window.AudioWorkletNode = function (c, n, o) { window.__w.push(n); return new R(c, n, o); };
          window.AudioWorkletNode.prototype = R.prototype;
        })();`,
      });
      await fresh();
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`Array.from(document.querySelectorAll('#file-menu-panel button')).find(b => b.textContent.includes('Songs')).click()`);
      await waitFor(`document.querySelectorAll('.song-item').length > 0`);
      await cdp.evaluate(`(() => {
        const row = Array.from(document.querySelectorAll('.song-item'))
          .find(r => r.querySelector('.song-title')?.textContent === 'Rasterline');
        if (!row) throw new Error('Rasterline is not offered in the Songs list');
        row.querySelector('button').click();
      })()`);
      await waitFor(`document.querySelector('#song-name-display').textContent === 'Rasterline'`);

      const waves = await cdp.evaluate(
        `JSON.stringify([...document.querySelectorAll('.th-osc-trigger')].map(t => t.textContent.replace(/[^A-Za-z+ ]/g, '').trim()))`);
      const w = JSON.parse(waves);
      for (const want of ['Saw+Tri', 'Hard sync']) {
        if (!w.some(x => x === want)) throw new Error(`the song should load a ${want} track, got ${waves}`);
      }

      // The lead enters at bar 5 on purpose — inside the first scheduling
      // chunk — so a few seconds of playback is enough to reach it. A lead
      // starting after the chunk would leave this assertion measuring silence
      // and passing for the wrong reason, which is how the song was written
      // the first time.
      await cdp.evaluate(`document.getElementById('play').click()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);
      await waitFor(`(window.__w || []).includes('hardsync-processor')`, 12000).catch(() => {
        throw new Error(
          'the song played without the hard-sync worklet — its lead fell back to a sawtooth, ' +
          'so either the waveform did not survive the load or the module did not arrive in time');
      });
      await cdp.evaluate(`document.getElementById('stop').click()`);
    });

    step('Three Voices: the song keeps to three channels and an empty kit', async () => {
      // The constraint *is* the song. A drum kit added later, or a fourth
      // tonal track, would leave it loading and sounding fine while quietly
      // ceasing to be the thing it exists to demonstrate — which is the sort
      // of change nothing else here would notice.
      await fresh();
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`Array.from(document.querySelectorAll('#file-menu-panel button')).find(b => b.textContent.includes('Songs')).click()`);
      await waitFor(`document.querySelectorAll('.song-item').length > 0`);
      await cdp.evaluate(`(() => {
        const row = Array.from(document.querySelectorAll('.song-item'))
          .find(r => r.querySelector('.song-title')?.textContent === 'Three Voices');
        if (!row) throw new Error('Three Voices is not offered in the Songs list');
        row.querySelector('button').click();
      })()`);
      await waitFor(`document.querySelector('#song-name-display').textContent === 'Three Voices'`);

      const shape = await cdp.evaluate(`JSON.stringify({
        tonal: document.querySelectorAll('#tracks > .track[data-kind="pitch"]').length,
        hits: document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length,
        sounding: [...document.querySelectorAll('#tracks > .track[data-kind="pitch"]')]
          .filter(t => t.querySelectorAll('.lane .note').length > 0).length,
      })`);
      const s = JSON.parse(shape);
      if (s.tonal !== 3) throw new Error(`a 6581 has three voices, so the song has three tonal tracks: ${shape}`);
      if (s.sounding !== 3) throw new Error(`all three voices should carry material — that is the point: ${shape}`);
      if (s.hits !== 0) throw new Error(`the kit is empty on purpose; drums are stolen from the voices: ${shape}`);
    });

    step('Inventio: Bach\'s material is complete and the bass is derived from it', async () => {
      // This one is a cover, so the assertion that matters is that the notes
      // are still the ones Bach wrote. A song file is easy to edit and a loader
      // is easy to make lossy, and either would leave the piece playing along
      // quite happily with a bar missing. The counts come from the encoding the
      // arrangement was built from, so they pin the material itself.
      await fresh();
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`Array.from(document.querySelectorAll('#file-menu-panel button')).find(b => b.textContent.includes('Songs')).click()`);
      await waitFor(`document.querySelectorAll('.song-item').length > 0`);
      await cdp.evaluate(`(() => {
        const row = Array.from(document.querySelectorAll('.song-item'))
          .find(r => r.querySelector('.song-title')?.textContent === 'Inventio');
        if (!row) throw new Error('Inventio is not offered in the Songs list');
        row.querySelector('button').click();
      })()`);
      await waitFor(`document.querySelector('#song-name-display').textContent === 'Inventio'`);

      const raw = await cdp.evaluate(`JSON.stringify((() => {
        const tracks = [...document.querySelectorAll('#tracks > .track[data-kind="pitch"]')].map(t => ({
          name: t.querySelector('.th-name').textContent,
          labels: [...t.querySelectorAll('.lane .note')].map(e => e.getAttribute('aria-label')),
        }));
        return {
          counts: Object.fromEntries(tracks.map(t => [t.name, t.labels.length])),
          hits: document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length,
          bass: (tracks.find(t => t.name === 'Bass') || { labels: [] }).labels,
          lower: (tracks.find(t => t.name === 'Lower') || { labels: [] }).labels,
        };
      })())`);
      const got = JSON.parse(raw);

      const want = { Upper: 301, Lower: 263, Bass: 92 };
      for (const [name, n] of Object.entries(want)) {
        if (got.counts[name] !== n) {
          throw new Error(`${name} should carry ${n} notes, found ${got.counts[name]}: ${JSON.stringify(got.counts)}`);
        }
      }
      if (got.hits !== 0) throw new Error(`three voices and no kit — the bass carries the kick: ${got.hits} hits`);

      // The kick is a pitch envelope on a note that is also carrying the
      // harmony, so it lands on beats 1 and 3 and nowhere else. Counted rather
      // than tested with `every`, which is true of an empty list.
      const onBeat = (label, odd) => {
        const m = label.match(/beat (\d+)/);
        return m && (Number(m[1]) % 2 === 1) === odd;
      };
      const kicks = got.bass.filter(l => onBeat(l, true));
      const offs = got.bass.filter(l => onBeat(l, false));
      if (kicks.length !== 47 || offs.length !== 45) {
        throw new Error(`bass should be 47 notes on beats 1/3 and 45 on 2/4, got ${kicks.length}/${offs.length}`);
      }
      const missing = kicks.filter(l => !l.includes('bend')).length;
      const stray = offs.filter(l => l.includes('bend')).length;
      if (missing || stray) {
        throw new Error(`the kick bend belongs on beats 1 and 3 only: ${missing} missing, ${stray} on a weak beat`);
      }

      // And it has to actually be a bass. The third voice is the lower staff
      // moved down an octave, so if the octave placement were ever dropped it
      // would double that staff at pitch and simply sound thin, with every
      // count above still correct.
      const octave = (l) => Number(l.match(/^[A-G]#?(-?\d+)/)[1]);
      const bassLow = Math.min(...got.bass.map(octave));
      const lowerLow = Math.min(...got.lower.map(octave));
      if (!(bassLow < lowerLow)) {
        throw new Error(`the bass should sit below the staff it comes from: bass octave ${bassLow}, lower ${lowerLow}`);
      }
    });

    step('The Bach set: each arrangement keeps the shape its own piece demanded', async () => {
      // Four pieces off one generator, and the things most likely to break
      // silently are the two the metre decides. A triple metre has no half-bar,
      // so its kick lands on the downbeat alone; 12/8 has a dotted-quarter beat,
      // so its bass pumps four to the bar and not twelve — get that wrong and it
      // is a machine gun that still loads, still plays and still passes a count.
      // The sinfonia is the opposite case: three real voices, so its lowest line
      // is Bach's own and carries no kick bend anywhere.
      const want = [
        { song: 'Canone', ts: '3/4', tracks: { Upper: 297, Lower: 301, Bass: 95 }, bends: 31 },
        { song: 'Dodici', ts: '12/8', tracks: { Upper: 358, Lower: 327, Bass: 76 }, bends: 35 },
        { song: 'Sinfonia Quarta', ts: '4/4', tracks: { Upper: 179, Middle: 176, Lower: 196 }, bends: 0 },
      ];
      for (const w of want) {
        await fresh();
        await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
        await cdp.evaluate(`Array.from(document.querySelectorAll('#file-menu-panel button')).find(b => b.textContent.includes('Songs')).click()`);
        await waitFor(`document.querySelectorAll('.song-item').length > 0`);
        await cdp.evaluate(`(() => {
          const row = Array.from(document.querySelectorAll('.song-item'))
            .find(r => r.querySelector('.song-title')?.textContent === ${JSON.stringify(w.song)});
          if (!row) throw new Error('not offered in the Songs list: ' + ${JSON.stringify(w.song)});
          row.querySelector('button').click();
        })()`);
        await waitFor(`document.querySelector('#song-name-display').textContent === ${JSON.stringify(w.song)}`);

        const raw = await cdp.evaluate(`JSON.stringify((() => {
          const rows = [...document.querySelectorAll('#tracks > .track[data-kind="pitch"]')];
          const labels = rows.flatMap(t => [...t.querySelectorAll('.lane .note')].map(e => e.getAttribute('aria-label')));
          return {
            counts: Object.fromEntries(rows.map(t => [t.querySelector('.th-name').textContent, t.querySelectorAll('.lane .note').length])),
            bends: labels.filter(l => l.includes('bend')).length,
            hits: document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length,
            ts: document.querySelector('#time-sig').value,
          };
        })())`);
        const got = JSON.parse(raw);
        if (got.ts !== w.ts) throw new Error(`${w.song}: metre should load as ${w.ts}, got ${got.ts}`);
        for (const [name, n] of Object.entries(w.tracks)) {
          if (got.counts[name] !== n) throw new Error(`${w.song}: ${name} should carry ${n} notes, got ${got.counts[name]}: ${JSON.stringify(got.counts)}`);
        }
        if (Object.keys(got.counts).length !== Object.keys(w.tracks).length) {
          throw new Error(`${w.song}: three tonal voices is the budget: ${JSON.stringify(got.counts)}`);
        }
        if (got.bends !== w.bends) throw new Error(`${w.song}: expected ${w.bends} kick bends, got ${got.bends}`);
        if (got.hits !== 0) throw new Error(`${w.song}: the kit is empty in every one of these: ${got.hits} hits`);
      }
    });

    step('Air: four parts reach three channels, with the inner two sharing one', async () => {
      // The Air is in four parts and a 6581 has three channels, so Violin II
      // and the viola share the third: one note carrying an arpeggio that
      // alternates between their two pitches. Flatten that and the song still
      // loads, still plays, and still passes every note count — it just quietly
      // stops carrying the inner harmony, which is the entire arrangement.
      const air = JSON.parse(fs.readFileSync(path.join(__dirname, 'songs', 'air.json'), 'utf8'));
      // air.json's own tracks are saved as clips (one clip per track here,
      // each wrapping a `notes` array), not the flat list this used to read
      // directly — the same trap savedNotesOf() exists to catch. Read raw,
      // `air.tracks.inner` is one clip object with no `.arp` of its own, so
      // this always found zero regardless of what the song actually carries.
      const arped = savedNotesOf(air, 'inner').filter((n) => n.arp && n.arp.length);
      if (arped.length !== 260) throw new Error(`the inner voice should carry 260 arpeggiated segments, has ${arped.length}`);
      // Violin II and the viola sit more than an octave apart in places, and an
      // arpeggio alternating across nineteen semitones fifty times a second is
      // a warble rather than a chord, so the step is folded into one octave.
      const widest = Math.max(...arped.flatMap((n) => n.arp));
      if (widest > 11) throw new Error(`arpeggio steps are folded into an octave; widest is ${widest} semitones`);
      if (air.arpRate.inner !== 0.02) throw new Error(`the inner voice arpeggiates once per video frame: ${air.arpRate.inner}`);
      // Doubling the note values is what lets the melody's thirty-seconds land
      // on the lattice at all; halve it back and 26 of them shift by ~69ms.
      const MICRO = 1 / 6;
      // Same clip trap as above: air.json's tracks are one clip each, and a
      // clip's own `start` (always 0 here) would satisfy this check
      // trivially, silently checking nothing rather than the actual notes.
      const offLattice = Object.keys(air.tracks).flatMap((id) => savedNotesOf(air, id))
        .filter((n) => Math.abs(n.start / MICRO - Math.round(n.start / MICRO)) > 1e-9).length;
      if (offLattice) throw new Error(`${offLattice} note start(s) sit off the app's lattice`);

      await fresh();
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`Array.from(document.querySelectorAll('#file-menu-panel button')).find(b => b.textContent.includes('Songs')).click()`);
      await waitFor(`document.querySelectorAll('.song-item').length > 0`);
      await cdp.evaluate(`(() => {
        const row = Array.from(document.querySelectorAll('.song-item'))
          .find(r => r.querySelector('.song-title')?.textContent === 'Air');
        if (!row) throw new Error('Air is not offered in the Songs list');
        row.querySelector('button').click();
      })()`);
      await waitFor(`document.querySelector('#song-name-display').textContent === 'Air'`);

      const raw = await cdp.evaluate(`JSON.stringify((() => {
        const rows = [...document.querySelectorAll('#tracks > .track[data-kind="pitch"]')];
        return {
          counts: Object.fromEntries(rows.map(t => [t.querySelector('.th-name').textContent, t.querySelectorAll('.lane .note').length])),
          arpeggio: [...document.querySelectorAll('#tracks .lane .note')].filter(e => (e.getAttribute('aria-label') || '').includes('arpeggio')).length,
          hits: document.querySelectorAll('.track[data-kind="rhythm"] .lane .hit').length,
        };
      })())`);
      const got = JSON.parse(raw);
      const want = { 'Violin I': 286, 'Inner (II + Viola)': 348, Continuo: 283 };
      for (const [name, n] of Object.entries(want)) {
        if (got.counts[name] !== n) throw new Error(`${name} should carry ${n} notes, got ${got.counts[name]}: ${JSON.stringify(got.counts)}`);
      }
      if (Object.keys(got.counts).length !== 3) throw new Error(`three channels is the budget: ${JSON.stringify(got.counts)}`);
      if (got.arpeggio !== 260) throw new Error(`the grid should show 260 arpeggiated notes, shows ${got.arpeggio}`);
      if (got.hits !== 0) throw new Error(`no kit: the Air has no percussion to steal a voice for: ${got.hits} hits`);
    });

    // Gestures the two Env-panel steps below share, and the autosave read they
    // both make. Spelled out once here rather than a third and fourth copy of
    // what the SID rates step already does.
    const openEnvPanel = () => cdp.evaluate(`(() => {
      const head = document.querySelectorAll('.track[data-kind="pitch"] .track-header')[0];
      [...head.querySelectorAll('.th-tool-btn')].find(b => /Env/.test(b.textContent)).click();
    })()`);
    const envSlider = (label) => `[...document.querySelectorAll('.adsr-lane-el .adsr-field')]
      .find(f => f.querySelector('.adsr-label').textContent === ${JSON.stringify(label)})
      .querySelector('input[type=range]')`;
    const setEnvSlider = (label, v) => cdp.evaluate(
      `(() => { const s = ${envSlider(label)}; s.value = ${v}; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    const pickWaveform = async (re) => {
      await cdp.evaluate(`document.querySelector('.track[data-kind="pitch"] .th-osc-trigger').click()`);
      await waitFor(`!!document.querySelector('#floating-layer [role="option"]')`);
      await cdp.evaluate(`(() => {
        [...document.querySelectorAll('#floating-layer [role="option"]')].find(o => ${re}.test(o.textContent)).click();
      })()`);
    };
    // The Lead track's row in the autosave, as an expression `body` can read
    // `d` (the saved song) and `id` (the track) out of.
    const leadRow = (body) => `(() => {
      const k = (localStorage.getItem('music-studio-autosave') !== null ? 'music-studio-autosave' : undefined);
      if (!k) return false;
      const d = JSON.parse(localStorage.getItem(k));
      const id = (d.trackList.find(t => t.name === 'Lead') || {}).id;
      ${body}
    })()`;
    // Every per-track map the Env panel edits on a hard-sync track, so "Reset
    // clears the panel" can be asked of the set rather than of one field.
    const ENV_PANEL_MAPS = ['adsr', 'filter', 'fm', 'sync', 'arpRate'];
    const leadEnvMaps = async () => JSON.parse(await cdp.evaluate(leadRow(
      `return JSON.stringify(Object.fromEntries(${JSON.stringify(ENV_PANEL_MAPS)}.map(m => [m, (d[m] || {})[id] ?? null])));`)));

    step('Envelope panel: Reset clears every control the panel shows, Sweep and Speed included', async () => {
      await fresh();
      await openEnvPanel();
      await waitFor(`!!document.querySelector('.adsr-lane-el .mfx-cap')`);
      // Hard sync, so the modulator group is built and Sweep exists at all: on
      // the square track this starts as, a Reset that forgets `sync` cannot be
      // caught, because the field is not on screen to have been forgotten.
      await pickWaveform('/hard sync/i');
      await waitFor(`[...document.querySelectorAll('.adsr-lane-el .adsr-label')].some(l => l.textContent === 'Sweep')`);

      // One control out of each map the panel owns on this waveform.
      await setEnvSlider('Attack', 0.25);
      await setEnvSlider('Cutoff', 0.5);
      await setEnvSlider('Ratio', 3);
      await setEnvSlider('Sweep', 6);
      await setEnvSlider('Speed', 50);
      await waitFor(leadRow(`return ((d.sync || {})[id] || {}).sweep === 6 && (d.arpRate || {})[id] != null;`));
      // Assert the setup landed before asserting anything about Reset: a step
      // that silently dialled nothing in would "pass" the check below against
      // any build at all, which is the empty-list trap one axis over.
      const dialled = await leadEnvMaps();
      const missing = Object.entries(dialled).filter(([, v]) => v == null).map(([m]) => m);
      if (missing.length) {
        throw new Error(`the step never dialled ${missing.join(', ')} in, so there is nothing for Reset to clear: ${JSON.stringify(dialled)}`);
      }

      // The Env row and an open Automation row share the .automation-row class,
      // so name the panel by its own heading rather than taking the first match.
      await cdp.evaluate(`(() => {
        const row = [...document.querySelectorAll('.track.automation-row')]
          .find(r => /^Envelope/.test(r.querySelector('.automation-title').textContent));
        [...row.querySelectorAll('.track-header button')].find(b => b.textContent === 'Reset').click();
      })()`);
      // Timeout swallowed on purpose here too: the assertion below names which
      // maps survived, which is the useful half of the answer.
      await waitFor(leadRow(`return (d.adsr || {})[id] == null;`), 2000).catch(() => {});

      const after = await leadEnvMaps();
      const left = Object.entries(after).filter(([, v]) => v != null).map(([m]) => m);
      if (left.length) {
        throw new Error(`Reset left ${left.join(', ')} behind — the panel shows them, so its Reset owns them: ${JSON.stringify(after)}`);
      }
      // And the panel agrees with the state: the Sweep readout is back to 'off'
      // rather than still naming a rate nothing is holding any more.
      const sweepText = await cdp.evaluate(
        `${envSlider('Sweep')}.closest('.adsr-field').querySelector('.adsr-val').textContent`);
      if (sweepText !== 'off') throw new Error(`the Sweep readout should read 'off' after Reset, reads ${sweepText}`);
    });

    step('Presets: the sync Sweep and the arpeggio Speed survive a save and a load', async () => {
      await fresh();
      const presetBtn = `(() => {
        const head = document.querySelectorAll('.track[data-kind="pitch"] .track-header')[0];
        [...head.querySelectorAll('.th-tool-btn.icon')].find(b => b.title.startsWith('Instrument presets')).click();
      })()`;
      const savePreset = async (name) => {
        await cdp.evaluate(presetBtn);
        await waitFor(`document.getElementById('preset-dialog').open === true`);
        await cdp.evaluate(`(() => {
          const input = document.getElementById('preset-new-name');
          input.value = ${JSON.stringify(name)};
          input.dispatchEvent(new Event('input', { bubbles: true }));
          document.getElementById('preset-save').click();
        })()`);
        await waitFor(`(() => { try {
          return !!JSON.parse(localStorage.getItem('music-studio-instrument-presets'))[${JSON.stringify(name)}];
        } catch { return false; } })()`);
        await cdp.evaluate(`document.getElementById('preset-close').click()`);
      };
      const loadPreset = async (name) => {
        await cdp.evaluate(presetBtn);
        await waitFor(`document.getElementById('preset-dialog').open === true`);
        await cdp.evaluate(`(() => {
          const row = [...document.querySelectorAll('#preset-list .song-item')]
            .find(r => r.querySelector('.song-title').textContent === ${JSON.stringify(name)});
          row.querySelector('button').click(); // "Load"
        })()`);
        await waitFor(`document.getElementById('preset-dialog').open === false`);
      };

      await openEnvPanel();
      await waitFor(`!!document.querySelector('.adsr-lane-el .mfx-cap')`);
      await pickWaveform('/hard sync/i');
      await waitFor(`[...document.querySelectorAll('.adsr-lane-el .adsr-label')].some(l => l.textContent === 'Sweep')`);
      await setEnvSlider('Sweep', 6);
      await setEnvSlider('Speed', 50);
      await waitFor(leadRow(`return ((d.sync || {})[id] || {}).sweep === 6 && Math.abs((d.arpRate || {})[id] - 0.02) < 1e-9;`));

      await savePreset('Test SID Rates');
      const stored = JSON.parse(await cdp.evaluate(
        `JSON.stringify(JSON.parse(localStorage.getItem('music-studio-instrument-presets'))['Test SID Rates'])`));
      if (!stored.sync || stored.sync.sweep !== 6) {
        throw new Error(`the preset did not capture the Sweep: ${JSON.stringify(stored.sync)}`);
      }
      if (Math.abs(stored.arpRate - 0.02) > 1e-9) {
        throw new Error(`the preset did not capture the arpeggio Speed: ${stored.arpRate}`);
      }

      // Move the live track off both, then load the preset back over it. Read
      // from the file rather than from the sliders: a slider is painted from
      // the value it was built with, so a panel that re-rendered from stale
      // state would show the right number having restored nothing.
      await setEnvSlider('Sweep', 0);
      await setEnvSlider('Speed', 20);
      await waitFor(leadRow(`return Math.abs((d.arpRate || {})[id] - 0.05) < 1e-9;`));
      await loadPreset('Test SID Rates');
      // Settle the debounced autosave, swallowing the timeout on purpose: when
      // the load restores nothing, the assertion below names what is missing
      // far better than "timed out waiting for" and a page of expression does.
      await waitFor(leadRow(`return ((d.sync || {})[id] || {}).sweep === 6;`), 2000).catch(() => {});
      const reapplied = JSON.parse(await cdp.evaluate(leadRow(
        `return JSON.stringify({ sync: (d.sync || {})[id] ?? null, arpRate: (d.arpRate || {})[id] ?? null });`)));
      if (!reapplied.sync || reapplied.sync.sweep !== 6 || Math.abs(reapplied.arpRate - 0.02) > 1e-9) {
        throw new Error(`loading the preset did not restore both rates: ${JSON.stringify(reapplied)}`);
      }

      // A preset saved from a track sitting at the default speed must put the
      // key *back to absent*, not write the default number in — the rule the
      // slider itself keeps at that position, and what lets every sparse map
      // say "no key means nobody touched this".
      await setEnvSlider('Speed', 33);
      await waitFor(leadRow(`return (d.arpRate || {})[id] == null;`));
      await savePreset('Test SID Default');
      // Move the Sweep off too, so the wait after the load is on a value this
      // load actually puts back. The autosave is debounced by 400ms, and a wait
      // on something already true answers from the write *before* the load —
      // which is how this read first came back with the pre-load arp speed and
      // failed a fix that was working.
      await setEnvSlider('Sweep', 0);
      await setEnvSlider('Speed', 50);
      await waitFor(leadRow(`return ((d.sync || {})[id] || {}).sweep === 0 && (d.arpRate || {})[id] != null;`));
      await loadPreset('Test SID Default');
      await waitFor(leadRow(`return ((d.sync || {})[id] || {}).sweep === 6;`), 2000).catch(() => {});
      const backToDefault = await cdp.evaluate(leadRow(`return (d.arpRate || {})[id] ?? null;`));
      if (backToDefault != null) {
        throw new Error(`a default-speed preset must leave the track without an arpRate key, left ${backToDefault}`);
      }

      // Don't leak the test presets into other runs' localStorage.
      await cdp.evaluate(`(() => {
        const p = JSON.parse(localStorage.getItem('music-studio-instrument-presets'));
        delete p['Test SID Rates']; delete p['Test SID Default'];
        localStorage.setItem('music-studio-instrument-presets', JSON.stringify(p));
      })()`);
    });

    step('Sidechain: every kick ducks, whatever order the hits were placed in', async () => {
      await fresh();
      // What makes hit order matter here is a spec rule rather than anything
      // visible in the calls themselves: cancelScheduledValues(t) removes every
      // event already scheduled at or after t. Against the broken version every
      // call still *happens* — what is lost is an earlier call's effect — so
      // counting calls proves nothing, and the log has to be replayed under
      // that one rule instead. An offline render can't show it either: it
      // renders whatever the graph ends up holding, and the dip is simply gone.
      await cdp.evaluate(`(() => {
        window.__duckLog = []; window.__paramSeq = 0;
        const wrap = (name, kind) => {
          const real = AudioParam.prototype[name];
          AudioParam.prototype[name] = function (...a) {
            if (!this.__paramId) this.__paramId = 'p' + (++window.__paramSeq);
            window.__duckLog.push(kind === 'cancel'
              ? { id: this.__paramId, kind, time: a[0] }
              : { id: this.__paramId, kind, value: a[0], time: a[1] });
            return real.apply(this, a);
          };
        };
        wrap('cancelScheduledValues', 'cancel');
        wrap('setValueAtTime', 'set');
        wrap('exponentialRampToValueAtTime', 'ramp');
      })()`);

      await cdp.evaluate(`document.querySelector('.th-master-fx-chip[data-key="sidechain"] .th-fx-chip-body').click()`);
      await waitFor(`!!${masterSec('sidechain')}`);
      await cdp.evaluate(`${masterSec('sidechain')}.querySelector('.th-strip-section-head .icon-btn').click()`);
      await waitFor(`${masterSec('sidechain')}.querySelector('.th-strip-section-head .icon-btn').textContent === 'On'`);

      // Two kicks, placed late one first. That is the whole scenario: hits are
      // stored in the order they were placed, so this is what a rhythm track
      // looks like whenever someone drops a backbeat in and then fills the bar
      // in front of it.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      // Activated from its header, not by clicking the lane: under the Pen a
      // click into a track that is not active places at the clicked cell, and a
      // bare .click() carries no coordinates — so that gesture quietly dropped
      // a third kick at column 0 and the count below came out one over.
      await cdp.evaluate(`document.querySelector('.track[data-kind="rhythm"] .track-header')
        .dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
      await new Promise((r) => setTimeout(r, 150));
      const clickKick = (x) => cdp.evaluate(`(() => {
        const lane = ${RHYTHM_LANE};
        const r = lane.getBoundingClientRect();
        lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + ${x}, clientY: r.top + 8 }));
      })()`);
      const kicks = `[...${RHYTHM_LANE}.querySelectorAll('.hit')].filter(h => /^Kick/.test(h.getAttribute('aria-label') || '')).length`;
      const startKicks = await cdp.evaluate(kicks);
      if (startKicks !== 0) throw new Error(`the starter kit is empty — ${startKicks} kick(s) means the step placed one by accident`);
      await clickKick(300);
      await waitFor(`${kicks} === 1`);
      await clickKick(60);
      await waitFor(`${kicks} === 2`);

      await cdp.evaluate(`window.__duckLog.length = 0; document.getElementById('play').click()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);
      await new Promise((r) => setTimeout(r, 300));
      await cdp.evaluate(`document.getElementById('stop').click()`);
      await new Promise((r) => setTimeout(r, 200));

      const log = JSON.parse(await cdp.evaluate(`JSON.stringify(window.__duckLog)`));
      // The duck param names itself: it is the only one ramping back to exactly
      // 1 a release after a dip it set itself. The metronome's own ramp to 1 is
      // 2ms after its attack, not 150.
      const duckId = (() => {
        for (const e of log) {
          if (e.kind !== 'ramp' || e.value !== 1) continue;
          if (log.some((d) => d.id === e.id && d.kind === 'set' && Math.abs(d.time + 0.15 - e.time) < 1e-6)) return e.id;
        }
        return null;
      })();
      if (!duckId) throw new Error('no ducking was scheduled at all — is Sidechain really on, and are both kicks inside the first chunk?');

      const own = log.filter((e) => e.id === duckId);
      const scheduled = own.filter((e) => e.kind === 'set' && e.value < 1);
      if (scheduled.length !== 2) {
        throw new Error(`the two kicks should have scheduled two dips before anything is cancelled, got ${scheduled.length}`);
      }
      // Replay the log under the one rule above: a cancel drops every event
      // still standing at or after its time.
      const alive = [];
      for (const e of own) {
        if (e.kind === 'cancel') {
          for (let i = alive.length - 1; i >= 0; i--) if (alive[i].time >= e.time - 1e-9) alive.splice(i, 1);
        } else alive.push(e);
      }
      const dips = alive.filter((e) => e.kind === 'set' && e.value < 1).map((e) => e.time);
      if (dips.length !== 2) {
        throw new Error(
          `both kicks must still duck after the whole chunk is scheduled — ${dips.length} of 2 survived, ` +
          `so a hit reached out of order deleted another one's dip`);
      }
    });

    // Addressing a starter track by its name rather than its position: the
    // Env/Vel/Automation rows are `.track` too, so position means nothing once
    // one is open.
    const trackRow = (name) => `[...document.querySelectorAll('#tracks > .track:not(.automation-row)')]
      .find(t => t.querySelector('.th-name')?.textContent === ${JSON.stringify(name)})`;
    // Headers activate on mousedown, not click — see buildHeader().
    const activateByName = (name) => cdp.evaluate(
      `${trackRow(name)}.querySelector('.track-header').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
    const penAt = (name, x, y) => cdp.evaluate(`(() => {
      const lane = ${trackRow(name)}.querySelector('.lane');
      const r = lane.getBoundingClientRect();
      lane.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + ${x}, clientY: r.top + ${y} }));
    })()`);
    const notesIn = (name) => cdp.evaluate(`${trackRow(name)}.querySelectorAll('.lane .note').length`);
    // Below 760px the phone player hides the editor, and every rect in it reads
    // as zeros — so a step about where a lane *is* has to run wide, or a rect
    // read off a detached node is indistinguishable from a live one.
    const wide = async (fn) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
      try {
        await fresh();
        if (!(await cdp.evaluate(`${trackRow('Bass')}.querySelector('.lane').getBoundingClientRect().left`) > 0)) {
          throw new Error('the editor is not laid out — the lane has no position to get wrong');
        }
        await fn();
      } finally {
        await cdp.send('Emulation.clearDeviceMetricsOverride', {});
      }
    };

    step('History: a loaded song starts its own undo history, and undoing a meter change brings the meter back', async () => {
      await fresh();
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await penAt('Lead', 60, 40);
      await waitFor(`!document.querySelector('#undo-btn').disabled`, 4000)
        .catch(() => { throw new Error('placing a note should put something on the undo stack — nothing to carry across the load'); });
      // The snapshot holds the tracks and their settings but not the song's
      // name, meter, key or master bus, so an undo across a load used to put
      // the old song's parts under the new song's name.
      await loadExample('Froggy Hop');
      if (!await cdp.evaluate(`document.querySelector('#undo-btn').disabled`)) {
        throw new Error('Undo is still offered after loading a song — it would restore the previous song\'s tracks under this one');
      }
      const before = await cdp.evaluate(`document.getElementById('time-sig').value`);
      const other = before === '3/4' ? '4/4' : '3/4';
      await cdp.evaluate(`(() => { const s = document.getElementById('time-sig'); s.value = ${JSON.stringify(other)};
        s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await waitFor(`!document.querySelector('#undo-btn').disabled`, 4000)
        .catch(() => { throw new Error('a meter change should be an undo step'); });
      await cdp.evaluate(`document.querySelector('#undo-btn').click()`);
      await waitFor(`document.getElementById('time-sig').value === ${JSON.stringify(before)}`, 2000)
        .catch(async () => {
          throw new Error(`undoing the meter change should bring back ${before}, the picker shows ${await cdp.evaluate(`document.getElementById('time-sig').value`)}`);
        });
    });

    step('History: a byte budget caps large-song snapshots but always keeps the last edit', async () => {
      // A snapshot is the whole song as one JSON string, so the hundred-step
      // count limit alone lets a dense song pin tens of megabytes. The cap is
      // exercised with a budget smaller than one snapshot instead of by
      // generating a multi-megabyte song: every commit then leaves exactly one
      // snapshot on the stack, so undo reaches back one edit and no further.
      // Without the cap the same undos would walk back to the empty song.
      await fresh();
      await cdp.evaluate(`window.__historyBytesLimit = 100`);
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      const waitNotes = async (n) => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          if (await notesIn('Lead') === n) return;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error(`timed out waiting for ${n} notes in Lead, have ${await notesIn('Lead')}`);
      };
      for (const [i, x] of [60, 120, 180].entries()) {
        await penAt('Lead', x, 40);
        await waitNotes(i + 1);
        await new Promise((r) => setTimeout(r, 700)); // commitHistory is debounced 400ms
      }
      if (await notesIn('Lead') !== 3) throw new Error('the three placements should have landed');
      const undo = async () => {
        await cdp.evaluate(`document.querySelector('#undo-btn').click()`);
        await new Promise((r) => setTimeout(r, 300));
      };
      await undo();
      if (await notesIn('Lead') !== 2) throw new Error(`the first undo should remove one note, have ${await notesIn('Lead')}`);
      // The budget kept a single snapshot, so further undos have nowhere to go.
      await undo();
      await undo();
      const left = await notesIn('Lead');
      if (left !== 2) throw new Error(`the byte cap should have trimmed the older snapshots — undo walked back to ${left} notes instead of stopping at 2`);
    });

    step('Master FX: a song that carries no master bus loads with a neutral one', async () => {
      await fresh();
      await cdp.evaluate(`document.querySelector('.th-master-fx-chip[data-key="sidechain"] .th-fx-chip-body').click()`);
      await waitFor(`!!${masterSec('sidechain')}`);
      await cdp.evaluate(`${masterSec('sidechain')}.querySelector('.th-strip-section-head .icon-btn').click()`);
      await waitFor(`${masterSec('sidechain')}.querySelector('.th-strip-section-head .icon-btn').textContent === 'On'`);
      await new Promise((r) => setTimeout(r, 700)); // autosave is debounced
      if (!((await draft()).sidechain || {}).enabled) throw new Error('the setup never turned Sidechain on, so there is nothing to carry over');
      // Froggy Hop predates the master bus and has none of its fields.
      await loadExample('Froggy Hop');
      const after = await draft();
      if ((after.sidechain || {}).enabled) {
        throw new Error(`the previous song's Sidechain carried into Froggy Hop: ${JSON.stringify(after.sidechain)}`);
      }
      if (!await cdp.evaluate(`document.querySelector('.th-master-fx-chip[data-key="sidechain"]').classList.contains('bypassed')`)) {
        throw new Error('the Sidechain chip should look off again after loading a song without one');
      }
    });

    step('Recording: undoing an armed track leaves nothing armed', async () => {
      await fresh();
      const ids = () => cdp.evaluate(`[...document.querySelectorAll('#tracks > .track')].map(t => t.dataset.track)`);
      const before = await ids();
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`Array.from(document.querySelectorAll('#file-menu-panel button')).find(b => b.textContent.includes('Add track')).click()`);
      await waitFor(`document.querySelectorAll('#tracks > .track').length === ${before.length} + 1`);
      const added = (await ids()).find((id) => !before.includes(id));
      await cdp.evaluate(`document.querySelector('.track[data-track="${added}"] button[aria-label^="Record-arm"]').click()`);
      // Armed, the keyboard is an instrument: [ and ] step the octave and say so.
      // That is the observable — the arm's own button goes with the track.
      const octave = async () => {
        await cdp.evaluate(`document.querySelector('#a11y-status').textContent = ''`);
        await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'BracketRight', key: ']', bubbles: true }))`);
        await new Promise((r) => setTimeout(r, 200));
        return /Octave/.test(await cdp.evaluate(`document.querySelector('#a11y-status').textContent`));
      };
      if (!await octave()) throw new Error('arming the new track should make ] step the octave — the arm did not take');
      await waitFor(`!document.querySelector('#undo-btn').disabled`, 4000);
      await cdp.evaluate(`document.querySelector('#undo-btn').click()`);
      await waitFor(`!document.querySelector('.track[data-track="${added}"]')`);
      if (await octave()) {
        throw new Error('the undone track is still armed: the keyboard keeps playing into a track nothing draws');
      }
    });

    step('Chord: a chord added to a note on another track stays on that track', async () => {
      await withSelectedNote();
      const home = await cdp.evaluate(`document.querySelector('.track.active .th-name').textContent`);
      const away = home === 'Bass' ? 'Pad' : 'Bass';
      // The inspector keeps showing the selected note across a track switch —
      // that is on purpose, and it is what lets the chord land on a track the
      // selection-scoped actions no longer point at.
      await activateByName(away);
      await waitFor(`document.querySelector('.track.active .th-name')?.textContent === ${JSON.stringify(away)}`);
      await openPalette('chord');
      await cdp.evaluate(`document.querySelector('.preset-grid button[data-chord="maj"]').click()`);
      await waitFor(`${trackRow(home)}.querySelectorAll('.lane .note').length === 3`);
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true }))`);
      await new Promise((r) => setTimeout(r, 300));
      const [inHome, inAway] = [await notesIn(home), await notesIn(away)];
      if (inAway !== 0 || inHome !== 3) {
        throw new Error(`nudging the new chord should move it within ${home}; ${home} has ${inHome} notes and ${away} has ${inAway}`);
      }
    });

    step('Grab: a marquee drawn on a track that is not active selects what is under it', () => wide(async () => {
        await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
        await penAt('Bass', 100, 40);
        await waitFor(`${trackRow('Bass')}.querySelectorAll('.lane .note').length === 1`);
        await activateByName('Lead');
        await waitFor(`document.querySelector('.track.active .th-name')?.textContent === 'Lead'`);
        await cdp.evaluate(`document.querySelector('[data-tool="grab"]').click()`);
        // Drawn from left of the note to right of it, on the lane of a track that
        // is not the active one — so the pointerdown's setActive() rebuilds the
        // row before the marquee reads where the lane is.
        await cdp.evaluate(`(() => {
          const lane = ${trackRow('Bass')}.querySelector('.lane');
          const r = lane.getBoundingClientRect();
          const at = (type, x, target) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 7, button: 0, clientX: r.left + x, clientY: r.top + 40 }));
          at('pointerdown', 20, lane);
          at('pointermove', 260, window);
          at('pointerup', 260, window);
        })()`);
        await new Promise((r) => setTimeout(r, 300));
        const picked = await cdp.evaluate(`${trackRow('Bass')}.querySelectorAll('.lane .note.multi-selected').length`);
        if (picked !== 1) throw new Error(`the marquee covered the Bass note but selected ${picked} — it measured from a lane that had been replaced`);
    }));

    step('Velocity lane: pressing a head on a track that is not active keeps the value under it', () => wide(async () => {
        await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
        await penAt('Bass', 100, 40);
        await waitFor(`${trackRow('Bass')}.querySelectorAll('.lane .note').length === 1`);
        await cdp.evaluate(`[...${trackRow('Bass')}.querySelectorAll('.th-tool-btn')].find(b => /^Note$/.test(b.textContent)).click()`);
        await waitFor(`!!document.querySelector('.vel-head')`);
        await activateByName('Lead');
        await waitFor(`document.querySelector('.track.active .th-name')?.textContent === 'Lead'`);
        const before = await cdp.evaluate(`Number(document.querySelector('.vel-head').getAttribute('aria-valuenow'))`);
        if (!(before > 0.9)) throw new Error(`a freshly placed note should be at full velocity, the lane shows ${before}`);
        // Pressed exactly where it already sits, so the value must not move.
        await cdp.evaluate(`(() => {
          const head = document.querySelector('.vel-head');
          const r = head.getBoundingClientRect();
          const opts = { bubbles: true, pointerId: 7, button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
          head.dispatchEvent(new PointerEvent('pointerdown', opts));
          window.dispatchEvent(new PointerEvent('pointerup', opts));
        })()`);
        await new Promise((r) => setTimeout(r, 300));
        const after = await cdp.evaluate(`Number(document.querySelector('.vel-head').getAttribute('aria-valuenow'))`);
        if (Math.abs(after - before) > 0.1) {
          throw new Error(`pressing the head where it sat moved the velocity ${before} -> ${after}: the drag measured from a lane that had been replaced`);
        }
    }));

    step('Automation: a fade longer than a chunk ramps across it live, and Mute silences it', async () => {
      await fresh();
      // A volume fade from bar 1 to bar 17 on Lead, in a 24-bar song — longer
      // than one 8-bar scheduling chunk, which is the case that played as a
      // staircase. Built as a saved song so the curve is exact.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await penAt('Lead', 60, 40);
      await new Promise((r) => setTimeout(r, 700));
      await cdp.evaluate(`(() => {
        const d = JSON.parse(localStorage.getItem('music-studio-autosave'));
        d.cols = 192;
        d.automation = { lead: { gain: [{ col: 0, value: 0 }, { col: 128, value: 1 }] } };
        d.songName = 'AutoRamp';
        localStorage.setItem('music-studio-songs', JSON.stringify({ AutoRamp: { data: d, savedAt: Date.now() } }));
      })()`);
      await loadExample('AutoRamp');
      await cdp.evaluate(`(() => {
        window.__autoLog = []; window.__autoSeq = 0;
        for (const [name, kind] of [['cancelScheduledValues', 'cancel'], ['setValueAtTime', 'set'], ['linearRampToValueAtTime', 'ramp']]) {
          const real = AudioParam.prototype[name];
          AudioParam.prototype[name] = function (...a) {
            if (!this.__autoId) this.__autoId = ++window.__autoSeq;
            window.__autoLog.push(kind === 'cancel' ? { id: this.__autoId, kind, time: a[0] } : { id: this.__autoId, kind, value: a[0], time: a[1] });
            return real.apply(this, a);
          };
        }
      })()`);
      await cdp.evaluate(`document.getElementById('play').click()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);
      await new Promise((r) => setTimeout(r, 300));
      const log = JSON.parse(await cdp.evaluate(`JSON.stringify(window.__autoLog)`));
      // The first chunk (cols 0-64) holds no point of the curve inside it, so
      // without a ramp to its own end it held 0 for eight bars and then jumped.
      // The curve is 0.5 at col 64, and nothing else in this song ramps there.
      const toBoundary = log.find((e) => e.kind === 'ramp' && Math.abs(e.value - 0.5) < 1e-6);
      if (!toBoundary) {
        throw new Error(`the first chunk should ramp to the curve's value at its end (0.5); ramps scheduled: ${JSON.stringify(log.filter((e) => e.kind === 'ramp').slice(0, 12))}`);
      }
      const fade = { id: toBoundary.id };
      const mark = await cdp.evaluate(`window.__autoLog.length`);
      await cdp.evaluate(`document.querySelector('button[aria-label="Mute Lead"]').click()`);
      await new Promise((r) => setTimeout(r, 200));
      const afterMute = JSON.parse(await cdp.evaluate(`JSON.stringify(window.__autoLog.slice(${mark}))`)).filter((e) => e.id === fade.id);
      await cdp.evaluate(`document.getElementById('stop').click()`);
      const cancelled = afterMute.some((e) => e.kind === 'cancel');
      const zeroed = afterMute.some((e) => e.kind === 'set' && e.value === 0);
      const rampsBack = afterMute.some((e) => e.kind === 'ramp');
      if (!cancelled || !zeroed || rampsBack) {
        throw new Error(`muting mid-fade must take back the queued ramps and hold 0 — after the click: ${JSON.stringify(afterMute)}`);
      }
      await cdp.evaluate(`localStorage.removeItem('music-studio-songs')`);
    });

    step('Recording: a note erased during a take stays erased when the take ends', async () => {
      await fresh();
      // Same short fast loop as the overdub step, so the take runs in seconds.
      await cdp.evaluate(`(() => { const t = document.getElementById('tempo'); t.value = 240; t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await cdp.evaluate(`(() => {
        const minus = document.getElementById('len-minus');
        for (let i = 0; i < 64 && !/^2 bars/.test(document.getElementById('len-bars').textContent); i++) minus.click();
      })()`);
      await waitFor(`/^2 bars/.test(document.getElementById('len-bars').textContent)`);
      await cdp.evaluate(`document.getElementById('loop-reset').click()`);
      await cdp.evaluate(`(() => { const l = document.getElementById('loop'); if (!l.checked) l.click(); })()`);
      await cdp.evaluate(`${trackRow('Bass')}.querySelector('button[aria-label^="Record-arm"]').click()`);
      await waitFor(`document.querySelectorAll('.th-btns button.r.on').length === 1`);
      const key = (type) => cdp.evaluate(`window.dispatchEvent(new KeyboardEvent(${JSON.stringify(type)}, { code: 'KeyZ', bubbles: true }))`);
      await cdp.evaluate(`document.getElementById('record-btn').click()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);
      await key('keydown');
      await new Promise((r) => setTimeout(r, 200));
      await key('keyup');
      await waitFor(`${trackRow('Bass')}.querySelectorAll('.lane .note').length === 1`, 6000)
        .catch(() => { throw new Error('the played note never reached the Bass lane — nothing to erase'); });
      // takeItems keeps every item the pass captured; whatever removed one from
      // the track mid-take used to be filed straight back into the take clip.
      await cdp.evaluate(`document.querySelector('[data-tool="eraser"]').click()`);
      await cdp.evaluate(`${trackRow('Bass')}.querySelector('.lane .note').click()`);
      await waitFor(`${trackRow('Bass')}.querySelectorAll('.lane .note').length === 0`, 2000)
        .catch(() => { throw new Error('the Eraser did not remove the recorded note'); });
      await cdp.evaluate(`document.getElementById('stop').click()`);
      await new Promise((r) => setTimeout(r, 600));
      const left = await notesIn('Bass');
      if (left !== 0) throw new Error(`the erased note came back when the take ended: ${left} note(s) in Bass`);
    });

    step('Pluck: a note rings at the pitch it is written at', async () => {
      await fresh();
      // The Karplus-Strong loop used to be a DelayNode inside a feedback cycle,
      // which Chromium lengthens by one render quantum: 110Hz rang at 84.5Hz,
      // 440Hz at 200Hz. The level checks never noticed — only pitch shows it.
      await cdp.evaluate(`(() => {
        window.__pluckPitch = null;
        const orig = OfflineAudioContext.prototype.startRendering;
        OfflineAudioContext.prototype.startRendering = function () {
          return orig.call(this).then((buf) => {
            const d = buf.getChannelData(0), sr = buf.sampleRate;
            let on = 0; while (on < d.length && Math.abs(d[on]) < 1e-3) on++;
            const x = d.slice(on + Math.round(sr * 0.03), on + Math.round(sr * 0.13));
            let best = -Infinity, lag = 0;
            for (let L = Math.floor(sr / 2000); L < sr / 50; L++) {
              let acc = 0; for (let i = 0; i + L < x.length; i++) acc += x[i] * x[i + L];
              if (acc > best) { best = acc; lag = L; }
            }
            window.__pluckPitch = sr / lag;
            return buf;
          });
        };
      })()`);
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      // Near the top of the Lead lane: a high note, which is where the loop's
      // floor had collapsed every pitch onto one.
      await penAt('Lead', 40, 12);
      await waitFor(`${trackRow('Lead')}.querySelectorAll('.lane .note').length === 1`);
      await cdp.evaluate(`${trackRow('Lead')}.querySelector('.th-osc-trigger').click()`);
      await waitFor(`!!document.querySelector('.th-osc-menu')`);
      await cdp.evaluate(`document.querySelector('.th-osc-menu button[data-value="pluck"]').click()`);
      await new Promise((r) => setTimeout(r, 700));
      const d = await draft();
      const freq = await cdp.evaluate(`(() => {
        const d = JSON.parse(localStorage.getItem('music-studio-autosave'));
        return window.__savedNotes(d, 'lead')[0].freq;
      })()`);
      if (!d || !(freq > 0)) throw new Error('no Lead note in the saved song to measure');
      await cdp.evaluate(`document.querySelector('#file-menu-toggle').click()`);
      await cdp.evaluate(`document.getElementById('export-wav').click()`);
      await waitFor(`window.__pluckPitch !== null`, 90000);
      const measured = await cdp.evaluate(`window.__pluckPitch`);
      const cents = 1200 * Math.log2(measured / freq);
      if (Math.abs(cents) > 30) {
        throw new Error(`a pluck note written at ${freq.toFixed(1)}Hz rings at ${measured.toFixed(1)}Hz (${cents.toFixed(0)} cents off)`);
      }
    });

    // A song built from data rather than gestures, for states the UI takes a
    // long way round to reach (clips, off-grid lengths, out-of-range values a
    // bundled file carries). Loaded through the Songs dialog's local list, the
    // same path a saved song takes.
    const songData = (extra = {}) => ({
      songName: 'Probe', tempo: 120, cols: 32,
      trackList: [
        { id: 'lead', name: 'Lead', color: '#33ccff', kind: 'tone' },
        { id: 'bass', name: 'Bass', color: '#ff9933', kind: 'tone' },
        { id: 'rhythm', name: 'Rhythm', color: '#888888', kind: 'rhythm' },
      ],
      tracks: { lead: [], bass: [], rhythm: [] },
      gains: { lead: 0.9, bass: 1, rhythm: 1.2 },
      waveform: { lead: 'square', bass: 'triangle', rhythm: 'kit' },
      pan: { lead: 0, bass: 0, rhythm: 0 }, mute: {}, solo: {},
      ...extra,
    });
    const note = (start, len, freq, more = {}) => ({ start, len, freq, vel: 1, ...more });
    const loadSong = async (name, data) => {
      await cdp.evaluate(`localStorage.setItem('music-studio-songs', JSON.stringify({ ${JSON.stringify(name)}: { data: ${JSON.stringify({ ...data, songName: name })}, savedAt: Date.now() } }))`);
      await loadExample(name);
    };
    const savedNotes = (id) => cdp.evaluate(`(() => {
      const d = JSON.parse(localStorage.getItem('music-studio-autosave'));
      return window.__savedNotes(d, ${JSON.stringify(id)});
    })()`);
    const setGrid = (value) => cdp.evaluate(`(() => { const g = document.getElementById('grid-select');
      g.value = ${JSON.stringify(value)}; g.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const pressKey = (key, code = key) => cdp.evaluate(
      `window.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, code: ${JSON.stringify(code)}, bubbles: true }))`);
    // A short, fast loop so a take runs in seconds — the overdub step's setup.
    const shortFastLoop = async (bars, { loop = true } = {}) => {
      await cdp.evaluate(`(() => { const t = document.getElementById('tempo'); t.value = 240; t.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await cdp.evaluate(`(() => {
        const minus = document.getElementById('len-minus');
        for (let i = 0; i < 64 && !/^${bars} bars?/.test(document.getElementById('len-bars').textContent); i++) minus.click();
      })()`);
      await waitFor(`/^${bars} bars?/.test(document.getElementById('len-bars').textContent)`);
      await cdp.evaluate(`document.getElementById('loop-reset').click()`);
      await cdp.evaluate(`(() => { const l = document.getElementById('loop'); if (l.checked !== ${loop}) l.click(); })()`);
    };
    const tapKey = async (code) => {
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { code: ${JSON.stringify(code)}, bubbles: true }))`);
      await new Promise((r) => setTimeout(r, 120));
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keyup', { code: ${JSON.stringify(code)}, bubbles: true }))`);
    };

    step('Clips: a note drawn just before a clip gets a window that stops where the clip starts', async () => {
      await fresh();
      await loadSong('ClipGap', songData({
        tracks: {
          lead: [
            { start: 0, len: 4, notes: [note(1, 1, 440)] },
            { start: 8, len: 8, notes: [note(8, 0.5, 440), note(8.5, 0.5, 440), note(12, 1, 440)] },
          ],
          bass: [], rhythm: [],
        },
      }));
      // A new note is two eighths long (1/4), and Free lets it start off the
      // grid — at 7.2 on a snapped 1/4 grid it would land on 8, inside the clip.
      await setGrid('1/4');
      await setGrid('free');
      const lanePx = await cdp.evaluate(`${trackRow('Lead')}.querySelector('.lane').getBoundingClientRect().width`);
      const colPx = lanePx / 32;
      // Starting just after column 7 and two long: rounded out to whole columns
      // its window was [7, 10), reaching into the clip at 8.
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await penAt('Lead', Math.round(colPx * 7.2), 30);
      await waitFor(`${trackRow('Lead')}.querySelectorAll('.lane .note').length === 5`)
        .catch(async () => { throw new Error(`the new note should join the four there, the lane shows ${await notesIn('Lead')}`); });
      const blocks = await cdp.evaluate(`[...${trackRow('Lead')}.querySelectorAll('.lane .clip')]
        .map(c => { const r = c.getBoundingClientRect(); return [r.left, r.right]; }).sort((a, b) => a[0] - b[0])`);
      for (let i = 1; i < blocks.length; i++) {
        if (blocks[i][0] < blocks[i - 1][1] - 1) {
          throw new Error(`two clip windows overlap (${JSON.stringify(blocks.map(b => b.map(Math.round)))}) — the next split or trim would hide the notes they share`);
        }
      }
    });

    step('Recording: moving the arm mid-take keeps each track\'s notes on that track', async () => {
      await fresh();
      await shortFastLoop(2);
      await cdp.evaluate(`${trackRow('Bass')}.querySelector('button[aria-label^="Record-arm"]').click()`);
      await cdp.evaluate(`document.getElementById('record-btn').click()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);
      // Held through the switch: its key comes up after Lead is armed, and it
      // used to be committed to Lead — the track armed at release, not the one
      // it was played on.
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyZ', bubbles: true }))`);
      await new Promise((r) => setTimeout(r, 150));
      await cdp.evaluate(`${trackRow('Lead')}.querySelector('button[aria-label^="Record-arm"]').click()`);
      await cdp.evaluate(`window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyZ', bubbles: true }))`);
      await waitFor(`${trackRow('Bass')}.querySelectorAll('.lane .note').length === 1`, 6000)
        .catch(async () => { throw new Error(`the note held through the switch belongs to Bass; Bass shows ${await notesIn('Bass')}, Lead ${await notesIn('Lead')}`); });
      await tapKey('KeyX');
      await waitFor(`${trackRow('Lead')}.querySelectorAll('.lane .note').length >= 1`, 6000);
      await cdp.evaluate(`document.getElementById('stop').click()`);
      await new Promise((r) => setTimeout(r, 600));
      const [lead, bass] = [(await savedNotes('lead')).length, (await savedNotes('bass')).length];
      if (lead !== 1 || bass !== 1) {
        throw new Error(`one note was played on each track; the saved song has Lead ${lead}, Bass ${bass} — the take was filed into whichever track was armed at Stop`);
      }
    });

    step('Recording: a note played just before the loop seam lands before the seam, not on beat one', async () => {
      await fresh();
      await shortFastLoop(2);
      await cdp.evaluate(`${trackRow('Bass')}.querySelector('button[aria-label^="Record-arm"]').click()`);
      await cdp.evaluate(`document.getElementById('record-btn').click()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);
      // The next lap is scheduled 0.3s early (2.4 eighths at 240 BPM) and used
      // to re-anchor the clock right then, so the playhead jumped back before
      // the seam and anything played in that stretch was filed before it.
      const colNow = `(() => {
        const lane = ${trackRow('Bass')}.querySelector('.lane').getBoundingClientRect();
        const ph = document.querySelector('.playhead').getBoundingClientRect();
        return (ph.left - lane.left) / (lane.width / 16);
      })()`;
      // 15: past where the early jump lands at either 120 or 240 BPM (13.6 and
      // 14.8), so without the fix the playhead never gets here.
      await waitFor(`${colNow} > 15`, 8000)
        .catch(() => { throw new Error('the playhead never reached the last eighth before the seam — it jumps back early'); });
      await tapKey('KeyZ');
      await new Promise((r) => setTimeout(r, 400));
      await cdp.evaluate(`document.getElementById('stop').click()`);
      await new Promise((r) => setTimeout(r, 600));
      const notes = await savedNotes('bass');
      if (notes.length !== 1 || !(notes[0].start > 12)) {
        throw new Error(`a note played in the lap's last eighths should start there, got ${JSON.stringify(notes.map(n => n.start))}`);
      }
    });

    step('Recording: a take that runs off the end of the song finishes like Stop', async () => {
      await fresh();
      await shortFastLoop(1, { loop: false });
      await cdp.evaluate(`${trackRow('Bass')}.querySelector('button[aria-label^="Record-arm"]').click()`);
      await cdp.evaluate(`document.getElementById('record-btn').click()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);
      await tapKey('KeyZ');
      await waitFor(`!document.body.classList.contains('playing')`, 8000)
        .catch(() => { throw new Error('a one-bar song with Loop off should stop at its end'); });
      await new Promise((r) => setTimeout(r, 400));
      const pressed = await cdp.evaluate(`document.getElementById('record-btn').getAttribute('aria-pressed')`);
      if (pressed !== 'false') throw new Error('the song ended but Record is still down — the take never finished');
      if ((await savedNotes('bass')).length !== 1) throw new Error('the played note should be in the saved song once the take has finished');
    });

    step('Transpose: moving part of a chord onto another chord tone leaves that tone alone', async () => {
      await withSelectedNote();
      await openPalette('chord');
      await cdp.evaluate(`document.querySelector('.preset-grid button[data-chord="maj"]').click()`);
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length === 3`);
      // The middle tone alone, then up three semitones — onto the fifth.
      await cdp.evaluate(`(() => {
        const notes = [...document.querySelectorAll('.track.active .lane .note')]
          .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
        notes[1].click();
      })()`);
      await waitFor(`!!document.querySelector('.track.active .lane .note.selected')`);
      await cdp.evaluate(`document.getElementById('transpose-btn').click()`);
      await waitFor(`document.getElementById('transpose-dialog').open`);
      for (let i = 0; i < 3; i++) {
        await cdp.evaluate(`document.getElementById('transpose-semi-up').click()`);
        await new Promise((r) => setTimeout(r, 120));
      }
      await cdp.evaluate(`document.getElementById('transpose-close').click()`);
      const left = await cdp.evaluate(`document.querySelectorAll('.track.active .lane .note').length`);
      if (left !== 3) throw new Error(`the chord had three tones and ${left} are left: the moved note deleted the one it landed on`);
    });

    step('Length: changing the meter never shortens the song under its notes', async () => {
      await fresh();
      const opt = await cdp.evaluate(`[...document.getElementById('time-sig').options].some(o => o.value === '5/4')`);
      if (!opt) throw new Error('no 5/4 in the meter picker to test with');
      // 8 bars of 4/4 is 64 eighths; in 5/4 that is 6.4 bars, which rounded to
      // 6 (60 eighths) and left the last four outside the song.
      await cdp.evaluate(`(() => { const s = document.getElementById('time-sig'); s.value = '5/4'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await new Promise((r) => setTimeout(r, 200));
      const bars = await cdp.evaluate(`document.getElementById('len-bars').textContent`);
      if (!/^7 bars/.test(bars)) throw new Error(`64 eighths in 5/4 need 7 bars to keep them all, the length shows "${bars}"`);
    });

    step('Grab: touching the resize handle of a note shorter than the grid does not grow it into its neighbour', async () => {
      await fresh();
      await loadSong('ShortNotes', songData({ tracks: { lead: [note(0, 0.5, 440), note(0.5, 0.5, 440)], bass: [], rhythm: [] } }));
      await cdp.evaluate(`document.querySelector('[data-tool="grab"]').click()`);
      await activateByName('Lead');
      await waitFor(`${trackRow('Lead')}.querySelectorAll('.lane .note .handle').length === 2`);
      await cdp.evaluate(`(() => {
        const h = [...${trackRow('Lead')}.querySelectorAll('.lane .note')]
          .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)[0].querySelector('.handle');
        const r = h.getBoundingClientRect();
        const at = (type, dx, target) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 7, button: 0, clientX: r.left + r.width / 2 + dx, clientY: r.top + r.height / 2 }));
        at('pointerdown', 0, h); at('pointermove', 2, window); at('pointerup', 2, window);
      })()`);
      await new Promise((r) => setTimeout(r, 700));
      const notes = (await savedNotes('lead')).sort((a, b) => a.start - b.start);
      if (notes.length !== 2) throw new Error(`two notes expected, the song has ${notes.length}`);
      if (notes[0].start + notes[0].len > notes[1].start + 1e-6) {
        throw new Error(`the first note now runs to ${notes[0].start + notes[0].len}, over the next one of the same pitch at ${notes[1].start}`);
      }
    });

    step('MIDI import: a re-struck note keeps both notes, and doubled kicks land as one', async () => {
      await fresh();
      // Format 0, 480 per quarter. A4 struck at 0 and again at 480 before the
      // first note-off, then two offs — legal SMF. Plus GM 35 and 36 (both the
      // kit's kick) on one tick.
      const vlq = (n) => { const out = [n & 0x7f]; while ((n >>= 7)) out.unshift((n & 0x7f) | 0x80); return out; };
      const ev = [];
      const at = (dt, ...bytes) => ev.push(...vlq(dt), ...bytes);
      at(0, 0x90, 69, 100); at(0, 0x99, 35, 100); at(0, 0x99, 36, 100);
      at(60, 0x89, 35, 0); at(0, 0x89, 36, 0);
      at(420, 0x90, 69, 100); at(0, 0x80, 69, 0);
      at(480, 0x80, 69, 0);
      at(0, 0xff, 0x2f, 0x00);
      const trk = Buffer.from([0x4d, 0x54, 0x72, 0x6b, 0, 0, (ev.length >> 8) & 255, ev.length & 255, ...ev]);
      const hdr = Buffer.from([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0x01, 0xe0]);
      const file = path.join(fs.mkdtempSync(path.join(require('os').tmpdir(), 'ms-midi-')), 'restrike.mid');
      fs.writeFileSync(file, Buffer.concat([hdr, trk]));
      const doc = await cdp.send('DOM.getDocument', {});
      const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#import-midi-input' });
      await cdp.send('DOM.setFileInputFiles', { nodeId, files: [file] });
      await waitFor(`document.querySelectorAll('#tracks > .track').length === 6`, 5000)
        .catch(() => { throw new Error('the MIDI file did not add a track'); });
      await new Promise((r) => setTimeout(r, 700));
      const d = await draft();
      const added = d.trackList.find((t) => !['lead', 'harmony', 'bass', 'pad', 'rhythm'].includes(t.id));
      const notes = await savedNotes(added.id);
      if (notes.length !== 2 || notes.some((n) => Math.abs(n.len - 2) > 1e-6)) {
        throw new Error(`two A4s, each a quarter (2 eighths) long, expected; got ${JSON.stringify(notes.map(n => [n.start, n.len]))}`);
      }
      const kicks = (await savedNotes('rhythm')).filter((h) => h.type === 'kick' && h.start === 0);
      if (kicks.length !== 1) throw new Error(`two kick notes on one tick are one kick hit, the kit has ${kicks.length} at column 0`);
    });

    step('Export code: a chord is reduced to one line with a warning, not spread into an arpeggio', async () => {
      await withSelectedNote();
      await openPalette('chord');
      await cdp.evaluate(`document.querySelector('.preset-grid button[data-chord="maj"]').click()`);
      await waitFor(`document.querySelectorAll('.track.active .lane .note').length === 3`);
      await cdp.evaluate(`(() => { document.querySelector('#file-menu-toggle').click(); document.getElementById('export').click(); })()`);
      await waitFor(`document.getElementById('exportBox').style.display === 'block'`);
      const code = await cdp.evaluate(`document.getElementById('exportBox').value`);
      if (!/one note at a time only/.test(code)) throw new Error('exporting a chord should say, in the code, that the format holds one note at a time');
      // The Lead line: one sounding note, not three in a row.
      const lead = code.slice(code.indexOf("name: 'Lead'"), code.indexOf("name: 'Harmony'"));
      const sounding = (lead.match(/\{ f: (?!0[ ,])/g) || []).length;
      if (sounding !== 1) throw new Error(`the chord should export as one note on the Lead line, found ${sounding}: ${lead.slice(0, 200)}`);
    });

    step('Sidechain: a duck that straddles a chunk boundary keeps its release', async () => {
      await fresh();
      // 2/4 at 240 BPM: a scheduling chunk is 8 bars = 32 eighths = 4s. A kick
      // at 31.5 ducks 62ms before the boundary, so its 150ms release ends
      // inside the next chunk — which used to reset to 1 at its start and
      // delete that release's end event.
      await loadSong('DuckEdge', songData({
        tempo: 240, cols: 64, timeSig: { num: 2, den: 4 },
        tracks: { lead: [], bass: [], rhythm: [{ start: 31.5, type: 'kick' }] },
        sidechain: { enabled: true, depth: 0.6 },
      }));
      await cdp.evaluate(`(() => {
        window.__duckLog2 = []; window.__duckSeq2 = 0;
        for (const [name, kind] of [['cancelScheduledValues', 'cancel'], ['setValueAtTime', 'set'], ['exponentialRampToValueAtTime', 'ramp']]) {
          const real = AudioParam.prototype[name];
          AudioParam.prototype[name] = function (...a) {
            if (!this.__duckId2) this.__duckId2 = ++window.__duckSeq2;
            window.__duckLog2.push(kind === 'cancel' ? { id: this.__duckId2, kind, time: a[0] } : { id: this.__duckId2, kind, value: a[0], time: a[1] });
            return real.apply(this, a);
          };
        }
      })()`);
      await cdp.evaluate(`document.getElementById('play').click()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);
      await new Promise((r) => setTimeout(r, 4300)); // past the second chunk's scheduling
      await cdp.evaluate(`document.getElementById('stop').click()`);
      const log = JSON.parse(await cdp.evaluate(`JSON.stringify(window.__duckLog2)`));
      const release = log.find((e) => e.kind === 'ramp' && e.value === 1 && log.some((d) => d.id === e.id && d.kind === 'set' && Math.abs(d.time + 0.15 - e.time) < 1e-6));
      if (!release) throw new Error('the kick scheduled no duck at all — is Sidechain on in the loaded song?');
      const own = log.filter((e) => e.id === release.id);
      if (own.filter((e) => e.kind === 'cancel').length < 2) throw new Error('the second chunk was never scheduled — the step did not wait long enough to test anything');
      const alive = [];
      for (const e of own) {
        if (e.kind === 'cancel') { for (let i = alive.length - 1; i >= 0; i--) if (alive[i].time >= e.time - 1e-9) alive.splice(i, 1); }
        else alive.push(e);
      }
      if (!alive.some((e) => e.kind === 'ramp' && Math.abs(e.time - release.time) < 1e-6)) {
        throw new Error('the next chunk deleted the duck\'s release — the mix snaps back up at the boundary');
      }
    });

    step('Rhythm: a vertical nudge leaves a late hit where it is on a coarser grid', async () => {
      await fresh();
      await loadSong('LateHit', songData({ tracks: { lead: [], bass: [], rhythm: [{ start: 31.5, type: 'kick' }] } }));
      await setGrid('1/4');
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await activateByName('Rhythm');
      await cdp.evaluate(`${trackRow('Rhythm')}.querySelector('.lane .hit').click()`);
      await waitFor(`!!${trackRow('Rhythm')}.querySelector('.lane .hit.selected')`);
      await pressKey('ArrowUp');
      await new Promise((r) => setTimeout(r, 700));
      const hits = await savedNotes('rhythm');
      if (hits.length !== 1 || hits[0].start !== 31.5) {
        throw new Error(`moving the hit up a row must not move it in time: ${JSON.stringify(hits)}`);
      }
    });

    step('Velocity lane: a cancelled drag lets go of the item', async () => {
      await fresh();
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await penAt('Lead', 100, 40);
      await waitFor(`${trackRow('Lead')}.querySelectorAll('.lane .note').length === 1`);
      await cdp.evaluate(`[...${trackRow('Lead')}.querySelectorAll('.th-tool-btn')].find(b => /^Note$/.test(b.textContent)).click()`);
      await waitFor(`!!document.querySelector('.vel-head')`);
      const before = await cdp.evaluate(`Number(document.querySelector('.vel-head').getAttribute('aria-valuenow'))`);
      await cdp.evaluate(`(() => {
        const head = document.querySelector('.vel-head');
        const r = head.getBoundingClientRect();
        const lane = head.parentElement.getBoundingClientRect();
        const opts = (y) => ({ bubbles: true, pointerId: 7, button: 0, clientX: r.left + r.width / 2, clientY: y });
        head.dispatchEvent(new PointerEvent('pointerdown', opts(r.top + r.height / 2)));
        // The browser took the gesture over (a scroll on touch): cancelled.
        window.dispatchEvent(new PointerEvent('pointercancel', opts(r.top + r.height / 2)));
        // A later, unrelated gesture near the bottom of the lane.
        window.dispatchEvent(new PointerEvent('pointermove', opts(lane.bottom - 2)));
      })()`);
      await new Promise((r) => setTimeout(r, 300));
      const after = await cdp.evaluate(`Number(document.querySelector('.vel-head').getAttribute('aria-valuenow'))`);
      if (Math.abs(after - before) > 0.05) throw new Error(`a pointer move after the drag was cancelled still set the velocity (${before} -> ${after})`);
    });

    step('Duplicate track: the copy keeps the original\'s clips', async () => {
      await fresh();
      await loadSong('TwoClips', songData({
        tracks: {
          lead: [{ start: 0, len: 4, notes: [note(1, 1, 440)] }, { start: 8, len: 8, notes: [note(8, 1, 440), note(20, 1, 440)] }],
          bass: [], rhythm: [],
        },
      }));
      await activateByName('Lead');
      await clickTrackAction('Duplicate track');
      await waitFor(`!!${trackRow('Lead copy')}`);
      const [orig, copy] = [
        await cdp.evaluate(`${trackRow('Lead')}.querySelectorAll('.lane .clip').length`),
        await cdp.evaluate(`${trackRow('Lead copy')}.querySelectorAll('.lane .clip').length`),
      ];
      if (copy !== orig) throw new Error(`the original has ${orig} clip windows and the copy ${copy}`);
      await new Promise((r) => setTimeout(r, 700));
      const d = await draft();
      const copyId = d.trackList.find((t) => t.name === 'Lead copy').id;
      const hidden = (d.tracks[copyId] || []).flatMap((c) => c.notes || []).some((n) => n.start === 20);
      if (!hidden) throw new Error('the note the second clip hides (at 20) should travel with the copy');
    });

    step('Song I/O: a grid the picker does not offer is ignored on load', async () => {
      await fresh();
      await loadSong('BadGrid', songData({ grid: 0.05 }));
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await penAt('Lead', 100, 40);
      await waitFor(`${trackRow('Lead')}.querySelectorAll('.lane .note').length === 1`);
      await new Promise((r) => setTimeout(r, 700));
      const notes = await savedNotes('lead');
      if (!notes.length || !Number.isFinite(notes[0].start)) throw new Error(`a grid of 0.05 became 0 and the note landed at ${notes.length ? notes[0].start : 'nothing'}`);
    });

    step('Note inspector: a duty the picker does not list is shown, not "Track default"', async () => {
      await fresh();
      await loadSong('OddDuty', songData({ tracks: { lead: [note(0, 2, 440, { duty: 0.3 })], bass: [], rhythm: [] } }));
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`${trackRow('Lead')}.querySelector('.lane .note').click()`);
      const dutySel = `[...document.querySelectorAll('.inspector select')].find(s => [...s.options].some(o => /Track default/.test(o.textContent)))`;
      await waitFor(`!!(${dutySel})`);
      const value = await cdp.evaluate(`(${dutySel}).value`);
      if (parseFloat(value) !== 0.3) throw new Error(`the note plays at 30% and the picker shows ${JSON.stringify(value)}`);
    });

    step('Envelope panel: a value past the slider\'s usual range is shown as it is', async () => {
      await fresh();
      await loadSong('LongPad', songData({ adsr: { lead: { attack: 0.8, decay: 0.2, sustain: 0.7, release: 1.5 } } }));
      await openEnvPanel();
      await waitFor(`!!document.querySelector('.adsr-lane-el .mfx-cap')`);
      const [attack, release] = [await cdp.evaluate(`${envSlider('Attack')}.value`), await cdp.evaluate(`${envSlider('Release')}.value`)];
      if (parseFloat(attack) !== 0.8 || parseFloat(release) !== 1.5) {
        throw new Error(`attack 0.8 / release 1.5 should read as such, the sliders show ${attack} / ${release}`);
      }
    });

    step('Pitch: a note below A1 survives a nudge down and back up', async () => {
      await fresh();
      await loadSong('LowBass', songData({ tracks: { lead: [], bass: [note(0, 2, 43.65)], rhythm: [] } }));
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`${trackRow('Bass')}.querySelector('.lane .note').click()`);
      await waitFor(`!!${trackRow('Bass')}.querySelector('.lane .note.selected')`);
      await pressKey('ArrowDown'); await new Promise((r) => setTimeout(r, 150));
      await pressKey('ArrowUp'); await new Promise((r) => setTimeout(r, 700));
      const notes = await savedNotes('bass');
      if (notes.length !== 1 || Math.abs(notes[0].freq - 43.65) > 0.05) {
        throw new Error(`F1 down a semitone and back should be F1 again, got ${JSON.stringify(notes.map(n => n.freq))}`);
      }
    });

    step('Harmonics panel: a quick-start clicked twice puts the sliders back after a drag', async () => {
      await fresh();
      await openEnvPanel();
      await waitFor(`!!document.querySelector('.adsr-lane-el .mfx-cap')`);
      await pickWaveform('/^Harmonics$/');
      await waitFor(`!!document.querySelector('.harmonics-group')`);
      const quick = (name) => cdp.evaluate(`[...document.querySelectorAll('.harmonics-quickstart button')].find(b => b.textContent === ${JSON.stringify(name)}).click()`);
      await quick('Saw');
      await new Promise((r) => setTimeout(r, 200));
      const built = await cdp.evaluate(`${envSlider('H3 Amp')}.value`);
      // A drag paints the slider in place without a render. Clicking Saw again
      // puts state back to exactly what the row was built from, so the row
      // cache used to hand back that same row — still showing the drag.
      await setEnvSlider('H3 Amp', 0.9);
      await quick('Saw');
      await new Promise((r) => setTimeout(r, 200));
      const shown = await cdp.evaluate(`${envSlider('H3 Amp')}.value`);
      if (shown !== built) throw new Error(`Saw sets H3 to ${built}, the slider still shows the dragged ${shown}`);
    });

    step('Transport: Play while already playing schedules nothing more', async () => {
      await fresh();
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await penAt('Lead', 60, 40);
      await cdp.evaluate(`(() => {
        window.__starts = 0;
        const real = AudioScheduledSourceNode.prototype.start;
        AudioScheduledSourceNode.prototype.start = function (...a) { window.__starts++; return real.apply(this, a); };
      })()`);
      await cdp.evaluate(`document.getElementById('play').click()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);
      await new Promise((r) => setTimeout(r, 300));
      const first = await cdp.evaluate(`window.__starts`);
      if (!first) throw new Error('playing a song with a note in it should start at least one source');
      await cdp.evaluate(`document.getElementById('play').click()`);
      await new Promise((r) => setTimeout(r, 300));
      const second = await cdp.evaluate(`window.__starts`);
      await cdp.evaluate(`document.getElementById('stop').click()`);
      if (second !== first) {
        throw new Error(`a second Play while playing started ${second - first} more sources — the song would sound twice over`);
      }
    });

    step('Clips: a note nudged into the next clip lives in that clip only', async () => {
      await fresh();
      await loadSong('ClipCross', songData({
        tracks: {
          lead: [
            { start: 0, len: 8, source: 'c1', notes: [note(2, 1, 440)] },
            { start: 8, len: 8, source: 'c2', notes: [note(12, 1, 523.25)] },
          ],
          bass: [], rhythm: [],
        },
      }));
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`[...${trackRow('Lead')}.querySelectorAll('.lane .note')]
        .sort((a, b) => parseFloat(a.style.left) - parseFloat(b.style.left))[0].click()`);
      await waitFor(`!!${trackRow('Lead')}.querySelector('.lane .note.selected')`);
      // Column 2 to column 8: out of the first window and into the second.
      for (let i = 0; i < 6; i++) { await pressKey('ArrowRight'); await new Promise((r) => setTimeout(r, 60)); }
      await new Promise((r) => setTimeout(r, 700));
      const clips = await cdp.evaluate(`(() => {
        const d = JSON.parse(localStorage.getItem('music-studio-autosave'));
        return d.tracks.lead.map(c => ({ start: c.start, len: c.len, notes: c.notes.filter(n => n.freq === 440).map(n => n.start) }));
      })()`);
      const copies = clips.flatMap(c => c.notes);
      if (copies.length !== 1 || copies[0] !== 8) {
        // One object filed in both: the first clip kept it as hidden material,
        // so moving that clip later moved the note in the second one too.
        throw new Error(`the nudged A4 should be stored once, at column 8, got ${JSON.stringify(clips)}`);
      }
      const owner = clips.find(c => c.notes.length);
      if (owner.start !== 8) throw new Error(`the A4 should belong to the clip at 8, got ${JSON.stringify(clips)}`);
    });

    step('Export WAV: the live context is closed first, Play waits, and a failed render leaves playback working', async () => {
      await fresh();
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      // Placing a note auditions it, which leaves a live context open while
      // nothing is playing — the case the export used to overwrite unclosed.
      await penAt('Lead', 60, 40);
      await waitFor(`${trackRow('Lead')}.querySelectorAll('.lane .note').length === 1`);
      await cdp.evaluate(`(() => {
        window.__closed = 0;
        const close = AudioContext.prototype.close;
        AudioContext.prototype.close = function (...a) { window.__closed++; return close.apply(this, a); };
        window.__starts = { live: 0, offline: 0 };
        const start = AudioScheduledSourceNode.prototype.start;
        AudioScheduledSourceNode.prototype.start = function (...a) {
          window.__starts[this.context instanceof OfflineAudioContext ? 'offline' : 'live']++;
          return start.apply(this, a);
        };
        // Hold the render open, then fail it on demand.
        window.__failRender = null;
        OfflineAudioContext.prototype.startRendering = function () {
          return new Promise((_, reject) => { window.__failRender = () => reject(new Error('injected render failure')); });
        };
      })()`);
      await cdp.evaluate(`document.getElementById('file-menu-toggle').click()`);
      await cdp.evaluate(`document.getElementById('export-wav').click()`);
      await waitFor(`typeof window.__failRender === 'function'`, 30000);
      const closed = await cdp.evaluate(`window.__closed`);
      if (closed < 1) throw new Error('the audition\'s live AudioContext was left running when the export replaced it');

      await cdp.evaluate(`window.__starts = { live: 0, offline: 0 }`);
      await cdp.evaluate(`document.getElementById('play').click()`);
      await new Promise((r) => setTimeout(r, 400));
      const during = await cdp.evaluate(`({ playing: document.body.classList.contains('playing'), starts: window.__starts })`);
      if (during.playing || during.starts.offline) {
        throw new Error(`Play during "Rendering…" should do nothing, got ${JSON.stringify(during)} — the song was being scheduled into the file`);
      }

      await cdp.evaluate(`window.__failRender()`);
      await waitFor(`!document.getElementById('export-wav').disabled`, 10000);
      await cdp.evaluate(`window.__starts = { live: 0, offline: 0 }`);
      await cdp.evaluate(`document.getElementById('play').click()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);
      await new Promise((r) => setTimeout(r, 300));
      const after = await cdp.evaluate(`window.__starts`);
      await cdp.evaluate(`document.getElementById('stop').click()`);
      if (after.offline || !after.live) {
        throw new Error(`after a failed render Play should use a live context again, got ${JSON.stringify(after)}`);
      }
    });

    step('Keyboard: shortcuts do not reach the editor behind a modal dialog', async () => {
      await fresh();
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await penAt('Lead', 60, 40);
      await waitFor(`!!${trackRow('Lead')}.querySelector('.lane .note.selected')`);
      await cdp.evaluate(`document.getElementById('songs-btn').click()`);
      await waitFor(`document.getElementById('songs-dialog').open`);
      await cdp.evaluate(`document.querySelector('#songs-dialog button').focus()`);
      await pressKey('Backspace');
      await new Promise((r) => setTimeout(r, 200));
      const behind = await cdp.evaluate(`${trackRow('Lead')}.querySelectorAll('.lane .note').length`);
      if (behind !== 1) throw new Error(`Backspace with the Songs dialog open deleted the note behind it (${behind} left)`);
      // And the shortcut still works once the dialog is gone.
      await cdp.evaluate(`document.getElementById('songs-dialog').close()`);
      await cdp.evaluate(`document.activeElement && document.activeElement.blur()`);
      await pressKey('Backspace');
      await waitFor(`${trackRow('Lead')}.querySelectorAll('.lane .note').length === 0`)
        .catch(() => { throw new Error('Backspace should delete the selected note once the dialog is closed'); });
    });

    step('MIDI import: a note outside the lane\'s range comes in an octave inside it', async () => {
      await fresh();
      // Format 0, one track, 480 ppq: C1 (24) and E7 (100), a quarter each —
      // both outside E1..C7 (28..96).
      await cdp.evaluate(`(() => {
        const bytes = new Uint8Array([
          0x4D, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0x01, 0xE0,
          0x4D, 0x54, 0x72, 0x6B, 0, 0, 0, 22,
          0x00, 0x90, 24, 100, 0x83, 0x60, 0x80, 24, 0,
          0x00, 0x90, 100, 100, 0x83, 0x60, 0x80, 100, 0,
          0x00, 0xFF, 0x2F, 0x00,
        ]);
        const input = document.getElementById('import-midi-input');
        const dt = new DataTransfer();
        dt.items.add(new File([bytes], 'range.mid', { type: 'audio/midi' }));
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitFor(`document.querySelectorAll('#tracks > .track[data-kind="pitch"]').length === 5`);
      await new Promise((r) => setTimeout(r, 700));
      const freqs = await cdp.evaluate(`(() => {
        const d = JSON.parse(localStorage.getItem('music-studio-autosave'));
        const id = d.trackList.filter(t => t.kind === 'tone').pop().id;
        return window.__savedNotes(d, id).map(n => n.freq).sort((a, b) => a - b);
      })()`);
      // C2 (36) and E6 (88).
      if (JSON.stringify(freqs) !== JSON.stringify([65.41, 1318.51])) {
        throw new Error(`C1 and E7 should land on C2 and E6, got ${JSON.stringify(freqs)}`);
      }
    });

    step('Song I/O: levels in a loaded file are held to what their controls offer', async () => {
      await fresh();
      await loadSong('TooLoud', songData({
        gains: { lead: 50, bass: -3, rhythm: 1.2 },
        masterVol: 20,
        masterEQ: { low: 40, mid: -40, high: 0 },
        masterComp: { threshold: -24, ratio: 500, attack: 0.01, release: 0.25 },
        fm: { lead: { ratio: 2, depth: 30 } },
      }));
      await new Promise((r) => setTimeout(r, 700));
      const d = await cdp.evaluate(`JSON.parse(localStorage.getItem('music-studio-autosave'))`);
      const got = { lead: d.gains.lead, bass: d.gains.bass, masterVol: d.masterVol, eq: d.masterEQ, ratio: d.masterComp.ratio, fm: d.fm.lead };
      const want = { lead: 2, bass: 0, masterVol: 1, eq: { low: 12, mid: -12, high: 0 }, ratio: 20, fm: { ratio: 2, depth: 1 } };
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        throw new Error(`out-of-range levels should be held to the controls' range: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
      }
    });

    step('Transport: a second Play, or a Stop, while Play waits on the hard-sync module', async () => {
      await fresh();
      // Hold the hard-sync module's load open, so Play has to wait for it, and
      // count the hard-sync voices built: a sync note is an AudioWorkletNode,
      // not a source node, so counting start() calls would see only the LFOs.
      await cdp.evaluate(`(() => {
        window.__syncLoaded = null;
        window.__holdSync = (load) => {
          const add = AudioWorklet.prototype.addModule;
          AudioWorklet.prototype.addModule = function (url, ...a) {
            if (!String(url).includes('hardsync')) return add.call(this, url, ...a);
            return new Promise((res) => { window.__syncLoaded = () => (load ? add.call(this, url, ...a) : Promise.resolve()).then(res, res); });
          };
        };
        window.__holdSync(true);
        window.__voices = 0;
        const W = AudioWorkletNode;
        window.AudioWorkletNode = class extends W {
          constructor(c, name, o) { super(c, name, o); if (name === 'hardsync-processor') window.__voices++; }
        };
      })()`);
      await loadSong('SyncWait', songData({
        tracks: { lead: [note(0, 2, 440), note(4, 2, 440)], bass: [], rhythm: [] },
        waveform: { lead: 'sync', bass: 'triangle', rhythm: 'kit' },
      }));
      const play = () => cdp.evaluate(`document.getElementById('play').click()`);
      const runOnce = async (presses) => {
        await cdp.evaluate(`window.__voices = 0; window.__syncLoaded = null`);
        for (let i = 0; i < presses; i++) {
          await play();
          await waitFor(`typeof window.__syncLoaded === 'function'`);
        }
        await cdp.evaluate(`window.__syncLoaded()`);
        await waitFor(`document.body.classList.contains('playing')`, 8000);
        await new Promise((r) => setTimeout(r, 300));
        const n = await cdp.evaluate(`window.__voices`);
        await cdp.evaluate(`document.getElementById('stop').click()`);
        return n;
      };
      // 1. Two presses during the wait start one transport.
      const twice = await runOnce(2);
      const once = await runOnce(1);
      if (once !== 2 || twice !== once) {
        throw new Error(`two Play presses while waiting built ${twice} hard-sync voices, one Play builds ${once} (2 notes) — the song was scheduled twice`);
      }
      // 2. Stop during the wait: nothing plays afterwards, and nothing throws
      // (a page exception fails the step on its own).
      await cdp.evaluate(`window.__holdSync(false); window.__voices = 0; window.__syncLoaded = null`);
      await play();
      await waitFor(`typeof window.__syncLoaded === 'function'`);
      await cdp.evaluate(`document.getElementById('stop').click()`);
      await cdp.evaluate(`window.__syncLoaded()`);
      await new Promise((r) => setTimeout(r, 400));
      const after = await cdp.evaluate(`({ playing: document.body.classList.contains('playing'), voices: window.__voices })`);
      if (after.playing) throw new Error(`a Stop while Play waited should leave nothing playing, got ${JSON.stringify(after)}`);
    });

    step('Export MIDI: a long track name and a seventeenth tonal track still make a valid file', async () => {
      await fresh();
      const longName = 'L'.repeat(200);
      const ids = Array.from({ length: 17 }, (_, i) => 't' + i);
      await loadSong('ManyTracks', songData({
        trackList: [
          ...ids.map((id, i) => ({ id, name: i === 0 ? longName : 'T' + i, color: '#33ccff', kind: 'tone' })),
          { id: 'rhythm', name: 'Rhythm', color: '#888888', kind: 'rhythm' },
        ],
        tracks: { ...Object.fromEntries(ids.map(id => [id, [note(0, 1, 440)]])), rhythm: [{ start: 0, type: 'kick' }] },
        gains: {}, waveform: {}, pan: {},
      }));
      await cdp.evaluate(`(() => {
        window.__blobs = [];
        const make = URL.createObjectURL;
        URL.createObjectURL = (b) => { window.__blobs.push(b); return make.call(URL, b); };
      })()`);
      await cdp.evaluate(`document.getElementById('export-midi').click()`);
      await waitFor(`window.__blobs.length === 1`, 10000);
      // Walk every event of every track, the way any MIDI reader does: a meta
      // length written as one byte past 127 reads as a continuation and
      // throws the rest of the track out of step.
      const report = await cdp.evaluate(`(async () => {
        const b = new Uint8Array(await window.__blobs[0].arrayBuffer());
        const u32 = (p) => (b[p] << 24 | b[p + 1] << 16 | b[p + 2] << 8 | b[p + 3]) >>> 0;
        const vlq = (p) => { let v = 0, c; do { c = b[p++]; v = (v << 7) | (c & 0x7f); } while (c & 0x80); return [v, p]; };
        let p = 8 + u32(4);
        const names = [], noteChannels = [], problems = [];
        let track = 0;
        while (p < b.length) {
          const len = u32(p + 4), end = p + 8 + len;
          let q = p + 8, last = null, running = 0;
          while (q < end) {
            let d; [d, q] = vlq(q);
            let st = b[q];
            if (st < 0x80) st = running; else { q++; if (st < 0xF0) running = st; }
            if (st === 0xFF) {
              const type = b[q++]; let l; [l, q] = vlq(q);
              if (type === 0x03) names.push(String.fromCharCode(...b.slice(q, q + l)));
              last = type; q += l;
            } else if ((st & 0xF0) === 0x90 || (st & 0xF0) === 0x80) {
              if ((st & 0xF0) === 0x90) noteChannels.push([track, st & 0x0F]);
              last = st; q += 2;
            } else { problems.push('track ' + track + ': unexpected status ' + st + ' at ' + q); break; }
          }
          if (q !== end || last !== 0x2F) problems.push('track ' + track + ' does not end on End of Track');
          p = end; track++;
        }
        return { names, noteChannels, problems };
      })()`);
      if (report.problems.length) throw new Error(`the exported MIDI file does not parse: ${report.problems.join('; ')}`);
      // The tempo track carries no name, so the first name is the first track's.
      if (report.names[0] !== longName) throw new Error(`the 200-character track name should come back whole, got ${report.names[0] && report.names[0].length} characters`);
      // Track chunk 0 is the tempo track; chunks 1..17 are the tonal tracks.
      const tonalOnDrums = report.noteChannels.filter(([t, ch]) => t >= 1 && t <= 17 && ch === 9);
      if (tonalOnDrums.length) throw new Error(`a tonal track was written on the drum channel: chunks ${JSON.stringify(tonalOnDrums.map(x => x[0]))}`);
    });

    step('Duplicate track: the copy of a split track can still be healed, and not with the original', async () => {
      await fresh();
      await loadSong('DupSplit', songData({
        tracks: {
          lead: [
            { start: 0, len: 8, source: 'c1', notes: [note(2, 1, 440)] },
            { start: 8, len: null, source: 'c1', notes: [note(12, 1, 440)] },
          ],
          bass: [], rhythm: [],
        },
      }));
      // Lead is the active track after a load, so the inspector is its strip.
      await waitFor(`[...document.querySelectorAll('#inspector button')].some(b => /Duplicate track/.test(b.textContent))`);
      await cdp.evaluate(`[...document.querySelectorAll('#inspector button')].find(b => /Duplicate track/.test(b.textContent)).click()`);
      await waitFor(`document.querySelectorAll('#tracks > .track[data-kind="pitch"]').length === 3`);
      await new Promise((r) => setTimeout(r, 700));
      const clips = await cdp.evaluate(`(() => {
        const d = JSON.parse(localStorage.getItem('music-studio-autosave'));
        const copy = d.trackList.find(t => t.name === 'Lead copy').id;
        return { copy: d.tracks[copy].map(c => c.source), lead: d.tracks.lead.map(c => c.source) };
      })()`);
      if (clips.copy.length !== 2 || !clips.copy[0] || clips.copy[0] !== clips.copy[1]) {
        throw new Error(`the copy's two halves should share one source so they can be healed: ${JSON.stringify(clips)}`);
      }
      if (clips.lead.includes(clips.copy[0])) throw new Error(`the copy must not share a source with the original: ${JSON.stringify(clips)}`);
    });

    step('Arrange: sourceless clips stay separate in a copy, and a moved clip\'s hidden head never goes below column 0', async () => {
      const KEY = 'music-studio-autosave';
      const markers = [0, 8, 16, 24, 32].map((col, i) => ({ col, name: 'S' + (i + 1) }));
      const moveSection = async (what, to) => {
        const miss = await cdp.evaluate(`(() => {
          const w = document.getElementById('arrange-move-what');
          const o = [...w.options].find(o => o.textContent === ${JSON.stringify(what)});
          if (!o) return 'what: ' + [...w.options].map(o => o.textContent).join(' / ');
          w.value = o.value; w.dispatchEvent(new Event('change', { bubbles: true }));
          const t = document.getElementById('arrange-move-to');
          const d = [...t.options].find(o => o.textContent === ${JSON.stringify(to)});
          if (!d) return 'to: ' + [...t.options].map(o => o.textContent).join(' / ');
          t.value = d.value; t.dispatchEvent(new Event('change', { bubbles: true }));
          document.getElementById('arrange-move').click();
          return null;
        })()`);
        if (miss) throw new Error(`no such option — ${miss}`);
      };
      const lead = async () => {
        await new Promise((r) => setTimeout(r, 700));
        return cdp.evaluate(`JSON.parse(localStorage.getItem('${KEY}')).tracks.lead.map(c => ({ s: c.start, l: c.len, src: c.source, n: c.notes.map(n => n.start) }))`);
      };

      // 1. Two adjacent clips with no source (an older or hand-edited file),
      // inside S2, moved after S4: the copies must not come out as one
      // clip's two halves.
      await fresh();
      await loadSong('NoSource', songData({
        cols: 40, markers,
        tracks: { lead: [{ start: 8, len: 4, notes: [note(8, 1, 440)] }, { start: 12, len: 4, notes: [note(12, 1, 440)] }], bass: [], rhythm: [] },
      }));
      await openArrange();
      await moveSection('S2', 'after S4');
      await waitFor(`(JSON.parse(localStorage.getItem('${KEY}')) || { markers: [] }).markers.some(m => m.name === 'S2' && m.col === 24)`);
      const moved = (await lead()).filter(c => c.s >= 24 && c.s < 32);
      if (moved.length !== 2 || moved[0].src === moved[1].src) {
        throw new Error(`two unrelated clips should keep separate sources after a move: ${JSON.stringify(moved)}`);
      }

      // 2. A clip at 20 hiding a head at column 2. Moving S2 after S4 slides
      // the clip left by a bar, and pinning the head to its edge put it at -6.
      await fresh();
      await loadSong('HiddenHead', songData({
        cols: 40, markers,
        tracks: { lead: [{ start: 20, len: 4, source: 'c1', notes: [note(2, 1, 440), note(21, 1, 440)] }], bass: [], rhythm: [] },
      }));
      await openArrange();
      await moveSection('S2', 'after S4');
      await waitFor(`(JSON.parse(localStorage.getItem('${KEY}')) || { markers: [] }).markers.some(m => m.name === 'S2' && m.col === 24)`);
      const clips = await lead();
      const all = clips.flatMap(c => c.n);
      if (all.some(s => s < 0)) throw new Error(`no note may be saved before column 0: ${JSON.stringify(clips)}`);
      if (all.length !== 2) throw new Error(`the hidden head should be kept, not dropped: ${JSON.stringify(clips)}`);
    });

    step('Mute: a track unmuted during playback sounds at once, not from the next chunk', async () => {
      await fresh();
      const beats = [0, 1, 2, 3, 4, 5, 6, 7];
      await loadSong('Unmute', songData({
        tracks: { lead: beats.map((i) => note(i, 1, 440)), bass: [], rhythm: beats.map((i) => ({ start: i, type: 'kick' })) },
        mute: { lead: true, rhythm: true },
      }));
      // Keep every context, so the channels' own analysers can be read: they
      // are the only fftSize-256 ones except the master's.
      await cdp.evaluate(`(() => {
        window.__an = [];
        const real = BaseAudioContext.prototype.createAnalyser;
        BaseAudioContext.prototype.createAnalyser = function () { const a = real.call(this); window.__an.push(a); return a; };
        window.__peak = async (ms) => {
          // By size, not by position: the Seeking step's tap on the output is
          // installed on every later page and is an analyser of its own.
          const own = window.__an.filter((a) => a.fftSize === 256).slice(0, 3); // lead, bass, rhythm: trackList order
          const buf = new Float32Array(256), top = own.map(() => 0), end = performance.now() + ms;
          while (performance.now() < end) {
            own.forEach((a, i) => { a.getFloatTimeDomainData(buf); for (const v of buf) top[i] = Math.max(top[i], Math.abs(v)); });
            await new Promise((r) => setTimeout(r, 8));
          }
          return top;
        };
      })()`);
      await cdp.evaluate(`document.getElementById('play').click()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);
      const muted = await cdp.evaluate(`window.__peak(500)`);
      await cdp.evaluate(`document.querySelector('button[aria-label="Mute Lead"]').click()`);
      await cdp.evaluate(`document.querySelector('button[aria-label="Mute Rhythm"]').click()`);
      const open = await cdp.evaluate(`window.__peak(700)`);
      await cdp.evaluate(`document.getElementById('stop').click()`);
      if (muted.length !== 3 || muted.some((v) => v > 1e-3)) throw new Error(`muted tracks should be silent, channel peaks ${JSON.stringify(muted)}`);
      if (!(open[0] > 0.02) || !(open[2] > 0.02)) throw new Error(`unmuted mid-song, Lead and Rhythm should sound at once, channel peaks ${JSON.stringify(open)}`);
    });

    step('Automation: a step on a chunk boundary jumps there instead of fading across the chunk', async () => {
      await fresh();
      // Playing from the step's own column starts a chunk on it, the same call
      // the second chunk makes, without waiting out eight bars.
      await loadSong('AutoStep', songData({
        cols: 128, tracks: { lead: [note(64, 1, 440)], bass: [], rhythm: [] },
        markers: [], automation: { lead: { pan: [{ col: 0, value: 0.75 }, { col: 64, value: 0.75 }, { col: 64, value: -0.5 }, { col: 128, value: -0.5 }] } },
      }));
      await cdp.evaluate(`(() => {
        window.__pans = [];
        const real = BaseAudioContext.prototype.createStereoPanner;
        BaseAudioContext.prototype.createStereoPanner = function () { const p = real.call(this); window.__pans.push(p); return p; };
        const cell = document.querySelectorAll('.ruler-cell')[64], r = cell.getBoundingClientRect();
        const at = (type, t) => t.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 5, button: 0, clientX: r.left, clientY: r.top + 2 }));
        at('pointerdown', cell); at('pointerup', window);
        document.getElementById('play').click();
      })()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);
      await new Promise((r) => setTimeout(r, 400));
      const got = await cdp.evaluate(`({ n: window.__pans.length, pan: window.__pans[0].pan.value })`);
      await cdp.evaluate(`document.getElementById('stop').click()`);
      if (got.n !== 3 || Math.abs(got.pan + 0.5) > 0.01) throw new Error(`after the step the pan should be -0.5, got ${JSON.stringify(got)}`);
    });

    step('Length: a full-length song stays whole bars in every meter, and can still be resized', async () => {
      const bars = () => cdp.evaluate(`document.getElementById('len-bars').textContent`);
      const click = (id) => cdp.evaluate(`document.getElementById('${id}').click()`);
      for (const [meter, full, less] of [['7/8', '83 bars', '82 bars'], ['5/4', '58 bars', '57 bars'], ['3/4', '96 bars', '95 bars']]) {
        await fresh();
        await loadSong('FullLength', songData({ cols: 576, tracks: { lead: [note(575, 1, 440)], bass: [], rhythm: [] } }));
        await waitFor(`document.getElementById('len-bars').textContent === '72 bars'`);
        await cdp.evaluate(`(() => { const s = document.getElementById('time-sig'); s.value = '${meter}'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
        // Up, never down: the last eighth holds a note.
        if (await bars() !== full) throw new Error(`72 bars of 4/4 in ${meter} should be ${full}, got ${await bars()}`);
        await click('len-plus');
        if (await bars() !== full) throw new Error(`${full} is the ceiling in ${meter}, got ${await bars()}`);
        await click('len-minus');
        if (await bars() !== less) throw new Error(`Length - in ${meter} should give ${less}, got ${await bars()}`);
        await click('len-plus');
        if (await bars() !== full) throw new Error(`Length + in ${meter} should go back to ${full}, got ${await bars()}`);
      }
      // A file saved while the length was stuck opens as whole bars, all of it.
      await fresh();
      await loadSong('SavedStuck', songData({ cols: 576, timeSig: { num: 7, den: 8 }, tracks: { lead: [note(575, 1, 440)], bass: [], rhythm: [] } }));
      if (await bars() !== '83 bars') throw new Error(`576 eighths of 7/8 should open as 83 bars, got ${await bars()}`);
    });

    step('Recording: the song starts exactly one bar after the first count-in click', async () => {
      await fresh();
      await loadSong('CountIn', songData({ tempo: 240, tracks: { lead: [], bass: [], rhythm: [{ start: 0, type: 'kick' }] } }));
      // Every oscillator start, with its frequency: 1800 Hz is the accented click.
      await cdp.evaluate(`(() => {
        window.__starts = [];
        const real = OscillatorNode.prototype.start;
        OscillatorNode.prototype.start = function (t) { window.__starts.push({ hz: this.frequency.value, type: this.type, t }); return real.call(this, t); };
      })()`);
      await cdp.evaluate(`document.getElementById('metronome-btn').click()`); // so the downbeat clicks too
      await cdp.evaluate(`${trackRow('Lead')}.querySelector('button[aria-label^="Record-arm"]').click()`);
      await cdp.evaluate(`document.getElementById('record-btn').click()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);
      const accents = await cdp.evaluate(`window.__starts.filter((s) => s.type === 'square' && s.hz === 1800).map((s) => s.t)`);
      await cdp.evaluate(`document.getElementById('stop').click()`);
      if (accents.length < 2) throw new Error(`expected the count-in's accent and the downbeat's, got ${JSON.stringify(accents)}`);
      const gap = accents[1] - accents[0];
      if (Math.abs(gap - 1) > 0.001) throw new Error(`one bar at 240 BPM is 1 s, the downbeat came ${gap.toFixed(4)} s after the count-in's first click`);
    });

    // Builds a one-track SMF (480 PPQ) from [tick, ...bytes] events and feeds it
    // to the import control, the way a picked file arrives.
    const importMidiEvents = async (events) => {
      const vlq = (n) => { const out = [n & 0x7f]; while ((n >>= 7)) out.unshift((n & 0x7f) | 0x80); return out; };
      let last = 0;
      const ev = [];
      for (const [tick, ...bytes] of events) { ev.push(...vlq(tick - last), ...bytes); last = tick; }
      ev.push(0, 0xff, 0x2f, 0);
      const bytes = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0x01, 0xe0, 0x4d, 0x54, 0x72, 0x6b, 0, 0, (ev.length >> 8) & 255, ev.length & 255, ...ev];
      await pickFile('import-midi-input', 'import.mid', Buffer.from(bytes));
    };
    const pickFile = async (inputId, name, content) => {
      const file = path.join(fs.mkdtempSync(path.join(require('os').tmpdir(), 'ms-pick-')), name);
      fs.writeFileSync(file, content);
      const doc = await cdp.send('DOM.getDocument', {});
      const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#' + inputId });
      await cdp.send('DOM.setFileInputFiles', { nodeId, files: [file] });
      await new Promise((r) => setTimeout(r, 900));
    };
    const catchAlerts = () => cdp.evaluate(`window.__alerts = []; window.alert = (m) => { window.__alerts.push(String(m)); }; window.confirm = () => true;`);

    step('MIDI import: notes past the longest song are left out and counted', async () => {
      await fresh();
      await catchAlerts();
      const ev = [];
      for (let bar = 0; bar < 80; bar++) ev.push([bar * 1920, 0x90, 60, 100], [bar * 1920 + 480, 0x80, 60, 0]);
      await importMidiEvents(ev);
      await waitFor(`(JSON.parse(localStorage.getItem('music-studio-autosave')) || {}).cols === 576`, 8000)
        .catch(() => { throw new Error('the import never filled the song'); });
      const d = await draft();
      const added = d.trackList.find((t) => !['lead', 'harmony', 'bass', 'pad', 'rhythm'].includes(t.id));
      const notes = await savedNotes(added.id);
      const alerts = await cdp.evaluate(`window.__alerts`);
      if (d.cols !== 576 || notes.length !== 72) throw new Error(`72 bars should hold 72 of the 80 notes, got ${notes.length} in ${d.cols} columns`);
      if (alerts.length !== 1 || !/72 bars/.test(alerts[0]) || !/\b8 notes/.test(alerts[0])) throw new Error(`the import should say that 8 notes were left out, it said ${JSON.stringify(alerts)}`);
    });

    step('MIDI import: drums get a kit track of their own when the song has none', async () => {
      await fresh();
      await loadSong('NoKit', songData({ trackList: [{ id: 'lead', name: 'Lead', color: '#33ccff', kind: 'tone' }], tracks: { lead: [] } }));
      await catchAlerts();
      await importMidiEvents([[0, 0x99, 36, 100], [60, 0x89, 36, 0], [480, 0x99, 38, 100], [540, 0x89, 38, 0]]);
      const d = await draft();
      const kits = d.trackList.filter((t) => t.kind === 'rhythm');
      if (kits.length !== 1) throw new Error(`expected one new kit track, got ${JSON.stringify(d.trackList)}`);
      const hits = await savedNotes(kits[0].id);
      if (hits.map((h) => h.type + h.start).join() !== 'kick0,snare2') throw new Error(`expected a kick and a snare, got ${JSON.stringify(hits)}`);
    });

    step('Transport: undoing a tempo change while playing keeps the playhead where it is', async () => {
      await fresh();
      await loadSong('UndoTempo', songData({ tempo: 240, cols: 64 }));
      const setTempo = (v) => cdp.evaluate(`(() => { const t = document.getElementById('tempo'); t.value = ${v}; t.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await setTempo(60);
      await cdp.evaluate(`document.getElementById('play').click()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);
      await new Promise((r) => setTimeout(r, 1500));
      const got = await cdp.evaluate(`(async () => {
        const x = () => parseFloat(document.querySelector('.playhead').style.left);
        const px = document.querySelectorAll('.ruler-cell')[1].getBoundingClientRect().width;
        const before = x();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true }));
        await new Promise((r) => setTimeout(r, 120));
        return { cols: (x() - before) / px, tempo: document.getElementById('tempo').value };
      })()`);
      await cdp.evaluate(`document.getElementById('stop').click()`);
      if (got.tempo !== '240') throw new Error(`undo should bring back 240 BPM, got ${got.tempo}`);
      if (!(got.cols > -0.5 && got.cols < 3)) throw new Error(`the playhead jumped ${got.cols} columns on the undo`);
    });

    step('Track FX: the Delay send follows a tempo change while playing', async () => {
      await fresh();
      await loadSong('DelayTempo', songData({ tempo: 120 })); // no notes, so no per-note echo delays
      await cdp.evaluate(`(() => {
        window.__delays = [];
        const real = BaseAudioContext.prototype.createDelay;
        BaseAudioContext.prototype.createDelay = function (max) { const d = real.call(this, max); if (max === 1) window.__delays.push(d); return d; };
        document.getElementById('play').click();
      })()`);
      await waitFor(`document.body.classList.contains('playing')`, 8000);
      const times = () => cdp.evaluate(`window.__delays.map((d) => d.delayTime.value)`);
      const at120 = await times();
      await cdp.evaluate(`(() => { const t = document.getElementById('tempo'); t.value = 60; t.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await new Promise((r) => setTimeout(r, 200));
      const at60 = await times();
      await cdp.evaluate(`document.getElementById('stop').click()`);
      if (at120.length !== 1 || Math.abs(at120[0] - 0.375) > 1e-3 || Math.abs(at60[0] - 0.75) > 1e-3) {
        throw new Error(`a dotted eighth is 0.375 s at 120 BPM and 0.75 s at 60, got ${JSON.stringify({ at120, at60 })}`);
      }
    });

    step('Bend: the target travels with a note moved by arrow key or by drag', async () => {
      await fresh();
      const bent = (start) => note(start, 2, 440, { bend: 493.88 }); // A4 up a whole tone
      await loadSong('BendMove', songData({ tracks: { lead: [bent(0), bent(8)], bass: [], rhythm: [] } }));
      await activateByName('Lead');
      const press = (key) => cdp.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: '${key}', bubbles: true }))`);
      const check = async (how, moved) => {
        await new Promise((r) => setTimeout(r, 700));
        const notes = (await savedNotes('lead')).sort((a, b) => a.start - b.start);
        const semis = (n) => 12 * Math.log2(n.bend / n.freq);
        const away = notes.filter((n) => Math.abs(n.freq - 440) > 1);
        if (away.length !== moved) throw new Error(`${how}: expected ${moved} moved note(s), got ${JSON.stringify(notes)}`);
        if (notes.length !== 2 || notes.some((n) => Math.abs(semis(n) - 2) > 0.02)) throw new Error(`${how}: every bend should still be 2 semitones, got ${JSON.stringify(notes.map(semis))}`);
      };
      const noteEl = (i) => `[...${trackRow('Lead')}.querySelectorAll('.lane .note')].sort((a, b) => parseFloat(a.style.left) - parseFloat(b.style.left))[${i}]`;
      await cdp.evaluate(`document.querySelector('[data-tool="pen"]').click()`);
      await cdp.evaluate(`${noteEl(0)}.click()`);
      await press('ArrowUp');
      await check('arrow key', 1);
      await cdp.evaluate(`document.querySelector('[data-tool="grab"]').click()`);
      await cdp.evaluate(`(() => {
        const n = ${noteEl(1)}, r = n.getBoundingClientRect();
        const at = (type, dy, t) => t.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 7, button: 0, clientX: r.left + 3, clientY: r.top + r.height / 2 + dy }));
        at('pointerdown', 0, n); at('pointermove', -r.height, window); at('pointermove', -3 * r.height, window); at('pointerup', -3 * r.height, window);
      })()`);
      await check('drag', 2);
      await cdp.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
      await cdp.evaluate(`[0, 1].forEach((i) => ${noteEl('i')}.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })))`);
      await press('ArrowDown');
      await check('arrow key on a group', 1); // the first is back on A4
    });

    step('Portamento: a glide over a scheduling boundary is one voice, and its target still sounds on its own', async () => {
      await fresh();
      // 2/4 at 300 BPM: a chunk is 32 eighths, 3.2 s. The target is on the edge.
      await loadSong('PortaEdge', songData({
        tempo: 300, cols: 64, timeSig: { num: 2, den: 4 },
        tracks: { lead: [note(28, 4, 220, { porta: true }), note(32, 4, 330), note(40, 2, 440)], bass: [], rhythm: [] },
      }));
      await cdp.evaluate(`(() => {
        window.__sq = 0;
        const real = OscillatorNode.prototype.start;
        OscillatorNode.prototype.start = function (t) { if (this.type === 'square') window.__sq++; return real.call(this, t); };
      })()`);
      const voices = async (ms) => {
        await cdp.evaluate(`window.__sq = 0; document.getElementById('play').click()`);
        await waitFor(`document.body.classList.contains('playing')`, 8000);
        await new Promise((r) => setTimeout(r, ms));
        const n = await cdp.evaluate(`window.__sq`);
        await cdp.evaluate(`document.getElementById('stop').click()`);
        return n;
      };
      const whole = await voices(3400);
      if (whole !== 2) throw new Error(`the glide and the note after it are 2 voices, got ${whole}`);
      // Started on the target itself, nothing glides into it: it must sound.
      await cdp.evaluate(`(() => {
        const cell = document.querySelectorAll('.ruler-cell')[32], r = cell.getBoundingClientRect();
        const at = (type, t) => t.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 5, button: 0, clientX: r.left, clientY: r.top + 2 }));
        at('pointerdown', cell); at('pointerup', window);
      })()`);
      const fromTarget = await voices(300);
      if (fromTarget !== 2) throw new Error(`playing from the target should sound it and the note after, got ${fromTarget} voices`);
    });

    step('Song I/O: broken values in a file are dropped or held to range, and nothing leaks from the song before', async () => {
      await fresh();
      await loadSong('Waltz', songData({ timeSig: { num: 3, den: 4 }, cols: 30, masterVol: 0.9 }));
      await loadSong('Broken', songData({
        tracks: {
          lead: [note(0, 1, 440, { vel: 50, pan: 'x', bend: 'up', arp: 'maj' }), { start: 1, len: 1 }, { start: 'two', len: 1, freq: 440 }, note(3, 0, 440), null],
          bass: [{ start: 'x', len: -4, notes: [note(2, 1, 220)] }],
          rhythm: [{ start: 0, type: 'kick' }, { start: 1, type: 'gong' }, { type: 'snare' }],
        },
        automation: { lead: { gain: [{ col: 0, value: 1000 }, { col: 8, value: -3 }] } },
      }));
      await new Promise((r) => setTimeout(r, 700));
      const d = await draft();
      const lead = await savedNotes('lead');
      if (lead.length !== 1) throw new Error(`only the first Lead note is playable, got ${JSON.stringify(lead)}`);
      const n = lead[0];
      if (n.vel !== 1 || n.pan != null || n.bend != null || n.arp != null) throw new Error(`its bad values should fall back to defaults: ${JSON.stringify(n)}`);
      if ((await savedNotes('bass')).length !== 1) throw new Error(`a clip with a broken window should open to the whole track: ${JSON.stringify(d.tracks.bass)}`);
      const hits = (await savedNotes('rhythm')).map((h) => h.type + h.start).join();
      if (hits !== 'kick0,hihat1') throw new Error(`an unknown piece plays as a hi-hat and a hit without a place is dropped, got ${hits}`);
      const curve = d.automation.lead.gain.map((p) => p.value).join();
      if (curve !== '2,0') throw new Error(`automation should be held to the lane's range, got ${curve}`);
      if (d.timeSig.num !== 4 || d.masterVol !== 0.45) throw new Error(`a file without a meter or master level gets the defaults, not the last song's: ${JSON.stringify([d.timeSig, d.masterVol])}`);
    });

    step('Song I/O: a file holding only null is refused with a message', async () => {
      await fresh();
      await catchAlerts();
      await pickFile('load-file-input', 'nothing.json', 'null');
      const alerts = await cdp.evaluate(`window.__alerts`);
      if (alerts.length !== 1 || !/wrong format/.test(alerts[0])) throw new Error(`expected the wrong-format message, got ${JSON.stringify(alerts)}`);
    });

    step('Export code: pan on a note and on a hit is in the code', async () => {
      await fresh();
      await loadSong('PanCode', songData({ tracks: { lead: [note(0, 1, 440, { pan: -0.5 })], bass: [], rhythm: [{ start: 0, type: 'kick', pan: 0.25 }] } }));
      await cdp.evaluate(`(() => { document.querySelector('#file-menu-toggle').click(); document.getElementById('export').click(); })()`);
      await waitFor(`document.getElementById('exportBox').style.display === 'block'`);
      const code = await cdp.evaluate(`document.getElementById('exportBox').value`);
      if (!/\{ f: 440,[^}]*pan: -0\.5/.test(code) || !/\{ type: 'kick',[^}]*pan: 0\.25/.test(code)) throw new Error(`pan is missing from the code: ${code.slice(0, 600)}`);
    });

    step('Service worker: an update deletes this app\'s old caches and nobody else\'s', async () => {
      // GitHub Pages serves every project of an account from one origin, and
      // caches belong to the origin.
      const src = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8');
      const current = src.match(/const CACHE_NAME = '([^']+)'/)[1];
      const on = {}, deleted = [];
      const caches = { keys: async () => ['music-studio-v1', current, 'other-game-v3'], delete: async (k) => { deleted.push(k); } };
      const self = { addEventListener: (type, fn) => { on[type] = fn; }, clients: { claim: async () => {} }, location: { origin: 'x' } };
      new Function('self', 'caches', src)(self, caches);
      let done;
      on.activate({ waitUntil: (p) => { done = p; } });
      await done;
      if (deleted.join() !== 'music-studio-v1') throw new Error(`only music-studio-v1 should go, deleted ${JSON.stringify(deleted)}`);
    });

    for (const s of steps) await s();
    if (ONLY && !ran) errors.push(`--only ${JSON.stringify(ONLY)} matched no step, so nothing was checked`);
  } finally {
    if (cdp) cdp.close();
    if (launched) await launched.cleanup();
    server.kill();
  }

  console.log('');
  if (errors.length) {
    console.log(`FAILED — ${errors.length} error(s):`);
    for (const e of errors) console.log('  ' + e);
    process.exit(1);
  }
  console.log('All checks passed, no console errors.');
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
