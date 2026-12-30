"""Writer for Yamaha MONTAGE library files (YSFC 4.0.5: .X7L / .X7U).

MONTAGE M loads these into its Library area (and the ESP editor converts them to
.Y2L on save).  The container layout, keybank record and performance template
structure follow ConvertWithMoss by Juergen Mossgraber
(https://github.com/git-moss/ConvertWithMoss), licensed LGPL-3.0; this module is a
Python port of those structures and is distributed under the same licence.
The performance templates in templates/ are taken from that project.

Layout summary (all offsets in bytes):
  header   'YAMAHA-YSFC'(16) version(16) u32BE catalog size, 12x FF,
           u32BE library size (81), 8x FF, u32BE next free entry id
  catalog  per chunk: ID(4) + u32BE absolute offset
  library  80x FF + 00
  chunks   ID(4) u32BE length u32BE item count, items 'Entr'/'Data' + u32BE len + payload
  order    EPFM EWFM EWIM DPFM DWFM DWIM + empty EARP DARP ESOM ESPG DSOM DSPG ECRV DCRV ELST DLST
"""
import os
import shutil
import struct

VERSION_STR = '4.0.5'
LIBRARY_SIZE = 81
FIRST_ENTRY_ID = 10001
TEMPLATE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'templates')

# element byte offsets inside the 149-byte AWM2 element block
EL_SWITCH, EL_BANK, EL_GROUP, EL_RX_NOTE_OFF = 0, 1, 2, 3
EL_XA_MODE, EL_NOTE_LO, EL_NOTE_HI, EL_VEL_LO, EL_VEL_HI, EL_VEL_XFADE = 10, 11, 12, 13, 14, 15
EL_LEVEL, EL_LEVEL_VEL_SENS = 40, 41
EL_AEG_ATTACK, EL_AEG_DECAY1, EL_AEG_DECAY2, EL_AEG_HOLD_TIME, EL_AEG_RELEASE = 44, 45, 46, 47, 48
EL_AEG_INIT_LVL, EL_AEG_ATTACK_LVL, EL_AEG_DECAY1_LVL, EL_AEG_DECAY2_LVL = 49, 50, 51, 52
EL_COARSE, EL_FINE = 67, 68
EL_PITCH_KEY_FOLLOW = 71                 # 96 = +100 % (template value, kept)
EL_FILTER_TYPE, EL_CUTOFF, EL_FEG_DEPTH = 91, 92, 109
FILTER_THRU = 17                         # 0 LPF24D ... 16 LPF12+HPF6, 17 Thru
EL_WAVE_NUMBER = 147                     # u16 little-endian
XA_NORMAL, XA_KEY_OFF = 0, 2

# part byte offsets inside the 762-byte part block (MONTAGE 4.0.5)
PT_TYPE, PT_MAIN_CAT, PT_SUB_CAT, PT_SWITCH, PT_KBD_CTRL = 21, 22, 23, 24, 25
PT_NOTE_LO, PT_NOTE_HI = 28, 29
PT_SCENES, PT_SCENE_SIZE, PT_SCENE_KBD = 306, 22, 21   # 8 scenes x 22 bytes, kbd ctrl at +21


def _ascii(s, n):
    b = s.encode('ascii', 'replace')[:n]
    return b + b'\0' * (n - len(b))


def clean_name(s, n):
    s = ''.join(ch if 32 <= ord(ch) < 127 else ' ' for ch in s)
    s = ' '.join(s.split())
    return s[:n]


