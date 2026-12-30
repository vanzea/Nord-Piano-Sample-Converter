# Nord Piano Library `.npno` — reverse-engineered file format

*Version of 14 October 2026, revision 12.*

Derived from the files themselves (no Nord software), by structural analysis plus
statistics across a corpus of **155 files / 87,553 sample records / 10.97 GB** (format
versions 5.0, 5.2, 5.3, 5.4, 6.0, 6.1, 6.2, 6.3; 123 stereo, 32 mono). Revision 12 adds how
the engine uses several fields, from a reading of the Nord Stage 4 firmware shared with the
author (labelled **firmware** below), each checked against the files where the files can
show it. Reference implementations: `npnolib.py` (Python) and `web/npno_core.js`
(JavaScript), which produce byte-identical results.

Confidence labels used below:

| label | meaning |
|---|---|
| **verified** | proven by exact reconstruction / checksum / invariant holding for every record |
| **strong** | consistent statistical evidence across files (numbers given) |
| **likely** | fits the data, but alternatives were not fully excluded |
| **unknown** | observed and documented, meaning not established |
| **firmware** | from a reading of the Nord Stage 4 firmware (OS 1.66) shared with the author; checked against the files where noted |

Integers in the body are **big-endian**; in the outer CBIN header **little-endian**.

---

## 1. Outer container (`CBIN`)

| offset | type | content | confidence |
|---|---|---|---|
| 0x00 | char[4] | `CBIN` | verified |
| 0x04 | u32 LE | envelope format: **1** = CRC-32 block here (all v6 files), **0** = no block here, CRC-16 at the end of the file instead (all v5 files) | verified |
| 0x08 | char[4] | `npno` | verified |
| 0x0C | 8 bytes | normally `FF…`; a few EP/upright files carry small values (`05 00 01 00`, `01 00 02 00`) — probably slot/bank provenance | unknown |
| 0x14 | u32 LE | version × 100 (500 … 630); equals the version in the file name | verified |
| 0x18 | u32 LE | *(format 1 only)* CRC-32 (zlib) of every byte from the `CNSP` tag to end of file | verified (110/110) |
| 0x1C | 16 bytes | *(format 1 only)* zero | verified |

The body chunk `CNSP` starts at **0x2C** (format 1) or **0x18** (format 0).
Everything below is relative to that tag, written **R+offset**; v5 and v6 bodies have
the same layout. Format-0 (v5) files end with two more bytes: a **CRC-16/CCITT-FALSE**
(polynomial 0x1021, initial value 0xFFFF) of every byte before them, stored little-endian
(all 45 v5 files).

## 2. Instrument header (`CNSP`)

