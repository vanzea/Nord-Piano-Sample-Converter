"""npnoedit - read, change and write Nord Piano Library (.npno) files.

Reference implementation for the npno editor page (web/npno_edit.js produces the
same bytes).  See FORMAT.md, section "Writing", for the rules used here:

* records sorted by (zone root, type, att), stable; audio spans in record order,
  contiguous, the first one on the block grid (offset from 'CNSP' + 192) % block == 0,
  zero padding before it
* R+0x620 record count, R+0x622 records per zone root
* key map: a key plays its zone at most 1 semitone above the root (a Nord froze on a file
  with more); a key moved to another zone takes that zone's values in the per-zone tables;
  a key without a zone is 0xFF with the values of unmapped keys; R+0x40F = highest mapped key
* checksums: R+0x06 = byte sum of R+0x0A .. end (v6) / end-2 (v5);
  v6: CRC-32 of 'CNSP' .. end at 0x18 (LE);  v5: CRC-16/CCITT-FALSE of 0 .. end-2,
  stored little-endian in the last two bytes
* audio blocks: [level tag][order<<5 | width][(block-2) bytes of 16-bit BE words with
  width-bit residuals packed LSB-first]; per block the smallest width over orders 0..4
  (ties: lowest order); the last 64 frames of a block start the next one
* loops: the 4 frames before the loop start equal the 4 frames before the loop end (the Nord
  decodes on across the jump with the state it has); the stream continues past the loop end
  with a copy of the loop start; short loops are repeated to the Nord files' minimum length
"""
import binascii
import math
import struct
import zlib

import numpy as np

REC = 118
HDR = 0x732
OVERLAP = 64
WARMUP = 4
ALIGN_BIAS = 192
Q23 = 1 << 23
SAMPLE_RATE = 35000
ENV_RATE = 22050             # the engine applies its decay multipliers 22,050 times a second (firmware reading, see FORMAT.md)
PEAK = 7782                   # the encoder's full-scale peak (stored peaks are 7782*10^(-n/20))
LOOKAHEAD = 1024              # frames repeating the loop start written after a loop end
# Loop seam: at a loop end the Nord jumps back to the loop start and decodes on from the state it
# has, i.e. the last frames before the loop end.  Decoding is only right if those equal the frames
# before the loop start, so in every Nord loop (3,713 of 3,713 in 15 files) the SEAM frames before
# the loop end equal the SEAM frames before the loop start (the predictor reaches back 4 frames).
# Where they differ, the decoder's integrators drift at every jump: static bursts or loud noise on
# a Nord.  set_audio copies the loop's last SEAM frames over the SEAM frames before the loop start.
SEAM = 4
# Loops in the Nord files (63,148 in 155 files) are at least 2,679 frames (76.5 ms) and 0.857 x the
# frames of the block they start in; set_audio repeats shorter loops up to MIN_LOOP frames and at
# least one block, to match them; loop_problems flags the rest and seams that differ.
MIN_LOOP, LOOP_FLOOR, LOOP_BLOCKS = 3000, 2679, 0.857
TYPE_NOTE, TYPE_PEDAL, TYPE_RELEASE = 0, 1, 2
MAX_UP = 1                    # a key plays its zone at most this many semitones above the root
                              # (every zone of every Nord file; a file with more froze a Nord)
TUNE = 0x18C
# per-key tables that hold one value per zone in the Nord files, with the value they hold on
# keys that play no zone (keys 109-127 of every file, key 108 of DX RubbaTines Lrg)
ZONE_TABLES = ((0x10C, 0), (0x20C, 57), (0x28C, 0), (0x30C, 0), (0x41C, 128), (0x49D, 30),
               (0x520, 0), (0x5A2, 0))
TABLE_END = 0x61C             # R+0x5A2 runs into the header fields at R+0x61C (keys 122-127)


def be16(b, o): return struct.unpack_from('>H', b, o)[0]
def be32(b, o): return struct.unpack_from('>I', b, o)[0]
def s8(v): return v - 256 if v > 127 else v


def jsround(x):
    """Math.round of the JavaScript editor (halves up), so both write the same bytes."""
    return int(math.floor(x + 0.5))