class Keybank:
    """64-byte keybank record (one per channel)."""

    def __init__(self, key_lo, key_hi, vel_lo, vel_hi, root, channels, sample_number,
                 sample_length, sample_rate=44100, level=255, pan=64, coarse=0,
                 fine_cents=0.0, loop_start=None, loop_end=None, play_start=0):
        self.__dict__.update(locals())
        del self.__dict__['self']

    def to_bytes(self):
        fine = max(0, min(127, int(round(self.fine_cents / 1.5625 + 64))))
        if self.loop_start is not None:
            mode, ls, le = 0, self.loop_start, self.loop_end
        else:
            mode, ls, le = 1, 0, self.sample_length - 1
        b = bytes([self.key_lo, self.key_hi, self.vel_lo, self.vel_hi,
                   max(0, min(255, int(self.level))), max(1, min(127, self.pan)), 0x00, 0xFF,
                   self.root, self.coarse + 64, fine, self.channels,
                   0x00,          # loop tune
                   0x02,          # play form
                   0x05,          # 16-bit linear
                   mode,          # 0 forward loop, 1 no loop
                   0x00, 0x00,    # no encryption, pitch-up limit
                   ls % 16, 0x01]) + bytes(12) + b'\x00\x00\x00\xff'
        b += struct.pack('<IIIIIII', self.sample_rate, self.play_start, ls // 16, le, 0,
                         self.sample_number, self.sample_length)
        assert len(b) == 64
        return b


def _entry(data_size, data_offset, content_number, flags, entry_id, name, title='', extra=b''):
    c = struct.pack('>III', data_size, data_offset, content_number) + bytes(flags)
    c += struct.pack('>I', entry_id) + name.encode('ascii', 'replace') + b'\0'
    c += title.encode('ascii', 'replace') + b'\0' + extra
    return b'Entr' + struct.pack('>I', len(c)) + c


# ---------------------------------------------------------------- performance
def _blk(d, o):
    n = struct.unpack_from('>I', d, o)[0]
    return bytearray(d[o + 4:o + 4 + n]), o + 4 + n


def _wblk(b):
    return struct.pack('>I', len(b)) + bytes(b)


class Performance:
    """A MONTAGE performance built from an init template (1 or 8 AWM2 parts)."""

    def __init__(self, nparts):
        tpl = 'InitPerf405.bin' if nparts == 1 else 'InitPerf405-8.bin'
        d = open(os.path.join(TEMPLATE_DIR, tpl), 'rb').read()
        o = 0
        self.common, o = _blk(d, o)
        self.effects = []
        for _ in range(4):
            b, o = _blk(d, o)
            self.effects.append(b)
        n = struct.unpack_from('>I', d, o)[0]
        o += 4
        self.parts = []
        for _ in range(n):
            b, o = _blk(d, o)
            self.parts.append(b)
        self.ad, o = _blk(d, o)
        self.digital, o = _blk(d, o)
        self.elements = []
        self.part_types = []
        for _ in range(n):
            t, ne = struct.unpack_from('>II', d, o)
            o += 8
            els = []
            for _ in range(ne):
                b, o = _blk(d, o)
                els.append(b)
            self.part_types.append(t)
            self.elements.append(els)
        self.play_settings = d[o:]
        for p in range(n):
            for e in self.elements[p]:
                e[EL_SWITCH] = 0

    def set_name(self, name):
        self.common[0:21] = _ascii(clean_name(name, 20), 21)

    def setup_part(self, p, name, category_id, on=True, note_lo=None, note_hi=None):
        part = self.parts[p]
        part[0:21] = _ascii(clean_name(name, 20).ljust(20), 21)
        part[PT_MAIN_CAT] = category_id // 16
        part[PT_SUB_CAT] = category_id % 16
        part[PT_SWITCH] = 1 if on else 0
        part[PT_KBD_CTRL] = 1
        if note_lo is not None:
            part[PT_NOTE_LO], part[PT_NOTE_HI] = note_lo, note_hi
        for s in range(8):                       # keyboard control on in every scene
            part[PT_SCENES + PT_SCENE_SIZE * s + PT_SCENE_KBD] = 1

    def set_element(self, p, e, wave_number, note_lo, note_hi, vel_lo=1, vel_hi=127,
                    xa_mode=XA_NORMAL, level=127, vel_sens=0, aeg=None, group=None):
        el = self.elements[p][e]
        el[EL_SWITCH] = 1
        el[EL_BANK] = 1                       # waveform bank inside this library
        el[EL_XA_MODE] = xa_mode
        el[EL_NOTE_LO], el[EL_NOTE_HI] = note_lo, note_hi
        el[EL_VEL_LO], el[EL_VEL_HI] = vel_lo, vel_hi
        el[EL_LEVEL] = level
        el[EL_LEVEL_VEL_SENS] = max(0, min(127, 64 + vel_sens))
        el[EL_COARSE], el[EL_FINE] = 64, 64
        # the init template is a synth patch (LPF12+HPF12 @160 with filter EG):
        # make the element a neutral sample player
        el[EL_FILTER_TYPE], el[EL_CUTOFF], el[EL_FEG_DEPTH] = FILTER_THRU, 255, 64
        if group is not None:
            el[EL_GROUP] = group
        for k, v in (aeg or {}).items():
            el[k] = v
        struct.pack_into('<H', el, EL_WAVE_NUMBER, wave_number)

    def to_bytes(self):
        out = bytearray(_wblk(self.common))
        for b in self.effects:
            out += _wblk(b)
        out += struct.pack('>I', len(self.parts))
        for b in self.parts:
            out += _wblk(b)
        out += _wblk(self.ad) + _wblk(self.digital)
        for t, els in zip(self.part_types, self.elements):
            out += struct.pack('>II', t, 8)
            for e in els[:8]:
                out += _wblk(e)
        out += self.play_settings
        return bytes(out)


