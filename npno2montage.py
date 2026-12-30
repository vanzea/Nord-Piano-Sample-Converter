#!/usr/bin/env python3
"""npno2montage - convert Nord Piano Library (.npno) files to Yamaha MONTAGE / MONTAGE M
libraries (.X7L) or SoundFont 2 files (.sf2, laid out for the Korg Kronos), and optionally to
WAV + SFZ.

    python3 npno2montage.py "White Grand Sml 6.3.npno"              -> White Grand Sml.X7L
    python3 npno2montage.py --sf2 "White Grand Sml 6.3.npno"        -> White Grand Sml.sf2
    python3 npno2montage.py --wav --sfz *.npno -o out/              -> also WAVs + .sfz
    python3 npno2montage.py --info "White Grand Sml 6.3.npno"       -> just describe the file

Each .npno becomes one library containing one performance.  Samples are decoded
bit-exactly, given the decay the Nord applies before the loop (record +54), resampled
from 35 kHz to 44.1 kHz (loops kept seamless) and mapped to keybanks; release samples are
played by XA "Key Off" elements.  Layer levels follow the Nord's level sum as read from its
firmware: the level field is an attenuation, and the touch adds 0.2 dB per att unit (see
FORMAT.md).

Requirements: Python 3.8+ and numpy.
"""
import argparse
import json
import os
import struct
import sys
import tempfile
import time

import numpy as np

from npnolib import (NpnoFile, SAMPLE_RATE, ENV_RATE, TYPE_NOTE, TYPE_NOTE_PEDAL, TYPE_RELEASE, TYPE_NAMES)
from resample import resample_looped
import ysfc_writer as yw
import sf2_writer

OUT_RATE = 44100
Q23 = 1 << 23              # the engine's multipliers: 0x800000 = 1.0
PCM_SCALE = 3.8            # npno integers peak just below 2^13 -> 16-bit with ~10 % headroom
                           # for band-limited resampling overshoot
MAX_RECORDS_PER_WAVE = 256  # keybank records (channels) per waveform (= 128 stereo samples)
MAX_ELEMENTS = 8
LOOP_PAD = 1024            # frames after the loop end that repeat the loop start: the tone
                           # generator interpolates ahead of the playback position, like the
                           # Nord, which stores >= 96 such frames after every loop
LOOP_BLOCK = 16            # the MONTAGE plays a loop from its exact start to the end of the 16-frame
                           # block holding the loop end (Loop Test 2 on a MONTAGE M, 2026-10-05), so
                           # every loop end is placed on the last frame of a block
LOOP_EXT = 64              # input frames of loop continuation fed to the resampler

CATEGORY_MAP = {1: 16, 2: 16, 3: 16, 4: 18, 5: 0, 6: 0, 7: 16, 14: 17, 15: 16, 16: 176}
NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']


def note_name(k):
    return f'{NOTE_NAMES[k % 12]}{k // 12 - 1}'


def nice_name(f, path):
    """'White Grand#Stw B     Sml' -> 'White Grand Sml'."""
    dn = f.display_name
    if '#' in dn:
        base, rest = dn.split('#', 1)
        size = rest.split()[-1] if rest.split() and rest.split()[-1] in ('Sml', 'Med', 'Lrg', 'XL') else ''
        name = (base.strip() + ' ' + size).strip()
    else:
        name = dn.strip()
    return ' '.join(name.split()) or os.path.splitext(os.path.basename(path))[0]


# ----------------------------------------------------------------- planning
V6_DB_PER_ATT = 0.2        # v6: the touch attenuation in the engine's level sum is 2 x att in 0.1 dB
V6_RELEASE_DB = 11.2       # v6 release samples: below what level field + att give, so that they sit
                           # as far below the zone's loudest note as before (median 9.9 dB over 200
                           # zones); the engine's own release attenuation is not known


def v6_levels(f, inst, model='att'):
    """Layer gains of a v6 file.  'att' (default): the level field as an attenuation (it cancels the
    steps the samples are stored at, so the layers of a key come out equal) minus 0.2 dB per att
    unit, the touch attenuation of the layer's own position - the engine's level sum as read from
    the firmware, and the reading that brings the layers of a key and neighbouring
    keys closest together (FORMAT.md).  Release samples get V6_RELEASE_DB less.  'field': the
    converter's earlier reading of the field as a gain (+value/10), for comparison.  v5 files
    keep their verified levels (a layer plays att dB below the loudest)."""
    if not f.is_v6:
        return
    for z in inst['zones']:
        for t, lays in z['layers'].items():
            for L in lays:
                v = f.records[L['record']]['level_raw']
                if model == 'field':
                    L['gain_db'] = v / 10.0
                else:
                    L['gain_db'] = -v / 10.0 - V6_DB_PER_ATT * L['att'] - (V6_RELEASE_DB if t == TYPE_RELEASE else 0.0)


