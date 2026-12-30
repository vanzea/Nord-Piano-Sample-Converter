"""npnolib - reader and decoder for Nord Piano Library (.npno) files.

Reverse-engineered from the files themselves (see FORMAT.md for the evidence and
confidence of every field).  Pure Python 3 + numpy.

Quick use:
    from npnolib import NpnoFile
    f = NpnoFile('White Grand Sml 6.3.npno')
    inst = f.instrument()                 # zones / layers / loops / tuning / gains
    pcm  = f.decode(0)                    # int64 array, shape (channels, frames)
"""
import os
import struct

import numpy as np

SAMPLE_RATE = 35000          # storage rate of all npno audio (measured; per the firmware 44,100 x 2^(-4/12) = 35,002)
ENV_RATE = 22050             # the engine's envelope updates per second (firmware reading, see FORMAT.md)
REC_SIZE = 118
OVERLAP = 64                 # frames repeated at the start of every following block
WARMUP = 4                   # warm-up frames per channel stored in each sample record

TYPE_NOTE = 0                # note-on sample, sustain pedal up
TYPE_NOTE_PEDAL = 1          # note-on sample, sustain pedal down (Med/Lrg/XL pianos)
TYPE_RELEASE = 2             # key-release sample
TYPE_NAMES = {0: 'note', 1: 'pedal', 2: 'release'}

CATEGORIES = {1: 'Electric Grand', 2: 'Electric Piano', 3: 'Wurlitzer', 4: 'Clavinet',
              5: 'Grand', 6: 'Upright', 7: 'Harpsichord', 14: 'Digital / FM',
              15: 'Misc EP', 16: 'Mallets'}


def _be16(b, o): return struct.unpack_from('>H', b, o)[0]
def _bes16(b, o): return struct.unpack_from('>h', b, o)[0]
def _be32(b, o): return struct.unpack_from('>I', b, o)[0]