# ---------------------------------------------------------------- the file
class X7LBuilder:
    """Collects waveforms (keybanks + PCM channel files) and performances."""

    def __init__(self):
        self.waveforms = []      # dicts: name, keybanks, channel_files [(path, nbytes)]
        self.performances = []   # dicts: name, category, data(bytes), wave_refs, nparts
        self.sample_counter = 1

    def next_sample_number(self):
        n = self.sample_counter
        self.sample_counter += 1
        return n

    def add_waveform(self, name, category_id, keybanks, channel_files):
        if len(keybanks) != len(channel_files):
            raise ValueError('one PCM channel file per keybank record is required')
        self.waveforms.append(dict(name=f'{category_id}:{clean_name(name, 20)}',
                                   keybanks=keybanks, channel_files=channel_files))
        return len(self.waveforms)              # 1-based waveform number

    def add_performance(self, perf, name, category_id, wave_numbers, nparts):
        self.performances.append(dict(name=clean_name(name, 20), category=category_id,
                                      data=perf.to_bytes(), wave_refs=list(wave_numbers),
                                      nparts=nparts))

    # sizes ------------------------------------------------------------------
    def _dwfm_items(self):
        items = []
        for w in self.waveforms:
            body = struct.pack('<H', len(w['keybanks'])) + b'\0\0'
            body += b''.join(k.to_bytes() for k in w['keybanks'])
            items.append(body)
        return items

    def _dwim_sizes(self):
        return [4 + sum(4 + nb for _, nb in w['channel_files']) for w in self.waveforms]

    def write(self, path, progress=None):
        dpfm_items = [p['data'] for p in self.performances]
        dwfm_items = self._dwfm_items()
        dwim_sizes = self._dwim_sizes()

        def offsets(sizes):
            res, off = [], 12
            for s in sizes:
                res.append(off)
                off += 8 + s
            return res

        o_pf, o_wf, o_wi = (offsets([len(x) for x in dpfm_items]),
                            offsets([len(x) for x in dwfm_items]), offsets(dwim_sizes))
        eid = FIRST_ENTRY_ID
        epfm = []
        for i, p in enumerate(self.performances):
            main = p['category'] // 16
            catbit = 0 if p['category'] == 256 else (1 << main)
            flags = bytes([0, 0, 0, 2 if p['nparts'] == 1 else 0]) + struct.pack('>H', catbit)
            extra = b''.join(struct.pack('>I', (1 << 16) + w) for w in p['wave_refs'])
            epfm.append(_entry(len(p['data']), o_pf[i], 0x3F2000 + i, flags, eid,
                               f"{p['category']}:{p['name']}", p['name'], extra))
            eid += 1
        ewfm, ewim = [], []
        for i, w in enumerate(self.waveforms):
            ewfm.append(_entry(len(dwfm_items[i]), o_wf[i], 0x10000 + i + 1, bytes(6), eid, w['name']))
            eid += 1
            ewim.append(_entry(dwim_sizes[i], o_wi[i], 0x10000 + i + 1, bytes(6), eid, w['name']))
            eid += 1

        def chunk_len(items_sizes):
            return 4 + sum(8 + s if isinstance(s, int) else len(s) for s in items_sizes)

        chunks = [('EPFM', 4 + sum(len(e) for e in epfm)),
                  ('EWFM', 4 + sum(len(e) for e in ewfm)),
                  ('EWIM', 4 + sum(len(e) for e in ewim)),
                  ('DPFM', 4 + sum(8 + len(x) for x in dpfm_items)),
                  ('DWFM', 4 + sum(8 + len(x) for x in dwfm_items)),
                  ('DWIM', 4 + sum(8 + s for s in dwim_sizes))]
        chunks += [(c, 4) for c in ('EARP', 'DARP', 'ESOM', 'ESPG', 'DSOM', 'DSPG',
                                    'ECRV', 'DCRV', 'ELST', 'DLST')]
        catalog_size = 8 * len(chunks)
        start = 64 + catalog_size + LIBRARY_SIZE
        total = start + sum(8 + ln for _, ln in chunks)
        if total >= 2 ** 32:
            raise ValueError('library larger than 4 GB - convert a smaller size variant')

        with open(path, 'wb') as out:
            out.write(_ascii('YAMAHA-YSFC', 16) + _ascii(VERSION_STR, 16))
            out.write(struct.pack('>I', catalog_size) + b'\xff' * 12)
            out.write(struct.pack('>I', LIBRARY_SIZE) + b'\xff' * 8 + struct.pack('>I', eid))
            off = start
            for cid, ln in chunks:
                out.write(cid.encode() + struct.pack('>I', off))
                off += 8 + ln
            out.write(b'\xff' * (LIBRARY_SIZE - 1) + b'\x00')

            def head(cid, ln, n):
                out.write(cid.encode() + struct.pack('>II', ln, n))

            head('EPFM', chunks[0][1], len(epfm)); out.write(b''.join(epfm))
            head('EWFM', chunks[1][1], len(ewfm)); out.write(b''.join(ewfm))
            head('EWIM', chunks[2][1], len(ewim)); out.write(b''.join(ewim))
            head('DPFM', chunks[3][1], len(dpfm_items))
            for x in dpfm_items:
                out.write(b'Data' + struct.pack('>I', len(x)) + x)
            head('DWFM', chunks[4][1], len(dwfm_items))
            for x in dwfm_items:
                out.write(b'Data' + struct.pack('>I', len(x)) + x)
            head('DWIM', chunks[5][1], len(self.waveforms))
            for i, w in enumerate(self.waveforms):
                out.write(b'Data' + struct.pack('>II', dwim_sizes[i], len(w['channel_files'])))
                for fpath, nb in w['channel_files']:
                    out.write(struct.pack('>I', nb))
                    with open(fpath, 'rb') as src:
                        shutil.copyfileobj(src, out, 1 << 20)
                if progress:
                    progress(i + 1, len(self.waveforms))
            for cid, ln in chunks[6:]:
                head(cid, 4, 0)
        if os.path.getsize(path) != total:
            raise RuntimeError(f'size mismatch: wrote {os.path.getsize(path)}, expected {total}')
        return total