| offset | type | content | confidence |
|---|---|---|---|
| R+0x00 | char[4] | `CNSP` | verified |
| R+0x04 | u16 | header revision: `0x0450` (all v5), `0x0464` (all v6) | verified |
| R+0x06 | u32 | checksum: 32-bit **byte sum** of R+0x0A … end of file (v6); of R+0x0A … end of file **minus the last 2 bytes** (v5) | verified (110/110 v6, 45/45 v5) |
| R+0x16 | u16 | header revision again | verified |
| R+0x18 | u8 | category: 1 Electric Grand, 2 EP (tine), 3 Wurlitzer, 4 Clavinet, 5 Grand, 6 Upright, 7 Harpsichord, 14 Digital/FM, 15 misc EP, 16 Mallets | strong |
| R+0x19 | u8 | model index within the category (e.g. French Harpsi 1A…1F = 9…14) | likely |
| R+0x1A | u8 | minor version digit (6.**1** → 1) | verified |
| R+0x1B | u8 | always 2 | — |
| R+0x1C | char[32] | display name `Name#Model  Size` | verified |
| R+0x3C | char[32] | name (v6 only) | verified |
| R+0x5C | char[32] | model/variant, e.g. `Stw B` (v6 only) | verified |
| R+0x88 | u8[4] | `00 b1 b2 b3`: b1 = 1 acoustic v6, 2 tine EP / Wurlitzer 1 / Marimba, 0 v5 & harpsichords; b2/b3 = 2 for EPs/Wurlitzers, b3 = 2 for Clavinet. b3 is the **release mode for Soft Release**, with the values of R+0x49C (firmware; 2 on Clavinet D6, EP1 and Wurlitzer 1 here); b1, b2 unknown | firmware (b3) |
| R+0x8C | u8[128] | **key map**: MIDI key → root key of the zone that plays it; `0xFF` = unmapped. Keys 0–108 are mapped, 109–127 not (DX RubbaTines Lrg: 0–107). Every zone is a run of keys that reaches **at most 1 semitone above its root** (5,354 of 5,354 zones: 3,803 end at root + 1, 1,551 at the root) but often far below it (the bottom zone covers keys from 0, up to 41 semitones below its root). See *Key map* below | verified |
| R+0x10C | s8[128] | value −85…+114, constant within the zone in 92.3 % of zones (4,941 / 5,354), so in effect per zone; zero for most digital sources; not tuning. The engine subtracts it in its level sum, nominally in 0.1 dB (firmware), but it does not behave like a level trim in the files (tested), so its unit is uncertain | firmware (use), unit unknown |
| R+0x18C | s8[128] | **per-key tuning correction, cents** (v6: add; v5: stored with opposite sign). The `nord-format` crate gives 0.6–0.8 cent per unit from hardware measurements; regressing the decoded pitch of 5 instruments against the table gives 0.76–1.29 (mean 1.05), so 1 cent is used. The firmware's pitch formula uses one sign; whether the loader negates v5 tables is open (section 6) | strong |
| R+0x20C | u8[128] | per-key **damper index** (35…50 falling with pitch on pianos, 19…34 EPs, 13 Clavinet): the time a note dies in on key-up, T60 ≈ 1.5 ms × 10^(i/20), so 84–474 ms on pianos, 13–38 ms on EPs, 7 ms on the Clavinet. Copied into every note record at +114 (equal in 79 %, otherwise +1/+2); the engine reads this table instead of +114 when R+0x410 is 0. Same scale as the log-time damper value R+0x30C (+20 ≈ ×10) | firmware; consistent with the files |
| R+0x28C | u8[128] | damper parameter: ~227–252 on damped zones, **0 on undamped zones**; constant within every zone (5,354 / 5,354), like the other damper tables | strong |
| R+0x30C | u8[128] | per-key **damper time on a log₂ scale** (0–57, 0 on undamped keys; +6 ≈ twice as slow); usually identical to R+0x520. The decay coefficient in the zone's release record (v6, +54) is `2^(17.37 − v/6.07)` (r = −0.995 over 3,316 zones / 107 files, residual 0.05 octave) | strong |
| R+0x38C | u8[128] | always 0; subtracted in the engine's level sum like R+0x10C (firmware) | — |
| R+0x40C | s8 | per-instrument constant, −80…+119 (identical for all sizes of one piano). The engine subtracts it in its level sum, nominally in 0.1 dB (firmware); the median loudest-layer level per file does not support a global gain (r = 0.13 v5, 0.28 v6; adding it widens the spread), so the unit is uncertain | firmware (use), unit unknown |
| R+0x40D | u8 | **first undamped key** (88–92 on acoustic pianos, 97 Wurlitzer 1, 109 = all damped). The damper tables are per zone, so in the 24 files where this key shares a zone with damped keys that zone still carries damper values | strong |
| R+0x40E | u8 | 9…29 per instrument | unknown |
| R+0x40F | u8 | **highest mapped key**: 108, and 107 in DX RubbaTines Lrg, whose key 108 is unmapped | strong |
| R+0x410 | u8 | 0/1: 0 = the engine takes each key's damper index from R+0x20C instead of the record's +114 (firmware). 0 in HonkyTonk Med and Ital Harpsich 1D Lute of the 15 files here, whose +114 equal R+0x20C anyway | firmware |
| R+0x41C | u8[128] | per-key 0/127/128, key-range dependent | unknown |
| R+0x49C | u8 | **release mode** on key-up: 0 = exponential damper, 2 = an accelerating cut-off, other = a linear fade (firmware). 0 pianos and mallets, 2 EPs/Wurlitzer/Clavinet, 1 some harpsichords and both DX pianos | firmware; consistent with the files |
| R+0x49D | u8[128] | per-key 10…80, a smooth curve falling ≈0.7 per key with the same shape on all acoustic pianos and the DX pianos; constant 30 on EPs/Clavinet | unknown |
| R+0x51D | u8[3] | last byte (R+0x51F) = 1 in every Med/Lrg/XL acoustic piano (the files with pedal-down samples) and in harpsichords, 0 otherwise: the piano **supports string resonance** (firmware) | firmware; consistent with the files |
| R+0x520 | s8[128] | see R+0x30C | strong (damper-related) |
| R+0x5A2 | s8[122] | −14…−120 on damped keys, 0 on undamped keys; **not** the release-sample level (r ≈ 0.2 against the measured release/note level gap). Only keys 0–121: a 128-entry table would run into the header fields at R+0x61C | unknown |
| R+0x61C | u16 | header revision again | verified |
| R+0x61E | u16 | **channels** (1 = mono, 2 = stereo) | verified |
| R+0x620 | u16 | **number of sample records** | verified |
| R+0x622 | u16[128] | **records per zone**, indexed by zone root key; sums to the record count in all 155 files | verified |
| R+0x722 | 16 bytes | zero | — |
| R+0x732 | 118 × n | sample records, zone by zone in ascending root order | verified |