class NpnoFile:
    """One .npno file.  All body fields are big-endian, relative to the 'CNSP' tag."""

    def __init__(self, path):
        self.path = path
        self.fsize = os.path.getsize(path)
        with open(path, 'rb') as fh:
            head = fh.read(0x800)
            if head[:4] != b'CBIN' or head[8:12] != b'npno':
                raise ValueError(f'{path}: not a CBIN/npno file')
            self.R = R = head.find(b'CNSP')
            if R < 0:
                raise ValueError(f'{path}: no CNSP chunk')
            nrec = _be16(head, R + 0x620)
            fh.seek(0)
            self.hdr = fh.read(R + 0x732 + nrec * REC_SIZE)
        h = self.hdr
        self.cbin_format = struct.unpack_from('<I', h, 4)[0]      # 1 = with CRC block
        self.version = struct.unpack_from('<I', h, 0x14)[0]        # e.g. 610 = v6.1
        self.channels = _be16(h, R + 0x61e)
        self.nrec = nrec
        self.block_size = 1022 if self.channels == 1 else 2044
        self.display_name = h[R + 0x1c:R + 0x3c].split(b'\0')[0].decode('latin1').strip()
        self.category = h[R + 0x18]
        self.model_index = h[R + 0x19]
        self.keymap = list(h[R + 0x8c:R + 0x10c])                  # key -> zone root (255 = none)
        self.tune_table = np.frombuffer(h[R + 0x18c:R + 0x20c], np.int8).astype(int)
        self.first_undamped_key = h[R + 0x40d]
        self.damper_table = list(h[R + 0x30c:R + 0x38c])            # per-key damper time, log2 scale (0 = no damper)
        self.damper_index = list(h[R + 0x20c:R + 0x28c])            # per-key damper index (key-up T60 = 1.5 ms x 10^(i/20))
        self.damper_index_per_key = h[R + 0x410] == 0               # 0: the engine takes R+0x20C instead of record +114
        self.top_key = h[R + 0x40f]
        self.layers = [_be16(h, R + 0x622 + 2 * k) for k in range(128)]
        self.records = []
        base = R + 0x732
        for i in range(nrec):
            raw = h[base + i * REC_SIZE: base + (i + 1) * REC_SIZE]
            t = _be16(raw, 4)
            self.records.append({
                'index': i,
                'raw': raw,
                'offset': _be32(raw, 0) + R,
                'type': t >> 8,
                'att': t & 0xFF,                    # 0 = loudest layer, larger = softer
                'length': _be32(raw, 6),           # frames, excluding the warm-up frames
                'nblocks': _be16(raw, 10),
                'warmup': struct.unpack_from('>8h', raw, 12),
                'loop_start': _be32(raw, 28),      # frames (stream timeline)
                'loop_length': _be32(raw, 32),     # 0 = one-shot
                'loop_block_start': _be32(raw, 36),
                'loop_block_next': _be32(raw, 40),
                'loop_block': _be16(raw, 44),
                'decay_q23': _be32(raw, 46),       # notes: per-sample decay multiplier, Q23 (0x800000 = 1.0); 0 on releases
                'partner_att': _be16(raw, 50),
                'level_raw': _bes16(raw, 52),
                'take_id': _be32(raw, 110),        # recording/take number, shared by the size variants of a piano
                'vel_floor': raw[116],             # v6 only: lower bound on the att scale
            })
        # zone root for each record (records are stored zone by zone, ascending root)
        zi = []
        for k, n in enumerate(self.layers):
            zi += [k] * n
        if len(zi) != nrec:
            raise ValueError(f'{path}: layer table does not match record count')
        for r, z in zip(self.records, zi):
            r['zone'] = z

    @property
    def is_v6(self):
        return self.version >= 600

    # ------------------------------------------------------------- semantics
    def record_gain_db(self, r):
        """Per-sample playback gain in dB from the level field (record +52), an attenuation:
        v6: -value/10 (0.1 dB; it cancels the steps the samples are stored at, so the layers of a
        key come out equal and the engine adds 0.2 dB per att unit of touch, see FORMAT.md);
        v5: -value in whole dB, with which every v5 layer plays exactly `att` dB below the
        loudest layer of its zone."""
        v = r['level_raw']
        return -v / 10.0 if self.is_v6 else -float(v)

    def pre_loop_decay(self, r):
        """Q23 multiplier per envelope update that the engine applies before the loop (record +54,
        entry 1 = the untransposed root key); 0x800000 = no decay."""
        return struct.unpack_from('>I', r['raw'], 58)[0]

    def release_index(self, r):
        """Damper index of a note on key-up (+114, or R+0x20C when R+0x410 is 0)."""
        return self.damper_index[r['zone']] if self.damper_index_per_key else r['raw'][114]

    def key_tune_cents(self, key):
        """Per-key pitch correction in cents (v6: +value, v5: -value)."""
        t = int(self.tune_table[key])
        return t if self.is_v6 else -t

    def zone_ranges(self):
        """dict root -> (key_lo, key_hi) from the key map."""
        rng = {}
        for k, z in enumerate(self.keymap):
            if z == 255:
                continue
            lo, hi = rng.get(z, (k, k))
            rng[z] = (min(lo, k), max(hi, k))
        return rng

    def instrument(self, types=(TYPE_NOTE, TYPE_RELEASE)):
        """High-level model: zones with velocity-layered samples."""
        ranges = self.zone_ranges()
        att_max = {}
        for t in (TYPE_NOTE, TYPE_NOTE_PEDAL, TYPE_RELEASE):
            a = [r['att'] for r in self.records if r['type'] == t]
            att_max[t] = max(max(a) if a else 1, 1)
        att_max[TYPE_NOTE] = att_max[TYPE_NOTE_PEDAL] = max(att_max[TYPE_NOTE], att_max[TYPE_NOTE_PEDAL])
        zones = []
        for root in sorted(ranges):
            lo, hi = ranges[root]
            zrecs = [r for r in self.records if r['zone'] == root]
            zone = {'root': root, 'key_lo': lo, 'key_hi': hi,
                    'tune_cents': self.key_tune_cents(root), 'layers': {}}
            for t in types:
                lay = sorted([r for r in zrecs if r['type'] == t], key=lambda r: r['att'])
                if not lay:
                    continue
                # nominal MIDI velocity: loudest layer -> 127, softest layer -> ~7
                nom = [max(1, min(127, round(127 - r['att'] * 120.0 / att_max[t]))) for r in lay]
                # keep nominal velocities strictly decreasing so every layer gets a range
                for j in range(1, len(nom)):
                    nom[j] = min(nom[j], nom[j - 1] - 1)
                nom = [max(1, v) for v in nom]
                spans = []
                for j, r in enumerate(lay):
                    top = 127 if j == 0 else max(1, (nom[j] + nom[j - 1] + 1) // 2 - 1)
                    bot = 1 if j == len(lay) - 1 else (nom[j] + nom[j + 1] + 1) // 2
                    spans.append((min(bot, top), top))
                zone['layers'][t] = [dict(record=r['index'], att=r['att'], vel_lo=b, vel_hi=tp,
                                          gain_db=self.record_gain_db(r),
                                          loop_start=r['loop_start'] + WARMUP if r['loop_length'] else None,
                                          loop_length=r['loop_length'] or None,
                                          frames=r['length'] + WARMUP)
                                     for r, (b, tp) in zip(lay, spans)]
            zones.append(zone)
        return {'name': self.display_name, 'version': self.version, 'channels': self.channels,
                'category': CATEGORIES.get(self.category, 'Unknown'), 'category_id': self.category,
                'sample_rate': SAMPLE_RATE, 'first_undamped_key': self.first_undamped_key,
                'zones': zones}

    # ------------------------------------------------------------------ audio
    def read_stroke_bytes(self, i):
        r = self.records[i]
        with open(self.path, 'rb') as fh:
            fh.seek(r['offset'])
            return fh.read(r['nblocks'] * self.block_size)

    def decode(self, i, verify=False, info=False):
        """Decode record i -> int64 array (channels, length + 4).

        Block = [A:u8 level tag][order:3|width:5] + 16-bit BE words holding
        width-bit two's-complement residuals packed LSB-first, channel-interleaved.
        Order-N binomial predictor; the last 64 frames of each block are repeated
        at the start of the next one.  verify=True checks those repeats bit-exactly."""
        r = self.records[i]
        ch = self.channels
        B = self.block_size
        data = self.read_stroke_bytes(i)
        warm = np.array(r['warmup'], dtype=np.int64).reshape(2, 4)[:ch]
        pieces = [warm]
        hist = warm.copy()
        blocks = []
        pending = None
        for k in range(len(data) // B):
            blk = data[k * B:(k + 1) * B]
            order = blk[1] >> 5
            width = blk[1] & 31
            if width == 0:
                raise ValueError(f'record {i} block {k}: width 0')
            F = ((B - 2) * 8 // ch) // width
            res = _unpack(blk[2:], width, F * ch).reshape(F, ch).T
            x = _integrate(res, order, hist)
            if pending is not None and not np.array_equal(pending, x[:, :OVERLAP]):
                raise ValueError(f'record {i} block {k}: overlap mismatch')
            keep = x[:, :F - OVERLAP]
            pieces.append(keep)
            if verify:
                pending = x[:, F - OVERLAP:]
            hist = np.concatenate([hist, keep], axis=1)[:, -8:]
            if info:
                blocks.append({'A': blk[0], 'order': order, 'width': width, 'frames': F})
        out = np.concatenate(pieces, axis=1)
        if verify and out.shape[1] != r['length'] + WARMUP:
            raise ValueError(f'record {i}: decoded {out.shape[1]} frames, expected {r["length"] + WARMUP}')
        return (out, blocks) if info else out


def _unpack(payload, w, n):
    words = np.frombuffer(payload, dtype='>u2', count=len(payload) // 2).astype(np.uint32)
    bits = ((words[:, None] >> np.arange(16, dtype=np.uint32)) & 1).astype(np.uint8).reshape(-1)
    f = bits[:n * w].reshape(n, w).astype(np.int64) @ (np.int64(1) << np.arange(w, dtype=np.int64))
    return np.where(f >= (1 << (w - 1)), f - (1 << w), f)


def _integrate(res, order, hist):
    """Order-N binomial predictor == N-fold cumulative sum seeded from the history."""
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
