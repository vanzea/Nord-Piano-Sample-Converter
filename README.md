# Nord Piano Sample Converter

Tools for Nord Piano Library files (`.npno`):

* **npno2montage** converts them into library files for the **Yamaha MONTAGE M** (`.X7L`),
  which it loads directly into its Library area (Utility → Contents → Load, file type
  *Library File*), or into SoundFont 2 files (`.sf2`) laid out for the **Korg Kronos**. It can
  also export the samples as WAV + SFZ. It runs as a web page or from the command line.
* **npno editor** changes `.npno` files and saves new ones for a Nord: the name, keyboard
  tables and per-sample values, removing samples, and replacing audio from WAV files.
* **FORMAT.md** describes the reverse-engineered file format, with the evidence behind every
  field.

No Nord samples are included: you need your own `.npno` files. Please read *Caveats* before
sharing anything you convert.

**Quickest start:** download `npno2montage.html`, `editor.html` and `FORMAT.pdf` (or the whole
repository as a zip), open `npno2montage.html` in Chrome, Safari or Firefox, and drop `.npno`
files on it. Nothing to install.

## What's here

| file | what it is |
|---|---|
| `npno2montage.html` | the converter as a web page: drop `.npno` files on it, save the `.X7L` or `.sf2` files. It links to the editor and the specification, so keep `editor.html` and `FORMAT.pdf` in the same folder |
| `editor.html` | the `.npno` editor as a web page (see *Editor*) |
| `npno2montage.py` | the converter (command line) |
| `npnolib.py` | reader and decoder for `.npno` (usable on its own) |
| `ysfc_writer.py`, `templates/` | writer for MONTAGE library files (YSFC) and its performance templates |
| `sf2_writer.py` | the SoundFont 2 writer used by `npno2montage.py --sf2` |
| `resample.py` | band-limited resampler that keeps sustain loops seamless |
| `check_x7l.py` | structural self-check of a generated `.X7L` (offsets, sizes, keybank ↔ PCM, loops) |
| `npnoedit.py` | the editor's reference code in Python (read, change and write `.npno`) |
| `FORMAT.md`, `FORMAT.pdf` | the file format specification |
| `analysis/verify_library.py` | decodes every sample of every `.npno` in a folder and verifies it |
| `web/` | sources of the two pages; `build_page.py` rebuilds them, `node_convert.js` runs the page's converter from the command line, `compare_sf2.py` compares two SoundFonts |

## Requirements
For the command line: Python 3.8+ with numpy (`pip3 install numpy`). Nothing else.
`web/node_convert.js` needs Node 18+. The pages need only a browser.

## Use
```bash
python3 npno2montage.py "White Grand Sml 6.3.npno" -o converted
python3 npno2montage.py path/to/*.npno -o converted            # a whole folder (large!)
python3 npno2montage.py --info "Felt Upright XL 6.2.npno"
python3 npno2montage.py --wav --sfz "EP4 Mk5 80s Sml 6.1.npno" -o wav-export
python3 npno2montage.py --sf2 "Wurlitzer 1 6.3.npno" -o converted     # SoundFont for the Kronos
```

| option | effect |
|---|---|
| `--pedal-down` | Med/Lrg/XL pianos contain a second sample set recorded with the sustain pedal down; use that set instead of pedal-up |
| `--no-release` | leave out the key-release samples |
| `--release-db -6` | level trim for the release samples (dB) |
| `--vel-sens 24` | element *Level Velocity Sensitivity* (−64 … +63) |
| `--wav`, `--sfz` | also export 44.1 kHz WAVs (with root/loop `smpl` chunk) and an SFZ map |
| `--loop-block 16` | loop ends on the last frame of blocks of this size (see *How loops are written*) |
| `--v6-levels field` | v6 files: read the level field as a gain, as before 14 October 2026, instead of the engine's level sum (see *Velocity layer levels*) |
| `--no-pre-decay` | leave out the decay the Nord applies before the loop (see *What you get on the MONTAGE M*) |
| `--name "My Piano"` | performance / library name instead of the one in the file |
| `--keep-rate` | keep the native 35 kHz instead of resampling (experimental for `.X7L`) |
| `--sf2` | write a SoundFont 2 file (`.sf2`, laid out for the Korg Kronos) instead of an `.X7L`; release samples are left out |
| `--max-layers 16` | with `--sf2`: at most this many velocity zones (16 for Kronos system 2.0.2 and later, 8 before; 0 = every layer) |