The per-key tables were located by byte-variability profiling over all files: every
table is constant over keys 109–127 (unplayable keys), which pins its start offset.

### Key map
* **Transposition.** A key plays the samples of its zone shifted by (key − root) semitones,
  plus the tuning correction. In the Nord files that shift is never more than **+1**
  semitone, while shifts down are common and large. On a Nord an edited file with larger
  upward shifts loads and plays normally until a key that plays its zone **2 semitones** above
  the root is struck: that freezes the instrument, which then has to be power-cycled. In the
  same file the key 1 semitone above the root played normally (user test, 2026-10-06), and
  removing bottom zones, which only adds downward shifts, worked. So +1 is a hard limit of the
  engine, not just a habit of the files. The firmware explains it: the decay table at +54 is
  indexed by root − key + 1, which is negative from root + 2 on (firmware).
* **Per-zone tables.** All per-key tables except tuning (R+0x18C) hold one value per zone:
  R+0x20C, R+0x28C, R+0x30C, R+0x41C, R+0x49D, R+0x520 and R+0x5A2 are constant within every
  zone (5,354 / 5,354), and keys three or more below their root carry the root key's value
  (4,150 / 4,150); R+0x10C is constant within 92.3 % of zones. Tuning varies within 46 % of
  zones (by a few cents near the root; a stretch curve on some instruments).
* **Unmapped keys** (`0xFF`) hold 0 in every table except R+0x20C = 57, R+0x41C = 128 and
  R+0x49D = 30 (keys 109–127 of all 155 files, and key 108 of DX RubbaTines Lrg, whose
  R+0x40F is then 107).

## 3. Sample record (118 bytes)

