#!/usr/bin/env python3
"""check_x7l - structural self-check of a MONTAGE library (.X7L) written by npno2montage.

    python3 check_x7l.py "converted/White Grand Sml.X7L"

Walks the catalog and every chunk, checks that all offsets and sizes are
consistent, that every keybank has a PCM item of the right length, that loop
points lie inside the samples, and that the performance's elements point at
existing waveforms.  Prints a summary; exit code 1 on any problem."""
import struct
import sys


def be32(b, o):
    return struct.unpack_from('>I', b, o)[0]


def check(path):
    errs = []
    with open(path, 'rb') as fh:
        def at(off, n):
            fh.seek(off)
            b = fh.read(n)
            if len(b) != n:
                raise ValueError(f'unexpected end of file at {off}')
            return b

        fh.seek(0, 2)
        size = fh.tell()
        h = at(0, 64)
        if h[:11] != b'YAMAHA-YSFC':
            return [f'not a YSFC file']
        version = h[16:32].rstrip(b'\0').decode()
        cat_size = be32(h, 32)
        cat = at(64, cat_size)
        chunks = [(cat[i:i + 4].decode(), be32(cat, i + 4)) for i in range(0, cat_size, 8)]
        info = {}
        for k, (cid, off) in enumerate(chunks):
            hd = at(off, 12)
            if hd[:4].decode() != cid:
                errs.append(f'{cid}: catalog offset {off} points at {hd[:4]!r}')
                continue
            ln, n = be32(hd, 4), be32(hd, 8)
            end = off + 8 + ln
            nxt = chunks[k + 1][1] if k + 1 < len(chunks) else size
            if end != nxt:
                errs.append(f'{cid}: ends at {end}, next starts at {nxt}')
            info[cid] = (off, ln, n)

        def entries(cid):
            off, ln, n = info[cid]
            b = at(off + 12, ln - 4)
            out, o = [], 0
            for _ in range(n):
                if b[o:o + 4] != b'Entr':
                    raise ValueError(f'{cid}: bad entry tag at {o}')
                el = be32(b, o + 4)
                c = b[o + 8:o + 8 + el]
                ds, do, cn = struct.unpack_from('>III', c, 0)
                eid = be32(c, 18)
                name_end = c.index(b'\0', 22)
                title_end = c.index(b'\0', name_end + 1)
                out.append(dict(size=ds, off=do, content=cn, id=eid, name=c[22:name_end].decode(),
                                extra=c[title_end + 1:]))
                o += 8 + el
            return out

        def item(cid, e):
            off = info[cid][0] + e['off']
            hd = at(off, 8)
            if hd[:4] != b'Data' or be32(hd, 4) != e['size']:
                raise ValueError(f'{cid}: entry "{e["name"]}" does not point at its data item')
            return off + 8

        ewfm, ewim, epfm = entries('EWFM'), entries('EWIM'), entries('EPFM')
        if len(ewfm) != len(ewim) or len(ewfm) != info['DWFM'][2] or len(ewim) != info['DWIM'][2]:
            errs.append('waveform entry/data counts differ')
        nkb = npcm = 0
        for i, (ef, ei) in enumerate(zip(ewfm, ewim)):
            kb_off = item('DWFM', ef)
            kb = at(kb_off, ef['size'])
            cnt = struct.unpack_from('<H', kb, 0)[0]
            if 4 + 64 * cnt != ef['size']:
                errs.append(f'wave {i + 1}: keybank block size mismatch')
            pcm_off = item('DWIM', ei)
            nch = be32(at(pcm_off, 4), 0)
            if nch != cnt:
                errs.append(f'wave {i + 1}: {cnt} keybanks but {nch} PCM items')
            o, total = pcm_off + 4, 4
            for j in range(min(cnt, nch)):
                k = kb[4 + 64 * j:4 + 64 * (j + 1)]
                lo, hi, vlo, vhi = k[0:4]
                rate, _, ls16, le, _, snum, length = struct.unpack_from('<7I', k, 36)
                ls = ls16 * 16 + k[18]
                nb = be32(at(o, 4), 0)
                if nb != 2 * length:
                    errs.append(f'wave {i + 1} keybank {j}: {nb} PCM bytes for {length} frames')
                if not (lo <= hi and 1 <= vlo <= vhi <= 127 and rate in (44100, 35000)):
                    errs.append(f'wave {i + 1} keybank {j}: bad ranges/rate')
                if k[15] == 0 and not (ls <= le < length):
                    errs.append(f'wave {i + 1} keybank {j}: loop {ls}-{le} outside 0-{length - 1}')
                o += 4 + nb
                total += 4 + nb
                npcm += nb
            if total != ei['size']:
                errs.append(f'wave {i + 1}: PCM item size mismatch')
            nkb += cnt
        nw = len(ewfm)
        for e in epfm:
            refs = [be32(e['extra'], o) - (1 << 16) for o in range(0, len(e['extra']) - 3, 4)]
            if any(not 1 <= r <= nw for r in refs):
                errs.append(f'performance "{e["name"]}" references missing waveforms {refs}')
        # performance blocks
        off, ln, n = info['DPFM']
        b = at(off + 12, ln - 4)
        o = 0
        perf_lines = []
        for _ in range(n):
            plen = be32(b, o + 4)
            d = b[o + 8:o + 8 + plen]
            q = 0
            name = d[4:25].split(b'\0')[0].decode()
            for _ in range(5):                       # common + 4 effect blocks
                q += 4 + be32(d, q)
            nparts = be32(d, q)
            q += 4
            parts = []
            for _ in range(nparts):
                pl = be32(d, q)
                parts.append(d[q + 4:q + 4 + pl])
                q += 4 + pl
            for _ in range(2):                       # A/D + digital
                q += 4 + be32(d, q)
            for p in range(nparts):
                _, ne = struct.unpack_from('>II', d, q)
                q += 8
                els = []
                for _ in range(ne):
                    el_len = be32(d, q)
                    el = d[q + 4:q + 4 + el_len]
                    q += 4 + el_len
                    if el[0]:
                        wn = struct.unpack_from('<H', el, 147)[0]
                        if not 1 <= wn <= nw:
                            errs.append(f'part {p + 1}: element uses missing waveform {wn}')
                        els.append(f'w{wn}{"(KeyOff)" if el[10] == 2 else ""} {el[11]}-{el[12]}')
                if parts[p][24]:
                    perf_lines.append(f'  part {p + 1} "{parts[p][:20].decode().strip()}" keys '
                                      f'{parts[p][28]}-{parts[p][29]}: ' + ', '.join(els))
            o += 8 + plen
    print(f'  YSFC {version}, {size / 1e6:.1f} MB, {len(ewfm)} waveforms, {nkb} keybanks, '
          f'{npcm / 1e6:.1f} MB PCM')
    for e in epfm:
        print(f'  performance "{e["name"]}"')
    print('\n'.join(perf_lines))
    return errs


if __name__ == '__main__':
    bad = 0
    for p in sys.argv[1:]:
        print(p)
        try:
            errs = check(p)
        except Exception as ex:                                  # report and continue
            errs = [str(ex)]
        for e in errs[:20]:
            print('  ERROR', e)
        print('  OK' if not errs else f'  {len(errs)} problem(s)')
        bad += bool(errs)
    sys.exit(1 if bad else 0)
