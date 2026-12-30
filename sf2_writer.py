"""sf2_writer - SoundFont 2 (.sf2) output for npno2montage, laid out for the Korg Kronos.

The Kronos imports a SoundFont preset as a Program whose oscillator has one multisample per
velocity zone (up to 16 stereo velocity zones from system 2.0.2 on, 8 before).  So the file is
built the way that import maps best:

* one preset; each of its zones covers one velocity band and plays one instrument;
* one instrument per velocity band, covering the keyboard (one zone per Nord zone and channel);
* the same velocity bands on every key: the bands come from the Nord file's layer positions
  (the median split points of the zones with the most layers); every zone spreads its layers
  over the bands in order, from its loudest layer in the top band to its softest in the
  bottom band, each band as close as possible to its layer's own velocity range, leaving a
  middle layer out only where using it would move the bands too far (see map_bands);
* at most `max_layers` bands (default 16): a zone with more layers keeps evenly spread ones.

Samples are 16-bit; stereo samples are linked left/right pairs, and carry the decay the Nord
applies before the loop (see npno2montage.pre_loop_gain).  Loops follow the SoundFont rules: the
loop end is the first point after the loop, the points after it repeat the loop start, and the
4 points before the loop start equal the 4 before the loop end.  Generators: key range, root
key, tuning (zone tuning + resampling correction), loop mode, attenuation (the layer level below
the loudest), a volume envelope that holds until the loop and then fades at the Nord's decay
while looping (+46, once per envelope update at 22,050 per second), and a release at the key's
damper time (T60 = 1.5 ms x 10^(index/20)).  The engine's timing follows the firmware reading
in FORMAT.md.  Key-release samples have no SoundFont equivalent and are left out.
"""
import math
import struct

SF2_MAX_LAYERS = 16
DROP_COST = 12.5             # map_bands: a layer is left out only when using it would put the band
                             # middles more than this many velocity steps (in total) outside their layers
SEAM = 4                     # points before the loop start set equal to those before the loop end
Q23 = 1 << 23
ENV_RATE = 22050.0          # the Nord's envelope updates per second (time base of its decay values)

# generator numbers (SoundFont 2.01, section 8.1.2)
G_PAN, G_HOLD, G_DECAY, G_SUSTAIN, G_RELEASE = 17, 35, 36, 37, 38
G_INSTRUMENT, G_KEYRANGE, G_VELRANGE, G_ATTEN = 41, 43, 44, 48
G_COARSE, G_FINE, G_SAMPLEID, G_MODES, G_ROOTKEY = 51, 52, 53, 54, 58

NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']


def note_name(k):
    return f'{NOTE_NAMES[k % 12]}{k // 12 - 1}'


def clean_name(s, n):
    t = ''.join(c if 32 <= ord(c) < 127 else ' ' for c in s)
    return ' '.join(t.split())[:n]


