"""Band-limited (Kaiser-windowed sinc) resampler, numpy only.

resample_looped() converts a sample to a new rate while keeping a sustain loop
seamless: the ratio is nudged so that the loop length becomes a whole number of
output frames and the grid is phased so the loop start lands exactly on a frame.
The resulting pitch error (reported in cents) is tiny and can be compensated."""
import math

import numpy as np

HALF_TAPS = 16                      # 32-tap kernel
BETA = 8.6                          # Kaiser beta (~ -90 dB stop band)
CUTOFF = 0.94                       # fraction of the lower Nyquist kept


def _kernel(frac, half, fc):
    """frac: (n,) fractional offsets in [0,1). returns (n, 2*half) weights."""
    j = np.arange(-half + 1, half + 1)                       # taps relative to floor
    d = j[None, :] - frac[:, None]                            # distance in input samples
    w = 2 * fc * np.sinc(2 * fc * d)
    win = np.i0(BETA * np.sqrt(np.clip(1 - (d / half) ** 2, 0, None))) / np.i0(BETA)
    return w * win


PHASES = 8192                       # kernel table resolution (1/8192 input sample)
_TABLES = {}


def _table(fc, half):
    key = (round(fc, 9), half)
    if key not in _TABLES:
        frac = np.arange(PHASES + 1) / PHASES
        _TABLES[key] = np.ascontiguousarray(_kernel(frac, half, fc).T)   # (taps, PHASES+1)
    return _TABLES[key]


def _interp(x, pos, fc, half=HALF_TAPS):
    """Evaluate band-limited x (ch, N) at fractional positions pos (M,)."""
    ch, N = x.shape
    off = half + 2
    pad = np.pad(x, ((0, 0), (off, off)))                     # zero padding at both ends
    base = np.floor(pos).astype(np.int64)
    ph = np.rint((pos - base) * PHASES).astype(np.int64)      # nearest table phase
    tab = _table(fc, half)
    out = np.zeros((ch, len(pos)), dtype=np.float64)
    for t_i, t in enumerate(range(-half + 1, half + 1)):
        w = tab[t_i][ph]
        idx = base + (t + off)
        for c in range(ch):
            out[c] += w * pad[c][idx]
    return out


def resample_looped(x, sr_in, sr_out, loop_start=None, loop_length=None, multiple=1):
    """x: (ch, N) array.  Returns (y, new_loop_start, new_loop_length, cents_error).

    The new loop length is a whole multiple of `multiple` frames.
    Without a loop the plain ratio sr_out/sr_in is used."""
    x = np.asarray(x, dtype=np.float64)
    N = x.shape[1]
    ratio = sr_out / sr_in
    if loop_length:
        new_len = max(1, int(round(loop_length * ratio / multiple))) * multiple
        r = new_len / loop_length                             # nudged ratio
        k0 = int(round(loop_start * r))
        t0 = loop_start - k0 / r                              # output k <-> input k/r + t0
    else:
        r = ratio
        k0 = None
        new_len = None
        t0 = 0.0
    M = int(math.floor((N - 1 - t0) * r)) + 1
    pos = np.arange(M) / r + t0
    fc = 0.5 * CUTOFF * min(1.0, r)                           # cycles per input sample
    y = _interp(x, pos, fc)
    cents = 1200 * math.log2(r / ratio)                       # >0: played slightly flat
    return y, k0, new_len, cents