| offset | type | content | confidence |
|---|---|---|---|
| +0 | u32 | audio stream offset, relative to R | verified |
| +4 | u16 | high byte **type**: 0 note (pedal up), 1 note **pedal down**, 2 **key-release**; low byte **att** = layer position, 0 = loudest | strong |
| +6 | u32 | length in frames (excluding the 4 warm-up frames) | verified |
| +10 | u16 | number of audio blocks | verified |
| +12 | s16[8] | **warm-up samples**: 4 per channel (ch0 then ch1) = the first 4 frames | verified |
| +28 | u32 | **loop start** (frames, stream timeline) | verified |
| +32 | u32 | **loop length** (0 = one-shot) | verified |
| +36 | u32 | start frame of the block containing the loop start | verified |
| +40 | u32 | start frame of the following block | verified |
| +44 | u16 | index of that block (lets the DSP restart decoding at the loop) | verified |
| +46 | u32 | **note decay while looping**: a multiplier in Q23 (`0x00800000` = 1.0), always `0x007Fxxxx` = 1 − 85…3504 / 2²³, applied **once per envelope update, 22,050 per second, from the moment playback passes the loop start** (firmware): 2–80 dB/s, median 4.3; 0 on releases. Present on all 63,149 note records, including the one note without a loop. The loops themselves hardly decay, so this is the decay the engine adds while a note loops. In that time base it continues the decay before the loop (the recording's own fade over the last 1.5 s plus the +54 decay) at a median ratio of 0.9 per instrument (0.41–1.82; 434 notes in 15 files; 35,000 per second would give 1.4); it follows that fade within each instrument (log correlation 0.76–0.97, 3,496 looped notes). Grows with pitch and slightly towards softer layers; tracks R+0x20C (r = 0.98) | structure verified; firmware, consistent with the files |
| +50 | u16 | notes: *att* of the partner layer (pedal-up ↔ pedal-down) — 21,649 / 21,649 paired records; without a pedal-down set usually the record's own *att* (74 %); releases: other | verified (pairs) |
| +52 | s16 | **level, an attenuation**: v5 **whole dB** — with it every v5 layer plays exactly *att* dB below the loudest layer of its zone; v6 **0.1 dB**, in the engine's level sum (see *Levels*) | v5 verified; v6 firmware, consistent with the files |
| +54 | u32[14] | **decay before the loop**: 14 multipliers in Q23 (`0x00800000` = 1.0) on an exact **semitone grid** — the deficits 1−q shrink by 2^(−1/12) per entry (median fitted step −0.997 semitone over 69,136 records). The engine uses entry **root − key + 1**, clamped at 13: entry 0 is the key one above the root, entry 1 the root, entry 13 twelve or more below; it applies once per envelope update (22,050 per second) until the loop start, where +46 takes over (firmware). So a transposed key decays as if the sample itself carried the decay. Notes: slow decays (entry 0 ≈ 3.0 dB/s, entry 13 ≈ 1.45 dB/s); pedal-down notes decay slower in the treble; entry 13 is never 0. v6 release records (no loop): all 14 entries equal, a fast rate (median 34 dB/s) given by the zone's damper time: 1 − q = 2^(17.356 − 0.1645 × R+0x30C[root]) / 2²³ (18,962 records, residual 0.05 octave). All 1.0 (no decay) on v5 releases and most 6.0 notes. The +46 decay is none of the entries (median 1.5 × the deficit of entry 0) | structure verified; firmware |
| +110 | u32 | **take ID**: number of the recording within the piano family (1…7040). Unique within every file; the size variants of a piano use the same number for the same take (first 4 frames identical for 77,646 of 77,651 shared IDs; record otherwise identical for 70,687, the rest are the same take cut to another length). The layers and record types of one key are consecutive takes, hence nearly constant per zone. Numbers are local to a family | verified |
| +114 | u8, u8 | **damper index** on key-up for normal release (+114) and for Soft Release (+115): T60 ≈ 1.5 ms × 10^(i/20) (firmware). Notes: +114 = R+0x20C[root] (79 % exact, else +1/+2), +115 = +114 + 4…7 (here 3–26: Soft Release 1.4–20 × longer). Releases: +114 ≈ R+0x30C[root] + 19 (same scale), +115 = 52 | firmware; structure strong |
| +116 | u8 | v6 only: lower bound of the layer on the *att* scale = ⌈(att₍prev₎+att)/2⌉, with the records of one zone and type sorted by *att* and a virtual previous value of 0 (69,129 of 69,129 v6 records); 0 in v5. The engine picks the layer at these midpoints from the touch attenuation (firmware) | verified |
| +117 | u8 | 0 | — |

### Velocity layers
Records of one zone and type form velocity layers ordered by *att*. Spectral centroid
falls monotonically with *att* in every zone tested (e.g. Clavinet C♯1: 609 → 323 →
231 Hz; Concert Grand B0: 546 → 214 Hz), so *att* 0 is the hardest strike. v6 files use
an *att* range of 0–150 (releases up to 216), v5 files 0–36. In v5, *att* is the layer's
level in dB below the loudest layer (exact, see *Levels*). Acoustic pianos span a median
of 20 *att* units per zone in v5 and 110 in v6. The engine turns velocity into a touch
attenuation of 0–200 on the *att* scale through a touch curve, plays the one layer whose
range (the midpoints at +116) holds it, without crossfading, and attenuates it by 0.2 dB per
unit (firmware). The touch curve itself is not known here.

### Levels
The encoder stores every sample at a peak level in whole-dB steps below full scale
(v6: exactly 7782·10^(−n/20); v5: not on whole-dB steps). The block level tags give that
peak to ±0.5 dB without decoding.

* **v5:** peak tag + level field − *att* is constant within ±1 dB (the rounding of the tag)
  in all 1,266 pedal-up zones of the 45 v5 files (94.6 % of pedal-down zones). So the
  level field is a whole-dB attenuation that puts each layer exactly *att* dB below the
  loudest one; with it, layer levels fall with *att* in every zone (0 % rising steps).
* **v6:** the level field is an **attenuation in 0.1 dB** in the engine's level sum, roughly
  level + 2 × touch + 60 − trims (R+0x10C, R+0x40C, R+0x38C), with gain 2^(−sum/60) and the
  touch on the *att* scale (firmware). The field ≈ 10 × (zone constant − n) + a small rest, so
  it cancels the storage steps: with it the layers of a key come out equal for the same
  touch (peaks: median range 0.2–0.8 dB; first 0.5 s: within 1.3–3.8 dB in 10 of 11 v6
  files, against 4.5–10 dB when the field is read as a gain, which also makes 37–55 % of the
  layer steps rise), and the loudest layers run more evenly from key to key (7 of 12 files,
  the others within 0.3 dB). The dynamics come from the touch: 0.2 dB per *att* unit, about
  the v5 range. Release samples: read the same way, the loudest release of a zone sits a
  fixed distance from the zone's loudest note within each file (standard deviation 0.3–4.3 dB
  per file, median +3.9 dB over 200 zones); how loud the engine plays releases relative to
  that is not known.

### Record types and sizes
Sml pianos: notes + releases. Med/Lrg/XL acoustic pianos add a second set of
**pedal-down** notes (type 1, same layers, longer sustain); no Sml file has any.
Clavinet, Marimba, CP80 and CustomBuild electric grands have no release samples.

**Release samples** (24,404 records) sit only on damped keys (R+0x30C > 0), 1–10 layers per
zone (median 6), the first at *att* 15 (v6) / 3 (v5), the last at 113 / 23. +46 is 0, +50 is
*att* + 47 (v6) / + 10 (v5) (medians), +114 = damper time + 19 or 20, +115 = 52. They are stored
near full scale (−3 dB re 8192) and the level field puts them about 9.9 dB (v6) / 7.5 dB (v5)
below the zone's loudest note (medians over 234 zones in 11 files).