# Release samples by the rules of the Nord files (24,404 release records): only on damped keys;
# v6: the 14 decay entries are equal, Q23 - 2^(17.356 - 0.1645 x damper time); v5: 1.0;
# +114 = damper time + 19, +115 = 52; +50 = att + 47 (v6) / 10 (v5); first layer at att 15 (v6)
# / 3 (v5), last at 113 / 23.  Level: with the level field read as an attenuation (the engine's
# level sum), the loudest release sits a fixed distance from the zone's loudest note, +3.9 dB in
# v6 (per-file spread 0.3-4.3 dB, 200 zones) and -7.5 dB in v5.
REL = {True: dict(a0=15, a1=113, p50=47, gap=3.9), False: dict(a0=3, a1=23, p50=10, below=7.5)}
# Decay while looping (+46): follows the fade of the recording before the loop, at 0.8-5.5 x per
# instrument and 1.6 x in the middle (15 files, 3,496 looped notes); deficits 85-3504.
DECAY_MIN, DECAY_MAX, DECAY_FACTOR = 85, 3504, 1.6
# Layer positions for velocity layers built from scratch, spread like the Nord's own zones with
# that many layers (15 files: 3-layer zones at 0, 6-8, 12-16 in v5 and 0, 25-30, 50-59 in v6; more
# layers spread a little wider).  In v5 a layer's position is its level in dB below the loudest
# layer; the Nord switches layers about halfway between two positions.  Index: number of layers.
LAYER_SPAN = {False: [0, 0, 11, 13, 15, 17, 20, 22, 24, 25], True: [0, 0, 49, 55, 70, 75, 80, 90, 95, 100]}


def zone_for(roots, k):
    """Root of the nearest zone that can play key k (k at most MAX_UP above the root; ties go
    to the lower root), or 255 (no zone) when every root is too low."""
    ok = [q for q in roots if k - q <= MAX_UP]
    return min(ok, key=lambda q: (abs(q - k), q)) if ok else 255


# ------------------------------------------------------------------ record
class Rec:
    """One 118-byte sample record plus its encoded audio."""

    def __init__(self, zone, raw, audio):
        self.zone = zone                  # root key of the zone (records are grouped by it)
        self.raw = bytearray(raw)
        self.audio = bytes(audio)

    def _g(self, fmt, o): return struct.unpack_from(fmt, self.raw, o)[0]
    def _s(self, fmt, o, v): struct.pack_into(fmt, self.raw, o, v)

    type = property(lambda s: s.raw[4], lambda s, v: s.raw.__setitem__(4, v))
    att = property(lambda s: s.raw[5], lambda s, v: s.raw.__setitem__(5, v))
    length = property(lambda s: s._g('>I', 6), lambda s, v: s._s('>I', 6, v))
    nblocks = property(lambda s: s._g('>H', 10), lambda s, v: s._s('>H', 10, v))
    loop_start = property(lambda s: s._g('>I', 28), lambda s, v: s._s('>I', 28, v))
    loop_length = property(lambda s: s._g('>I', 32), lambda s, v: s._s('>I', 32, v))
    decay = property(lambda s: s._g('>I', 46), lambda s, v: s._s('>I', 46, v))
    partner = property(lambda s: s._g('>H', 50), lambda s, v: s._s('>H', 50, v))
    level = property(lambda s: s._g('>h', 52), lambda s, v: s._s('>h', 52, v))
    take = property(lambda s: s._g('>I', 110), lambda s, v: s._s('>I', 110, v))
    floor = property(lambda s: s.raw[116], lambda s, v: s.raw.__setitem__(116, v))

    @property
    def warmup(self):
        return struct.unpack_from('>8h', self.raw, 12)

    def decay_table(self):
        return list(struct.unpack_from('>14I', self.raw, 54))

    def set_decay_table(self, vals):
        struct.pack_into('>14I', self.raw, 54, *[int(v) for v in vals])


