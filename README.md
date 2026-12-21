# 🎵 Web Audio Studio

A browser-based **synth-based music studio**. Compose looping tracks the way you
would in a small studio (Pro Tools–style stacked lanes) — everything is
synthesised live with the Web Audio API, so there are **no audio files and no
dependencies**. It's a single self-contained `index.html` plus a small song-data
module.

It was extracted from the [Frog vs Toad](https://github.com/Ruperto72/frogger-multiplayer)
game, whose soundtrack ships here as the **Froggy Hop** example song.

<img src="docs/img/editor.png" alt="The editor with the Rust Foundry example
loaded: two riff tracks in the piano roll, their insert chain lettered A–G in
the track headers, and the whole chain's knobs in the inspector column on the
right." width="900">

<sub>The editor, with `Rust Foundry` loaded. Each track's inserts are lettered
chips in its header; the knobs live in the inspector column on the right.</sub>

## Features

### Editing

- Stacked **tracks** with a shared timeline and playhead. Add, rename, remove,
  reorder and **duplicate** tonal tracks (the part and the whole voice), plus
  one or more **rhythm** tracks sharing a 10-piece kit (kick, snare, rim,
  hi-hat, open hat, shaker, tom, clap, crash, ride)
- **Pen / Eraser / Grab** tools: drag to move, drag the right edge to resize,
  drag empty space to marquee-select. Multi-select, copy/paste, undo/redo
- Selectable **grid** (1/4, 1/8, 1/16 and triplets), a **swing** control, and
  **Free** placement (Pro Tools' Slip) to place, drag and resize without
  snapping
- **Time signature** (4/4, 3/4, 6/8, …), named **timeline markers**, a **loop**
  range and zoom
- **Clips** — a track's part lives in windows onto its notes, so trimming an
  edge *hides* material instead of deleting it, and pulling the edge back
  returns the same notes. Split at the playhead, heal two halves back
  together, or drag a clip along the timeline with everything it holds
- A **playable piano keyboard** down the left of every tonal track — press a
  key to hear it through that track's instrument, drag down the keys to
  glissando
- A **note lane** per track (the **Note** button): one stem per note or hit,
  showing **velocity**, **pan** or **bend**, each dragged by its head — so you
  can compare levels by height at a glance
- **Ghost notes** — the other tonal tracks' notes show faintly in the active
  track's roll, so you can see the chords while you write the melody over
  them. Toggle beside the Grid picker

### Harmony & key

- **Key and scale** — pick a tonic and a scale in the bottom bar and the lane
  shades every row outside it and marks the tonic. Nothing is forbidden; you
  can *see* the wrong notes before you hear them. Turn on **In scale** and a
  note placed or dragged with the mouse moves to the nearest pitch in the
  scale (playing is never corrected)
- **Chords** — place several pitches in one column, or build one from a
  selected note with the inspector's quick voicings (power chord, maj, min,
  dim, aug, sus2, sus4, 7, maj7, m7)
- **Chord progressions** (I–V–vi–IV, ii–V–I, the Andalusian cadence, a 12-bar
  blues, …) written into a track one chord per bar, in the song's key. Stored
  as scale degrees, so the same progression comes out major or minor with the
  scale
- **Parts that follow the chords** — from the same Chords dialog, write a bass
  line (roots, root–fifth, eighth pulse, octaves, a chord walk) or an arpeggio
  (up, down, up-down, broken chord, fast 7ths) built from the chords another
  track is playing

### Rhythm

- Built-in **rhythm patterns** (Rock, Techno, Disco, Swing, Hip-Hop, House,
  Breakbeat, Funk, Half-time, Bossa Nova, Reggae, Trap) to audition and stamp
  into a rhythm track. Every hit has its own velocity, each pattern has a
  **fill** for the last bar of every phrase (2, 4 or 8 bars, or off) with a
  crash after it, and the kit is spread across the stereo field on insert
- **Euclidean rhythms** — spread a number of hits as evenly as they go over a
  number of steps on one piece (the tresillo, the bossa clave, a
  five-against-four drift, …), rotate it, and insert it as a *layer* that
  replaces only that piece
- **Three drum kits** per rhythm track — **Retro** (tight and dry, the 8-bit
  default), **80s** (gated snare, long crash, wide clap) and
  **Acoustic-ish** (lower kick, more skin on the snare). Switching re-voices
  the part without touching a hit
- **Per-hit velocity and pan** — velocity shapes the **tone** as well as the
  level, so a soft hit is darker, like a real drum struck gently

### Fixing & varying a part

Four menu panels that act on the selection, or on the whole active track
when nothing is selected. They stay open beside the roll, so you can select,
press and listen in a loop.

- **Timing** — **Quantize** with a **strength** (100% lands every note on the
  grid, 50% halves the error and keeps the feel), and **Humanize**
- **Transpose** — by semitones, octaves or, with a key set, **scale steps**,
  so a melody nudged upward stays in the key. **Fit to the scale** pulls a
  take onto the nearest scale tones without merging two notes into one.
  With **In scale** on, **↑/↓** move by a scale step and **Alt+↑/↓** stay
  chromatic
- **Dynamics** — **Vary** walks each note's velocity around where it already
  is; **Accent the beat** plays the notes on a beat harder
- **Variation** — move a share of the notes to a neighbouring scale step, jump
  some an octave, or thin the part out while keeping every downbeat. Press
  again for a different answer

### Arranging

- **Arrange** — insert or delete bars across the whole song at once: every
  track, its automation, the markers and the loop move together
- Markers double as **sections** (Verse, Chorus, …): duplicate one, copy it to
  the end, delete it, or move it elsewhere in the song

### Recording & MIDI

- **Recording from the computer keyboard** — arm a track with its **R**
  button, hit Record for a bar of count-in, and play: a tracker-style layout
  (ZSXDCV… plus the row above for sharps, QWERTY an octave up, `[`/`]` to
  shift octave) on tonal tracks, the ten kit pieces on rhythm tracks. What you
  play is kept as played, not snapped to the grid — tidy it afterwards with
  **Timing**
- A **metronome** that clicks on every beat, accented on the downbeat, and
  never reaches an exported WAV. **Tap tempo** beside the tempo field
- **Overdub** — turn **Loop** on before you record and each lap adds to what's
  already there. Playing the same pitch in the same place replaces just that
  note
- **Step entry** — with a track armed and the transport *stopped*, the same
  keys write a note at the playhead and move it on one step. Keys held
  together land as a chord; `←`/`→` move through time, `↑`/`↓` between tracks,
  `Home`/`End` to the ends, `Backspace` steps back and clears
- **MIDI keyboard** — **Connect MIDI keyboard** in the menu and play a real
  keyboard into the armed track, **with velocity**, for monitoring, recording
  and step entry alike. Listens to every input on every channel. Drum pads
  follow General MIDI; **Drum pads…** in the menu teaches any pad which kit
  piece it plays, and a pad that maps to nothing tells you its note number

### Sound design

- Per-track **waveform** — square, **PWM** (a pulse width that sweeps
  continuously across the part), triangle, saw, sine, **half sine**, an **NES
  triangle** wavetable, **saw+tri**, **hard sync** (with a sweep), a
  Karplus-Strong **pluck**, pitched **noise** (a chip's noise channel, so it
  buzzes at the note), **ring modulation**, **FM** (modulator ratio/depth) and
  additive **harmonics** (eight partials)
- Per-track **ADSR envelope**, a resonant **lowpass filter** with its own
  envelope amount, an **arpeggio speed**, and a **duty cycle** (pulse width)
  for square-wave tracks that any single note can override
- **Instrument presets** — nine built-in starting points (electric piano,
  bell, marimba, plucked string, brass, warm pad, round bass, upright bass,
  chip lead), all made from the synth's own settings. Load one, tune it, and
  save the result as your own preset. An acoustic piano is *not* among them —
  that needs samples (see `TODO.md`)
- Per-track **FX**: Delay / Chorus / Reverb sends, a 3-band **EQ**, a
  **compressor**, a **bitcrush** downsampler, a **tremolo**, a **formant**
  filter (vowel shapes) and, on tonal tracks, a **vibrato** — all neutral by
  default. The track header shows them as compact **chips**; the knobs live
  in the inspector column, which shows the active track's whole chain
  whenever no note is selected
- Per-note effects: velocity, **pan**, bend, vibrato, tremolo, pulse width,
  arpeggio, portamento, bitcrush, echo, chorus and reverb
- **Automation curves** per track — draw Volume, Pan, or Delay/Chorus/Reverb
  send over time
- **Master bus**: 3-band EQ, compressor with a parallel ("New York") blend,
  kick/snare **sidechain** ducking, a lo-fi downsampler, and a live spectrum
  plus approximate LUFS meter. Click the **Master** cell in the bottom bar and
  the whole chain opens in the same inspector column a track's effects use

<img src="docs/img/master.png" alt="The master bus selected: its five effect
chips in the bottom bar and all five groups — EQ, Comp, Par Comp, Sidechain,
Downsample — open together in the inspector column." width="900">

<sub>The master bus takes the same strip a track does, so its five groups are
visible at once. A chip is dimmed while its effect is doing nothing.</sub>

### Saving & exporting

- **Song library** — bundled examples, and your own songs saved in this
  browser (**Save**, Ctrl+S). Unsaved changes are asked about before anything
  replaces them, and a session that ended unsaved comes back as *Unsaved*
- **Save as .json / Load .json** — in Chrome/Edge through the browser's own
  file picker, remembering one project folder for Save, Load, Export MIDI and
  Export WAV together (Firefox/Safari fall back to a plain download)
- **Export / Import MIDI** — a Standard MIDI File (format 1), velocity
  included
- **Export WAV** renders the whole song offline
- **Export code** writes the song as `TRACKS` / `RHYTHM_TRACKS` JS literals to
  drop into a game, with a Copy button

### Access & devices

- **Keyboard & screen reader**: Tab reaches every control with a visible focus
  ring, Shift+←/→ walks the notes of a track and Home/End jump to its ends,
  each selection announced as pitch and bar/beat. With step entry, a song can
  be written and read back without a mouse at all
- **On a phone it's a player** — below 760px the page becomes a song list with
  a transport, a draggable position bar and a level meter. "Open the editor
  anyway" is there if you disagree, and the ☰ menu's "Back to the player"
  undoes it
- **Installable PWA** — works offline once loaded, and can be added to the
  home screen as a standalone/fullscreen app; the **Fullscreen** menu item
  toggles fullscreen in a normal tab

<img src="docs/img/player.png" alt="The phone player: song name, position bar,
transport and level meter pinned at the top, with a scrolling list of songs
below." width="300">

The in-depth guide is [`help.html`](help.html), also reachable from **Help** in
the app's menu.

## Roadmap

Still open (see `TODO.md` for the full breakdown):

- **Sampling** — sample playback and granular synthesis
- **Sharing & collaboration** — share links, cloud sync and live multi-user
  editing
- **Alternative takes** per track
- **Localisation** — the interface is English only

## Run it locally

No build step, nothing to install. Serve the folder over http:// (ES modules
don't work from `file://`):

```bash
node dev.js               # starts the server and opens a browser
node dev-server.js        # server only — then open http://localhost:8080
```

On Windows you can double-click `start.cmd` instead of opening a terminal.
Any static server works too, e.g. `python3 -m http.server 8080`.

There's no build or lint step and no test framework. The closest thing to a
test command is the headless smoke test:

```bash
node verify.js            # the whole suite
node verify.js --only kit # just the steps whose name contains "kit"
```

It starts its own server, drives the app through its core interactions in a
real headless Chromium over the Chrome DevTools Protocol, and fails if any
expectation is wrong *or* if the page logs a console error at any point. It
needs a Chromium-family browser on the machine (`CHROME_PATH=…` to point at a
specific one). CI runs it on every push to `main` and on pull requests
(`.github/workflows/verify.yml`).

The screenshots and the app icon are generated the same way, so they can be
refreshed rather than re-staged by hand:

```bash
node shots.js             # rewrites docs/img/*.png and docs/img/help/*.png
node icons.js             # rewrites icons/*.png and icons/*.svg
```

## Songs: examples vs. your own

- **Examples** live in `songs/` and are listed in `songs/index.json` —
  twenty-one at the time of writing, from `froggy-hop.json` (the game demo) to
  the SID-voiced Bach arrangements (`inventio.json`, `air.json`, …). They load
  over the network via the **Songs** menu.
- **Your songs** are saved in the browser's `localStorage` — nothing is
  uploaded. **Songs** lists them first, with Load/Delete and *Save as*.
- **Save as .json / Load .json** move a song in and out as a file.

The page always starts as a fresh project with the starter tracks (Lead,
Harmony, Bass, Pad and Rhythm, all empty); pick a song from the **Songs**
menu. Work is autosaved to this browser in the background as crash recovery —
it's never restored automatically, only offered back in the Songs list.

### Add an example song

1. In the editor, build a song and click **Save as .json**.
2. Drop the file into `songs/` (e.g. `songs/my-tune.json`).
3. Add an entry to `songs/index.json`:
   ```json
   { "file": "my-tune.json", "name": "My Tune", "desc": "One-line description." }
   ```
4. Bump `CACHE_NAME` in `sw.js` so installed clients pick up the change.

`node verify.js` checks every bundled song against what the loader accepts,
and `index.json` against the files on disk.

## Deploy to GitHub Pages

The site is fully static, so it needs no build and no workflow. Once this
folder is the root of its own repo:

1. **Settings → Pages → Build and deployment → Source: _Deploy from a branch_,
   `main` / `/ (root)`.**
2. Push to `main`.

Pages serves the whole folder, so the examples load from the same origin.
(`.nojekyll` is included so the files are served as-is.)

## Installing on Android

This is a [Progressive Web App](https://web.dev/progressive-web-apps/): open
the site in Chrome on Android, then use the browser menu's **Add to Home
screen** / **Install app** option (Chrome may also prompt automatically). The
installed app opens without browser chrome and keeps working offline once
it's been loaded once, since `sw.js` precaches the app shell and the bundled
example songs. `manifest.webmanifest` requests fullscreen display where the
browser supports it (falling back to a standalone app window otherwise).

## Layout

```
index.html                  the editor (self-contained: HTML + CSS + JS + synthesis)
help.html                   the in-depth guide — opens in its own tab, works offline too
js/song-data.js             the demo song's note data (TRACKS, RHYTHM_TRACKS, TEMPO_BPM)
js/downsample-processor.js  AudioWorklet behind the master and per-track bitcrush
songs/                      example songs + index.json
manifest.webmanifest        PWA manifest (name, icons, display mode)
sw.js                       service worker: offline cache for the app shell
icons/                      generated app icons (see icons.js)
dev-server.js               tiny static server for local use
dev.js                      starts dev-server.js and opens a browser
start.cmd                   Windows double-click entry point
verify.js                   headless-browser smoke test
shots.js                    regenerates the screenshots in docs/img/
icons.js                    regenerates the app icon in icons/
cdp.js                      shared browser-driving plumbing for the three above
.github/workflows/          CI: runs verify.js
docs/img/                   screenshots for this README and help.html
docs/superpowers/           design specs and implementation plans from earlier work
CHANGELOG.md                what changed in each version
DESIGN.md                   the GUI and architecture, as built
CLAUDE.md                   short orientation for editing the code
TODO.md / DONE.md           what's left, and the journal behind what's built
```

`CHANGELOG.md` is written for the people using the app. For a deeper tour,
`DESIGN.md` specifies the GUI and the internal architecture, and `DONE.md` is
the working journal behind it — the measurements, the hypotheses that were
ruled out and why each solution looks the way it does.