The sizes of one piano are cut from the same takes (take ID at +110): Med = Sml + a
partial pedal-down set, Lrg = the full pedal-down set (in some pianos with longer or
other takes), XL = more layers. 24 of the 28 Med files with a Sml sibling have the same
pedal-up and release takes, lengths, loops and levels as that Sml file, so they convert
to the same library.

## 4. Audio stream

Each record's stream is `nblocks` fixed-size blocks: **1022 bytes (mono)** or
**2044 bytes (stereo)**.

```
block  = u8  A            level tag: round(20·log10(8192 / peak of this block)), 0..~78; 100 = silence
         u8  ow           order = ow >> 5 (0..4 used), width = ow & 31 (1..31 bits)
         payload          (block_size − 2) bytes of 16-bit big-endian words
frames = (payload_bits / channels) // width        e.g. mono width 4 → 2040 frames
```

* Residuals are `width`-bit two's-complement fields packed **LSB-first inside each
  16-bit big-endian word** (fields fill a word from bit 0 upward and spill into the next
  word). For width 4 this happens to look like plain nibbles, which is why naive
  MSB-first parsing only "works" for power-of-two widths.
* Stereo residuals are interleaved per sample (L, R, L, R …).
* Reconstruction is an **order-N fixed polynomial predictor** (N-th difference):
  `x[n] = r[n] + Σ C(N,k)·(−1)^(k+1)·x[n−k]`, i.e. N-fold cumulative summation, per
  channel. The first block is seeded with the 4 warm-up samples from the record.
* **The last 64 frames of every block are repeated as the first 64 frames of the next
  block.** Block *k+1* starts from block *k*'s state 64 frames before its end; the
  repeated frames reproduce bit-exactly. Length = Σ(frames − 64) over all blocks.
* Field A is informational (block peak in dB below 8192, exact for 99.4 % of blocks);
  it is not needed for decoding.
* Integer samples peak just below 2¹³ (max 7782): the encoder normalises every sample
  to 7782·10^(−n/20) with whole n (v6) and stores the remaining level in record +52.
* The codec is lossless on the stored integers and matches the block-predictive
  family of Nord's NW1 sample codec (`.nsmp3/4`), with npno-specific packing.

**Sample rate: 35,000 Hz.** Measured from FM sources (digitally exact tuning): median
implied rate 35,006 Hz over 288 DX RubbaTines samples; 35,000 ± 30 Hz for the upper
zones; tine EPs and Wurlitzer agree within their tuning spread. In the firmware the DSP
runs at 44.1 kHz and the pitch formula holds a built-in −4 semitones, so the exact rate is
44,100 × 2^(−4/12) = 35,001.95 Hz (firmware); the tools use 35,000 (0.1 cent).

**Loop:** the region [loop start, loop start + loop length) loops seamlessly; the
stream continues past the loop end with a bit-exact copy of the loop's beginning
(look-ahead for the DSP), median 1,008 frames. 693 looped records (1.1 %, in 138 files)
keep fewer than 20 such frames and 42 keep none, so a reader that needs look-ahead (for
example a band-limited resampler) must rebuild it from the loop start.

**Loop seam:** in every loop the **4 frames before the loop end are bit-identical to the
4 frames before the loop start** (3,713 of 3,713 loops in the 15 files checked here; the
5th frame back differs in 16 % of them, so this is set on purpose). The Nord depends on it:
at a loop end it moves its read position back to the loop start, inside block +44, and
decodes on with the state it has, which is the last frames before the loop end. It does not
restore the state of the loop start. With equal frames that state is exact. Otherwise each
jump leaves an error in the predictor's running sums (a constant, a ramp or a parabola,
depending on the block order) that adds up from jump to jump, until the signal wraps
around: bursts of static or loud digital noise. A custom file with 14 such loops did this on
a Nord Electro 7, while copies of its samples with equal frames, played on other keys of the
same file, sounded normal; with only those 4 frames corrected in each loop the file plays
without any noise (user tests, 2026-10-07 and 08). A simulation of that decoder
drifts on 12 of those 14 loops (in the other two only the 4th frame back differs, which their
blocks do not use) and on none of the 3,713 Nord loops.

## 5. Verification on the full library