# ------------------------------------------------------------------ file
class Npno:
    def __init__(self, data):
        data = bytes(data)
        if data[:4] != b'CBIN' or data[8:12] != b'npno':
            raise ValueError('not a CBIN/npno file')
        R = data.find(b'CNSP')
        if R not in (0x18, 0x2C):
            raise ValueError('unexpected CNSP position')
        self.R = R
        self.cbin = bytearray(data[:R])
        self.fmt = struct.unpack_from('<I', data, 4)[0]
        self.version = struct.unpack_from('<I', data, 0x14)[0]
        self.head = bytearray(data[R:R + HDR])
        n = be16(self.head, 0x620)
        counts = struct.unpack_from('>128H', self.head, 0x622)
        zones = [k for k, c in enumerate(counts) for _ in range(c)]
        if len(zones) != n:
            raise ValueError('zone table does not match the record count')
        B = self.block_size
        self.records = []
        for i in range(n):
            raw = data[R + HDR + i * REC:R + HDR + (i + 1) * REC]
            off, nb = be32(raw, 0), be16(raw, 10)
            self.records.append(Rec(zones[i], raw, data[R + off:R + off + nb * B]))

    # ---- basics
    channels = property(lambda s: be16(s.head, 0x61E))
    block_size = property(lambda s: 1022 * s.channels)
    is_v6 = property(lambda s: s.version >= 600)

    def keymap(self):
        return list(self.head[0x8C:0x10C])

    def set_keymap(self, km):
        self.head[0x8C:0x10C] = bytes(km)

    def table(self, off, signed=False):
        b = self.head[off:off + 128]
        return [x - 256 if signed and x > 127 else x for x in b]

    def set_table(self, off, vals):
        self.head[off:off + 128] = bytes(v & 0xFF for v in vals)

    def name(self):
        return self.head[0x1C:0x3C].split(b'\0')[0].decode('latin1')

    def set_text(self, off, text, size=32):
        b = text.encode('latin1', 'replace')[:size]
        self.head[off:off + size] = b + b'\0' * (size - len(b))

    # ---- structure maintenance
    def sort_records(self):
        self.records.sort(key=lambda r: (r.zone, r.type, r.att))      # stable

    def fix_floors(self, zones=None):
        """v6: lower bound of every layer on the att scale (+116)."""
        if not self.is_v6:
            return
        groups = {}
        for r in self.records:
            if zones is None or r.zone in zones:
                groups.setdefault((r.zone, r.type), []).append(r)
        for g in groups.values():
            prev = 0
            for r in sorted(g, key=lambda r: r.att):
                r.floor = -(-(prev + r.att) // 2)
                prev = r.att

    def fix_partners(self, zones=None):
        """+50: att of the same-index layer of the other note set (pedal up <-> down).
        Zones without the other set keep their values (Sml files keep the master's)."""
        by = {}
        for r in self.records:
            if r.type in (TYPE_NOTE, TYPE_PEDAL) and (zones is None or r.zone in zones):
                by.setdefault(r.zone, {}).setdefault(r.type, []).append(r)
        for d in by.values():
            if TYPE_NOTE in d and TYPE_PEDAL in d:
                a = sorted(d[TYPE_NOTE], key=lambda r: r.att)
                b = sorted(d[TYPE_PEDAL], key=lambda r: r.att)
                for mine, other in ((a, b), (b, a)):
                    for i, r in enumerate(mine):
                        r.partner = other[min(i, len(other) - 1)].att

    def apply_keymap(self, km, fresh=()):
        """Set the key map the way the Nord files keep it: a key that changes zone takes that
        zone's values in the per-zone tables (taken from its root key) and keeps its tuning
        relative to the old root on top of the new root's; a key without a zone (255) gets the
        values of unmapped keys; R+0x40F = highest mapped key.  Keys moving into a zone in
        `fresh` (just created) keep their tuning: the import tunes the new sample at its root."""
        h, old, snap = self.head, self.keymap(), bytes(self.head)
        for k in range(128):
            z, was = km[k], old[k]
            if z == was:
                continue
            for off, blank in ZONE_TABLES:
                if off + k < TABLE_END:
                    h[off + k] = blank if z == 255 else snap[off + z]
            if z == 255:
                h[TUNE + k] = 0
            elif z not in fresh:
                dev = 0 if was == 255 else s8(snap[TUNE + k]) - s8(snap[TUNE + was])
                h[TUNE + k] = max(-128, min(127, s8(snap[TUNE + z]) + dev)) & 0xFF
            h[0x8C + k] = z
        mapped = [k for k in range(128) if km[k] != 255]
        if mapped:
            h[0x40F] = mapped[-1]

    def remap_empty_zones(self):
        """Keys whose zone has no records any more play the nearest remaining zone that can play
        them (zone_for); keys above the highest such zone play no zone."""
        roots = sorted({r.zone for r in self.records})
        if not roots:
            raise ValueError('no samples left')
        self.apply_keymap([z if z == 255 or z in roots else zone_for(roots, k)
                           for k, z in enumerate(self.keymap())])

    def key_problems(self):
        """Keys the Nord files never have: a zone played more than MAX_UP semitones above its
        root, or a zone without samples."""
        roots = {r.zone for r in self.records}
        return [k for k, z in enumerate(self.keymap())
                if z != 255 and (k - z > MAX_UP or z not in roots)]

    def add_zone(self, root, type_, count=1):
        """Add `count` records of set type_ (velocity layers, loudest first) to the zone at
        `root`, creating the zone if there is none.  The records copy every field of layers of
        the template zone (the zone that played the root key if it has that set, else the
        nearest zone that has it; layers spread over the template's like the layer removal),
        get new take IDs, and keep the template's audio until it is replaced (import_audio).
        A new zone takes over the keys it is nearer to than their zone, at most MAX_UP above
        its root; a silent root key first gets the template zone's per-zone values."""
        if not 0 <= root <= 108:
            raise ValueError('the zone root must be a key from 0 to 108')
        if count < 1:
            raise ValueError('no layers to add')
        every = [r for r in self.records if r.type == type_]
        if any(r.zone == root for r in every):
            raise ValueError('that zone already has samples of that set')
        have = [r for r in every if len(r.audio)]       # made-up records waiting for audio are no template
        if type_ == TYPE_RELEASE:
            if not any(r.zone == root and r.type != TYPE_RELEASE for r in self.records):
                raise ValueError('release samples need a zone with notes on that key')
            if not self.head[0x30C + root]:
                raise ValueError('this zone has no dampers (damper time 0); the Nord files only '
                                 'have release samples on damped keys')
            if not have:
                return self.add_releases(root, count)
        if not have:
            raise ValueError('this file has no samples of that set to copy settings from')
        km, old_roots = self.keymap(), {r.zone for r in self.records}
        zones = sorted({r.zone for r in have})
        tz = km[root] if km[root] in zones else min(zones, key=lambda q: (abs(q - root), q))
        tl = sorted((r for r in have if r.zone == tz), key=lambda r: r.att)
        m = len(tl)
        picks = [tl[int(math.floor(i * (m - 1) / (count - 1) + 0.5)) if count > 1 else 0]
                 for i in range(count)]
        take = max(r.take for r in self.records)
        new, prev = [], -1
        for t in picks:
            r = Rec(root, t.raw, t.audio)
            r.att = min(255, max(t.att, prev + 1))
            prev = r.att
            take += 1
            r.take = take
            new.append(r)
        if type_ == TYPE_RELEASE and self.head[0x30C + root] != self.head[0x30C + tz]:
            for r in new:
                self.release_fields(r, root)
        self.records.extend(new)
        self.sort_records()
        self.fix_floors({root})
        self.fix_partners({root})
        if root not in old_roots:
            if km[root] == 255:
                for off, _ in ZONE_TABLES:
                    if off + root < TABLE_END and off + tz < TABLE_END:
                        self.head[off + root] = self.head[off + tz]
            nk = list(km)
            for k in range(109):
                if k - root > MAX_UP:
                    continue
                cur = km[k]
                ok = cur != 255 and cur in old_roots and k - cur <= MAX_UP
                if not ok or abs(root - k) < abs(cur - k):
                    nk[k] = root
            self.apply_keymap(nk, fresh={root})
        return new

    def release_fields(self, r, root):
        """Decay entries and +114/+115 of a release record from the zone's damper time."""
        v = self.head[0x30C + root]
        q = Q23 - jsround(2 ** (17.356 - 0.1645 * v)) if self.is_v6 else Q23
        r.set_decay_table([max(1, q)] * 14)
        r.raw[114], r.raw[115] = min(255, v + 19), 52

    def add_releases(self, root, count):
        """`count` release records for the zone at root when the file has none to copy.  They
        have no audio yet: import a WAV into each (import_audio), then fit_release_level."""
        p = REL[self.is_v6]
        take = max(r.take for r in self.records)
        new = []
        for i in range(count):
            att = jsround(p['a0'] + i * (p['a1'] - p['a0']) / (count - 1)) if count > 1 else p['a0']
            raw = bytearray(REC)
            raw[4], raw[5] = TYPE_RELEASE, att
            struct.pack_into('>H', raw, 50, att + p['p50'])
            take += 1
            struct.pack_into('>I', raw, 110, take)
            r = Rec(root, raw, b'')
            r.synth = True
            self.release_fields(r, root)
            new.append(r)
        self.records.extend(new)
        self.sort_records()
        self.fix_floors({root})
        return new

    def fit_release_level(self, rec):
        """Level field of a release record made by add_releases: the usual distance from the
        zone's loudest note."""
        notes = sorted((r for r in self.records if r.zone == rec.zone and r.type != TYPE_RELEASE),
                       key=lambda r: r.att)
        if not notes:
            return
        pn = int(np.abs(self.decode(notes[0])).max())
        pr = int(np.abs(self.decode(rec)).max())
        if not pn or not pr:
            return
        n_db, r_db = 20 * math.log10(pn), 20 * math.log10(pr)
        if self.is_v6:
            lv = jsround((r_db - n_db + notes[0].level / 10 - REL[True]['gap']) * 10)
        else:
            lv = jsround(r_db - (n_db - notes[0].level - REL[False]['below']))
        rec.level = max(-32768, min(32767, lv))

    def measure_decay(self, rec):
        """Fade of the recording before its loop in dB/s: straight-line fit of the level in 50 ms
        windows over the last 1.5 s before the loop start; None without a loop or with < 0.2 s."""
        if not rec.loop_length:
            return None
        x = self.decode(rec)
        ch, ls, win = x.shape[0], rec.loop_start + WARMUP, 1750
        a = max(0, ls - 52500)
        n = (ls - a) // win
        if n < 4:
            return None
        xs = [x[c].tolist() for c in range(ch)]
        St = Sd = Stt = Std = 0.0
        for j in range(n):
            s, i0 = 0.0, a + j * win
            if ch == 2:
                x0, x1 = xs[0], xs[1]
                for i in range(i0, i0 + win):
                    m = (x0[i] + x1[i]) / 2
                    s += m * m
            else:
                for v in xs[0][i0:i0 + win]:
                    s += v * v
            db = 20 * math.log10(math.sqrt(s / win + 1e-9))
            t = (j + 0.5) * win / SAMPLE_RATE
            St += t; Sd += db; Stt += t * t; Std += t * db
        return -(n * Std - St * Sd) / (n * Stt - St * St)

    def natural_decay(self, rec, factor=DECAY_FACTOR):
        """+46 value for factor x the measured fade, within the range of the Nord files."""
        dbs = self.measure_decay(rec)
        if dbs is None:
            return None
        deficit = Q23 - _dbs_to_q23(max(0.0, dbs) * factor, SAMPLE_RATE)
        return Q23 - max(DECAY_MIN, min(DECAY_MAX, deficit))

    @staticmethod
    def set_loop_decay(rec, q, with_table=True):
        """Set +46 to q; with_table scales the 14 decay-table deficits by the same ratio."""
        d0, d1 = Q23 - rec.decay, Q23 - q
        rec.decay = q
        if with_table and d0 > 0:
            k = d1 / d0
            rec.set_decay_table([max(1, min(Q23, Q23 - jsround((Q23 - t) * k))) for t in rec.decay_table()])

    def seam_ok(self, rec):
        """True unless rec loops and the SEAM frames before its loop end differ from the SEAM
        frames before its loop start (see SEAM)."""
        if not rec.loop_length or not len(rec.audio):
            return True
        x = self.decode(rec)
        s = WARMUP + rec.loop_start
        e = s + rec.loop_length
        return bool(np.array_equal(x[:, s - SEAM:s], x[:, e - SEAM:e]))

    def short_loop(self, rec):
        """True if rec's loop is shorter than any loop in the Nord files (or than its block allows)."""
        return bool(rec.loop_length and len(rec.audio) and
                    (rec.loop_length < LOOP_FLOOR or
                     rec.loop_length < LOOP_BLOCKS * (be32(rec.raw, 40) - be32(rec.raw, 36) + OVERLAP)))

    def loop_problems(self):
        """Looped records unlike any loop in the Nord files: a seam that differs (plays as noise on
        a Nord) or a loop that is too short."""
        return [r for r in self.records if r.loop_length and len(r.audio) and
                (self.short_loop(r) or not self.seam_ok(r))]

    def fix_loops(self, recs):
        """Re-encode records with the seam copied and short loops repeated up to MIN_LOOP frames.
        Only the SEAM frames before the loop start can change; the loop itself sounds the same."""
        for r in recs:
            self.set_audio(r, self.decode(r), (r.loop_start, r.loop_length))
        return len(recs)

    lengthen_loops = fix_loops

    def fix_keymap(self):
        """Give every key in key_problems() the nearest zone that can play it, or no zone."""
        roots = sorted({r.zone for r in self.records})
        bad = set(self.key_problems())
        self.apply_keymap([zone_for(roots, k) if k in bad else z for k, z in enumerate(self.keymap())])
        return len(bad)

    def remove(self, pred):
        """Drop every record for which pred(rec) is true; keep the file consistent."""
        before = {r.zone for r in self.records}
        hit = {r.zone for r in self.records if pred(r)}
        had_pedal = any(r.type == TYPE_PEDAL for r in self.records)
        self.records = [r for r in self.records if not pred(r)]
        if not self.records:
            raise ValueError('no samples left')
        self.fix_floors(hit)
        self.fix_partners(hit)
        if {r.zone for r in self.records} != before:
            self.remap_empty_zones()
        if had_pedal and not any(r.type == TYPE_PEDAL for r in self.records):
            self.head[0x51F] = 0                     # like the Sml files: no pedal-down set
        return len(hit)

    def set_att(self, rec, att):
        rec.att = att
        self.sort_records()
        self.fix_floors({rec.zone})
        self.fix_partners({rec.zone})

    def layer_positions(self, n):
        """Positions for n velocity layers built from scratch, spread like the Nord's own zones
        with that many layers (see LAYER_SPAN)."""
        span = LAYER_SPAN[self.is_v6][min(n, len(LAYER_SPAN[self.is_v6]) - 1)]
        return [jsround(i * span / (n - 1)) if n > 1 else 0 for i in range(n)]

    def space_layers(self, recs):
        """Give the layers of one zone and set (recs, loudest first) the positions of
        layer_positions; in v5 also level fields that make every layer play its position in dB
        below the loudest (peak + level - att constant per zone, as in the Nord files)."""
        pos = self.layer_positions(len(recs))
        for r, a in zip(recs, pos):
            r.att = a
        if not self.is_v6 and len(recs) > 1:
            p0 = int(np.abs(self.decode(recs[0])).max())
            if p0:
                d0, l0 = 20 * math.log10(p0), recs[0].level
                for i, r in enumerate(recs):
                    pk = int(np.abs(self.decode(r)).max()) if i else 0
                    if pk:
                        r.level = max(-32768, min(32767, jsround(l0 + pos[i] - pos[0] + 20 * math.log10(pk) - d0)))
        self.sort_records()
        zones = {r.zone for r in recs}
        self.fix_floors(zones)
        self.fix_partners(zones)
        return pos

    # ---- writing
    def to_bytes(self):
        self.sort_records()
        R, B = self.R, self.block_size
        head = bytearray(self.head)
        struct.pack_into('>H', head, 0x620, len(self.records))
        counts = [0] * 128
        for r in self.records:
            counts[r.zone] += 1
        struct.pack_into('>128H', head, 0x622, *counts)
        dir_end = HDR + REC * len(self.records)
        first = dir_end + (-(dir_end + ALIGN_BIAS)) % B
        out = bytearray(self.cbin) + head
        off = first
        for r in self.records:
            if len(r.audio) != r.nblocks * B:
                raise ValueError('audio size does not match the block count')
            struct.pack_into('>I', r.raw, 0, off)
            out += r.raw
            off += len(r.audio)
        out += bytes(first - dir_end)
        for r in self.records:
            out += r.audio
        if self.fmt == 0:
            out += b'\0\0'
        end = len(out) - (2 if self.fmt == 0 else 0)
        s = int(np.frombuffer(bytes(out[R + 0x0A:end]), np.uint8).sum(dtype=np.uint64)) & 0xFFFFFFFF
        struct.pack_into('>I', out, R + 6, s)
        if self.fmt == 1:
            struct.pack_into('<I', out, 0x18, zlib.crc32(bytes(out[R:])) & 0xFFFFFFFF)
        else:
            struct.pack_into('<H', out, len(out) - 2, binascii.crc_hqx(bytes(out[:-2]), 0xFFFF))
        return bytes(out)

    # ---- audio
    def decode(self, rec):
        """-> int64 (channels, 4 + length): warm-up frames + stream."""
        ch, B = self.channels, self.block_size
        hist = np.array(rec.warmup, dtype=np.int64).reshape(2, 4)[:ch]
        pieces = [hist]
        full = hist
        for k in range(rec.nblocks):
            blk = rec.audio[k * B:(k + 1) * B]
            x = decode_block(blk, ch, full[:, -8:])
            keep = x[:, :x.shape[1] - OVERLAP]
            pieces.append(keep)
            full = np.concatenate([full[:, -8:], keep], axis=1)
        return np.concatenate(pieces, axis=1)

    def set_audio(self, rec, pcm, loop=None):
        """pcm: int (ch, n) incl. the 4 warm-up frames.  loop: (start, length) on the stream
        timeline (frames after the warm-up) or None.  Encodes and updates the record."""
        ch, B = self.channels, self.block_size
        pcm = np.asarray(pcm, dtype=np.int64)
        if pcm.shape[0] != ch or pcm.shape[1] < WARMUP + 1:
            raise ValueError('wrong channel count or empty audio')
        pcm = np.clip(pcm, -32768, 32767)
        bits = (B - 2) * 8 // ch
        if loop:
            ls, p = int(loop[0]), int(loop[1])
            if p < 1 or ls < 0 or WARMUP + ls + p > pcm.shape[1]:
                raise ValueError('loop outside the audio')
            for i in range(1, SEAM + 1):        # the frames before the loop start = the loop's last frames
                pcm[:, WARMUP + ls - i] = pcm[:, WARMUP + ls + (p - i) % p]
            m = max(1, -(-MIN_LOOP // p))
            body = pcm[:, :WARMUP + ls + p]
            for _ in range(4):                  # repeat a short loop m times: same sound, Nord-length loop
                ll = m * p
                ext = (m - 1) * p + LOOKAHEAD + bits + OVERLAP
                idx = WARMUP + ls + (np.arange(ext) % p)
                sig = np.concatenate([body, body[:, idx]], axis=1)
                target = ls + ll + LOOKAHEAD
                blocks, starts = encode(sig, ch, B, target)
                k = max(i for i in range(len(blocks)) if starts[i] <= ls)
                fk = starts[k + 1] - starts[k] + OVERLAP
                if ll >= fk:
                    break
                m = -(-fk // p)
        else:
            ls = ll = 0
            sig = np.concatenate([pcm, np.zeros((ch, bits + OVERLAP), np.int64)], axis=1)
            target = pcm.shape[1] - WARMUP
            blocks, starts = encode(sig, ch, B, target)
        length = starts[-1]
        rec.audio = b''.join(blocks)
        rec.nblocks = len(blocks)
        rec.length = length
        wu = np.zeros((2, 4), np.int64)
        wu[:ch] = sig[:, :WARMUP]
        struct.pack_into('>8h', rec.raw, 12, *[int(v) for v in wu.reshape(-1)])
        rec.loop_start, rec.loop_length = ls, ll
        if ll:
            k = max(i for i in range(len(blocks)) if starts[i] <= ls)
            struct.pack_into('>IIH', rec.raw, 36, starts[k], starts[k + 1], k)
        else:
            struct.pack_into('>IIH', rec.raw, 36, 0, 0, 0)
        return length


# ------------------------------------------------------------------ codec
def unpack(payload, w, n):
    words = np.frombuffer(payload, dtype='>u2').astype(np.uint32)
    bits = ((words[:, None] >> np.arange(16, dtype=np.uint32)) & 1).astype(np.uint8).reshape(-1)
    f = bits[:n * w].reshape(n, w).astype(np.int64) @ (np.int64(1) << np.arange(w, dtype=np.int64))
    return np.where(f >= (1 << (w - 1)), f - (1 << w), f)


def integrate(res, order, hist):
    if order == 0:
        return res.astype(np.int64)
    cur = hist[:, -order:].astype(np.int64)
    D = []
    for _ in range(order):
        D.append(cur[:, -1].copy())
        cur = np.diff(cur, axis=1)
    e = res.astype(np.int64)
    for j in range(order - 1, -1, -1):
        e = np.cumsum(e, axis=1) + D[j][:, None]
    return e


def decode_block(blk, ch, hist):
    order, width = blk[1] >> 5, blk[1] & 31
    F = ((len(blk) - 2) * 8 // ch) // width
    return integrate(unpack(blk[2:], width, F * ch).reshape(F, ch).T, order, hist)


def pack(vals, w, nbytes):
    """w-bit two's-complement fields, LSB-first inside 16-bit big-endian words."""
    v = np.asarray(vals, dtype=np.int64) & ((1 << w) - 1)
    bits = ((v[:, None] >> np.arange(w)) & 1).astype(np.uint8).reshape(-1)
    buf = np.zeros(nbytes * 8, np.uint8)
    buf[:bits.size] = bits
    words = (buf.reshape(-1, 16).astype(np.uint32) << np.arange(16, dtype=np.uint32)).sum(axis=1)
    return words.astype('>u2').tobytes()


def level_tag(x):
    pk = int(np.abs(x).max()) if x.size else 0
    return 100 if pk == 0 else min(99, max(0, int(math.floor(20 * math.log10(8192 / pk) + 0.5))))


def encode(sig, ch, B, target):
    """sig (ch, n): warm-up + stream (+ enough continuation for the last block).
    Returns (blocks, starts): starts[k] = stream frame where block k begins,
    starts[-1] = total length (>= target)."""
    bits = (B - 2) * 8 // ch
    blocks, starts = [], [0]
    s = WARMUP
    while starts[-1] < target:
        best = None
        for o in range(5):
            seg_all = sig[:, s - o:s + bits] if o else sig[:, s:s + bits]
            r_all = np.diff(seg_all, n=o, axis=1) if o else seg_all
            # running extremes over the first F frames for every candidate width
            mx = np.maximum.accumulate(r_all.max(axis=0))
            mn = np.minimum.accumulate(r_all.min(axis=0))
            for w in range(1, 32):
                F = bits // w
                if F > r_all.shape[1]:
                    continue
                if mn[F - 1] >= -(1 << (w - 1)) and mx[F - 1] <= (1 << (w - 1)) - 1:
                    if best is None or w < best[1]:
                        best = (o, w, F, r_all[:, :F])
                    break
        if best is None:
            raise ValueError('cannot encode block (signal too short)')
        o, w, F, r = best
        blocks.append(bytes([level_tag(sig[:, s:s + F]), (o << 5) | w]) + pack(r.T.reshape(-1), w, B - 2))
        s += F - OVERLAP
        starts.append(starts[-1] + F - OVERLAP)
    return blocks, starts


# ------------------------------------------------------------------ helpers
def q23_to_dbs(q):
    """Q23 decay multiplier -> dB per second at the engine's 22,050 updates a second (0 = none)."""
    if not q:
        return 0.0
    return -20 * math.log10(q / Q23) * ENV_RATE


def _dbs_to_q23(dbs, rate):
    return max(1, min(Q23, int(round(Q23 * 10 ** (-dbs / (20 * rate))))))


def dbs_to_q23(dbs):
    return _dbs_to_q23(dbs, ENV_RATE)


# ------------------------------------------------------------------ WAV import
def parse_wav(data):
    """-> dict(rate, channels, x (ch, n) float64 in -1..1, loop (start, end incl.) or None,
    unity (MIDI note) or None, fraction (semitones))."""
    data = bytes(data)
    if data[:4] != b'RIFF' or data[8:12] != b'WAVE':
        raise ValueError('not a WAV file')
    pos, fmt, raw, smpl = 12, None, None, None
    while pos + 8 <= len(data):
        cid, n = data[pos:pos + 4], struct.unpack_from('<I', data, pos + 4)[0]
        body = data[pos + 8:pos + 8 + n]
        if cid == b'fmt ':
            fmt = body
        elif cid == b'data':
            raw = body
        elif cid == b'smpl':
            smpl = body
        pos += 8 + n + (n & 1)
    if fmt is None or raw is None:
        raise ValueError('WAV without fmt or data chunk')
    tag, ch, rate = struct.unpack_from('<HHI', fmt, 0)
    bits = struct.unpack_from('<H', fmt, 14)[0]
    if tag == 0xFFFE and len(fmt) >= 26:
        tag = struct.unpack_from('<H', fmt, 24)[0]
    bps = bits // 8
    n = len(raw) // (bps * ch)
    raw = raw[:n * bps * ch]
    if tag == 3 and bits == 32:
        x = np.frombuffer(raw, '<f4').astype(np.float64)
    elif tag == 3 and bits == 64:
        x = np.frombuffer(raw, '<f8').astype(np.float64)
    elif tag == 1 and bits == 8:
        x = (np.frombuffer(raw, np.uint8).astype(np.float64) - 128) / 128
    elif tag == 1 and bits == 16:
        x = np.frombuffer(raw, '<i2').astype(np.float64) / 32768
    elif tag == 1 and bits == 24:
        b = np.frombuffer(raw, np.uint8).reshape(-1, 3).astype(np.int64)
        v = b[:, 0] | (b[:, 1] << 8) | (b[:, 2] << 16)
        x = np.where(v >= 1 << 23, v - (1 << 24), v).astype(np.float64) / 8388608
    elif tag == 1 and bits == 32:
        x = np.frombuffer(raw, '<i4').astype(np.float64) / 2147483648
    else:
        raise ValueError(f'unsupported WAV format (tag {tag}, {bits} bit)')
    x = x.reshape(n, ch).T.copy()
    loop = unity = None
    frac = 0.0
    if smpl is not None and len(smpl) >= 36:
        unity = struct.unpack_from('<I', smpl, 12)[0]
        frac = struct.unpack_from('<I', smpl, 16)[0] / 2 ** 32
        if struct.unpack_from('<I', smpl, 28)[0] >= 1 and len(smpl) >= 60:
            a, b = struct.unpack_from('<II', smpl, 44)
            if 0 <= a < b < n:
                loop = (a, b)
        if unity > 127:
            unity = None
    return dict(rate=rate, channels=ch, x=x, loop=loop, unity=unity, fraction=frac)


def import_audio(doc, rec, wav, level='peak', gain_db=0.0, use_loop=True, transpose=0.0):
    """Replace rec's audio with a parsed WAV.  level: 'peak' = same peak as the sample it
    replaces, 'wav' = WAV full scale -> PEAK.  transpose: semitones to raise the recorded
    pitch (e.g. zone root - WAV root note).  Returns info dict."""
    from resample import resample_looped
    ch = doc.channels
    x = wav['x']
    if x.shape[0] == 1 and ch == 2:
        x = np.vstack([x[0], x[0]])
    elif x.shape[0] >= 2 and ch == 1:
        x = ((x[0] + x[1]) / 2)[None, :]
    else:
        x = x[:ch]
    loop = wav['loop'] if use_loop else None
    sr_in = wav['rate'] * 2 ** (transpose / 12)
    if loop:
        a, b = loop
        ll = b - a + 1
        ext = np.arange(64) % ll + a
        x = np.concatenate([x[:, :b + 1], x[:, ext]], axis=1)
        y, k0, nl, cents = resample_looped(x, sr_in, SAMPLE_RATE, a, ll)
        y = y[:, :k0 + nl]
        if k0 < WARMUP:                                  # the stream starts after 4 warm-up frames
            m = -(-(WARMUP - k0) // nl)
            y = np.concatenate([y] + [y[:, k0:k0 + nl]] * m, axis=1)
            k0 += m * nl
    else:
        y, k0, nl, cents = resample_looped(x, sr_in, SAMPLE_RATE)
    if level == 'peak':
        old = np.abs(doc.decode(rec)).max()
        target = float(old) if old else float(PEAK)
    else:
        target = float(PEAK)
    pk = np.abs(y).max()
    scale = (target / pk if level == 'peak' and pk > 0 else PEAK) * 10 ** (gain_db / 20)
    v = np.rint(y * scale)
    clipped = int((np.abs(v) > 32767).sum())
    pcm = np.clip(v, -32767, 32767).astype(np.int64)
    if loop:
        length = doc.set_audio(rec, pcm, (k0 - WARMUP, nl))
    else:
        length = doc.set_audio(rec, pcm, None)
    return dict(length=length, cents=cents, clipped=clipped, peak=int(np.abs(pcm).max()),
                loop_repeats=rec.loop_length / nl if loop else 0)