def vel_spans(atts, att_max):
    """Velocity ranges of layers at these positions (loudest first), as npnolib.instrument."""
    nom = [max(1, min(127, round(127 - a * 120.0 / att_max))) for a in atts]
    for j in range(1, len(nom)):
        nom[j] = min(nom[j], nom[j - 1] - 1)
    nom = [max(1, v) for v in nom]
    spans = []
    for j in range(len(nom)):
        top = 127 if j == 0 else max(1, (nom[j] + nom[j - 1] + 1) // 2 - 1)
        bot = 1 if j == len(nom) - 1 else (nom[j] + nom[j + 1] + 1) // 2
        spans.append((min(bot, top), top))
    return spans


def map_bands(spans, bands, drop_cost=DROP_COST):
    """Layer index for each band (both loudest first): in order (softer bands never play louder
    layers), the top band on the loudest layer and the bottom band on the softest, minimising
    the total distance of the band middles from the velocity ranges of their layers plus
    drop_cost for every layer left unused.  With bands that match the zone's own layers every
    band plays the layer that holds its middle; a zone whose layers sit differently uses every
    layer unless one would be too far off (in practice a near-duplicate)."""
    n, N = len(spans), len(bands)
    INF = float('inf')
    cost = [[max(0, a - c, c - t) for a, t in spans] for c in ((lo + hi) // 2 for lo, hi in bands)]
    dp = [[INF] * n for _ in range(N)]
    back = [[0] * n for _ in range(N)]
    dp[0][0] = cost[0][0]
    for b in range(1, N):
        for j in range(n):
            best, arg = INF, 0
            for i in range(j + 1):
                v = dp[b - 1][i] + drop_cost * max(0, j - i - 1)
                if v < best:
                    best, arg = v, i
            dp[b][j], back[b][j] = best + cost[b][j], arg
    out = [n - 1]
    for b in range(N - 1, 0, -1):
        out.append(back[b][out[-1]])
    return out[::-1]


def plan_sf2(f, inst, note_type, max_layers=SF2_MAX_LAYERS):
    """Velocity bands and the samples each band plays.  Returns dict(zones, bands, order, gmax, n)."""
    att_max = {}
    for t in (0, 1, 2):
        a = [r['att'] for r in f.records if r['type'] == t]
        att_max[t] = max(max(a) if a else 1, 1)
    att_max[0] = att_max[1] = max(att_max[0], att_max[1])
    zones = []
    for z in inst['zones']:
        nt = note_type if note_type in z['layers'] else 0
        lays = z['layers'].get(nt, [])
        if lays:
            zones.append(dict(zone=z, type=nt, layers=list(lays)))
    if not zones:
        raise ValueError('no samples found')
    n_max = max(len(zz['layers']) for zz in zones)
    N = min(max_layers, n_max) if max_layers else n_max
    for zz in zones:
        lays, n = zz['layers'], len(zz['layers'])
        if n > N:
            zz['layers'] = [lays[round(j * (n - 1) / (N - 1))] for j in range(N)] if N > 1 else [lays[0]]
        zz['spans'] = vel_spans([L['att'] for L in zz['layers']], att_max[zz['type']])
    full = [zz for zz in zones if len(zz['layers']) == N]
    edges = []
    for j in range(N - 1):
        v = sorted(zz['spans'][j][0] for zz in full)
        edges.append(v[(len(v) - 1) // 2])
    if any(edges[j] >= (edges[j - 1] if j else 128) for j in range(len(edges))) or (edges and edges[-1] < 1):
        edges = [round(128 * (N - 1 - j) / N) for j in range(N - 1)]          # even bands
    bands = [(0 if b == N - 1 else edges[b], 127 if b == 0 else edges[b - 1] - 1) for b in range(N)]
    order = []
    for zz in zones:
        zz['band_layer'] = map_bands(zz['spans'], bands)
        zz['sample_of'] = {}
        for j in sorted(set(zz['band_layer'])):
            zz['sample_of'][j] = len(order)
            order.append(dict(zone=zz['zone'], layer=zz['layers'][j], kind='note', layer_no=j + 1))
    gmax = max(s['layer']['gain_db'] for s in order)
    return dict(zones=zones, bands=bands, order=order, gmax=gmax, n=N)


def timecents(seconds, lo, hi):
    return max(lo, min(hi, round(1200 * math.log2(max(seconds, 1e-6)))))


def decay_seconds(q):
    """Time for a 100 dB fade at the Nord's decay multiplier q (Q23, once per envelope update), or None."""
    if not 0 < q < Q23:
        return None
    dbs = -20 * math.log10(q / Q23) * ENV_RATE
    return 100.0 / dbs


def release_seconds(i):
    """Time for a 100 dB fade on key-up at damper index i (+114, or R+0x20C): T60 = 1.5 ms x 10^(i/20)."""
    return 2.5e-3 * 10 ** (i / 20)


def _zone_gens(f, s, r, gmax, sample_index, channel, damper):
    z, L = s['zone'], s['layer']
    g = [(G_KEYRANGE, z['key_lo'] | (z['key_hi'] << 8))]
    att = round((gmax - L['gain_db']) * 10)
    if att > 0:
        g.append((G_ATTEN, min(1440, att)))
    if f.channels == 2:
        g.append((G_PAN, -500 if channel == 0 else 500))
    total = round(z['tune_cents'] + r['cents'])
    coarse = int(total / 100)
    fine = total - 100 * coarse
    if coarse:
        g.append((G_COARSE, coarse))
    if fine:
        g.append((G_FINE, fine))
    looped = bool(r['loop_length'])
    if looped:
        g.append((G_MODES, 1))
    g.append((G_ROOTKEY, z['root']))
    t_decay = decay_seconds(f.records[L['record']]['decay_q23'])
    if looped and t_decay:
        g.append((G_HOLD, timecents(r['loop_start'] / r['rate'], -12000, 5000)))
        g.append((G_DECAY, timecents(t_decay, -12000, 8000)))
        g.append((G_SUSTAIN, 1000))
    if damper[z['root']]:                          # a damped key: the damper index of the layer
        t_rel = release_seconds(f.release_index(f.records[L['record']]))
    else:                                          # no damper: the note keeps fading as it did
        t_rel = t_decay if t_decay else 8.0
    g.append((G_RELEASE, timecents(t_rel, -12000, 8000)))
    g.append((G_SAMPLEID, sample_index))
    return g


def _chunk(cid, data):
    data = bytes(data)
    return cid + struct.pack('<I', len(data)) + data + (b'\0' if len(data) & 1 else b'')


def _zstr(s):
    b = s.encode('ascii', 'replace') + b'\0'
    return b + (b'\0' if len(b) & 1 else b'')


def _name20(s):
    """A 20-byte name field: at most 19 characters, so a zero byte always ends it."""
    return clean_name(s, 19).encode('ascii').ljust(20, b'\0')


def _gen(op, amount):
    return struct.pack('<Hh', op, amount) if op not in (G_KEYRANGE, G_VELRANGE, G_INSTRUMENT, G_SAMPLEID) \
        else struct.pack('<HH', op, amount)


def build_sf2(f, name, source_name, plan, rendered):
    """Everything except the sample data: returns (head_bytes, sample_parts, tail_bytes) where
    sample_parts lists (sample index, channel, byte size) in file order; each is followed by
    46 zero points.  rendered[i] belongs to plan['order'][i]."""
    ch = f.channels
    damper = f.damper_table
    tag = ''.join(c for c in clean_name(name, 40) if c.isalnum())[:6]
    shdr, sizes, pos = [], [], 0
    for i, (s, r) in enumerate(zip(plan['order'], rendered)):
        z = s['zone']
        for c in range(ch):
            idx = i * ch + c
            start, end = pos, pos + r['frames']
            if r['loop_length']:
                ls, le = start + r['loop_start'], start + r['loop_start'] + r['loop_length']
            else:
                ls = le = start
            sname = f'{tag} {note_name(z["root"])} v{s["layer_no"]}' + ('LR'[c] if ch == 2 else '')
            link = (i * ch + 1 - c) if ch == 2 else 0
            stype = 1 if ch == 1 else (4 if c == 0 else 2)
            shdr.append(_name20(sname) + struct.pack('<IIIIIBbHH', start, end, ls, le, r['rate'], z['root'], 0, link, stype))
            sizes.append((i, c, r['frames'] * 2))
            pos = end + 46
    shdr.append(_name20('EOS') + bytes(26))
    # instruments: one per velocity band (names of at most 16 characters, unique per band)
    inst, ibag, igen = [], [], []
    for b in range(plan['n']):
        inst.append(_name20(f'{clean_name(name, 12).strip()} V{b + 1:02d}') + struct.pack('<H', len(ibag)))
        for zz in plan['zones']:
            j = zz['band_layer'][b]
            i = zz['sample_of'][j]
            s, r = plan['order'][i], rendered[i]
            for c in range(ch):
                ibag.append(struct.pack('<HH', len(igen), 0))
                igen += [_gen(op, a) for op, a in _zone_gens(f, s, r, plan['gmax'], i * ch + c, c, damper)]
    if len(ibag) >= 0xFFFF or len(igen) >= 0xFFFF:
        raise ValueError('too many instrument zones for one SoundFont - use fewer velocity bands')
    inst.append(_name20('EOI') + struct.pack('<H', len(ibag)))
    ibag.append(struct.pack('<HH', len(igen), 0))
    igen.append(bytes(4))
    # the preset: one zone per velocity band
    pbag, pgen = [], []
    for b, (lo, hi) in enumerate(plan['bands']):
        pbag.append(struct.pack('<HH', len(pgen), 0))
        pgen += [_gen(G_VELRANGE, lo | (hi << 8)), _gen(G_INSTRUMENT, b)]
    pbag.append(struct.pack('<HH', len(pgen), 0))
    pgen.append(bytes(4))
    phdr = [_name20(name) + struct.pack('<HHHIII', 0, 0, 0, 0, 0, 0),
            _name20('EOP') + struct.pack('<HHHIII', 0, 0, len(pbag) - 1, 0, 0, 0)]
    pdta = b'pdta' + b''.join(_chunk(cid, b''.join(recs)) for cid, recs in (
        (b'phdr', phdr), (b'pbag', pbag), (b'pmod', [bytes(10)]), (b'pgen', pgen),
        (b'inst', inst), (b'ibag', ibag), (b'imod', [bytes(10)]), (b'igen', igen), (b'shdr', shdr)))
    info = b'INFO' + _chunk(b'ifil', struct.pack('<HH', 2, 1)) + _chunk(b'isng', _zstr('EMU8000')) + \
        _chunk(b'INAM', _zstr(clean_name(name, 255))) + _chunk(b'ISFT', _zstr('npno2montage')) + \
        _chunk(b'ICMT', _zstr(clean_name(f'Converted from {source_name} by npno2montage', 255)))
    smpl_size = pos * 2
    sdta_size = 4 + 8 + smpl_size
    total = 4 + (8 + len(info)) + (8 + sdta_size) + (8 + len(pdta))
    head = b'RIFF' + struct.pack('<I', total) + b'sfbk' + b'LIST' + struct.pack('<I', len(info)) + info + \
        b'LIST' + struct.pack('<I', sdta_size) + b'sdta' + b'smpl' + struct.pack('<I', smpl_size)
    tail = b'LIST' + struct.pack('<I', len(pdta)) + pdta
    return head, sizes, tail


def write_sf2(path, f, name, source_name, plan, rendered):
    """rendered[i]: dict(frames, loop_start, loop_length, cents, rate, files=[(pcm path, bytes) per channel])."""
    head, sizes, tail = build_sf2(f, name, source_name, plan, rendered)
    pad = bytes(92)
    with open(path, 'wb') as out:
        out.write(head)
        for i, c, n in sizes:
            p, nb = rendered[i]['files'][c]
            assert nb == n
            with open(p, 'rb') as fh:
                out.write(fh.read())
            out.write(pad)
        out.write(tail)
        return out.tell()