| check | result |
|---|---|
| all records decoded, every 64-frame overlap bit-exact, every length matches the header | **87,553 / 87,553** (0 failures) |
| loop seam continuity (relative RMS difference of the 128 frames before loop start vs. before loop end) | median 0.31 %, 98.8 % below 5 %; the remainder are loops in tails ~70 dB below peak (±1 LSB noise) |
| block-size invariant (stream bytes = nblocks × block size) | all files |
| zone table sums to record count | all files |
| velocity floor (+116) midpoint rule | 69,129 / 69,129 v6 records |
| tuning table vs. measured pitch | v6: r = −0.97 (Wurlitzer), −0.89 (EP1), −0.90 (Clavinet), slopes −1.15 / −0.87 / −1.16, residual spread 1–2.4 c; v5: r = +0.88 / +0.62, slopes +1.29 / +0.76 (sign flipped) |
| v5 level field: peak tag + level − *att* constant per zone | 1,266 / 1,266 pedal-up zones within ±1 dB |
| note decay at +46 = Q23 multiplier `0x007Fxxxx`, releases 0 | 87,553 / 87,553 records |
| take ID at +110 unique within each file | 155 / 155 files |
| encoder rule (section 7) on every block | order, width and payload of all 236,179 blocks in 13 of 15 files; Marimba mono uses another order or a wider width in 1,122 of 7,894 blocks (its stereo twin in none), DigiGrand 1 Sml in 1 of 11,962. Neither a longer fit window nor a symmetric range explains these blocks |

## 6. Open questions

The decoding is complete; what is left are parameters of the Nord's sound engine. The
firmware reading (revision 12) settled the time base and start of +46, the index of +54,
the damper index at +114/R+0x20C, the release modes, the v6 level sum and the 0.2 dB *att*
step. Still open:

| item | what is known | what is open |
|---|---|---|
| touch curve | velocity → touch attenuation 0–200, one layer, no crossfade (firmware) | the curve itself, so the velocity at which the layers change |
| R+0x18C in v5 | measured pitch says v5 stores the error, v6 the correction (section 5); the firmware's pitch formula uses one sign | whether the loader negates v5 tables |
| release level | v6: a fixed distance from the zone's loudest note per file when +52 is read as an attenuation | how the engine sets the level of a release relative to its note |
| R+0x10C, R+0x40C | in the level sum (firmware) | unit: they don't act like level trims in the files |
| +54 (releases), R+0x30C, R+0x520 | log₂ damper time; the release samples' own decay | — |
| R+0x28C, R+0x5A2 | damper cluster (0 on undamped keys) | role: half-pedal depth, damper noise, damper strength? |
| R+0x41C, R+0x49D | 0-127-128 key ranges / smooth per-key curve | role |
| R+0x0C, R+0x88 (b1, b2), R+0x40E | per-instrument flags/constants | role |
| encoder | the rule of section 7 reproduces almost every block | what decided the other blocks in Marimba mono and some other files |

The decisive experiment is differential: change one field in a copy of a small file,
re-sign it (both checksums above are known), load it into a Nord and record a fixed
MIDI test pattern against the unmodified file. Velocity mapping can be measured without
editing anything: record a velocity sweep and fit each recording as a weighted sum of the
decoded layers.

## 7. Writing a file

Rules for writing a valid file, worked out so that the reference writer (`npnoedit.py`;
the editor page `editor.html` uses the same code in JavaScript) rebuilds unedited files
byte for byte.

