"""Decode every sample of every .npno in a folder and verify it.

    python3 verify_library.py <folder> [first_file_index [last_file_index]]

Checks per sample: the 64-frame block overlaps are bit-exact, the decoded length
equals the header length, and the sustain loop seam is continuous.  Results are
appended to verify_records.csv next to this script (header written for index 0)."""
import csv, glob, os, sys, time
import numpy as np
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
from npnolib import NpnoFile

folder = sys.argv[1] if len(sys.argv) > 1 else '.'
files = sorted(glob.glob(os.path.join(folder, '*.npno')))
a = int(sys.argv[2]) if len(sys.argv) > 2 else 0
b = int(sys.argv[3]) if len(sys.argv) > 3 else len(files)
out = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'verify_records.csv')
t0 = time.time()
with open(out, 'w' if a == 0 else 'a', newline='') as fh:
    w = csv.writer(fh)
    if a == 0:
        w.writerow(['file', 'version', 'channels', 'record', 'type', 'att', 'zone', 'length', 'ok', 'error',
                    'peak', 'loop_start', 'loop_length', 'loop_seam_err'])
    nok = nbad = 0
    for fi in range(a, min(b, len(files))):
        fn = files[fi]
        f = NpnoFile(fn)
        for r in f.records:
            err, ok, peak, seam = '', 1, '', ''
            try:
                x = f.decode(r['index'], verify=True)
                peak = int(np.abs(x).max())
                if r['loop_length']:
                    s, n = r['loop_start'] + 4, 128
                    e = s + r['loop_length']
                    A, B = x[:, s - n:s].astype(float), x[:, e - n:e].astype(float)
                    seam = round(float(np.sqrt(((A - B) ** 2).mean()) / (np.sqrt((A ** 2).mean()) + 1e-9)), 5)
            except Exception as ex:
                ok, err = 0, str(ex)
            nok += ok; nbad += 1 - ok
            w.writerow([os.path.basename(fn), f.version, f.channels, r['index'], r['type'], r['att'], r['zone'],
                        r['length'], ok, err, peak, r['loop_start'], r['loop_length'], seam])
        fh.flush()
        print(f'{fi + 1}/{len(files)} {os.path.basename(fn)}  ok={nok} failed={nbad}  {time.time() - t0:.0f}s', flush=True)
print('DONE', nok, 'ok,', nbad, 'failed')