def plan_samples(f, inst, use_pedal, with_release):
    """List of sample dicts in keyboard order: zone, layer, type."""
    note_type = TYPE_NOTE_PEDAL if use_pedal else TYPE_NOTE
    out = []
    for z in inst['zones']:
        lays = z['layers']
        nt = note_type if note_type in lays else TYPE_NOTE
        for L in lays.get(nt, []):
            out.append(dict(zone=z, layer=L, kind='note'))
        if with_release:
            for L in lays.get(TYPE_RELEASE, []):
                out.append(dict(zone=z, layer=L, kind='release'))
    return out


def pack_waveforms(samples, channels, split_key):
    """Group samples into waveforms of <= MAX_RECORDS_PER_WAVE channel records,
    never splitting a zone, keeping notes/releases apart and starting a new
    waveform at the first undamped key."""
    groups = []
    for kind in ('note', 'release'):
        cur, cur_n, cur_damped = [], 0, None
        zones = []
        for s in samples:
            if s['kind'] == kind:
                if not zones or zones[-1][0] is not s['zone']:
                    zones.append((s['zone'], []))
                zones[-1][1].append(s)
        for z, ss in zones:
            n = len(ss) * channels
            damped = z['root'] < split_key
            if cur and (cur_n + n > MAX_RECORDS_PER_WAVE or damped != cur_damped):
                groups.append(dict(kind=kind, samples=cur, damped=cur_damped))
                cur, cur_n = [], 0
            if n > MAX_RECORDS_PER_WAVE:                     # very dense zone: split layers
                for i in range(0, len(ss), MAX_RECORDS_PER_WAVE // channels):
                    groups.append(dict(kind=kind, samples=ss[i:i + MAX_RECORDS_PER_WAVE // channels],
                                       damped=damped))
                continue
            cur.extend(ss)
            cur_n += n
            cur_damped = damped
        if cur:
            groups.append(dict(kind=kind, samples=cur, damped=cur_damped))
    return groups


def layout_parts(samples, channels, split_key):
    """Distribute the waveforms over parts of <= MAX_ELEMENTS elements.

    If one part is not enough, the keyboard is cut into contiguous key ranges
    (one part each).  That keeps every Key Off (release) element in the same part
    and element group as the note elements covering its keys: on the MONTAGE a
    Key Off element starts at the level the group's note elements have reached."""
    groups = pack_waveforms(samples, channels, split_key)
    if len(groups) <= MAX_ELEMENTS:
        return [groups]
    zones = []
    for s in samples:
        if not zones or zones[-1] is not s['zone']:
            if not any(z is s['zone'] for z in zones):
                zones.append(s['zone'])
    zones.sort(key=lambda z: z['key_lo'])
    weight = [sum(1 for s in samples if s['zone'] is z) for z in zones]
    total = sum(weight)
    for nparts in range(2, 9):
        cuts, acc, k = [], 0, 1
        for i, w in enumerate(weight[:-1]):
            acc += w
            if acc >= k * total / nparts:
                cuts.append(i + 1)
                k += 1
        parts = []
        for a, b in zip([0] + cuts, cuts + [len(zones)]):
            ids = {id(z) for z in zones[a:b]}
            parts.append(pack_waveforms([s for s in samples if id(s['zone']) in ids], channels, split_key))
        if all(len(p) <= MAX_ELEMENTS for p in parts):
            return parts
    raise ValueError('too many waveforms for one performance - use a smaller size variant')


# ----------------------------------------------------------------- audio
def shape_loop(y, ls, ll, pad=LOOP_PAD, block=LOOP_BLOCK):
    """Rebuild the looped part of y (ch, n) as exact repetitions of the loop.

    The loop start moves forward by 0..block-1 frames so that the loop end is the
    last frame of a `block`-frame block (the loop is periodic, so any window of ll
    frames inside the repetition is the same seamless loop), and `pad` frames that
    continue the loop follow the loop end.  Returns (y2, ls2):
    (ls2 + ll) % block == 0 and y2[ls2 + ll + j] == y2[ls2 + j] for 0 <= j < pad."""
    loop = y[:, ls:ls + ll]
    ls2 = ls + (-(ls + ll)) % block
    need = (ls2 - ls) + ll + pad
    body = np.tile(loop, (1, -(-need // ll)))[:, :need]
    return np.concatenate([y[:, :ls], body], axis=1), ls2


def pre_loop_gain(q, n, loop_start=None):
    """Gain of the decay the engine applies before the loop (record +54, entry 1 = the root key):
    the Q23 multiplier q once per envelope update (ENV_RATE per second) while the sample plays at
    its own rate, so frame k has had k * ENV_RATE // SAMPLE_RATE updates; from the loop start on
    the gain stays at the value reached there (the decay inside the loop, +46, is the envelope's
    job).  Exact float products, so Python and JavaScript agree."""
    if not 0 < q < Q23:
        return None
    last = (loop_start if loop_start is not None else n - 1)
    ticks = np.minimum(np.arange(n, dtype=np.int64), last) * ENV_RATE // SAMPLE_RATE
    steps = np.multiply.accumulate(np.concatenate([[1.0], np.full(int(ticks[-1]), q / Q23)]))
    return steps[ticks]


def render_sample(f, s, tmpdir, idx, keep_rate=False, block=LOOP_BLOCK, seam=False, pre_decay=True):
    """Decode + resample one sample.  Returns metadata and per-channel temp files.
    seam: also make the 4 frames before the loop start equal the 4 before the loop end.
    pre_decay: apply the decay the Nord adds before the loop (+54)."""
    L = s['layer']
    x = f.decode(L['record'], verify=True).astype(np.float64)
    if pre_decay:
        g = pre_loop_gain(f.pre_loop_decay(f.records[L['record']]), x.shape[1],
                          L['loop_start'] if L['loop_length'] else None)
        if g is not None:
            x = x * g
    if L['loop_length']:
        # what follows the loop end is the loop start again (the Nord stores such a copy,
        # but ~1 % of the loops end within a few frames of the stored data): rebuild it
        # so the band-limited resampler sees the loop as the periodic signal it plays
        ls0, ll0 = L['loop_start'], L['loop_length']
        ext = np.tile(x[:, ls0:ls0 + ll0], (1, -(-LOOP_EXT // ll0)))[:, :LOOP_EXT]
        x = np.concatenate([x[:, :ls0 + ll0], ext], axis=1)
    if keep_rate:
        y, ls, ll, cents = x, L['loop_start'], L['loop_length'], 0.0
        rate = SAMPLE_RATE
    else:
        y, ls, ll, cents = resample_looped(x, SAMPLE_RATE, OUT_RATE, L['loop_start'], L['loop_length'])
        rate = OUT_RATE
    if ll:                                     # exact loop repetitions + look-ahead after the end
        y, ls = shape_loop(y, ls, ll, block=block)
        if seam:
            y[:, ls - sf2_writer.SEAM:ls] = y[:, ls + ll - sf2_writer.SEAM:ls + ll]
    y = np.rint(y * PCM_SCALE)
    clipped = int((np.abs(y) > 32767).sum())
    y = np.clip(y, -32768, 32767).astype('<i2')
    files = []
    for c in range(y.shape[0]):
        p = os.path.join(tmpdir, f's{idx:05d}_{c}.pcm')
        y[c].tofile(p)
        files.append((p, y.shape[1] * 2))
    return dict(frames=y.shape[1], loop_start=ls, loop_length=ll, cents=cents, rate=rate,
                files=files, clipped=clipped, pcm=y if s.get('keep_pcm') else None)


def write_wav(path, pcm, rate, root, fine_cents, loop):
    """16-bit WAV with 'smpl' chunk (root key, fine tune, forward loop)."""
    ch, n = pcm.shape
    data = pcm.T.astype('<i2').tobytes()
    fmt = struct.pack('<HHIIHH', 1, ch, rate, rate * ch * 2, ch * 2, 16)
    frac = int(round((fine_cents % 100) / 100 * 2 ** 32)) & 0xFFFFFFFF
    unity = root + int(fine_cents // 100)
    smpl = struct.pack('<9I', 0, 0, int(round(1e9 / rate)), unity, frac, 0, 0, 1 if loop else 0, 0)
    if loop:
        smpl += struct.pack('<6I', 0, 0, loop[0], loop[0] + loop[1] - 1, 0, 0)
    body = b'WAVE' + b'fmt ' + struct.pack('<I', len(fmt)) + fmt
    body += b'smpl' + struct.pack('<I', len(smpl)) + smpl
    body += b'data' + struct.pack('<I', len(data)) + data
    with open(path, 'wb') as fh:
        fh.write(b'RIFF' + struct.pack('<I', len(body)) + body)


# ----------------------------------------------------------------- convert
def convert_sf2(path, outdir, args):
    """One .sf2 with one preset (velocity bands -> instruments), see sf2_writer."""
    t0 = time.time()
    f = NpnoFile(path)
    name = ' '.join(args.name.split()) if args.name else nice_name(f, path)
    inst = f.instrument(types=(TYPE_NOTE, TYPE_NOTE_PEDAL, TYPE_RELEASE))
    v6_levels(f, inst, args.v6_levels)
    pl = sf2_writer.plan_sf2(f, inst, TYPE_NOTE_PEDAL if args.pedal_down else TYPE_NOTE, args.max_layers)
    print(f'{os.path.basename(path)}: "{name}"  v{f.version / 100:.1f}  {f.channels}ch  {len(pl["zones"])} zones  '
          f'{len(pl["order"])} samples -> {pl["n"]} velocity band(s) {pl["bands"]}')
    stem = name.replace('/', '-')
    rendered, clipped = [], 0
    with tempfile.TemporaryDirectory(prefix='npno2sf2_') as tmp:
        for i, s in enumerate(pl['order']):
            r = render_sample(f, s, tmp, i, keep_rate=args.keep_rate, block=1, seam=True,
                              pre_decay=not args.no_pre_decay)
            clipped += r['clipped']
            rendered.append(r)
            if not args.quiet:
                print(f'\r  rendering samples {i + 1}/{len(pl["order"])}', end='', flush=True)
        if not args.quiet:
            print()
        out = os.path.join(outdir, stem + '.sf2')
        size = sf2_writer.write_sf2(out, f, name, os.path.basename(path), pl, rendered)
    print(f'  wrote {out}  ({size / 1e6:.1f} MB, {time.time() - t0:.0f} s)'
          + (f'  [warning: {clipped} clipped sample values]' if clipped else ''))
    return out


def convert(path, outdir, args):
    if getattr(args, 'sf2', False):
        return convert_sf2(path, outdir, args)
    t0 = time.time()
    f = NpnoFile(path)
    name = ' '.join(args.name.split()) if args.name else nice_name(f, path)
    use_pedal = args.pedal_down
    inst = f.instrument(types=(TYPE_NOTE, TYPE_NOTE_PEDAL, TYPE_RELEASE))   # pedal set needed for --pedal-down
    v6_levels(f, inst, args.v6_levels)
    split_key = f.first_undamped_key if 0 < f.first_undamped_key <= 108 else 128
    cat = CATEGORY_MAP.get(f.category, 0)
    samples = plan_samples(f, inst, use_pedal, not args.no_release)
    if not samples:
        raise ValueError('no samples found')
    gains = [s['layer']['gain_db'] + (args.release_db if s['kind'] == 'release' else 0.0) for s in samples]
    gmax = max(gains)
    parts = layout_parts(samples, f.channels, split_key)
    n_el = sum(len(p) for p in parts)
    nparts = len(parts)
    print(f'{os.path.basename(path)}: "{name}"  v{f.version / 100:.1f}  {f.channels}ch  '
          f'{len(inst["zones"])} zones  {len(samples)} samples -> {n_el} waveform(s), {nparts} part(s)')

    stem = name.replace('/', '-')
    wavdir = os.path.join(outdir, stem + ' - samples') if args.wav else None
    if wavdir:
        os.makedirs(wavdir, exist_ok=True)
    sfz_lines = []
    builder = yw.X7LBuilder()
    perf = yw.Performance(nparts)
    perf.set_name(name)
    wave_numbers = []
    clipped = 0
    done = 0
    with tempfile.TemporaryDirectory(prefix='npno2montage_') as tmp:
        plan = [(p, e, g) for p, gs in enumerate(parts) for e, g in enumerate(gs)]
        for gi, (p, e, g) in enumerate(plan):
            keybanks, chfiles = [], []
            kmin, kmax = 127, 0
            for s in g['samples']:
                z, L = s['zone'], s['layer']
                s['keep_pcm'] = bool(wavdir)
                r = render_sample(f, s, tmp, done, keep_rate=args.keep_rate, block=args.loop_block,
                                  pre_decay=not args.no_pre_decay)
                done += 1
                clipped += r['clipped']
                gain = L['gain_db'] + (args.release_db if s['kind'] == 'release' else 0.0)
                level = max(1, 255 + int(round((gain - gmax) / 0.375)))
                fine = z['tune_cents'] + r['cents']
                snum = builder.next_sample_number()
                loop = (r['loop_start'], r['loop_length']) if r['loop_length'] else None
                for c in range(f.channels):
                    keybanks.append(yw.Keybank(
                        z['key_lo'], z['key_hi'], L['vel_lo'], L['vel_hi'], z['root'], f.channels,
                        snum, r['frames'], sample_rate=r['rate'], level=level,
                        fine_cents=fine, loop_start=loop[0] if loop else None,
                        loop_end=(loop[0] + loop[1] - 1) if loop else None))
                    chfiles.append(r['files'][c])
                kmin, kmax = min(kmin, z['key_lo']), max(kmax, z['key_hi'])
                if wavdir:
                    wname = f'{stem} {s["kind"]} {note_name(z["root"])} v{L["vel_lo"]:03d}-{L["vel_hi"]:03d}.wav'
                    write_wav(os.path.join(wavdir, wname), r['pcm'], r['rate'], z['root'], fine, loop)
                    sfz = (f'<region> sample={os.path.basename(wavdir)}/{wname} lokey={z["key_lo"]} '
                           f'hikey={z["key_hi"]} pitch_keycenter={z["root"]} lovel={L["vel_lo"]} '
                           f'hivel={L["vel_hi"]} tune={int(round(fine))} volume={gain - gmax:.1f}')
                    sfz += (f' loop_mode=loop_continuous loop_start={loop[0]} loop_end={loop[0] + loop[1] - 1}'
                            if loop else ' loop_mode=one_shot')
                    if s['kind'] == 'release':
                        sfz += ' trigger=release'
                    sfz_lines.append(sfz)
                r['pcm'] = None
                if not args.quiet:
                    print(f'\r  rendering samples {done}/{len(samples)}', end='', flush=True)
            sfx = f' {"R" if g["kind"] == "release" else "E"}{gi + 1}'
            wname = yw.clean_name(name, 20 - len(sfx)) + sfx
            wn = builder.add_waveform(wname, cat, keybanks, chfiles)
            wave_numbers.append(wn)
            if e == 0:
                if nparts == 1:
                    perf.setup_part(p, name, cat, on=True)
                else:                                   # key-range split: part note limits
                    zs = [s['zone'] for gg in parts[p] for s in gg['samples']]
                    perf.setup_part(p, yw.clean_name(name, 18) + f' {p + 1}', cat, on=True,
                                    note_lo=min(z['key_lo'] for z in zs),
                                    note_hi=max(z['key_hi'] for z in zs))
            if g['kind'] == 'release':
                aeg = {yw.EL_AEG_DECAY2_LVL: 127, yw.EL_AEG_RELEASE: 60}
                perf.set_element(p, e, wn, kmin, kmax, xa_mode=yw.XA_KEY_OFF, vel_sens=args.vel_sens, aeg=aeg)
            else:
                aeg = {yw.EL_AEG_DECAY2: 105, yw.EL_AEG_DECAY2_LVL: 0,
                       yw.EL_AEG_RELEASE: 54 if g['damped'] else 105}
                perf.set_element(p, e, wn, kmin, kmax, xa_mode=yw.XA_NORMAL, vel_sens=args.vel_sens, aeg=aeg)
        for p in range(nparts, len(perf.parts)):
            perf.parts[p][24] = 0                       # unused template parts off
        if not args.quiet:
            print()
        builder.add_performance(perf, name, cat, wave_numbers, nparts)
        x7l = os.path.join(outdir, stem + '.X7L')
        size = builder.write(x7l)
    if wavdir and args.sfz:
        with open(os.path.join(outdir, stem + '.sfz'), 'w') as fh:
            fh.write(f'// {name} - converted from {os.path.basename(path)} by npno2montage\n')
            fh.write('<control> default_path=./\n<group> ampeg_release=0.4\n')
            fh.write('\n'.join(sfz_lines) + '\n')
    print(f'  wrote {x7l}  ({size / 1e6:.1f} MB, {time.time() - t0:.0f} s)'
          + (f'  [warning: {clipped} clipped sample values]' if clipped else ''))
    if size > 1.75e9:
        print('  note: larger than the original MONTAGE user memory (1.75 GB); MONTAGE M has 3.7 GB.')
    return x7l


def describe(path):
    f = NpnoFile(path)
    inst = f.instrument(types=(TYPE_NOTE, TYPE_NOTE_PEDAL, TYPE_RELEASE))
    print(f'{os.path.basename(path)}\n  name      : {f.display_name}\n  version   : {f.version / 100:.1f}'
          f'\n  category  : {inst["category"]}\n  channels  : {f.channels}\n  records   : {f.nrec}'
          f'\n  zones     : {len(inst["zones"])} ({note_name(inst["zones"][0]["root"])} .. '
          f'{note_name(inst["zones"][-1]["root"])})\n  undamped from key {f.first_undamped_key}')
    cnt = {}
    for r in f.records:
        cnt[TYPE_NAMES[r['type']]] = cnt.get(TYPE_NAMES[r['type']], 0) + 1
    print('  samples   :', ', '.join(f'{v} {k}' for k, v in cnt.items()))
    for z in inst['zones'][:3] + inst['zones'][-2:]:
        print(f'   zone {note_name(z["root"]):4s} keys {z["key_lo"]}-{z["key_hi"]} tune {z["tune_cents"]:+d}c '
              + ' '.join(f'{TYPE_NAMES[t]}:{len(v)}' for t, v in z['layers'].items()))


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('inputs', nargs='+', help='.npno files')
    ap.add_argument('-o', '--outdir', default='.', help='output folder (default: current)')
    ap.add_argument('--info', action='store_true', help='only describe the files')
    ap.add_argument('--pedal-down', action='store_true',
                    help='use the sustain-pedal-down samples (Med/Lrg/XL) instead of pedal-up')
    ap.add_argument('--no-release', action='store_true', help='leave out key-release samples')
    ap.add_argument('--release-db', type=float, default=-6.0, help='extra gain for release samples (dB)')
    ap.add_argument('--vel-sens', type=int, default=24, help='element level velocity sensitivity, -64..63 (default 24)')
    ap.add_argument('--wav', action='store_true', help='also write the samples as WAV (44.1 kHz, smpl chunk)')
    ap.add_argument('--sfz', action='store_true', help='with --wav: also write an .sfz mapping')
    ap.add_argument('--loop-block', type=int, default=LOOP_BLOCK, choices=(1, 16, 32, 64, 128, 256),
                    help=f'loop ends on the last frame of blocks of this size (default {LOOP_BLOCK}, '
                         'MONTAGE M); only change it if Loop Test 2 shows otherwise on another instrument')
    ap.add_argument('--v6-levels', choices=('att', 'field'), default='att',
                    help=f'v6 files: level field as an attenuation plus {V6_DB_PER_ATT} dB per att unit (default, '
                         'the engine\'s level sum), or the earlier reading of the field as a gain (field)')
    ap.add_argument('--no-pre-decay', action='store_true',
                    help='leave out the decay the Nord applies before the loop (record +54)')
    ap.add_argument('--sf2', action='store_true',
                    help='write a SoundFont 2 file (.sf2, laid out for the Korg Kronos) instead of an .X7L; '
                         'release samples are left out (SoundFont has no key-off samples)')
    ap.add_argument('--max-layers', type=int, default=sf2_writer.SF2_MAX_LAYERS,
                    help='with --sf2: at most this many velocity bands (default 16, Kronos system 2.0.2+; '
                         '8 for older Kronos systems; 0 = all layers)')
    ap.add_argument('--name', help='performance/library name instead of the one in the file')
    ap.add_argument('--keep-rate', action='store_true',
                    help='experimental: keep 35 kHz (keybank sample-rate field) instead of resampling')
    ap.add_argument('-q', '--quiet', action='store_true')
    args = ap.parse_args(argv)
    os.makedirs(args.outdir, exist_ok=True)
    rc = 0
    for p in args.inputs:
        try:
            describe(p) if args.info else convert(p, args.outdir, args)
        except Exception as ex:                              # keep going with the next file
            print(f'ERROR {p}: {ex}', file=sys.stderr)
            rc = 1
    return rc


if __name__ == '__main__':
    sys.exit(main())