| item | rule | evidence |
|---|---|---|
| record order | sorted by (zone root, type, *att*); records with equal keys keep their order | all 155 files |
| directory | R+0x620 = record count; R+0x622 = records per zone root; every zone root is mapped by at least one key | all 155 files |
| key map | a key plays its zone at most 1 semitone above the root; a key moved to another zone takes that zone's values in the per-zone tables (from its root key) and keeps its tuning relative to the old root on top of the new root's; a key without a zone is `0xFF` with the unmapped values; R+0x40F = highest mapped key | all 155 files (*Key map*); on a Nord, striking a key 2 semitones above its zone root froze the instrument, 1 semitone played normally; the +54 index goes negative there (firmware) |
| adding a zone | the editor's rule, built from what the files show: the new records copy every field of layers of a neighbouring zone (the one that played the root key), with new, unique take IDs and their own audio; the zone takes the keys that are nearer to it than to their zone, at most 1 semitone above its root, with the per-zone table values of the zone that played its root key | zone spacing varies in every file; layer counts differ between zones in 145 files, and 4 (Clavinet D6, both Electric Grands, Wurlitzer 1) have one-layer zones next to zones with up to 15 layers; 111 files have zones without release samples. Not yet tried on a Nord |
| adding release samples | into the zone that plays the WAV's note, which must have notes and dampers; copied from the nearest zone with release samples (decay entries and +114 recomputed from the zone's damper time when it differs), or, in a file without any, built from the medians above with the level field set so that, read as an attenuation, the loudest release sits +3.9 dB (v6) / −7.5 dB (v5) from the zone's loudest note | the release statistics in section 3 (*Levels*). Not yet tried on a Nord |
| audio placement | spans in record order, back to back; the first starts at the first offset after the directory with (offset from `CNSP` + 192) divisible by the block size; zero bytes before it; v6 files end with the last span, v5 files with the CRC-16 | all 155 files rebuild byte for byte |
| checksums | first R+0x06 (byte sum), then the CRC-32 at 0x18 (v6) or the CRC-16 at the end (v5), which covers the byte sum | all 155 files |
| block starts | stream frame of block 0 = 0, of block *k*+1 = start of *k* + frames of *k* − 64; the record length is the start of the block after the last | 3,467 / 3,467 looped records |
| loop fields | +44 = *k*, the last block starting at or before the loop start; +36 = its start, +40 = the start of block *k*+1 | 3,467 / 3,467 |
| encoder | for each order 0–4, the smallest width whose residuals fit over the frames that width gives (payload bits per channel ÷ width); the smallest width wins, the lowest order on a tie; unused payload bits are zero | reproduces the order, width and payload of all 236,179 blocks of 13 of the 15 files checked; Marimba mono and DigiGrand 1 Sml have blocks encoded otherwise (section 5), so a rebuild keeps the bytes of unchanged samples |
| level tag | round(20·log₁₀(8192 ÷ peak of the block's frames)), 100 for silence | equals the Nord's tag in 99.6 % of blocks, otherwise off by a little; decoders ignore it |
| look-ahead | Nord files keep 0–3,871 frames (median 1,133) of loop repetition after a loop end; the writer keeps at least 1,024, rounded up to a block | |
| loop length | every loop in the Nord files is at least 2,679 frames (76.5 ms) and 0.857 × the frames of the block it starts in, and starts at frame 10,792 (0.31 s) or later; the writer repeats a shorter loop end to end until it is at least 3,000 frames and one block long (the same sound) | all 63,148 looped records of the 155 files. Repeating short loops only matches the Nord files: a custom file in which a few samples play loud digital noise on a Nord when their loops start did the same with every loop lengthened to at least 0.5 s (user report, 2026-10-07; the noise came from the loop seam, see the next row) |
| loop seam | the 4 frames before the loop start are set to the loop's last 4 frames, so that the decoder state the Nord carries across the jump is exact; the loop itself does not change, and the first pass hears at most a step of a few units 4 frames before the loop start | 3,713 / 3,713 Nord loops (section 4, *Loop seam*); the 14 loops of a custom file that broke it played as noise on a Nord, and with this correction alone they play normally (verified on a Nord Electro 7) |
| velocity layers built from scratch | the editor's rule: the layers of a zone, loudest first, get positions spread evenly over the span the Nord's own zones with that many layers use (v5: 11, 13, 15, 17, 20 dB for 2-6 layers, 3 layers at 0, 7, 13; v6: 49, 55, 70, 75, 80 for 2-6 layers, 3 layers at 0, 28, 55); in v5 each layer's level field is set so that it plays its position in dB below the loudest layer (stored peak + level − *att* constant per zone) | 3-layer zones of the 15 files here: v5 (0, 6–8, 12–16), v6 (0, 25–30, 50–59); the v5 level rule holds in 1,266 / 1,266 pedal-up zones (section 3, *Levels*). The Nord switches between two layers at the midpoint of their positions (the v6 floor at +116); its velocity curve, and so the velocity at which that happens, is not known |
| partner layer (+50) | the *att* of the layer with the same index in the other note set | 43,365 / 43,383 records |
| sizes | a Sml file is its Med file without the pedal-down records, with R+0x51F = 0 and a different size label; the Sml records keep +50 values that point at layers only the bigger sizes have | 28 of 28 Med files, without their pedal-down records and with the Sml name and +50 values (151 records), rebuild their Sml file byte for byte |

Tested: all 155 files rebuild byte for byte; edited files decode with every block overlap
intact; Python and JavaScript write identical bytes for the same edits.

## 8. Appendix: writing MONTAGE libraries (.X7L)

Facts established while building the converter. The YSFC container itself follows
ConvertWithMoss by Jürgen Moßgraber (LGPL-3.0).

| topic | rule | evidence |
|---|---|---|
| sample rate | keybanks are written at 44.1 kHz; the npno audio is resampled with a 32-tap Kaiser-windowed sinc, with the ratio nudged so that every loop is a whole number of frames (≤ 0.25 cent, added to the keybank fine tune) | Python and JavaScript outputs byte-identical |
| loop end | a keybank loop plays from its loop start (exact to the frame) to the **end of the 16-frame block that holds the stored loop end**, counted from the start of the sample; the stored loop end is inclusive. Loops are therefore written with the loop end on the last frame of a block (the periodic loop lets the start move forward by 0–15 frames) | Loop Test 2 on a MONTAGE M: loops on 256/128/64/32/16-frame grids steady; loop end one frame later ticks; start off the grid with the end on a block end steady |
| look-ahead | 1,024 frames repeating the loop start follow each loop end; they matter only when a loop ends inside a block | Loop Tests 1 and 2 |
| level, tuning | keybank level 255 = 0 dB in 0.375 dB steps; fine tune 64 = 0 in 1.5625-cent steps | ConvertWithMoss |
| layer levels | v5: −(level field) dB; v6: −(level field)/10 − 0.2 × *att* dB, the engine's level sum with the touch at the layer's own position; v6 release samples 11.2 dB lower still, which keeps them as far below the loudest note as the converter had them (median 9.9 dB). `--v6-levels field` reads the field as a gain, as revisions up to 11 did | *Levels* above |
| decay before the loop | applied to the samples: entry 1 of +54 (the root) once per envelope update, 22,050 per second, at the sample's own rate (frame *k* has had ⌊*k* × 22,050 / 35,000⌋ updates), held from the loop start on; a transposed key then decays as the +54 table has it, within the clamp at 13 semitones down. `--no-pre-decay` leaves it out | +54 (section 3) |
| releases | release samples play from elements with XA Control = Key Off, whose level starts from the level the note elements of the same element group have reached | yamahasynth.com forum |

## 9. Appendix: writing SoundFonts (.sf2) for the Korg Kronos

`sf2_writer.py` and the page write SoundFont 2.01 files (byte-identical between Python and
JavaScript). The Kronos imports a SoundFont preset in Disk mode as a Program whose
oscillator holds one multisample per velocity zone (up to 16 stereo velocity zones per
program from system 2.0.2 on, 8 before, per Korg's 2.0.2 release notes), so the file is laid
out for that import. How the Kronos treats the envelope, tuning and attenuation generators
was not documented in anything that could be checked; nothing here has been tried on a
Kronos yet.

| topic | rule | evidence |
|---|---|---|
| layout | one preset (bank 0, program 0); one preset zone per velocity band (velRange + instrument); one instrument per band covering the keyboard, one instrument zone per Nord zone and channel | Kronos import model above |
| velocity bands | the same on every key. Layers per zone are reduced to at most N (default 16; evenly spread, `round(j(n−1)/(N−1))`). Band edges = the lower median of each split point (the converter's velocity estimate, section 3) over the zones with N layers. Each zone maps the bands to its layers in order by dynamic programming, the top band on the loudest layer and the bottom band on the softest: minimise the total distance of the band middles from their layers' velocity ranges plus 12.5 per unused layer. Over the 15 local files (16 bands): worst band 10 velocity steps off its layer's range (8 outside the marimbas); 62 of 3,023 layers unused, 38 of them in the two marimbas | parsed back with sf2utils |
| loops | dwEndloop is the first point after the loop; the 1,024 points after it repeat the loop start; the 4 points before the loop start equal the 4 before the loop end (section 4, *Loop seam*); 46 zero points after every sample; unlooped samples get loop points equal to their start | SoundFont specification §6.3, *Sample Data Looping Rules*: at least eight valid data points before the loop start and after the loop end, and “the eight data points (four on each side) surrounding the two equivalent loop points” identical; checked on every sample |
| stereo | linked left (type 4) / right (type 2) samples of equal length and loops, panned −500 / +500 | sf2utils |
| levels, tuning | attenuation = (loudest sample gain − sample gain) in cB, at most 1440, with the gains of section 8; coarse/fine tune = round(zone tuning + resampling correction) in cents; overridingRootKey = the zone root | *Levels* (section 3) |
| decay before the loop | applied to the samples, as in section 8 | +54 (section 3) |
| volume envelope | looped notes with a +46 decay: hold = loop start / sample rate, decay = time of a 100 dB fade at +46 once per envelope update (22,050 per second), sustain 1000 cB. Release on damped keys (R+0x30C > 0) = 100 dB at T60 = 1.5 ms × 10^(i/20) with the damper index *i* of +114 (R+0x20C when R+0x410 is 0); on undamped keys the decay time (8 s without one) | firmware (section 3) |
| left out | key-release samples (no key-off trigger in SoundFont 2), the pedal-down set unless chosen, all other engine values | — |
| names | 20-byte fields hold at most 19 characters; instruments `<name, 12> V01`… and samples `<tag> <note> v<layer>[L/R]` stay within 16 characters, so they survive shorter name fields on import | — |

## Credits
The Rust crate `nord-format` (v0.8.0, 3 October 2026, docs.rs/nord-format) independently
documents the CNSP prefix, key map, tuning table and stroke directory layout and treats
NPNO as structurally decoded. A parallel analysis shared by the user (ChatGPT, 5 October
2026) contributed three readings that were verified here on the full corpus: the v5 level
unit, +46 as one Q23 decay value, and the take ID at +110. The rows marked *firmware* come
from a reading of the Nord Stage 4 firmware (OS 1.66) shared with the author on 14 October
2026: the envelope rate and the start of +46, the index of +54, the level sum with +52 and
the 0.2 dB touch step, the damper index at +114/+115 and R+0x20C/R+0x410, the release modes at
R+0x49C and R+0x88, R+0x51F and the exact sample rate; the checks against the files are this
document's. Everything else here was worked out independently from the files.
