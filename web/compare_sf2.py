"""compare_sf2.py a.sf2 b.sf2 - everything but the sample data must be byte-identical; PCM may differ by rounding."""
import struct, sys
import numpy as np


def smpl_range(d):
    """(start, end) of the smpl chunk's data."""
    assert d[:4] == b'RIFF' and d[8:12] == b'sfbk'
    o = 12
    while o < len(d):
        cid, n = d[o:o + 4], struct.unpack_from('<I', d, o + 4)[0]
        if cid == b'LIST' and d[o + 8:o + 12] == b'sdta':
            q = o + 12
            while q < o + 8 + n:
                sid, m = d[q:q + 4], struct.unpack_from('<I', d, q + 4)[0]
                if sid == b'smpl':
                    return q + 8, q + 8 + m
                q += 8 + m + (m & 1)
        o += 8 + n + (n & 1)
    raise ValueError('no smpl chunk')


a = open(sys.argv[1], 'rb').read(); b = open(sys.argv[2], 'rb').read()
if len(a) != len(b):
    print('SIZE DIFFERS', len(a), len(b)); sys.exit(1)
s, e = smpl_range(a)
assert smpl_range(b) == (s, e)
A = np.frombuffer(a, np.uint8); B = np.frombuffer(b, np.uint8)
diff = A != B
mask = np.zeros(len(a), bool); mask[s:e] = True
struct_diff = int((diff & ~mask).sum())
pa = np.frombuffer(a[s:e], '<i2').astype(np.int32); pb = np.frombuffer(b[s:e], '<i2').astype(np.int32)
d = np.abs(pa - pb)
print(f'{len(a)/1e6:.1f} MB; structure bytes differing: {struct_diff}; PCM points {len(pa)}: '
      f'differing {int((d > 0).sum())} ({(d > 0).mean()*100:.5f} %), max |diff| {int(d.max())}')
if struct_diff:
    print('first structure diffs at', np.nonzero(diff & ~mask)[0][:10])
sys.exit(1 if struct_diff or d.max() > 1 else 0)