## Web page
`npno2montage.html` runs the whole conversion in the browser (Chrome, Safari, Firefox) and writes
libraries and SoundFonts byte-identical to `npno2montage.py`, using several CPU cores. *Export as*
switches between MONTAGE `.X7L` and SoundFont `.sf2` (velocity zones and, under *Advanced*, the
sample rate). For every file it shows the key map, a key × velocity map of all samples (pedal up,
pedal down, releases; hover a block for its details), a table of everything in the file and what
it becomes on the MONTAGE or in the SoundFont, and a list of all samples.

`node web/node_convert.js file.npno outdir [--sf2]` runs the same JavaScript core from the
command line, and `python3 web/build_page.py` rebuilds both pages from the sources in `web/`.
The pages are ASCII-only (every other character is escaped), so a viewer that guesses the
wrong text encoding cannot garble them.

## Editor
`editor.html` opens one `.npno` file in the browser (open the page, then drop a file on it). It
starts with a small synthetic example piano so you can try everything first.

* **Instrument**: name and size label, category, first key without dampers, the pedal-down
  mark, and the other header values with what is known about them.
* **Keyboard**: per-key tables on a keyboard ruler (tuning, damper time and amount, the key
  map, and the tables whose role is unknown). Select keys by clicking or dragging, then set
  or nudge their values; the key map assigns keys to zones (a key can play a zone at most a
  semitone above its root, and takes that zone's values in the other tables).
* **Samples**: the key × velocity map of every sample; **Change many samples** for a set and a
  range of zones at once (level, decay while looping set to a value or measured from each
  recording, decay table); for the selected sample a waveform with draggable loop edges, a
  loop-seam view, playback, layer position (with *Space all layers*, which spreads a zone's
  layers like the Nord's own zones with that many layers), level, the decay while looping, the
  decay table, loop and length, export to WAV, duplicate and delete.
* **Remove**: the pedal-down set (which turns a Med/Lrg piano into a Sml-like one), the
  release samples, velocity layers, or zones. Keys of a removed zone move to the nearest
  remaining zone above them (or to one just a semitone below); keys above the highest
  remaining zone go silent (see below).
* **Import WAVs**: drop WAV files; each gets its note from the root note stored in the WAV or
  from its name, and its layer from its name. A WAV on a zone's root replaces a sample of that
  zone; any other WAV becomes a **new zone** at its own note (or, with the setting *Zone that
  plays the note*, replaces a sample of the zone that plays it). A new zone copies its settings
  (decay, damper values, layer position) from the zone next to it and takes the keys that are
  nearer to it than to their old zone, up to a semitone above its root; zones no WAV reaches
  keep their samples. Every WAV is resampled to 35 kHz, level-matched to the sample it replaces
  (for a new zone: the neighbour's), tuned to its zone, and encoded with its loop. *Import as*
  makes a whole list notes or release samples (or goes by "rel"/"release" in the names);
  release WAVs go into the zone that plays their note, and in a file without release samples
  the first ones are built by the rules of the Nord files (only on keys with dampers). The decay
  while looping is set from each recording: how fast it fades before its loop, × 1.6 (the
  middle of the Nord's own instruments, which use 0.8 to 5.5 ×). A WAV loop shorter than any
  loop in the Nord files (they are all at least 76 ms) is repeated end to end until it is as
  long as theirs; the sound stays the same. Every loop also gets the 4 frames before its start
  set to its last 4 frames, as in every Nord file (see *Loop seams* below).

**Velocity layers.** A `.npno` file stores no velocity ranges. Each layer has a *position* (att,
0 = hardest strike), and the Nord's own velocity curve picks the layer, switching about halfway
between two positions; in v5 files the position is also the layer's level in dB below the
loudest. WAVs of one note whose names carry a velocity range or a dynamics marking (for example
`Toy Piano f_01_C3_81_127.wav`, `…mf_01_C3_41_80.wav`, `…p_01_C3_0_40.wav`) become that zone's
layers, loudest first. Drop all files of a note together (or all notes at once); a zone with too
few layers gets more, and files added later in the same session keep the earlier ones. When the
files make up every layer of a zone, the import spreads the positions like the Nord's own zones
with that many layers: 0, 7, 13 for three layers in v5 (with levels to match), 0, 28, 55 in v6.
The exact velocity at which a layer takes over is the Nord's; to move it, change the positions
on the Samples tab (*Space all layers* resets them).

Every change can be undone. Saving rebuilds the file with the layout and checksums the Nord
files use (`FORMAT.md`, section 7), checks it by decoding the changed samples again, and saves
it as a new `.npno`.

Before loading edited files into a Nord: try a small piano first, keep the original files,
and give an edited piano a new name if the Nord should keep the original as well. The Nord
engine's own rules for these files are not documented, so an edited file that loads is
the real test.

One rule is known the hard way: no Nord file plays a zone more than a semitone above its
root, and on a Nord a key that plays its zone two semitones above the root freezes the whole
instrument the moment it is struck (loading the file is fine, and one semitone plays
normally). The first version of the editor wrote such files when a top zone was removed: it
gave the zone's keys to the zone below. The editor now keeps every key within that limit, says
which keys go silent before a removal, and will not save a file that breaks the rule; to repair
a file saved by the first version, open it and click *Fix the key map*. Removing top zones saves
little space anyway, because high notes are short samples: on the Vibraphone the two top zones
are 0.8 MB of 28.8 MB, the two bottom ones 3.0 MB.

**Loop seams.** At a loop end the Nord jumps back to the loop start and keeps decoding from
the last few frames it played, so the 4 frames before a loop end must equal the 4 frames
before the loop start. Every Nord file has that. Where they differ, each jump adds a small
error that builds up, and the loop turns into bursts of static or loud digital noise; a custom
piano did this on a Nord Electro 7 on exactly such loops, and played cleanly once they were
fixed. Earlier versions of the editor did not check this, so a file saved with them can have
such loops: the editor now checks every sample of a file it opens (in the background, a few
seconds for a large file), lists those loops together with loops that are too short, and
*Fix these loops* repairs them in one click. The fix changes only the 4 frames before each loop
start, so the loop sounds the same. New imports and loops set in the editor are written this
way from the start.

`npnoedit.py` does the same in Python, for scripting:

```python
from npnoedit import Npno, parse_wav, import_audio
doc = Npno(open('HonkyTonkUpright Med 6.1.npno', 'rb').read())
doc.remove(lambda r: r.type == 1)                   # drop the pedal-down set
doc.set_text(0x1C, 'HonkyTonk Lite#          Sml')  # new name
wav = parse_wav(open('My D#6.wav', 'rb').read())     # root note D#6 (MIDI 99) in the WAV
rec = doc.add_zone(99, 0)[0]                        # a new zone there, one pedal-up layer
import_audio(doc, rec, wav, transpose=99 - wav['unity'] - wav['fraction'])
open('HonkyTonk Lite 6.1.npno', 'wb').write(doc.to_bytes())
```

## What you get on the MONTAGE M
One library per `.npno`, with one Performance named after the instrument:

* Every velocity layer of every zone becomes a keybank (key range, velocity range,
  root key, per-zone tuning correction, level, seamless sustain loop laid out the way the
  MONTAGE plays loops; see *How loops are written*).
* The samples carry the decay the Nord adds before the loop (record +54, which the engine
  applies 22,050 times a second until the loop starts), so a held note fades as on the Nord
  up to its loop; how it fades inside the loop is set by the element envelope below.
* Keybanks are grouped into waveforms of ≤128 stereo keybanks (the practical
  MONTAGE limit), one AWM2 element per waveform; the top keys without dampers get their
  own element with a long release.
* Release samples play from elements set to **XA Control = Key Off**. On the MONTAGE a
  Key Off element starts at the level the note elements of its element group have
  reached, so a release after a long-held note is quieter, as on a real piano.
* Element filters are set to *Thru*; Decay 2 fades held notes to silence over ~15–20 s
  like a real piano; release time 54 (damped keys) / 105 (undamped).
* More than 8 elements (some XL pianos) → the keyboard is split by key range over 2+
  parts; each part holds the note *and* release elements for its keys, so the Key Off
  level tracking above keeps working.

Sizes: Sml pianos ≈ 150–350 MB, XL ≈ 0.5–1 GB per library (MONTAGE M user memory:
3.7 GB).

**Which size to load.** The sizes of one piano are cut from the same recordings. Med only
adds pedal-down samples, which a default conversion does not use, so for 24 of the 28
pianos with both sizes the Med library is identical to the Sml one apart from its name.
Lrg is often identical too (otherwise mostly with longer release samples, in a few pianos
with other layers); XL adds velocity layers.
So per piano, Sml (or Lrg) plus XL covers everything; with `--pedal-down`, Lrg and XL
hold the complete pedal-down set.

## What you get as a SoundFont (Korg Kronos)
`--sf2` (or *Export as: SoundFont .sf2* on the page) writes one SoundFont 2.01 file per `.npno`
with one preset (bank 0, program 0), laid out the way the Kronos imports SoundFonts in Disk
mode: one Program whose oscillator has one multisample per velocity zone.

* **Velocity zones.** The preset has one zone per velocity band, each playing one
  instrument that covers the whole keyboard (one instrument zone per Nord zone, a linked
  left/right pair for stereo files). The bands are the same on every key: their edges are
  the median velocity split points of the Nord zones with the most layers. Each zone spreads
  its layers over the bands in order, from its loudest layer in the top band to its softest
  in the bottom band, every band as close as possible to the velocity range the layer has on
  the Nord (in the factory files at most 10 velocity steps off, 8 outside the marimbas); a
  middle layer is left out only where using it would push the bands much further, in
  practice a near-duplicate (2 of 554 in Pearl Upright XL, none in Wurlitzer 1).
  At most 16 bands by default (the Kronos plays up to 16 stereo velocity zones per program
  from system 2.0.2 on); `--max-layers 8` for older systems; a zone with more layers keeps
  evenly spread ones. Instruments are named `<name> V01` (loudest) … and stay within 16
  characters, like the sample names.
* **Per zone:** key range, root key, tuning (per-zone correction plus the resampling
  correction), attenuation (the layer's level below the loudest sample, 0.1 dB steps),
  stereo pairs panned hard left and right, loop mode.
* **Loops** follow the SoundFont rules: the loop end is the first point after the loop,
  the 1,024 points after it repeat the loop start, and the 4 points before the loop start
  equal the 4 before the loop end (the same seam the Nord needs). 46 zero points follow
  every sample.
* **Decay and release** as the Nord's engine runs them (from a reading of its firmware, see
  FORMAT.md): the decay before the loop is in the samples, as for the MONTAGE; the
  volume envelope holds until the loop start and then fades at the Nord's decay while
  looping (+46, 22,050 steps a second), to silence; on keys with dampers the release is the
  key's damper time, T60 = 1.5 ms × 10^(index/20) (about 0.1–0.5 s on pianos, 13–38 ms on
  electric pianos); keys without dampers keep fading at the decay.
* **Left out:** key-release samples (a SoundFont cannot trigger samples at key-off), the
  pedal-down set unless you choose it, and the Nord's resonance and other per-key engine
  values.
* Samples are 16-bit at 44.1 kHz, or 35 kHz with `--keep-rate` (the Nord's own rate,
  about 20 % smaller; only for players that handle any sample rate).

Sizes are smaller than the `.X7L` (no release samples): Wurlitzer 1 40 MB, Ballad EP2 Sml
69 MB, Pearl Upright XL 413 MB.

## Velocity layer levels
* **v5 files** store each layer's level in whole dB, and every layer plays exactly
  its *att* value in dB below the loudest layer, so the layer steps are exact.
* **v6 files** store a level that is an attenuation in 0.1 dB and cancels the whole-dB steps
  the samples are stored at, so the layers of a key come out equal; the Nord takes the
  dynamics from the touch, 0.2 dB per *att* unit (its level sum as read from the firmware;
  the files agree, see FORMAT.md). The conversion does the same: each layer gets
  −level − 0.2 dB × *att*, so the layers of a key step down about 15–25 dB from loudest to
  softest, like the v5 pianos; v6 release samples sit as far below the loudest note as
  before (median 9.9 dB, plus `--release-db`). Until 14 October 2026 the converter read the
  field as a gain, which made neighbouring layers zig-zag; `--v6-levels field` still does,
  for comparison. Both use the element velocity sensitivity (`--vel-sens`, default 24) on
  top.

## How loops are written
A MONTAGE keybank loop plays from its loop start, to the exact frame, up to the **end of the
16-frame block that holds the loop end** (block boundaries counted from the start of the
sample). The loop end itself is inclusive. Established with two loop tests on a MONTAGE M
(5 October 2026); `Loop Test 2.X7L` (`node web/node_convert.js --loop-test converted`)
repeats the check:

| key (MIDI 60 = C3) | loop layout | MONTAGE M |
|---|---|---|
| C3 / D3 / E3 / F3 / G3 | start and length on a 256 / 128 / 64 / 32 / 16-frame grid | steady |
| A3 | 256 grid, loop end written one frame later | ticks |
| B3 | start off the grid, end on a block end | steady |
| C4 | 256 grid, no frames after the loop end | steady |

So the converter moves each loop start forward by 0–15 frames (the loop is periodic, so this
changes nothing audible) until the loop end lands on the last frame of a block, and keeps
1,024 frames after the loop end that repeat its start (needed only if a loop ends elsewhere).
`--loop-block` (16) changes the block size, for an instrument where Loop Test 2 also ticks on G3.

## How it was validated
* All 87,553 samples in all 155 files of the corpus decode bit-exactly (every internal
  64-frame block overlap reproduces exactly; every length matches the header);
  `analysis/verify_library.py` repeats the check on a folder of files.
* Generated `.X7L` files were read back with ConvertWithMoss's own YSFC reader
  (chunks, keybanks, PCM sizes, performance/element parameters all consistent), and
  `check_x7l.py` re-checks any file you build.
* On a MONTAGE M the libraries load and play; the loop layout was settled with two loop
  tests on the instrument (see *How loops are written*).
* SoundFonts were read back with an independent parser (sf2utils): presets, instruments,
  generators, stereo links, loop placement and loop seams all as intended. They have not
  been tried on a Kronos yet.
* Python and JavaScript write byte-identical `.X7L` and `.sf2` files.

## Caveats
* **Volume.** Each library is scaled so that its loudest note peaks just below full scale,
  and the velocity layers keep the Nord's dynamics, so the libraries play quieter than the
  MONTAGE's own pianos: across 158 factory files, the loudest layer of a typical key peaks
  around −4 dBFS and a medium touch around −13 to −17 dBFS. Raise the part volume, or convert
  with a lower `--vel-sens`. The scaling is lined up on the sample with the highest level
  setting rather than the one that comes out loudest, which leaves 1–5 dB unused in some
  libraries (mostly the v5 harpsichords).
* Velocity response (the Nord's touch curve is not known), release levels and the Nord's
  damper/resonance modelling are approximations of the Nord engine (see FORMAT.md, "open
  questions"). The engine timing used for decays and dampers comes from a reading of the
  Nord Stage 4 firmware; it agrees with the files but has not been measured on an
  instrument.
* How the Kronos maps a SoundFont's envelope, tuning and attenuation generators onto its
  multisamples is not documented in what could be checked; the key and velocity layout and
  the samples with their loops are the parts every importer reads.
* **The pianos are licensed by Clavia for use on Nord instruments.** Keep conversions for
  your own use and do not redistribute them. This repository contains no Nord samples.

## Contributors
* **Jeroen van Zutphen** ([vanzea](https://github.com/vanzea)): idea and direction, and testing
  on a Nord Electro 7 and a Yamaha MONTAGE M
* **Claude** (Anthropic): reverse engineering, programming, the format specification and the
  tests, working to Jeroen's instructions

## Licences
The code and documents in this repository are under the MIT licence (`LICENSE`), except the
parts that come from ConvertWithMoss by Jürgen Moßgraber
(https://github.com/git-moss/ConvertWithMoss), which are under the GNU LGPL 3.0 like that
project (licence texts in `LICENSES/`):

* `ysfc_writer.py`, a Python port of ConvertWithMoss's YSFC structures, and `templates/*.bin`,
  which are taken from it;
* the YSFC section of `web/npno_core.js`, a port of `ysfc_writer.py` (marked in the file).

The two pages contain `npno_core.js` (and `npno2montage.html` the templates), so they carry
both licences, as the notice at the top of each says; `web/build_page.py` rebuilds them from
the sources.

Nord is a trademark of Clavia DMI AB, MONTAGE of Yamaha Corporation and Kronos of Korg Inc.
This project is not affiliated with or endorsed by any of them.
