/* npno_core.js - Nord Piano Library (.npno) -> Yamaha MONTAGE library (.X7L) or SoundFont 2
 * (.sf2, laid out for the Korg Kronos) converter.
 * DOM-free: runs on a page, in a Web Worker and in Node. Port of npnolib.py, resample.py,
 * ysfc_writer.py, sf2_writer.py and npno2montage.py (same results, see FORMAT.md).
 * Licence: MIT (see LICENSE), except the YSFC (.X7L) section, which follows ConvertWithMoss by
 * Juergen Mossgraber and is LGPL-3.0 like that project (see LICENSES/). */
var NPNO = (function () {
  'use strict';

  var SAMPLE_RATE = 35000, OUT_RATE = 44100, REC_SIZE = 118, OVERLAP = 64, WARMUP = 4;
  var ENV_RATE = 22050;             // the engine's envelope updates per second (firmware reading, see FORMAT.md)
  var Q23 = 8388608;                // the engine's multipliers: 0x800000 = 1.0
  var V6_DB_PER_ATT = 0.2;          // v6: the touch attenuation in the engine's level sum is 2 x att in 0.1 dB
  var V6_RELEASE_DB = 11.2;         // v6 release samples: below level field + att, as far below the loudest
                                    // note as before (median 9.9 dB); the engine's own release level is unknown
  var TYPE_NOTE = 0, TYPE_NOTE_PEDAL = 1, TYPE_RELEASE = 2;
  var TYPE_NAMES = { 0: 'note', 1: 'pedal', 2: 'release' };
  var PCM_SCALE = 3.8;              // npno integers peak just below 2^13 -> 16 bit with headroom
  var MAX_RECORDS_PER_WAVE = 256;   // keybank records (channels) per waveform
  var MAX_ELEMENTS = 8;
  var LOOP_PAD = 1024;              // frames after the loop end that repeat the loop start
  var LOOP_BLOCK = 16;              // the MONTAGE plays a loop to the end of the 16-frame block that
                                    // holds the loop end (Loop Test 2, MONTAGE M): loop ends go there
  var LOOP_EXT = 64;                // input frames of loop continuation fed to the resampler
  var SEAM = 4;                     // SoundFont: frames before the loop start made equal to those before the loop end
  var SF2_MAX_LAYERS = 16;          // velocity zones in one Kronos program (system 2.0.2 and later; 8 before)
  var DROP_COST = 12.5;             // mapBands: a layer is left out only when using it would put the band middles
                                    // more than this many velocity steps (in total) outside their layers
  var CATEGORIES = { 1: 'Electric Grand', 2: 'Electric Piano', 3: 'Wurlitzer', 4: 'Clavinet', 5: 'Grand',
    6: 'Upright', 7: 'Harpsichord', 14: 'Digital / FM', 15: 'Misc EP', 16: 'Mallets' };
  var CATEGORY_MAP = { 1: 16, 2: 16, 3: 16, 4: 18, 5: 0, 6: 0, 7: 16, 14: 17, 15: 16, 16: 176 };
  var NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  var POW2 = [];
  for (var p2 = 0; p2 <= 53; p2++) POW2.push(Math.pow(2, p2));

  // Python's round(): halves go to the even neighbour
  function roundHalfEven(v) {
    var f = Math.floor(v), d = v - f;
    if (d > 0.5) return f + 1;
    if (d < 0.5) return f;
    return (f % 2 === 0) ? f : f + 1;
  }

  function noteName(k) { return NOTE_NAMES[k % 12] + (Math.floor(k / 12) - 1); }

  function asciiAt(b, o, n) {
    var s = '';
    for (var i = 0; i < n && o + i < b.length; i++) s += String.fromCharCode(b[o + i]);
    return s;
  }
  function be16(b, o) { return (b[o] << 8) | b[o + 1]; }
  function bes16(b, o) { var v = be16(b, o); return v >= 0x8000 ? v - 0x10000 : v; }
  function be32(b, o) { return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]; }
  function le32(b, o) { return (b[o] + (b[o + 1] << 8) + (b[o + 2] << 16) + ((b[o + 3] << 24) >>> 0)); }
  function s8(v) { return v > 127 ? v - 256 : v; }

  // ----------------------------------------------------------------- npno file
  /** Parse the header and sample records. `bytes` holds at least the header
   *  (the first R + 0x732 + nrec * 118 bytes); the whole file is fine. */
  function parseNpno(bytes) {
    if (bytes.length < 0x800 || asciiAt(bytes, 0, 4) !== 'CBIN' || asciiAt(bytes, 8, 4) !== 'npno')
      throw new Error('This is not a Nord Piano Library file (.npno).');
    var R = -1;
    for (var i = 0; i < 0x800 - 4; i++) {
      if (bytes[i] === 0x43 && bytes[i + 1] === 0x4E && bytes[i + 2] === 0x53 && bytes[i + 3] === 0x50) { R = i; break; }
    }
    if (R < 0) throw new Error('The file has no CNSP block - it may be damaged.');
    var nrec = be16(bytes, R + 0x620);
    var need = R + 0x732 + nrec * REC_SIZE;
    if (bytes.length < need) throw new Error('The file is shorter than its own header - it may be incomplete.');
    var f = {
      R: R, nrec: nrec,
      cbinFormat: le32(bytes, 4),
      version: le32(bytes, 0x14),
      channels: be16(bytes, R + 0x61e),
      category: bytes[R + 0x18],
      modelIndex: bytes[R + 0x19],
      keymap: Array.prototype.slice.call(bytes, R + 0x8c, R + 0x10c),
      tuneTable: Array.prototype.slice.call(bytes, R + 0x18c, R + 0x20c).map(s8),
      firstUndampedKey: bytes[R + 0x40d],
      damperTable: Array.prototype.slice.call(bytes, R + 0x30c, R + 0x38c),   // per-key damper time (0 = none)
      damperIndex: Array.prototype.slice.call(bytes, R + 0x20c, R + 0x28c),   // per-key damper index (key-up T60)
      damperIndexPerKey: bytes[R + 0x410] === 0,                              // the engine then uses R+0x20C, not +114
      topKey: bytes[R + 0x40f],
      layers: [],
      records: []
    };
    f.blockSize = f.channels === 1 ? 1022 : 2044;
    var nm = '';
    for (var j = R + 0x1c; j < R + 0x3c && bytes[j] !== 0; j++) nm += String.fromCharCode(bytes[j]);
    f.displayName = nm.trim();
    for (var k = 0; k < 128; k++) f.layers.push(be16(bytes, R + 0x622 + 2 * k));
    var base = R + 0x732;
    for (var r = 0; r < nrec; r++) {
      var o = base + r * REC_SIZE, t = be16(bytes, o + 4), warm = [];
      for (var w = 0; w < 8; w++) warm.push(bes16(bytes, o + 12 + 2 * w));
      f.records.push({
        index: r, offset: be32(bytes, o) + R, type: t >> 8, att: t & 0xff,
        length: be32(bytes, o + 6), nblocks: be16(bytes, o + 10), warmup: warm,
        loopStart: be32(bytes, o + 28), loopLength: be32(bytes, o + 32), decayQ23: be32(bytes, o + 46),
        levelRaw: bes16(bytes, o + 52), preDecayQ23: be32(bytes, o + 58), damperIndex: bytes[o + 114]
      });
    }
    var zi = [];
    for (k = 0; k < 128; k++) for (var n = 0; n < f.layers[k]; n++) zi.push(k);
    if (zi.length !== nrec) throw new Error('The layer table does not match the sample count - unsupported file.');
    for (r = 0; r < nrec; r++) f.records[r].zone = zi[r];
    if (f.channels !== 1 && f.channels !== 2) throw new Error('Unsupported channel count ' + f.channels + '.');
    return f;
  }

  function isV6(f) { return f.version >= 600; }
  // level field (+52), an attenuation: v6 -value/10 dB (it cancels the steps the samples are stored at;
  // the engine adds 0.2 dB per att unit of touch); v5 -value in whole dB (a v5 layer then plays exactly
  // att dB below the loudest layer of its zone)
  function recordGainDb(f, r) { return isV6(f) ? -r.levelRaw / 10.0 : -r.levelRaw; }

  /** Layer gains of a v6 file (npno2montage.v6_levels): 'att' (default) = level field as an attenuation
   *  minus 0.2 dB per att unit, releases V6_RELEASE_DB lower; 'field' = the earlier gain reading. */
  function v6Levels(f, inst, model) {
    if (!isV6(f)) return;
    inst.zones.forEach(function (z) {
      Object.keys(z.layers).forEach(function (t) {
        var rel = Number(t) === TYPE_RELEASE;
        z.layers[t].forEach(function (L) {
          var v = f.records[L.record].levelRaw;
          L.gainDb = model === 'field' ? v / 10.0 : -v / 10.0 - V6_DB_PER_ATT * L.att - (rel ? V6_RELEASE_DB : 0.0);
        });
      });
    });
  }

  /** Gain per decoded frame of the decay the engine applies before the loop (record +54, entry 1 = the
   *  root key): the Q23 multiplier once per envelope update while the sample plays at its own rate, held
   *  from the loop start on (npno2montage.pre_loop_gain; same float products as Python). */
  function preLoopGain(q, n, loopStart) {
    if (!(q > 0 && q < Q23)) return null;
    var last = (loopStart !== null && loopStart !== undefined) ? loopStart : n - 1, r = q / Q23;
    var T = Math.floor(Math.min(n - 1, last) * ENV_RATE / SAMPLE_RATE), steps = new Float64Array(T + 1), k;
    steps[0] = 1.0;
    for (k = 1; k <= T; k++) steps[k] = steps[k - 1] * r;
    var g = new Float64Array(n);
    for (k = 0; k < n; k++) g[k] = steps[Math.floor(Math.min(k, last) * ENV_RATE / SAMPLE_RATE)];
    return g;
  }
  function keyTuneCents(f, key) { var t = f.tuneTable[key]; return isV6(f) ? t : -t; }

  function zoneRanges(f) {
    var rng = {};
    for (var k = 0; k < 128; k++) {
      var z = f.keymap[k];
      if (z === 255) continue;
      if (!(z in rng)) rng[z] = [k, k];
      else { rng[z][0] = Math.min(rng[z][0], k); rng[z][1] = Math.max(rng[z][1], k); }
    }
    return rng;
  }

  /** Zones with velocity-layered samples (npnolib.NpnoFile.instrument). */
  function instrument(f, types) {
    types = types || [TYPE_NOTE, TYPE_NOTE_PEDAL, TYPE_RELEASE];
    var ranges = zoneRanges(f), attMax = {};
    [TYPE_NOTE, TYPE_NOTE_PEDAL, TYPE_RELEASE].forEach(function (t) {
      var m = 0, any = false;
      f.records.forEach(function (r) { if (r.type === t) { any = true; m = Math.max(m, r.att); } });
      attMax[t] = Math.max(any ? m : 1, 1);
    });
    attMax[TYPE_NOTE] = attMax[TYPE_NOTE_PEDAL] = Math.max(attMax[TYPE_NOTE], attMax[TYPE_NOTE_PEDAL]);
    var roots = Object.keys(ranges).map(Number).sort(function (a, b) { return a - b; });
    var zones = roots.map(function (root) {
      var zrecs = f.records.filter(function (r) { return r.zone === root; });
      var zone = { root: root, keyLo: ranges[root][0], keyHi: ranges[root][1], tuneCents: keyTuneCents(f, root), layers: {} };
      types.forEach(function (t) {
        var lay = zrecs.filter(function (r) { return r.type === t; }).sort(function (a, b) { return a.att - b.att; });
        if (!lay.length) return;
        var nom = lay.map(function (r) { return Math.max(1, Math.min(127, roundHalfEven(127 - r.att * 120.0 / attMax[t]))); });
        for (var j = 1; j < nom.length; j++) nom[j] = Math.min(nom[j], nom[j - 1] - 1);
        nom = nom.map(function (v) { return Math.max(1, v); });
        zone.layers[t] = lay.map(function (r, j) {
          var top = j === 0 ? 127 : Math.max(1, Math.floor((nom[j] + nom[j - 1] + 1) / 2) - 1);
          var bot = j === lay.length - 1 ? 1 : Math.floor((nom[j] + nom[j + 1] + 1) / 2);
          return { record: r.index, att: r.att, velLo: Math.min(bot, top), velHi: top, gainDb: recordGainDb(f, r),
            loopStart: r.loopLength ? r.loopStart + WARMUP : null, loopLength: r.loopLength || null,
            frames: r.length + WARMUP };
        });
      });
      return zone;
    });
    return { name: f.displayName, version: f.version, channels: f.channels,
      category: CATEGORIES[f.category] || 'Unknown', categoryId: f.category,
      firstUndampedKey: f.firstUndampedKey, zones: zones };
  }

  /** 'White Grand#Stw B     Sml' -> 'White Grand Sml' */
  function niceName(f, fileName) {
    var dn = f.displayName, name;
    if (dn.indexOf('#') >= 0) {
      var base = dn.slice(0, dn.indexOf('#')), rest = dn.slice(dn.indexOf('#') + 1).split(/\s+/).filter(Boolean);
      var last = rest.length ? rest[rest.length - 1] : '';
      var size = ['Sml', 'Med', 'Lrg', 'XL'].indexOf(last) >= 0 ? last : '';
      name = (base.trim() + ' ' + size).trim();
    } else name = dn.trim();
    name = name.split(/\s+/).filter(Boolean).join(' ');
    return name || String(fileName || 'Piano').replace(/\.[^.]*$/, '');
  }

  function describe(f) {
    var inst = instrument(f), counts = { note: 0, pedal: 0, release: 0 };
    f.records.forEach(function (r) { counts[TYPE_NAMES[r.type]] = (counts[TYPE_NAMES[r.type]] || 0) + 1; });
    return { inst: inst, counts: counts };
  }

  // ----------------------------------------------------------------- decoder
  /** Decode one sample stream -> array of Float64Array per channel (length + 4 frames). */
  function decodeRecord(data, ch, B, warmup, expectFrames) {
    var out = [], hist = [];
    for (var c = 0; c < ch; c++) {
      out.push(new Float64Array(expectFrames));
      hist.push(warmup.slice(4 * c, 4 * c + 4));
      for (var i = 0; i < 4; i++) out[c][i] = warmup[4 * c + i];
    }
    var pos = 4, nb = Math.floor(data.length / B), pending = null;
    for (var k = 0; k < nb; k++) {
      var off = k * B, b1 = data[off + 1], order = b1 >> 5, width = b1 & 31;
      if (width === 0) throw new Error('Damaged sample data (block width 0).');
      var F = Math.floor(Math.floor((B - 2) * 8 / ch) / width), nf = F * ch;
      var pw = POW2[width], half = POW2[width - 1];
      var res = new Float64Array(nf);
      var acc = 0, nbits = 0, wp = off + 2, q = 0;
      while (q < nf) {
        while (nbits < width) { acc += ((data[wp] << 8) | data[wp + 1]) * POW2[nbits]; wp += 2; nbits += 16; }
        var v = acc % pw;
        acc = (acc - v) / pw;
        nbits -= width;
        res[q++] = v >= half ? v - pw : v;
      }
      var keepN = F - OVERLAP;
      if (pos + keepN > expectFrames) throw new Error('Sample is longer than its header says.');
      var nextPending = [];
      for (c = 0; c < ch; c++) {
        var e = new Float64Array(F);
        for (var n = 0; n < F; n++) e[n] = res[n * ch + c];
        if (order > 0) {
          var cur = hist[c].slice(Math.max(0, hist[c].length - order)), D = [];
          for (var j = 0; j < order; j++) {
            D.push(cur[cur.length - 1]);
            var nx = [];
            for (var m = 1; m < cur.length; m++) nx.push(cur[m] - cur[m - 1]);
            cur = nx;
          }
          for (j = order - 1; j >= 0; j--) {
            var s = D[j];
            for (n = 0; n < F; n++) { s += e[n]; e[n] = s; }
          }
        }
        if (pending) {
          for (n = 0; n < OVERLAP; n++) if (pending[c][n] !== e[n]) throw new Error('Damaged sample data (block overlap mismatch).');
        }
        nextPending.push(e.subarray(keepN));
        out[c].set(e.subarray(0, keepN), pos);
        var h = hist[c].concat(Array.prototype.slice.call(e.subarray(Math.max(0, keepN - 8), keepN)));
        hist[c] = h.slice(Math.max(0, h.length - 8));
      }
      pending = nextPending;
      pos += keepN;
    }
    if (pos !== expectFrames) throw new Error('Decoded ' + pos + ' frames, header says ' + expectFrames + '.');
    return out;
  }

  // ----------------------------------------------------------------- resampler
  var HALF_TAPS = 16, BETA = 8.6, CUTOFF = 0.94, PHASES = 8192;
  var I0A = [-4.4153416464793395e-18, 3.3307945188222384e-17, -2.431279846547955e-16, 1.715391285555133e-15, -1.1685332877993451e-14, 7.676185498604936e-14, -4.856446783111929e-13, 2.95505266312964e-12, -1.726826291441556e-11, 9.675809035373237e-11, -5.189795601635263e-10, 2.6598237246823866e-09, -1.300025009986248e-08, 6.046995022541919e-08, -2.670793853940612e-07, 1.1173875391201037e-06, -4.4167383584587505e-06, 1.6448448070728896e-05, -5.754195010082104e-05, 0.00018850288509584165, -0.0005763755745385824, 0.0016394756169413357, -0.004324309995050576, 0.010546460394594998, -0.02373741480589947, 0.04930528423967071, -0.09490109704804764, 0.17162090152220877, -0.3046826723431984, 0.6767952744094761];
  var I0B = [-7.233180487874754e-18, -4.830504485944182e-18, 4.46562142029676e-17, 3.461222867697461e-17, -2.8276239805165836e-16, -3.425485619677219e-16, 1.7725601330565263e-15, 3.8116806693526224e-15, -9.554846698828307e-15, -4.150569347287222e-14, 1.54008621752141e-14, 3.8527783827421426e-13, 7.180124451383666e-13, -1.7941785315068062e-12, -1.3215811840447713e-11, -3.1499165279632416e-11, 1.1889147107846439e-11, 4.94060238822497e-10, 3.3962320257083865e-09, 2.266668990498178e-08, 2.0489185894690638e-07, 2.8913705208347567e-06, 6.889758346916825e-05, 0.0033691164782556943, 0.8044904110141088];

  function chbevl(x, vals) {
    var b0 = vals[0], b1 = 0.0, b2 = 0.0;
    for (var i = 1; i < vals.length; i++) { b2 = b1; b1 = b0; b0 = x * b1 - b2 + vals[i]; }
    return 0.5 * (b0 - b2);
  }
  function i0(x) {          // numpy.i0 (Cephes)
    x = Math.abs(x);
    if (x <= 8.0) return Math.exp(x) * chbevl(x / 2.0 - 2, I0A);
    return Math.exp(x) * chbevl(32.0 / x - 2.0, I0B) / Math.sqrt(x);
  }
  function sinc(x) {        // numpy.sinc
    var y = Math.PI * x;
    if (y === 0) y = 2.220446049250313e-16;
    return Math.sin(y) / y;
  }

  var TABLES = {};
  function kernelTable(fc) {
    var key = fc.toFixed(9);
    if (TABLES[key]) return TABLES[key];
    var taps = 2 * HALF_TAPS, tab = [], i0b = i0(BETA);
    for (var t = 0; t < taps; t++) tab.push(new Float64Array(PHASES + 1));
    for (var p = 0; p <= PHASES; p++) {
      var frac = p / PHASES;
      for (t = 0; t < taps; t++) {
        var d = (t - HALF_TAPS + 1) - frac;
        var w = (2 * fc) * sinc((2 * fc) * d);
        var q = d / HALF_TAPS, z = 1 - q * q;
        if (z < 0) z = 0;
        tab[t][p] = w * (i0(BETA * Math.sqrt(z)) / i0b);
      }
    }
    TABLES[key] = tab;
    return tab;
  }

  /** Band-limited resampling that keeps a sustain loop seamless (resample.py). */
  function resampleLooped(x, srIn, srOut, loopStart, loopLength, multiple) {
    var N = x[0].length, ratio = srOut / srIn, r, k0 = null, newLen = null, t0 = 0.0;
    multiple = multiple || 1;
    if (loopLength) {
      newLen = Math.max(1, roundHalfEven(loopLength * ratio / multiple)) * multiple;
      r = newLen / loopLength;
      k0 = roundHalfEven(loopStart * r);
      t0 = loopStart - k0 / r;
    } else r = ratio;
    var M = Math.floor((N - 1 - t0) * r) + 1;
    var fc = 0.5 * CUTOFF * Math.min(1.0, r);
    var tab = kernelTable(fc), off = HALF_TAPS + 2;
    var base = new Int32Array(M), ph = new Int32Array(M);
    for (var i = 0; i < M; i++) {
      var pos = i / r + t0, b = Math.floor(pos);
      base[i] = b + off;
      ph[i] = roundHalfEven((pos - b) * PHASES);
    }
    var y = [];
    for (var c = 0; c < x.length; c++) {
      var pad = new Float64Array(N + 2 * off);
      pad.set(x[c], off);
      var out = new Float64Array(M);
      for (var ti = 0; ti < 2 * HALF_TAPS; ti++) {
        var col = tab[ti], sh = ti - HALF_TAPS + 1;
        for (i = 0; i < M; i++) out[i] += col[ph[i]] * pad[base[i] + sh];
      }
      y.push(out);
    }
    return { y: y, loopStart: k0, loopLength: newLen, cents: 1200 * Math.log2(r / ratio) };
  }

  /** Loop start moved forward 0..block-1 frames so the loop ends on the last frame of a block;
   *  LOOP_PAD frames of loop follow the loop end. */
  function blockShift(ls, ll, block) { return ((-(ls + ll)) % block + block) % block; }
  function shapeLoop(y, ls, ll, block) {
    var ls2 = ls + blockShift(ls, ll, block), need = (ls2 - ls) + ll + LOOP_PAD, out = [];
    for (var c = 0; c < y.length; c++) {
      var a = new Float64Array(ls + need);
      a.set(y[c].subarray(0, ls), 0);
      for (var j = 0; j < need; j++) a[ls + j] = y[c][ls + (j % ll)];
      out.push(a);
    }
    return { y: out, loopStart: ls2 };
  }

  /** Worker task: decode + resample + loop shaping + 16-bit conversion of one sample.
   *  task.keepRate: keep the Nord's 35 kHz; task.seam: make the SEAM frames before the loop start
   *  equal those before the loop end (SoundFont loops); task.preDecay: the record's +54 multiplier
   *  (the decay before the loop), 0 = none. */
  function renderSample(task) {
    var x = decodeRecord(task.data, task.channels, task.blockSize, task.warmup, task.frames);
    var pg = task.preDecay ? preLoopGain(task.preDecay, x[0].length, task.loopLength ? task.loopStart : null) : null;
    if (pg) x = x.map(function (xc) { var a = new Float64Array(xc.length); for (var i = 0; i < xc.length; i++) a[i] = xc[i] * pg[i]; return a; });
    if (task.loopLength) {
      // what follows the loop end is the loop start again; rebuild it so the
      // resampler sees the periodic signal (some loops end at the stored data's end)
      var ls0 = task.loopStart, ll0 = task.loopLength;
      x = x.map(function (xc) {
        var a = new Float64Array(ls0 + ll0 + LOOP_EXT);
        a.set(xc.subarray(0, ls0 + ll0), 0);
        for (var j = 0; j < LOOP_EXT; j++) a[ls0 + ll0 + j] = xc[ls0 + (j % ll0)];
        return a;
      });
    }
    var block = task.block || LOOP_BLOCK, keep = !!task.keepRate;
    var rs = keep ? { y: x, loopStart: task.loopStart, loopLength: task.loopLength, cents: 0.0 }
      : resampleLooped(x, SAMPLE_RATE, OUT_RATE, task.loopStart, task.loopLength);
    var y = rs.y, ls = rs.loopStart, ll = rs.loopLength;
    if (ll) {
      var sh = shapeLoop(y, ls, ll, block); y = sh.y; ls = sh.loopStart;
      if (task.seam) y.forEach(function (a) { a.set(a.slice(ls + ll - SEAM, ls + ll), ls - SEAM); });
    }
    var n = y[0].length, pcm = [], clipped = 0;
    for (var c = 0; c < y.length; c++) {
      var a = new Int16Array(n), src = y[c];
      for (var i = 0; i < n; i++) {
        var v = roundHalfEven(src[i] * PCM_SCALE);
        if (v > 32767 || v < -32767) { clipped++; v = v > 32767 ? 32767 : (v < -32768 ? -32768 : v); }
        a[i] = v;
      }
      pcm.push(a);
    }
    return { frames: n, loopStart: ll ? ls : null, loopLength: ll || null, cents: rs.cents, rate: keep ? SAMPLE_RATE : OUT_RATE,
      clipped: clipped, pcm: pcm };
  }

  // ----------------------------------------------------------------- planning
  function planSamples(inst, usePedal, withRelease) {
    var noteType = usePedal ? TYPE_NOTE_PEDAL : TYPE_NOTE, out = [];
    inst.zones.forEach(function (z) {
      var nt = (noteType in z.layers) ? noteType : TYPE_NOTE;
      (z.layers[nt] || []).forEach(function (L) { out.push({ zone: z, layer: L, kind: 'note' }); });
      if (withRelease) (z.layers[TYPE_RELEASE] || []).forEach(function (L) { out.push({ zone: z, layer: L, kind: 'release' }); });
    });
    return out;
  }

  function packWaveforms(samples, channels, splitKey) {
    var groups = [];
    ['note', 'release'].forEach(function (kind) {
      var cur = [], curN = 0, curDamped = null, zones = [];
      samples.forEach(function (s) {
        if (s.kind !== kind) return;
        if (!zones.length || zones[zones.length - 1].zone !== s.zone) zones.push({ zone: s.zone, ss: [] });
        zones[zones.length - 1].ss.push(s);
      });
      zones.forEach(function (zz) {
        var n = zz.ss.length * channels, damped = zz.zone.root < splitKey;
        if (cur.length && (curN + n > MAX_RECORDS_PER_WAVE || damped !== curDamped)) {
          groups.push({ kind: kind, samples: cur, damped: curDamped });
          cur = []; curN = 0;
        }
        if (n > MAX_RECORDS_PER_WAVE) {
          var step = Math.floor(MAX_RECORDS_PER_WAVE / channels);
          for (var i = 0; i < zz.ss.length; i += step) groups.push({ kind: kind, samples: zz.ss.slice(i, i + step), damped: damped });
          return;
        }
        cur = cur.concat(zz.ss); curN += n; curDamped = damped;
      });
      if (cur.length) groups.push({ kind: kind, samples: cur, damped: curDamped });
    });
    return groups;
  }

  /** Waveforms per part; more than 8 elements -> split the keyboard into key ranges. */
  function layoutParts(samples, channels, splitKey) {
    var groups = packWaveforms(samples, channels, splitKey);
    if (groups.length <= MAX_ELEMENTS) return [groups];
    var zones = [];
    samples.forEach(function (s) { if (zones.indexOf(s.zone) < 0) zones.push(s.zone); });
    zones.sort(function (a, b) { return a.keyLo - b.keyLo; });
    var weight = zones.map(function (z) { return samples.filter(function (s) { return s.zone === z; }).length; });
    var total = weight.reduce(function (a, b) { return a + b; }, 0);
    for (var nparts = 2; nparts <= 8; nparts++) {
      var cuts = [], acc = 0, k = 1;
      for (var i = 0; i < weight.length - 1; i++) {
        acc += weight[i];
        if (acc >= k * total / nparts) { cuts.push(i + 1); k++; }
      }
      var bounds = [0].concat(cuts), ends = cuts.concat([zones.length]), parts = [];
      for (var b = 0; b < bounds.length; b++) {
        var zs = zones.slice(bounds[b], ends[b]);
        parts.push(packWaveforms(samples.filter(function (s) { return zs.indexOf(s.zone) >= 0; }), channels, splitKey));
      }
      if (parts.every(function (p) { return p.length <= MAX_ELEMENTS; })) return parts;
    }
    throw new Error('Too many waveforms for one performance - use a smaller size variant of this piano.');
  }

  /** Everything needed before rendering: name, samples, parts, gains. */
  function plan(f, fileName, opts) {
    var name = niceName(f, fileName);
    var inst = instrument(f, [TYPE_NOTE, TYPE_NOTE_PEDAL, TYPE_RELEASE]);
    v6Levels(f, inst, opts.v6Levels);
    var splitKey = (f.firstUndampedKey > 0 && f.firstUndampedKey <= 108) ? f.firstUndampedKey : 128;
    var samples = planSamples(inst, !!opts.pedalDown, !opts.noRelease);
    if (!samples.length) throw new Error('The file contains no playable samples.');
    var gmax = -Infinity;
    samples.forEach(function (s) {
      s.gain = s.layer.gainDb + (s.kind === 'release' ? opts.releaseDb : 0.0);
      gmax = Math.max(gmax, s.gain);
    });
    var parts = layoutParts(samples, f.channels, splitKey);
    var order = [];
    parts.forEach(function (gs) { gs.forEach(function (g) { g.samples.forEach(function (s) { order.push(s); }); }); });
    return { name: name, inst: inst, category: CATEGORY_MAP[f.category] || 0, splitKey: splitKey,
      samples: samples, order: order, parts: parts, gmax: gmax };
  }

  /** Data a worker needs for one sample (only that sample's bytes are copied).
   *  more: { keepRate, seam } (SoundFont output), { preDecay: false } leaves out the decay before the loop. */
  function makeTask(f, fileBytes, s, block, more) {
    var r = f.records[s.layer.record], start = r.offset, end = start + r.nblocks * f.blockSize;
    if (end > fileBytes.length) throw new Error('The file is truncated (sample ' + r.index + ' runs past its end).');
    more = more || {};
    return { data: fileBytes.slice(start, end), channels: f.channels, blockSize: f.blockSize, warmup: r.warmup,
      frames: r.length + WARMUP, loopStart: s.layer.loopStart, loopLength: s.layer.loopLength, block: block || LOOP_BLOCK,
      keepRate: !!more.keepRate, seam: !!more.seam, preDecay: more.preDecay === false ? 0 : r.preDecayQ23 };
  }

  /** Predicted output frames of one sample (for the size estimate). */
  function predictFrames(L, block, keepRate) {
    block = block || LOOP_BLOCK;
    var ratio = keepRate ? 1 : OUT_RATE / SAMPLE_RATE, N = L.frames;
    if (!L.loopLength) return Math.floor((N - 1) * ratio) + 1;
    var newLen = Math.max(1, roundHalfEven(L.loopLength * ratio)), r = newLen / L.loopLength;
    var k0 = roundHalfEven(L.loopStart * r), ls2 = k0 + blockShift(k0, newLen, block);
    return ls2 + newLen + LOOP_PAD;
  }

  // ----------------------------------------------------------------- bytes
  function Bytes() { this.parts = []; this.length = 0; }
  Bytes.prototype.u8 = function (arr) { var a = arr instanceof Uint8Array ? arr : new Uint8Array(arr); this.parts.push(a); this.length += a.length; return this; };
  Bytes.prototype.be32 = function (v) { var a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, v >>> 0, false); return this.u8(a); };
  Bytes.prototype.le16 = function (v) { return this.u8([v & 0xff, (v >> 8) & 0xff]); };     // also signed (two's complement)
  Bytes.prototype.le32 = function (v) { var a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, v >>> 0, true); return this.u8(a); };
  Bytes.prototype.ascii = function (s) {
    var a = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) { var c = s.charCodeAt(i); a[i] = c < 128 ? c : 63; }
    return this.u8(a);
  };
  Bytes.prototype.toU8 = function () {
    var out = new Uint8Array(this.length), o = 0;
    this.parts.forEach(function (p) { out.set(p, o); o += p.length; });
    return out;
  };
  function fixedAscii(s, n) {
    var a = new Uint8Array(n);
    for (var i = 0; i < Math.min(n, s.length); i++) { var c = s.charCodeAt(i); a[i] = c < 128 ? c : 63; }
    return a;
  }
  function cleanName(s, n) {
    var t = '';
    for (var i = 0; i < s.length; i++) { var c = s.charCodeAt(i); t += (c >= 32 && c < 127) ? s[i] : ' '; }
    return t.split(/\s+/).filter(Boolean).join(' ').slice(0, n);
  }

  // ----------------------------------------------------------------- YSFC (.X7L)
  // LGPL-3.0 from here up to the SoundFont 2 section (a port of ysfc_writer.py, see the header)
  var EL = { SWITCH: 0, BANK: 1, GROUP: 2, XA_MODE: 10, NOTE_LO: 11, NOTE_HI: 12, VEL_LO: 13, VEL_HI: 14,
    LEVEL: 40, LEVEL_VEL_SENS: 41, AEG_DECAY2: 46, AEG_RELEASE: 48, AEG_DECAY2_LVL: 52,
    COARSE: 67, FINE: 68, FILTER_TYPE: 91, CUTOFF: 92, FEG_DEPTH: 109, WAVE_NUMBER: 147 };
  var FILTER_THRU = 17, XA_NORMAL = 0, XA_KEY_OFF = 2;
  var PT = { MAIN_CAT: 22, SUB_CAT: 23, SWITCH: 24, KBD_CTRL: 25, NOTE_LO: 28, NOTE_HI: 29, SCENES: 306, SCENE_SIZE: 22, SCENE_KBD: 21 };

  function keybankBytes(k) {
    var a = new Uint8Array(64), dv = new DataView(a.buffer);
    var fine = Math.max(0, Math.min(127, roundHalfEven(k.fineCents / 1.5625 + 64)));
    var mode, ls, le;
    if (k.loopStart !== null && k.loopStart !== undefined) { mode = 0; ls = k.loopStart; le = k.loopEnd; }
    else { mode = 1; ls = 0; le = k.sampleLength - 1; }
    a.set([k.keyLo, k.keyHi, k.velLo, k.velHi, Math.max(0, Math.min(255, k.level)), 64, 0x00, 0xFF,
      k.root, 64, fine, k.channels, 0x00, 0x02, 0x05, mode, 0x00, 0x00, ls % 16, 0x01], 0);
    a[35] = 0xFF;
    [k.sampleRate, 0, Math.floor(ls / 16), le, 0, k.sampleNumber, k.sampleLength].forEach(function (v, i) { dv.setUint32(36 + 4 * i, v, true); });
    return a;
  }

  function readBlock(d, o) { var n = be32(d, o); return { b: d.slice(o + 4, o + 4 + n), o: o + 4 + n }; }
  function blockBytes(b) { var w = new Bytes(); w.be32(b.length).u8(b); return w; }

  function Performance(template) {
    var d = template, o = 0, x = readBlock(d, o);
    this.common = x.b; o = x.o;
    this.effects = [];
    for (var i = 0; i < 4; i++) { x = readBlock(d, o); this.effects.push(x.b); o = x.o; }
    var n = be32(d, o); o += 4;
    this.parts = [];
    for (i = 0; i < n; i++) { x = readBlock(d, o); this.parts.push(x.b); o = x.o; }
    x = readBlock(d, o); this.ad = x.b; o = x.o;
    x = readBlock(d, o); this.digital = x.b; o = x.o;
    this.elements = []; this.partTypes = [];
    for (i = 0; i < n; i++) {
      var t = be32(d, o), ne = be32(d, o + 4), els = [];
      o += 8;
      for (var e = 0; e < ne; e++) { x = readBlock(d, o); els.push(x.b); o = x.o; }
      this.partTypes.push(t); this.elements.push(els);
    }
    this.playSettings = d.slice(o);
    this.elements.forEach(function (els) { els.forEach(function (el) { el[EL.SWITCH] = 0; }); });
  }
  Performance.prototype.setName = function (name) { this.common.set(fixedAscii(cleanName(name, 20), 21), 0); };
  Performance.prototype.setupPart = function (p, name, categoryId, on, noteLo, noteHi) {
    var part = this.parts[p], nm = cleanName(name, 20);
    while (nm.length < 20) nm += ' ';
    part.set(fixedAscii(nm, 21), 0);
    part[PT.MAIN_CAT] = categoryId >> 4; part[PT.SUB_CAT] = categoryId % 16;
    part[PT.SWITCH] = on ? 1 : 0; part[PT.KBD_CTRL] = 1;
    if (noteLo !== undefined && noteLo !== null) { part[PT.NOTE_LO] = noteLo; part[PT.NOTE_HI] = noteHi; }
    for (var s = 0; s < 8; s++) part[PT.SCENES + PT.SCENE_SIZE * s + PT.SCENE_KBD] = 1;
  };
  Performance.prototype.setElement = function (p, e, o) {
    var el = this.elements[p][e];
    el[EL.SWITCH] = 1; el[EL.BANK] = 1; el[EL.XA_MODE] = o.xaMode || XA_NORMAL;
    el[EL.NOTE_LO] = o.noteLo; el[EL.NOTE_HI] = o.noteHi;
    el[EL.VEL_LO] = o.velLo || 1; el[EL.VEL_HI] = o.velHi || 127;
    el[EL.LEVEL] = o.level === undefined ? 127 : o.level;
    el[EL.LEVEL_VEL_SENS] = Math.max(0, Math.min(127, 64 + (o.velSens || 0)));
    el[EL.COARSE] = 64; el[EL.FINE] = 64;
    el[EL.FILTER_TYPE] = FILTER_THRU; el[EL.CUTOFF] = 255; el[EL.FEG_DEPTH] = 64;
    var aeg = o.aeg || {};
    Object.keys(aeg).forEach(function (k) { el[Number(k)] = aeg[k]; });
    el[EL.WAVE_NUMBER] = o.wave & 0xff; el[EL.WAVE_NUMBER + 1] = (o.wave >> 8) & 0xff;
  };
  Performance.prototype.toBytes = function () {
    var w = new Bytes(), self = this;
    w.u8(blockBytes(this.common).toU8());
    this.effects.forEach(function (b) { w.u8(blockBytes(b).toU8()); });
    w.be32(this.parts.length);
    this.parts.forEach(function (b) { w.u8(blockBytes(b).toU8()); });
    w.u8(blockBytes(this.ad).toU8()).u8(blockBytes(this.digital).toU8());
    this.partTypes.forEach(function (t, i) {
      w.be32(t).be32(8);
      self.elements[i].slice(0, 8).forEach(function (el) { w.u8(blockBytes(el).toU8()); });
    });
    w.u8(this.playSettings);
    return w.toU8();
  };

  function entry(dataSize, dataOffset, content, flags, id, name, title, extra) {
    var c = new Bytes();
    c.be32(dataSize).be32(dataOffset).be32(content).u8(flags).be32(id).ascii(name).u8([0]).ascii(title || '').u8([0]);
    if (extra) c.u8(extra);
    var w = new Bytes();
    w.ascii('Entr').be32(c.length).u8(c.toU8());
    return w.toU8();
  }

  /** Collects waveforms and performances; `write` returns the file as a list of
   *  parts (Uint8Array, or whatever PCM parts were added - e.g. Blobs). */
  function X7LBuilder() { this.waveforms = []; this.performances = []; this.sampleCounter = 1; }
  X7LBuilder.prototype.nextSampleNumber = function () { return this.sampleCounter++; };
  /** channels: [{part, size}] in keybank order (size in bytes) */
  X7LBuilder.prototype.addWaveform = function (name, categoryId, keybanks, channels) {
    if (keybanks.length !== channels.length) throw new Error('one PCM item per keybank required');
    this.waveforms.push({ name: categoryId + ':' + cleanName(name, 20), keybanks: keybanks, channels: channels });
    return this.waveforms.length;
  };
  X7LBuilder.prototype.addPerformance = function (perf, name, categoryId, waveNumbers, nparts) {
    this.performances.push({ name: cleanName(name, 20), category: categoryId, data: perf.toBytes(), waveRefs: waveNumbers.slice(), nparts: nparts });
  };
  X7LBuilder.prototype.write = function () {
    var dpfm = this.performances.map(function (p) { return p.data; });
    var dwfm = this.waveforms.map(function (w) {
      var b = new Bytes(), cnt = new Uint8Array(4);
      cnt[0] = w.keybanks.length & 0xff; cnt[1] = w.keybanks.length >> 8;
      b.u8(cnt);
      w.keybanks.forEach(function (k) { b.u8(keybankBytes(k)); });
      return b.toU8();
    });
    var dwimSizes = this.waveforms.map(function (w) { return 4 + w.channels.reduce(function (a, c) { return a + 4 + c.size; }, 0); });
    function offsets(sizes) { var res = [], off = 12; sizes.forEach(function (s) { res.push(off); off += 8 + s; }); return res; }
    var oPf = offsets(dpfm.map(function (x) { return x.length; })), oWf = offsets(dwfm.map(function (x) { return x.length; })), oWi = offsets(dwimSizes);
    var eid = 10001, epfm = [], ewfm = [], ewim = [];
    this.performances.forEach(function (p, i) {
      var main = p.category >> 4, catbit = p.category === 256 ? 0 : (1 << main);
      var flags = [0, 0, 0, p.nparts === 1 ? 2 : 0, (catbit >> 8) & 0xff, catbit & 0xff];
      var extra = new Bytes();
      p.waveRefs.forEach(function (w) { extra.be32(65536 + w); });
      epfm.push(entry(p.data.length, oPf[i], 0x3F2000 + i, flags, eid, p.category + ':' + p.name, p.name, extra.toU8()));
      eid++;
    });
    this.waveforms.forEach(function (w, i) {
      ewfm.push(entry(dwfm[i].length, oWf[i], 0x10000 + i + 1, [0, 0, 0, 0, 0, 0], eid, w.name)); eid++;
      ewim.push(entry(dwimSizes[i], oWi[i], 0x10000 + i + 1, [0, 0, 0, 0, 0, 0], eid, w.name)); eid++;
    });
    function sum(a) { return a.reduce(function (s, x) { return s + x; }, 0); }
    var chunks = [['EPFM', 4 + sum(epfm.map(function (e) { return e.length; }))],
      ['EWFM', 4 + sum(ewfm.map(function (e) { return e.length; }))],
      ['EWIM', 4 + sum(ewim.map(function (e) { return e.length; }))],
      ['DPFM', 4 + sum(dpfm.map(function (x) { return 8 + x.length; }))],
      ['DWFM', 4 + sum(dwfm.map(function (x) { return 8 + x.length; }))],
      ['DWIM', 4 + sum(dwimSizes.map(function (s) { return 8 + s; }))]];
    ['EARP', 'DARP', 'ESOM', 'ESPG', 'DSOM', 'DSPG', 'ECRV', 'DCRV', 'ELST', 'DLST'].forEach(function (c) { chunks.push([c, 4]); });
    var catalogSize = 8 * chunks.length, LIB = 81, start = 64 + catalogSize + LIB;
    var total = start + sum(chunks.map(function (c) { return 8 + c[1]; }));
    if (total >= 4294967296) throw new Error('The library would be larger than 4 GB - convert a smaller size variant.');
    var parts = [], h = new Bytes(), ff = function (n) { var a = new Uint8Array(n); a.fill(0xff); return a; };
    h.u8(fixedAscii('YAMAHA-YSFC', 16)).u8(fixedAscii('4.0.5', 16)).be32(catalogSize).u8(ff(12)).be32(LIB).u8(ff(8)).be32(eid);
    var off = start;
    chunks.forEach(function (c) { h.ascii(c[0]).be32(off); off += 8 + c[1]; });
    var lib = ff(LIB); lib[LIB - 1] = 0; h.u8(lib);
    function head(cid, ln, n) { h.ascii(cid).be32(ln).be32(n); }
    head('EPFM', chunks[0][1], epfm.length); epfm.forEach(function (e) { h.u8(e); });
    head('EWFM', chunks[1][1], ewfm.length); ewfm.forEach(function (e) { h.u8(e); });
    head('EWIM', chunks[2][1], ewim.length); ewim.forEach(function (e) { h.u8(e); });
    head('DPFM', chunks[3][1], dpfm.length); dpfm.forEach(function (x) { h.ascii('Data').be32(x.length).u8(x); });
    head('DWFM', chunks[4][1], dwfm.length); dwfm.forEach(function (x) { h.ascii('Data').be32(x.length).u8(x); });
    head('DWIM', chunks[5][1], this.waveforms.length);
    parts.push(h.toU8());
    this.waveforms.forEach(function (w, i) {
      var b = new Bytes();
      b.ascii('Data').be32(dwimSizes[i]).be32(w.channels.length);
      parts.push(b.toU8());
      w.channels.forEach(function (c) { var l = new Bytes(); l.be32(c.size); parts.push(l.toU8()); parts.push(c.part); });
    });
    var tail = new Bytes();
    chunks.slice(6).forEach(function (c) { tail.ascii(c[0]).be32(4).be32(0); });
    parts.push(tail.toU8());
    return { parts: parts, size: total };
  };

  /** Build the library from rendered samples.
   *  results[i] belongs to pl.order[i]: {frames, loopStart, loopLength, cents, rate, clipped, channels:[{part,size}]} */
  function assemble(pl, f, results, opts, templates) {
    var builder = new X7LBuilder(), nparts = pl.parts.length;
    var perf = new Performance(nparts === 1 ? templates.one : templates.eight);
    perf.setName(pl.name);
    var waveNumbers = [], ri = 0, gi = 0, clipped = 0;
    pl.parts.forEach(function (gs, p) {
      gs.forEach(function (g, e) {
        var keybanks = [], chans = [], kmin = 127, kmax = 0;
        g.samples.forEach(function (s) {
          var z = s.zone, L = s.layer, r = results[ri++];
          clipped += r.clipped || 0;
          var level = Math.max(1, 255 + roundHalfEven((s.gain - pl.gmax) / 0.375));
          var fine = z.tuneCents + r.cents, snum = builder.nextSampleNumber();
          for (var c = 0; c < f.channels; c++) {
            keybanks.push({ keyLo: z.keyLo, keyHi: z.keyHi, velLo: L.velLo, velHi: L.velHi, root: z.root, channels: f.channels,
              sampleNumber: snum, sampleLength: r.frames, sampleRate: r.rate, level: level, fineCents: fine,
              loopStart: r.loopLength ? r.loopStart : null,
              loopEnd: r.loopLength ? r.loopStart + r.loopLength - 1 : null });
            chans.push(r.channels[c]);
          }
          kmin = Math.min(kmin, z.keyLo); kmax = Math.max(kmax, z.keyHi);
        });
        var sfx = ' ' + (g.kind === 'release' ? 'R' : 'E') + (gi + 1);
        var wn = builder.addWaveform(cleanName(pl.name, 20 - sfx.length) + sfx, pl.category, keybanks, chans);
        waveNumbers.push(wn);
        if (e === 0) {
          if (nparts === 1) perf.setupPart(p, pl.name, pl.category, true);
          else {
            var lo = 127, hi = 0;
            gs.forEach(function (gg) { gg.samples.forEach(function (s) { lo = Math.min(lo, s.zone.keyLo); hi = Math.max(hi, s.zone.keyHi); }); });
            perf.setupPart(p, cleanName(pl.name, 18) + ' ' + (p + 1), pl.category, true, lo, hi);
          }
        }
        var aeg = {};
        if (g.kind === 'release') {
          aeg[EL.AEG_DECAY2_LVL] = 127; aeg[EL.AEG_RELEASE] = 60;
          perf.setElement(p, e, { wave: wn, noteLo: kmin, noteHi: kmax, xaMode: XA_KEY_OFF, velSens: opts.velSens, aeg: aeg });
        } else {
          aeg[EL.AEG_DECAY2] = 105; aeg[EL.AEG_DECAY2_LVL] = 0; aeg[EL.AEG_RELEASE] = g.damped ? 54 : 105;
          perf.setElement(p, e, { wave: wn, noteLo: kmin, noteHi: kmax, xaMode: XA_NORMAL, velSens: opts.velSens, aeg: aeg });
        }
        gi++;
      });
    });
    for (var p = nparts; p < perf.parts.length; p++) perf.parts[p][PT.SWITCH] = 0;
    builder.addPerformance(perf, pl.name, pl.category, waveNumbers, nparts);
    var out = builder.write();
    out.clipped = clipped;
    out.waveforms = builder.waveforms.length;
    return out;
  }


  // ----------------------------------------------------------------- SoundFont 2 (.sf2, for the Korg Kronos)
  // Port of sf2_writer.py. One preset; one preset zone per velocity band, each playing one
  // instrument that covers the keyboard (the Kronos turns a preset into a Program with one
  // multisample per velocity zone). The bands are the same on every key.
  var GEN = { PAN: 17, HOLD: 35, DECAY: 36, SUSTAIN: 37, RELEASE: 38, INSTRUMENT: 41, KEYRANGE: 43, VELRANGE: 44,
    ATTEN: 48, COARSE: 51, FINE: 52, SAMPLEID: 53, MODES: 54, ROOTKEY: 58 };

  /** Velocity ranges [lo, hi] of layers at these positions (loudest first), as instrument(). */
  function velSpans(atts, attMax) {
    var nom = atts.map(function (a) { return Math.max(1, Math.min(127, roundHalfEven(127 - a * 120.0 / attMax))); });
    for (var j = 1; j < nom.length; j++) nom[j] = Math.min(nom[j], nom[j - 1] - 1);
    nom = nom.map(function (v) { return Math.max(1, v); });
    return nom.map(function (v, j) {
      var top = j === 0 ? 127 : Math.max(1, Math.floor((nom[j] + nom[j - 1] + 1) / 2) - 1);
      var bot = j === nom.length - 1 ? 1 : Math.floor((nom[j] + nom[j + 1] + 1) / 2);
      return [Math.min(bot, top), top];
    });
  }

  /** Layer index for each band (both loudest first): in order, the top band on the loudest layer and the
   *  bottom band on the softest, minimising the total distance of the band middles from their layers'
   *  velocity ranges plus DROP_COST per unused layer (map_bands). */
  function mapBands(spans, bands) {
    var n = spans.length, N = bands.length, dp = [], back = [], b, j, i, best, arg, v;
    var cost = bands.map(function (bd) {
      var c = Math.floor((bd[0] + bd[1]) / 2);
      return spans.map(function (sp) { return Math.max(0, sp[0] - c, c - sp[1]); });
    });
    for (b = 0; b < N; b++) { dp.push([]); back.push([]); for (j = 0; j < n; j++) { dp[b].push(Infinity); back[b].push(0); } }
    dp[0][0] = cost[0][0];
    for (b = 1; b < N; b++) {
      for (j = 0; j < n; j++) {
        best = Infinity; arg = 0;
        for (i = 0; i <= j; i++) {
          v = dp[b - 1][i] + DROP_COST * Math.max(0, j - i - 1);
          if (v < best) { best = v; arg = i; }
        }
        dp[b][j] = best + cost[b][j]; back[b][j] = arg;
      }
    }
    var out = [n - 1];
    for (b = N - 1; b > 0; b--) out.push(back[b][out[out.length - 1]]);
    return out.reverse();
  }

  /** Velocity bands and the samples each band plays (sf2_writer.plan_sf2).
   *  opts: { pedalDown, maxLayers (0 = every layer) } */
  function planSf2(f, fileName, opts) {
    var name = niceName(f, fileName), inst = instrument(f, [TYPE_NOTE, TYPE_NOTE_PEDAL, TYPE_RELEASE]);
    v6Levels(f, inst, opts.v6Levels);
    var noteType = opts.pedalDown ? TYPE_NOTE_PEDAL : TYPE_NOTE, attMax = {};
    [TYPE_NOTE, TYPE_NOTE_PEDAL, TYPE_RELEASE].forEach(function (t) {
      var m = 0, any = false;
      f.records.forEach(function (r) { if (r.type === t) { any = true; m = Math.max(m, r.att); } });
      attMax[t] = Math.max(any ? m : 1, 1);
    });
    attMax[TYPE_NOTE] = attMax[TYPE_NOTE_PEDAL] = Math.max(attMax[TYPE_NOTE], attMax[TYPE_NOTE_PEDAL]);
    var zones = [];
    inst.zones.forEach(function (z) {
      var nt = (noteType in z.layers) ? noteType : TYPE_NOTE, lays = z.layers[nt] || [];
      if (lays.length) zones.push({ zone: z, type: nt, layers: lays.slice() });
    });
    if (!zones.length) throw new Error('The file contains no playable samples.');
    var nMax = 0;
    zones.forEach(function (zz) { nMax = Math.max(nMax, zz.layers.length); });
    var N = opts.maxLayers ? Math.min(opts.maxLayers, nMax) : nMax, j;
    zones.forEach(function (zz) {
      var lays = zz.layers, n = lays.length;
      if (n > N) {
        var keep = [];
        for (var i = 0; i < N; i++) keep.push(N > 1 ? lays[roundHalfEven(i * (n - 1) / (N - 1))] : lays[0]);
        zz.layers = keep;
      }
      zz.spans = velSpans(zz.layers.map(function (L) { return L.att; }), attMax[zz.type]);
    });
    // band edges: the median split points of the zones with the most layers
    var full = zones.filter(function (zz) { return zz.layers.length === N; }), edges = [];
    for (j = 0; j < N - 1; j++) {
      var v = full.map(function (zz) { return zz.spans[j][0]; }).sort(function (a, b) { return a - b; });
      edges.push(v[Math.floor((v.length - 1) / 2)]);
    }
    var bad = edges.some(function (e, i) { return e >= (i ? edges[i - 1] : 128); }) || (edges.length && edges[edges.length - 1] < 1);
    if (bad) { edges = []; for (j = 0; j < N - 1; j++) edges.push(roundHalfEven(128 * (N - 1 - j) / N)); }   // even bands
    var bands = [];
    for (var b = 0; b < N; b++) bands.push([b === N - 1 ? 0 : edges[b], b === 0 ? 127 : edges[b - 1] - 1]);
    var order = [];
    zones.forEach(function (zz) {
      var i;
      zz.bandLayer = mapBands(zz.spans, bands);
      zz.sampleOf = {};
      var used = zz.bandLayer.filter(function (x, k, a) { return a.indexOf(x) === k; }).sort(function (a, c) { return a - c; });
      for (i = 0; i < used.length; i++) {
        zz.sampleOf[used[i]] = order.length;
        order.push({ zone: zz.zone, layer: zz.layers[used[i]], kind: 'note', layerNo: used[i] + 1 });
      }
    });
    var gmax = -Infinity;
    order.forEach(function (s) { gmax = Math.max(gmax, s.layer.gainDb); });
    var splitKey = (f.firstUndampedKey > 0 && f.firstUndampedKey <= 108) ? f.firstUndampedKey : 128;
    return { sf2: true, name: name, inst: inst, splitKey: splitKey, zones: zones, bands: bands, order: order, gmax: gmax, n: N };
  }

  function timecents(seconds, lo, hi) { return Math.max(lo, Math.min(hi, roundHalfEven(1200 * Math.log2(Math.max(seconds, 1e-6))))); }
  /** Time of a 100 dB fade at the Nord's decay multiplier q (Q23, once per envelope update), or null. */
  function decaySeconds(q) {
    if (!(q > 0 && q < Q23)) return null;
    return 100.0 / (-20 * Math.log10(q / Q23) * ENV_RATE);
  }
  /** Time of a 100 dB fade on key-up at damper index i (+114, or R+0x20C): T60 = 1.5 ms x 10^(i/20). */
  function releaseSeconds(i) { return 2.5e-3 * Math.pow(10, i / 20); }

  function sf2ZoneGens(f, s, r, gmax, sampleIndex, channel) {
    var z = s.zone, L = s.layer, g = [[GEN.KEYRANGE, z.keyLo | (z.keyHi << 8)]];
    var att = roundHalfEven((gmax - L.gainDb) * 10);
    if (att > 0) g.push([GEN.ATTEN, Math.min(1440, att)]);
    if (f.channels === 2) g.push([GEN.PAN, channel === 0 ? -500 : 500]);
    var total = roundHalfEven(z.tuneCents + r.cents), coarse = total < 0 ? Math.ceil(total / 100) : Math.floor(total / 100);
    var fine = total - 100 * coarse;
    if (coarse) g.push([GEN.COARSE, coarse]);
    if (fine) g.push([GEN.FINE, fine]);
    var looped = !!r.loopLength;
    if (looped) g.push([GEN.MODES, 1]);
    g.push([GEN.ROOTKEY, z.root]);
    var tDecay = decaySeconds(f.records[L.record].decayQ23);
    if (looped && tDecay) {                       // hold until the loop, then fade at the Nord's decay
      g.push([GEN.HOLD, timecents(r.loopStart / r.rate, -12000, 5000)]);
      g.push([GEN.DECAY, timecents(tDecay, -12000, 8000)]);
      g.push([GEN.SUSTAIN, 1000]);
    }
    var rec = f.records[L.record], tRel;
    if (f.damperTable[z.root]) tRel = releaseSeconds(f.damperIndexPerKey ? f.damperIndex[rec.zone] : rec.damperIndex);
    else tRel = tDecay ? tDecay : 8.0;               // no damper: the note keeps fading as it did
    g.push([GEN.RELEASE, timecents(tRel, -12000, 8000)]);
    g.push([GEN.SAMPLEID, sampleIndex]);
    return g;
  }

  function sf2Name(s) { return fixedAscii(cleanName(s, 19), 20); }      // a zero byte always ends the name
  function sf2Chunk(cid, data) {
    var w = new Bytes();
    w.ascii(cid).le32(data.length).u8(data);
    if (data.length & 1) w.u8([0]);
    return w.toU8();
  }
  function sf2Zstr(s) { var w = new Bytes().ascii(s).u8([0]); if (w.length & 1) w.u8([0]); return w.toU8(); }

  /** Build the .sf2 from rendered samples (sf2_writer.build_sf2 / write_sf2).
   *  results[i] belongs to pl.order[i]: {frames, loopStart, loopLength, cents, rate, clipped, channels:[{part,size}]}.
   *  Returns { parts, size, clipped, bands, samples }: parts are the file in order (PCM parts as given). */
  function assembleSf2(pl, f, results, sourceName) {
    var ch = f.channels, name = pl.name, clipped = 0;
    var tag = cleanName(name, 40).replace(/[^A-Za-z0-9]/g, '').slice(0, 6);
    var shdr = new Bytes(), sizes = [], pos = 0;
    pl.order.forEach(function (s, i) {
      var r = results[i], z = s.zone;
      clipped += r.clipped || 0;
      for (var c = 0; c < ch; c++) {
        var start = pos, end = pos + r.frames, ls = start, le = start;
        if (r.loopLength) { ls = start + r.loopStart; le = ls + r.loopLength; }
        shdr.u8(sf2Name(tag + ' ' + noteName(z.root) + ' v' + s.layerNo + (ch === 2 ? 'LR'[c] : '')))
          .le32(start).le32(end).le32(ls).le32(le).le32(r.rate).u8([z.root, 0])
          .le16(ch === 2 ? i * ch + 1 - c : 0).le16(ch === 1 ? 1 : (c === 0 ? 4 : 2));
        sizes.push([i, c, r.frames * 2]);
        pos = end + 46;
      }
    });
    shdr.u8(sf2Name('EOS')).u8(new Uint8Array(26));
    // instruments: one per velocity band
    var inst = new Bytes(), ibag = new Bytes(), igen = new Bytes(), nbag = 0, ngen = 0;
    for (var b = 0; b < pl.n; b++) {
      inst.u8(sf2Name(cleanName(name, 12).trim() + ' V' + (b + 1 < 10 ? '0' : '') + (b + 1))).le16(nbag);
      pl.zones.forEach(function (zz) {
        var i = zz.sampleOf[zz.bandLayer[b]], s = pl.order[i], r = results[i];
        for (var c = 0; c < ch; c++) {
          ibag.le16(ngen).le16(0); nbag++;
          sf2ZoneGens(f, s, r, pl.gmax, i * ch + c, c).forEach(function (g) { igen.le16(g[0]).le16(g[1]); ngen++; });
        }
      });
    }
    if (nbag >= 0xFFFF || ngen >= 0xFFFF) throw new Error('Too many instrument zones for one SoundFont - choose fewer velocity zones.');
    inst.u8(sf2Name('EOI')).le16(nbag);
    ibag.le16(ngen).le16(0);
    igen.u8(new Uint8Array(4));
    // the preset: one zone per velocity band
    var pbag = new Bytes(), pgen = new Bytes(), npgen = 0;
    pl.bands.forEach(function (bd, bi) {
      pbag.le16(npgen).le16(0);
      pgen.le16(GEN.VELRANGE).le16(bd[0] | (bd[1] << 8)).le16(GEN.INSTRUMENT).le16(bi);
      npgen += 2;
    });
    pbag.le16(npgen).le16(0);
    pgen.u8(new Uint8Array(4));
    var phdr = new Bytes();
    phdr.u8(sf2Name(name)).le16(0).le16(0).le16(0).le32(0).le32(0).le32(0);
    phdr.u8(sf2Name('EOP')).le16(0).le16(0).le16(pl.bands.length).le32(0).le32(0).le32(0);
    var pdta = new Bytes().ascii('pdta'), zero10 = new Uint8Array(10);
    [['phdr', phdr.toU8()], ['pbag', pbag.toU8()], ['pmod', zero10], ['pgen', pgen.toU8()], ['inst', inst.toU8()],
      ['ibag', ibag.toU8()], ['imod', zero10], ['igen', igen.toU8()], ['shdr', shdr.toU8()]].forEach(function (x) { pdta.u8(sf2Chunk(x[0], x[1])); });
    var info = new Bytes().ascii('INFO');
    info.u8(sf2Chunk('ifil', new Bytes().le16(2).le16(1).toU8())).u8(sf2Chunk('isng', sf2Zstr('EMU8000')))
      .u8(sf2Chunk('INAM', sf2Zstr(cleanName(name, 255)))).u8(sf2Chunk('ISFT', sf2Zstr('npno2montage')))
      .u8(sf2Chunk('ICMT', sf2Zstr(cleanName('Converted from ' + (sourceName || name) + ' by npno2montage', 255))));
    var infoU = info.toU8(), pdtaU = pdta.toU8(), smplSize = pos * 2, sdtaSize = 4 + 8 + smplSize;
    var total = 4 + (8 + infoU.length) + (8 + sdtaSize) + (8 + pdtaU.length);
    if (total + 8 >= 4294967296) throw new Error('The SoundFont would be larger than 4 GB - convert a smaller size variant.');
    var head = new Bytes();
    head.ascii('RIFF').le32(total).ascii('sfbk').ascii('LIST').le32(infoU.length).u8(infoU)
      .ascii('LIST').le32(sdtaSize).ascii('sdta').ascii('smpl').le32(smplSize);
    var parts = [head.toU8()], pad = new Uint8Array(92);
    sizes.forEach(function (x) {
      var item = results[x[0]].channels[x[1]];
      if (item.size !== x[2]) throw new Error('Internal size check failed (sample ' + x[0] + ').');
      parts.push(item.part, pad);
    });
    var tail = new Bytes();
    tail.ascii('LIST').le32(pdtaU.length).u8(pdtaU);
    parts.push(tail.toU8());
    return { parts: parts, size: total + 8, clipped: clipped, bands: pl.n, samples: pl.order.length };
  }

  /** Predicted .sf2 size in bytes (for the estimate on the page). */
  function predictSf2Size(pl, f, keepRate) {
    var n = 4096;
    pl.order.forEach(function (s) { n += (predictFrames(s.layer, 1, keepRate) + 46) * 2 * f.channels + 46 * f.channels; });
    return n + pl.n * pl.zones.length * f.channels * 48;
  }

  /** "Loop Test 2.X7L" (see looptest.py): eight loop layouts on the white keys from MIDI 60 */
  var LOOP_TEST_NAME = 'Loop Test 2';
  function loopTest(templates, makePart) {
    var SR = 44100, K = 20, AMP = 0.3 * 32767, PAD = 1024;
    var variants = [['Loop 2 C3 grid256', 60, 8960, 2304, 0, PAD], ['Loop 2 D3 grid128', 62, 8960, 2176, 0, PAD],
      ['Loop 2 E3 grid64', 64, 8960, 2240, 0, PAD], ['Loop 2 F3 grid32', 65, 8960, 2208, 0, PAD],
      ['Loop 2 G3 grid16', 67, 8960, 2192, 0, PAD], ['Loop 2 A3 end+1', 69, 8960, 2304, 1, PAD],
      ['Loop 2 B3 start+7', 71, 8967, 2297, 0, PAD], ['Loop 2 C4 no pad', 72, 8960, 2304, 0, 0]];
    var builder = new X7LBuilder(), perf = new Performance(templates.one), waves = [];
    perf.setName(LOOP_TEST_NAME);
    perf.setupPart(0, LOOP_TEST_NAME, 0, true);
    variants.forEach(function (v, e) {
      var key = v[1], ls = v[2], n = v[3], length = ls + n + v[5], period = new Int16Array(n), y = new Int16Array(length);
      for (var i = 0; i < n; i++) period[i] = roundHalfEven(AMP * Math.sin(2 * Math.PI * K * i / n));
      for (var j = 0; j < length; j++) y[j] = period[j % n];
      var bytes = new Uint8Array(y.buffer);
      var kb = { keyLo: key, keyHi: key, velLo: 1, velHi: 127, root: key, channels: 1, sampleNumber: builder.nextSampleNumber(),
        sampleLength: length, sampleRate: SR, level: 255, fineCents: 0, loopStart: ls, loopEnd: ls + n - 1 + v[4] };
      var wn = builder.addWaveform(v[0], 0, [kb], [{ part: makePart ? makePart(bytes) : bytes, size: bytes.length }]);
      waves.push(wn);
      var aeg = {}; aeg[EL.AEG_DECAY2_LVL] = 127; aeg[EL.AEG_RELEASE] = 54;
      perf.setElement(0, e, { wave: wn, noteLo: key, noteHi: key, level: 127, velSens: 0, aeg: aeg });
    });
    builder.addPerformance(perf, LOOP_TEST_NAME, 0, waves, 1);
    return builder.write();
  }

  // ----------------------------------------------------------------- zip (stored)
  var CRC_TABLE = (function () {
    var t = new Int32Array(256 * 4);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c;
    }
    for (n = 0; n < 256; n++) {
      t[256 + n] = (t[n] >>> 8) ^ t[t[n] & 0xff];
      t[512 + n] = (t[256 + n] >>> 8) ^ t[t[256 + n] & 0xff];
      t[768 + n] = (t[512 + n] >>> 8) ^ t[t[512 + n] & 0xff];
    }
    return t;
  })();
  function crc32Update(crc, b) {
    var c = ~crc, i = 0, n = b.length, T = CRC_TABLE;
    for (; i + 4 <= n; i += 4) {
      c ^= b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);
      c = T[768 + (c & 0xff)] ^ T[512 + ((c >>> 8) & 0xff)] ^ T[256 + ((c >>> 16) & 0xff)] ^ T[c >>> 24];
    }
    for (; i < n; i++) c = T[(c ^ b[i]) & 0xff] ^ (c >>> 8);
    return ~c >>> 0;
  }
  /** Header and trailer of a one-file zip (method "stored"). */
  function zipWrap(fileName, size, crc, date) {
    date = date || new Date();
    var time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
    var day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
    var name = new Bytes().ascii(fileName).toU8();
    function le(n, v) { var a = new Uint8Array(n); for (var i = 0; i < n; i++) a[i] = (v / Math.pow(2, 8 * i)) & 0xff; return a; }
    var local = new Bytes();
    local.u8(le(4, 0x04034b50)).u8(le(2, 20)).u8(le(2, 0)).u8(le(2, 0)).u8(le(2, time)).u8(le(2, day))
      .u8(le(4, crc)).u8(le(4, size)).u8(le(4, size)).u8(le(2, name.length)).u8(le(2, 0)).u8(name);
    var cd = new Bytes();
    cd.u8(le(4, 0x02014b50)).u8(le(2, 0x0314)).u8(le(2, 20)).u8(le(2, 0)).u8(le(2, 0)).u8(le(2, time)).u8(le(2, day))
      .u8(le(4, crc)).u8(le(4, size)).u8(le(4, size)).u8(le(2, name.length)).u8(le(2, 0)).u8(le(2, 0))
      .u8(le(2, 0)).u8(le(2, 0)).u8(le(4, 0x81a40000)).u8(le(4, 0)).u8(name);
    var localLen = local.length, end = new Bytes();
    end.u8(le(4, 0x06054b50)).u8(le(2, 0)).u8(le(2, 0)).u8(le(2, 1)).u8(le(2, 1)).u8(le(4, cd.length))
      .u8(le(4, localLen + size)).u8(le(2, 0));
    return { head: local.toU8(), tail: new Bytes().u8(cd.toU8()).u8(end.toU8()).toU8() };
  }

  function base64ToBytes(s) {
    if (typeof atob === 'function') {
      var bin = atob(s), a = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
      return a;
    }
    return new Uint8Array(Buffer.from(s, 'base64'));
  }

  return {
    SAMPLE_RATE: SAMPLE_RATE, OUT_RATE: OUT_RATE, TYPE_NOTE: TYPE_NOTE, TYPE_NOTE_PEDAL: TYPE_NOTE_PEDAL,
    TYPE_RELEASE: TYPE_RELEASE, TYPE_NAMES: TYPE_NAMES, CATEGORIES: CATEGORIES,
    roundHalfEven: roundHalfEven, noteName: noteName, parseNpno: parseNpno, instrument: instrument, niceName: niceName,
    describe: describe, decodeRecord: decodeRecord, resampleLooped: resampleLooped, shapeLoop: shapeLoop,
    renderSample: renderSample, plan: plan, makeTask: makeTask, predictFrames: predictFrames, assemble: assemble,
    planSf2: planSf2, assembleSf2: assembleSf2, predictSf2Size: predictSf2Size, velSpans: velSpans,
    preLoopGain: preLoopGain, recordGainDb: recordGainDb, ENV_RATE: ENV_RATE,
    SF2_MAX_LAYERS: SF2_MAX_LAYERS, SEAM: SEAM,
    loopTest: loopTest, LOOP_TEST_NAME: LOOP_TEST_NAME, LOOP_BLOCK: LOOP_BLOCK, crc32Update: crc32Update, zipWrap: zipWrap, base64ToBytes: base64ToBytes, cleanName: cleanName
  };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = NPNO;
