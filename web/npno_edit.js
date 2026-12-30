/* npno_edit.js - read, change and write Nord Piano Library (.npno) files.
 * DOM-free (page, Web Worker, Node).  Port of editor/npnoedit.py: same bytes for the
 * same edits.  Needs npno_core.js (NPNO) for decoding, resampling and CRC-32.
 * Writing rules (FORMAT.md, "Writing"): records sorted by (zone root, type, att);
 * audio spans contiguous in record order, the first on the block grid
 * ((offset from CNSP + 192) % block == 0); R+0x06 byte sum; v6 CRC-32 at 0x18;
 * v5 CRC-16/CCITT-FALSE of everything before the last two bytes, stored there (LE). */
var NPNOEDIT = (function (NPNO) {
  'use strict';

  var REC = 118, HDR = 0x732, OVERLAP = 64, WARMUP = 4, ALIGN_BIAS = 192;
  var Q23 = 8388608, SAMPLE_RATE = 35000, PEAK = 7782, LOOKAHEAD = 1024;
  var ENV_RATE = 22050;             // the engine applies its decay multipliers 22,050 times a second (firmware reading, see FORMAT.md)
  var TYPE_NOTE = 0, TYPE_PEDAL = 1, TYPE_RELEASE = 2;
  var POW2 = [];
  for (var p2 = 0; p2 <= 53; p2++) POW2.push(Math.pow(2, p2));
  var roundHalfEven = NPNO.roundHalfEven;

  // ------------------------------------------------------------ byte helpers
  function be16(b, o) { return (b[o] << 8) | b[o + 1]; }
  function bes16(b, o) { var v = be16(b, o); return v >= 0x8000 ? v - 0x10000 : v; }
  function be32(b, o) { return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]; }
  function le32(b, o) { return b[o] + (b[o + 1] << 8) + (b[o + 2] << 16) + ((b[o + 3] << 24) >>> 0); }
  function put16(b, o, v) { v = v & 0xFFFF; b[o] = v >> 8; b[o + 1] = v & 0xFF; }
  function put32(b, o, v) { v = v >>> 0; b[o] = v >>> 24; b[o + 1] = (v >>> 16) & 0xFF; b[o + 2] = (v >>> 8) & 0xFF; b[o + 3] = v & 0xFF; }
  function putLe32(b, o, v) { v = v >>> 0; b[o] = v & 0xFF; b[o + 1] = (v >>> 8) & 0xFF; b[o + 2] = (v >>> 16) & 0xFF; b[o + 3] = v >>> 24; }

  var CRC16 = (function () {
    var t = new Uint16Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n << 8;
      for (var k = 0; k < 8; k++) c = (c & 0x8000) ? ((c << 1) ^ 0x1021) & 0xFFFF : (c << 1) & 0xFFFF;
      t[n] = c;
    }
    return t;
  })();
  function crc16(b, end) {           // CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF)
    var c = 0xFFFF, T = CRC16;
    for (var i = 0; i < end; i++) c = ((c << 8) & 0xFFFF) ^ T[((c >> 8) ^ b[i]) & 0xFF];
    return c;
  }

  // ------------------------------------------------------------ record fields
  var F = {
    type: function (r) { return r.raw[4]; },
    att: function (r) { return r.raw[5]; },
    length: function (r) { return be32(r.raw, 6); },
    nblocks: function (r) { return be16(r.raw, 10); },
    loopStart: function (r) { return be32(r.raw, 28); },
    loopLength: function (r) { return be32(r.raw, 32); },
    decay: function (r) { return be32(r.raw, 46); },
    partner: function (r) { return be16(r.raw, 50); },
    level: function (r) { return bes16(r.raw, 52); },
    take: function (r) { return be32(r.raw, 110); },
    floor: function (r) { return r.raw[116]; },
    warmup: function (r) { var w = []; for (var i = 0; i < 8; i++) w.push(bes16(r.raw, 12 + 2 * i)); return w; },
    decayTable: function (r) { var t = []; for (var i = 0; i < 14; i++) t.push(be32(r.raw, 54 + 4 * i)); return t; }
  };
  var SET = {
    type: function (r, v) { r.raw[4] = v; },
    att: function (r, v) { r.raw[5] = v; },
    decay: function (r, v) { put32(r.raw, 46, v); },
    partner: function (r, v) { put16(r.raw, 50, v); },
    level: function (r, v) { put16(r.raw, 52, v); },
    take: function (r, v) { put32(r.raw, 110, v); },
    floor: function (r, v) { r.raw[116] = v; },
    decayTable: function (r, t) { for (var i = 0; i < 14; i++) put32(r.raw, 54 + 4 * i, t[i]); },
    byte: function (r, o, v) { r.raw[o] = v & 0xFF; }
  };

  // ------------------------------------------------------------ document
  var uidCounter = 0;
  /** Parse a whole .npno file (Uint8Array).  Audio stays a view into `bytes`. */
  function open(bytes) {
    function ascii(o, n) { var s = ''; for (var i = 0; i < n; i++) s += String.fromCharCode(bytes[o + i]); return s; }
    if (bytes.length < 0x800 || ascii(0, 4) !== 'CBIN' || ascii(8, 4) !== 'npno')
      throw new Error('This is not a Nord Piano Library file (.npno).');
    var R = -1;
    for (var i = 0; i < 0x40; i++) if (ascii(i, 4) === 'CNSP') { R = i; break; }
    if (R !== 0x18 && R !== 0x2C) throw new Error('Unexpected file layout (CNSP block not found).');
    var doc = { R: R, cbin: bytes.slice(0, R), fmt: le32(bytes, 4), version: le32(bytes, 0x14),
      head: bytes.slice(R, R + HDR), records: [] };
    doc.channels = be16(doc.head, 0x61E);
    if (doc.channels !== 1 && doc.channels !== 2) throw new Error('Unsupported channel count.');
    doc.blockSize = 1022 * doc.channels;
    var n = be16(doc.head, 0x620), zones = [];
    for (var k = 0; k < 128; k++) for (var c = be16(doc.head, 0x622 + 2 * k); c > 0; c--) zones.push(k);
    if (zones.length !== n) throw new Error('The zone table does not match the sample count.');
    var B = doc.blockSize;
    for (i = 0; i < n; i++) {
      var o = R + HDR + i * REC, raw = bytes.slice(o, o + REC);
      var off = R + be32(raw, 0), len = be16(raw, 10) * B;
      if (off + len > bytes.length) throw new Error('Sample ' + (i + 1) + ' lies outside the file - it may be incomplete.');
      doc.records.push({ uid: ++uidCounter, zone: zones[i], raw: raw, audio: bytes.subarray(off, off + len) });
    }
    return doc;
  }

  function isV6(doc) { return doc.version >= 600; }
  function keymap(doc) { return Array.prototype.slice.call(doc.head, 0x8C, 0x10C); }
  function setKeymap(doc, km) { for (var k = 0; k < 128; k++) doc.head[0x8C + k] = km[k]; }
  function table(doc, off, signed) {
    var t = [];
    for (var k = 0; k < 128; k++) { var v = doc.head[off + k]; t.push(signed && v > 127 ? v - 256 : v); }
    return t;
  }
  function setTable(doc, off, vals) { for (var k = 0; k < 128; k++) doc.head[off + k] = vals[k] & 0xFF; }
  function text(doc, off, size) {
    var s = '';
    for (var i = 0; i < size && doc.head[off + i]; i++) s += String.fromCharCode(doc.head[off + i]);
    return s;
  }
  function setText(doc, off, s, size) {
    size = size || 32;
    for (var i = 0; i < size; i++) {
      var c = i < s.length ? s.charCodeAt(i) : 0;
      doc.head[off + i] = c > 255 ? 63 : c;
    }
  }

  function sortRecords(doc) {
    doc.records.sort(function (a, b) {
      return (a.zone - b.zone) || (a.raw[4] - b.raw[4]) || (a.raw[5] - b.raw[5]);
    });
  }
  function inSet(set, z) { return !set || set[z]; }

  function fixFloors(doc, zones) {
    if (!isV6(doc)) return;
    var groups = {};
    doc.records.forEach(function (r) {
      if (!inSet(zones, r.zone)) return;
      var k = r.zone * 4 + r.raw[4];
      (groups[k] = groups[k] || []).push(r);
    });
    Object.keys(groups).forEach(function (k) {
      var prev = 0;
      groups[k].slice().sort(function (a, b) { return a.raw[5] - b.raw[5]; }).forEach(function (r) {
        r.raw[116] = Math.ceil((prev + r.raw[5]) / 2);
        prev = r.raw[5];
      });
    });
  }

  function fixPartners(doc, zones) {
    var by = {};
    doc.records.forEach(function (r) {
      var t = r.raw[4];
      if ((t === TYPE_NOTE || t === TYPE_PEDAL) && inSet(zones, r.zone)) {
        var d = by[r.zone] = by[r.zone] || {};
        (d[t] = d[t] || []).push(r);
      }
    });
    Object.keys(by).forEach(function (z) {
      var d = by[z];
      if (!d[TYPE_NOTE] || !d[TYPE_PEDAL]) return;
      var byAtt = function (a, b) { return a.raw[5] - b.raw[5]; };
      var a = d[TYPE_NOTE].slice().sort(byAtt), b = d[TYPE_PEDAL].slice().sort(byAtt);
      [[a, b], [b, a]].forEach(function (pair) {
        pair[0].forEach(function (r, i) { put16(r.raw, 50, pair[1][Math.min(i, pair[1].length - 1)].raw[5]); });
      });
    });
  }

  function roots(doc) {
    var s = {};
    doc.records.forEach(function (r) { s[r.zone] = 1; });
    return Object.keys(s).map(Number).sort(function (a, b) { return a - b; });
  }

  // A key plays its zone at most MAX_UP semitones above the root (every zone of every Nord file;
  // a file with more froze a Nord).  ZONE_TABLES: per-key tables that hold one value per zone in
  // the Nord files, with the value they hold on keys that play no zone.
  var MAX_UP = 1, TUNE = 0x18C, TABLE_END = 0x61C;
  // Loop seam: at a loop end the Nord jumps back to the loop start and decodes on from the state it
  // has, i.e. the last frames before the loop end.  Decoding is only right if those equal the frames
  // before the loop start, so in every Nord loop (3,713 of 3,713 in 15 files) the SEAM frames before
  // the loop end equal the SEAM frames before the loop start (the predictor reaches back 4 frames).
  // Where they differ, the decoder's integrators drift at every jump: static bursts or loud noise on
  // a Nord.  setAudio copies the loop's last SEAM frames over the SEAM frames before the loop start.
  var SEAM = 4;
  // Loops in the Nord files (63,148 in 155 files) are at least 2,679 frames (76.5 ms) and 0.857 x the
  // frames of the block they start in, and start at frame 10,792 (0.31 s) or later.  setAudio
  // repeats shorter loops up to MIN_LOOP frames and at least one block, to match them; loopProblems
  // flags the rest and seams that differ.
  var MIN_LOOP = 3000, LOOP_FLOOR = 2679, LOOP_BLOCKS = 0.857;
  var ZONE_TABLES = [[0x10C, 0], [0x20C, 57], [0x28C, 0], [0x30C, 0], [0x41C, 128], [0x49D, 30], [0x520, 0], [0x5A2, 0]];
  function s8(v) { return v > 127 ? v - 256 : v; }

  /** Root of the nearest zone that can play key k (ties: the lower root), or 255 (no zone). */
  function zoneFor(rs, k) {
    var best = 255;
    rs.forEach(function (q) {
      if (k - q > MAX_UP) return;
      if (best === 255 || Math.abs(q - k) < Math.abs(best - k) || (Math.abs(q - k) === Math.abs(best - k) && q < best)) best = q;
    });
    return best;
  }

  /** Set the key map the way the Nord files keep it: a key that changes zone takes that zone's
   *  per-zone values (from its root key) and keeps its tuning relative to the old root; a key
   *  without a zone (255) gets the values of unmapped keys; R+0x40F = highest mapped key. */
  function applyKeymap(doc, km, fresh) {
    var h = doc.head, old = keymap(doc), snap = h.slice(0), top = -1;
    for (var k = 0; k < 128; k++) {
      var z = km[k], was = old[k];
      if (z !== was) {
        for (var i = 0; i < ZONE_TABLES.length; i++) {
          var off = ZONE_TABLES[i][0];
          if (off + k < TABLE_END) h[off + k] = z === 255 ? ZONE_TABLES[i][1] : snap[off + z];
        }
        if (z === 255) h[TUNE + k] = 0;
        else if (!(fresh && fresh[z])) {     // keys moving into a just-created zone keep their tuning
          var dev = was === 255 ? 0 : s8(snap[TUNE + k]) - s8(snap[TUNE + was]);
          h[TUNE + k] = Math.max(-128, Math.min(127, s8(snap[TUNE + z]) + dev)) & 0xFF;
        }
        h[0x8C + k] = z;
      }
      if (z !== 255) top = k;
    }
    if (top >= 0) h[0x40F] = top;
  }

  function remapEmptyZones(doc) {
    var rs = roots(doc);
    if (!rs.length) throw new Error('No samples left.');
    var has = {};
    rs.forEach(function (q) { has[q] = 1; });
    applyKeymap(doc, keymap(doc).map(function (z, k) { return z === 255 || has[z] ? z : zoneFor(rs, k); }));
  }

  /** Add count records of set type (velocity layers, loudest first) to the zone at root, creating
   *  the zone if there is none (see npnoedit.add_zone).  Returns the new records; their audio is
   *  the template's until replaced with importAudio. */
  function addZone(doc, root, type, count) {
    count = count || 1;
    if (!(root >= 0 && root <= 108)) throw new Error('The zone root must be a key from 0 to 108.');
    var all = doc.records.filter(function (r) { return r.raw[4] === type; });
    if (all.some(function (r) { return r.zone === root; })) throw new Error('That zone already has samples of that set.');
    var have = all.filter(function (r) { return r.audio.length > 0; });     // made-up records waiting for audio are no template
    if (type === TYPE_RELEASE) {
      if (!doc.records.some(function (r) { return r.zone === root && r.raw[4] !== TYPE_RELEASE; })) throw new Error('Release samples need a zone with notes on that key.');
      if (!doc.head[0x30C + root]) throw new Error('This zone has no dampers (damper time 0); the Nord files only have release samples on damped keys.');
      if (!have.length) return addReleases(doc, root, count);
    }
    if (!have.length) throw new Error('This file has no samples of that set to copy settings from.');
    var km = keymap(doc), oldRoots = {}, zs = {}, k;
    doc.records.forEach(function (r) { oldRoots[r.zone] = 1; });
    have.forEach(function (r) { zs[r.zone] = 1; });
    var zones = Object.keys(zs).map(Number).sort(function (a, b) { return a - b; }), tz = km[root];
    if (!zs[tz]) {
      tz = zones[0];
      zones.forEach(function (q) { if (Math.abs(q - root) < Math.abs(tz - root) || (Math.abs(q - root) === Math.abs(tz - root) && q < tz)) tz = q; });
    }
    var tl = have.filter(function (r) { return r.zone === tz; }).sort(function (a, b) { return a.raw[5] - b.raw[5]; }), m = tl.length;
    var take = 0, made = [], prev = -1, i;
    doc.records.forEach(function (r) { take = Math.max(take, be32(r.raw, 110)); });
    for (i = 0; i < count; i++) {
      var t = tl[count > 1 ? Math.floor(i * (m - 1) / (count - 1) + 0.5) : 0];
      var rec = { uid: ++uidCounter, zone: root, raw: t.raw.slice(), audio: t.audio };
      rec.raw[5] = Math.min(255, Math.max(t.raw[5], prev + 1)); prev = rec.raw[5];
      put32(rec.raw, 110, ++take);
      made.push(rec);
    }
    if (type === TYPE_RELEASE && doc.head[0x30C + root] !== doc.head[0x30C + tz]) made.forEach(function (r) { releaseFields(doc, r, root); });
    Array.prototype.push.apply(doc.records, made);
    sortRecords(doc);
    var one = {}; one[root] = 1;
    fixFloors(doc, one); fixPartners(doc, one);
    if (!oldRoots[root]) {
      if (km[root] === 255) {
        for (i = 0; i < ZONE_TABLES.length; i++) {
          var off = ZONE_TABLES[i][0];
          if (off + root < TABLE_END && off + tz < TABLE_END) doc.head[off + root] = doc.head[off + tz];
        }
      }
      var nk = km.slice();
      for (k = 0; k <= 108; k++) {
        if (k - root > MAX_UP) continue;
        var cur = km[k], ok = cur !== 255 && oldRoots[cur] && k - cur <= MAX_UP;
        if (!ok || Math.abs(root - k) < Math.abs(cur - k)) nk[k] = root;
      }
      applyKeymap(doc, nk, one);
    }
    return made;
  }

  // Release samples by the rules of the Nord files (24,404 release records): only on damped keys;
  // v6: the 14 decay entries are equal, Q23 - 2^(17.356 - 0.1645 x damper time) (residual 0.05
  // octave); v5: no decay (1.0); +114 = damper time + 19, +115 = 52; +50 = att + 47 (v6) / 10 (v5);
  // first layer at att 15 (v6) / 3 (v5), last at 113 / 23.  Level: with the level field read as
  // an attenuation (the engine's level sum), the loudest release sits a fixed distance from the
  // zone's loudest note, +3.9 dB in v6 (per-file spread 0.3-4.3 dB, 200 zones) and -7.5 dB in v5.
  var REL = { v6: { a0: 15, a1: 113, p50: 47, gap: 3.9 }, v5: { a0: 3, a1: 23, p50: 10, below: 7.5 } };
  function releaseFields(doc, r, root) {
    var v = doc.head[0x30C + root], q = isV6(doc) ? Q23 - Math.round(Math.pow(2, 17.356 - 0.1645 * v)) : Q23;
    for (var i = 0; i < 14; i++) put32(r.raw, 54 + 4 * i, Math.max(1, q));
    r.raw[114] = Math.min(255, v + 19); r.raw[115] = 52;
  }
  /** count release records for the zone at root when the file has none to copy (no audio yet:
   *  import a WAV into each, then fitReleaseLevel). */
  function addReleases(doc, root, count) {
    var p = REL[isV6(doc) ? 'v6' : 'v5'], take = 0, made = [], i;
    doc.records.forEach(function (r) { take = Math.max(take, be32(r.raw, 110)); });
    for (i = 0; i < count; i++) {
      var raw = new Uint8Array(REC), att = count > 1 ? Math.floor(p.a0 + i * (p.a1 - p.a0) / (count - 1) + 0.5) : p.a0;
      raw[4] = TYPE_RELEASE; raw[5] = att;
      put16(raw, 50, att + p.p50); put32(raw, 110, ++take);
      var rec = { uid: ++uidCounter, zone: root, raw: raw, audio: new Uint8Array(0), synth: true };
      releaseFields(doc, rec, root);
      made.push(rec);
    }
    Array.prototype.push.apply(doc.records, made);
    sortRecords(doc);
    var one = {}; one[root] = 1;
    fixFloors(doc, one);
    return made;
  }
  function peakOf(doc, r) {
    var m = 0;
    decode(doc, r).forEach(function (c) { for (var i = 0; i < c.length; i++) { var v = c[i] < 0 ? -c[i] : c[i]; if (v > m) m = v; } });
    return m;
  }
  /** Level field of a release record made by addReleases: the usual distance from the zone's loudest note. */
  function fitReleaseLevel(doc, rec) {
    var notes = doc.records.filter(function (r) { return r.zone === rec.zone && r.raw[4] !== TYPE_RELEASE; }).sort(function (a, b) { return a.raw[5] - b.raw[5]; });
    if (!notes.length) return;
    var pn = peakOf(doc, notes[0]), pr = peakOf(doc, rec);
    if (!pn || !pr) return;
    var nDb = 20 * Math.log10(pn), rDb = 20 * Math.log10(pr), lv;
    if (isV6(doc)) lv = Math.floor((rDb - nDb + F.level(notes[0]) / 10 - REL.v6.gap) * 10 + 0.5);
    else lv = Math.floor(rDb - (nDb - F.level(notes[0]) - REL.v5.below) + 0.5);
    SET.level(rec, Math.max(-32768, Math.min(32767, lv)));
  }

  // Decay while looping (+46).  In the Nord files it follows the fade of the recording before
  // the loop (r = 0.76-0.97 per instrument), at 0.8-5.5 x that fade per instrument and 1.6 x in
  // the middle (15 files, 3,496 looped notes); deficits stay within 85-3504 (3-127 dB/s).
  var DECAY_MIN = 85, DECAY_MAX = 3504, DECAY_FACTOR = 1.6;
  /** Fade of the recording before its loop in dB/s: straight-line fit of the level in 50 ms
   *  windows over the last 1.5 s before the loop start; null without a loop or with < 0.2 s. */
  function measureDecay(doc, rec) {
    if (!F.loopLength(rec)) return null;
    var x = decode(doc, rec), ch = x.length, ls = F.loopStart(rec) + WARMUP, win = 1750;
    var a = Math.max(0, ls - 52500), n = Math.floor((ls - a) / win);
    if (n < 4) return null;
    var St = 0, Sd = 0, Stt = 0, Std = 0;
    for (var j = 0; j < n; j++) {
      var s = 0, i0 = a + j * win, i;
      if (ch === 2) { for (i = i0; i < i0 + win; i++) { var m = (x[0][i] + x[1][i]) / 2; s += m * m; } }
      else { for (i = i0; i < i0 + win; i++) s += x[0][i] * x[0][i]; }
      var db = 20 * Math.log10(Math.sqrt(s / win + 1e-9)), t = (j + 0.5) * win / SAMPLE_RATE;
      St += t; Sd += db; Stt += t * t; Std += t * db;
    }
    return -(n * Std - St * Sd) / (n * Stt - St * St);
  }
  /** +46 value for factor x the measured fade, within the range of the Nord files; null if unmeasurable. */
  function naturalDecay(doc, rec, factor) {
    var dbs = measureDecay(doc, rec);
    if (dbs === null) return null;
    var def = Q23 - dbsToQ23At(Math.max(0, dbs) * (factor === undefined ? DECAY_FACTOR : factor), SAMPLE_RATE);
    return Q23 - Math.max(DECAY_MIN, Math.min(DECAY_MAX, def));
  }
  /** Set +46 to q; with withTable the 14 decay-table deficits are scaled by the same ratio. */
  function setLoopDecay(rec, q, withTable) {
    var d0 = Q23 - F.decay(rec), d1 = Q23 - q;
    SET.decay(rec, q);
    if (withTable && d0 > 0) {
      var k = d1 / d0;
      SET.decayTable(rec, F.decayTable(rec).map(function (t) { return Math.max(1, Math.min(Q23, Q23 - Math.floor((Q23 - t) * k + 0.5))); }));
    }
  }

  // Seam results per audio buffer and loop/warm-up fields: a check decodes the whole sample, and
  // undo/redo keep the same buffers.
  var seamCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
  function seamKey(r) { return F.loopStart(r) + ',' + F.loopLength(r) + ',' + Array.prototype.join.call(r.raw.subarray(12, 28), '.'); }
  /** Cached seam result: true / false, or undefined when this sample has not been checked yet. */
  function seamKnown(r) {
    if (!F.loopLength(r) || !r.audio.length) return true;
    var c = seamCache && seamCache.get(r.audio);
    return c && c.key === seamKey(r) ? c.ok : undefined;
  }
  /** False if rec loops and the SEAM frames before its loop end differ from those before its loop start. */
  function seamOk(doc, rec) {
    var known = seamKnown(rec);
    if (known !== undefined) return known;
    var x = decode(doc, rec), s = WARMUP + F.loopStart(rec), e = s + F.loopLength(rec), ok = true;
    for (var c = 0; c < x.length && ok; c++) for (var i = 1; i <= SEAM; i++) if (x[c][s - i] !== x[c][e - i]) { ok = false; break; }
    if (seamCache) seamCache.set(rec.audio, { key: seamKey(rec), ok: ok });
    return ok;
  }
  /** True if rec's loop is shorter than any loop in the Nord files (or than its block allows). */
  function shortLoop(r) {
    var ll = F.loopLength(r);
    if (!ll || !r.audio.length) return false;
    return ll < LOOP_FLOOR || ll < LOOP_BLOCKS * (be32(r.raw, 40) - be32(r.raw, 36) + OVERLAP);
  }
  /** Looped records unlike any loop in the Nord files: a seam that differs (plays as noise on a
   *  Nord) or a loop that is too short.  cachedOnly: use only seams already checked (no decoding). */
  function loopProblems(doc, cachedOnly) {
    return doc.records.filter(function (r) {
      if (!F.loopLength(r) || !r.audio.length) return false;
      if (shortLoop(r)) return true;
      return cachedOnly ? seamKnown(r) === false : !seamOk(doc, r);
    });
  }
  /** Re-encode records with the seam copied and short loops repeated up to MIN_LOOP frames.
   *  Only the SEAM frames before the loop start can change; the loop itself sounds the same. */
  function fixLoops(doc, recs) {
    recs.forEach(function (r) { setAudio(doc, r, decode(doc, r), { start: F.loopStart(r), length: F.loopLength(r) }); });
    return recs.length;
  }

  /** Keys the Nord files never have: a zone played more than MAX_UP above its root, or a zone without samples. */
  function keyProblems(doc) {
    var has = {}, out = [];
    roots(doc).forEach(function (q) { has[q] = 1; });
    keymap(doc).forEach(function (z, k) { if (z !== 255 && (k - z > MAX_UP || !has[z])) out.push(k); });
    return out;
  }

  /** Give every key in keyProblems() the nearest zone that can play it, or no zone; returns the count. */
  function fixKeymap(doc) {
    var rs = roots(doc), bad = {}, list = keyProblems(doc);
    list.forEach(function (k) { bad[k] = 1; });
    applyKeymap(doc, keymap(doc).map(function (z, k) { return bad[k] ? zoneFor(rs, k) : z; }));
    return list.length;
  }

  /** Remove every record for which pred(record) is true; returns the number removed. */
  function remove(doc, pred) {
    var before = {}, hit = {}, hadPedal = false, n = 0;
    doc.records.forEach(function (r) {
      before[r.zone] = 1;
      if (pred(r)) { hit[r.zone] = 1; n++; }
      if (r.raw[4] === TYPE_PEDAL) hadPedal = true;
    });
    var kept = doc.records.filter(function (r) { return !pred(r); });
    if (!kept.length) throw new Error('That would remove every sample.');
    doc.records = kept;
    fixFloors(doc, hit);
    fixPartners(doc, hit);
    var after = {};
    kept.forEach(function (r) { after[r.zone] = 1; });
    if (Object.keys(after).length !== Object.keys(before).length) remapEmptyZones(doc);
    if (hadPedal && !kept.some(function (r) { return r.raw[4] === TYPE_PEDAL; })) doc.head[0x51F] = 0;
    return n;
  }

  function setAtt(doc, rec, att) {
    rec.raw[5] = att;
    sortRecords(doc);
    var z = {}; z[rec.zone] = 1;
    fixFloors(doc, z);
    fixPartners(doc, z);
  }

  // Layer positions for velocity layers built from scratch, spread like the Nord's own zones with
  // that many layers (15 files: 3-layer zones at 0, 6-8, 12-16 in v5 and 0, 25-30, 50-59 in v6;
  // more layers spread a little wider).  In v5 a layer's position is its level in dB below the
  // loudest layer; the Nord switches layers about halfway between two positions.
  var LAYER_SPAN = { v5: [0, 0, 11, 13, 15, 17, 20, 22, 24, 25], v6: [0, 0, 49, 55, 70, 75, 80, 90, 95, 100] };
  function layerPositions(doc, n) {
    var s = LAYER_SPAN[isV6(doc) ? 'v6' : 'v5'], span = s[Math.min(n, s.length - 1)], out = [];
    for (var i = 0; i < n; i++) out.push(n > 1 ? Math.floor(i * span / (n - 1) + 0.5) : 0);
    return out;
  }
  /** Give the layers of one zone and set (recs, loudest first) the positions of layerPositions; in
   *  v5 also level fields that make every layer play its position in dB below the loudest, which
   *  is how the Nord files keep them (peak + level - att constant per zone).  Returns the positions. */
  function spaceLayers(doc, recs) {
    var pos = layerPositions(doc, recs.length);
    recs.forEach(function (r, i) { r.raw[5] = pos[i]; });
    if (!isV6(doc) && recs.length > 1) {
      var p0 = peakOf(doc, recs[0]);
      if (p0) {
        var d0 = 20 * Math.log10(p0), l0 = F.level(recs[0]);
        recs.forEach(function (r, i) {
          var pk = i ? peakOf(doc, r) : 0;
          if (pk) SET.level(r, Math.max(-32768, Math.min(32767, Math.floor(l0 + pos[i] - pos[0] + 20 * Math.log10(pk) - d0 + 0.5))));
        });
      }
    }
    sortRecords(doc);
    var z = {}; recs.forEach(function (r) { z[r.zone] = 1; });
    fixFloors(doc, z); fixPartners(doc, z);
    return pos;
  }

  /** Assemble the file: layout, offsets, zero padding, checksums. */
  function toBytes(doc) {
    sortRecords(doc);
    var R = doc.R, B = doc.blockSize, recs = doc.records, n = recs.length;
    var head = doc.head.slice();
    put16(head, 0x620, n);
    var counts = new Array(128).fill(0);
    recs.forEach(function (r) { counts[r.zone]++; });
    for (var k = 0; k < 128; k++) put16(head, 0x622 + 2 * k, counts[k]);
    var dirEnd = HDR + REC * n;
    var first = dirEnd + (((-(dirEnd + ALIGN_BIAS)) % B) + B) % B;
    var audioLen = 0;
    recs.forEach(function (r) {
      if (r.audio.length !== be16(r.raw, 10) * B) throw new Error('Sample audio does not match its block count.');
      audioLen += r.audio.length;
    });
    var tail = doc.fmt === 0 ? 2 : 0;
    var total = R + first + audioLen + tail, out = new Uint8Array(total);
    out.set(doc.cbin, 0);
    out.set(head, R);
    var off = first, pos = R + first;
    recs.forEach(function (r, i) {
      put32(r.raw, 0, off);
      out.set(r.raw, R + HDR + i * REC);
      out.set(r.audio, pos);
      off += r.audio.length; pos += r.audio.length;
    });
    var end = total - tail, sum = 0;
    for (var i = R + 0x0A; i < end; i++) sum += out[i];
    put32(out, R + 6, sum % 4294967296);
    if (doc.fmt === 1) putLe32(out, 0x18, NPNO.crc32Update(0, out.subarray(R)));
    else { var c = crc16(out, total - 2); out[total - 2] = c & 0xFF; out[total - 1] = c >> 8; }
    return out;
  }

  // ------------------------------------------------------------ audio
  /** -> array of Float64Array per channel: 4 warm-up frames + stream (integer values). */
  function decode(doc, rec) {
    return NPNO.decodeRecord(rec.audio, doc.channels, doc.blockSize, F.warmup(rec), F.length(rec) + WARMUP);
  }

  function levelTag(sig, s, Fn) {
    var pk = 0;
    for (var c = 0; c < sig.length; c++) {
      var x = sig[c];
      for (var i = s; i < s + Fn; i++) { var v = x[i] < 0 ? -x[i] : x[i]; if (v > pk) pk = v; }
    }
    if (pk === 0) return 100;
    return Math.min(99, Math.max(0, Math.floor(20 * Math.log10(8192 / pk) + 0.5)));
  }

  /** Encode sig (array per channel: warm-up + stream + continuation) into blocks until the
   *  stream length reaches target.  -> { blocks: [Uint8Array], starts: [...] }. */
  function encode(sig, ch, B, target) {
    var bits = Math.floor((B - 2) * 8 / ch), n = sig[0].length;
    var blocks = [], starts = [0], s = WARMUP;
    var r = [], pmx = new Float64Array(bits), pmn = new Float64Array(bits);
    for (var o = 0; o < 5; o++) { r.push([]); for (var c = 0; c < ch; c++) r[o].push(new Float64Array(bits)); }
    while (starts[starts.length - 1] < target) {
      var avail = Math.min(bits, n - s), best = null;
      if (avail <= OVERLAP) throw new Error('Cannot encode: audio too short.');
      for (o = 0; o < 5; o++) {
        // residuals are computed lazily, only as far as a width test needs them
        var done = 0, hi = -Infinity, lo = Infinity;
        for (var w = 1; w < 32; w++) {
          var Fn = Math.floor(bits / w);
          if (Fn > avail) continue;
          var lim = POW2[w - 1], fits;
          if (done >= Fn) fits = pmn[Fn - 1] >= -lim && pmx[Fn - 1] <= lim - 1;
          else if (done > 0 && (lo < -lim || hi > lim - 1)) fits = false;
          else {
            fits = true;
            while (done < Fn) {
              var i = done, j = s + i;
              for (c = 0; c < ch; c++) {
                var x = sig[c], v;
                if (o === 0) v = x[j];
                else if (o === 1) v = x[j] - x[j - 1];
                else if (o === 2) v = x[j] - 2 * x[j - 1] + x[j - 2];
                else if (o === 3) v = x[j] - 3 * x[j - 1] + 3 * x[j - 2] - x[j - 3];
                else v = x[j] - 4 * x[j - 1] + 6 * x[j - 2] - 4 * x[j - 3] + x[j - 4];
                r[o][c][i] = v;
                if (v > hi) hi = v;
                if (v < lo) lo = v;
              }
              pmx[i] = hi; pmn[i] = lo; done++;
              if (lo < -lim || hi > lim - 1) { fits = false; break; }
            }
          }
          if (fits) { if (!best || w < best.w) best = { o: o, w: w, F: Fn }; break; }
        }
      }
      if (!best) throw new Error('Cannot encode block (audio too short).');
      var blk = new Uint8Array(B), wv = POW2[best.w], wp = 2, acc = 0, nb = 0, rr = r[best.o];
      blk[0] = levelTag(sig, s, best.F);
      blk[1] = (best.o << 5) | best.w;
      for (i = 0; i < best.F; i++) {
        for (c = 0; c < ch; c++) {
          var val = rr[c][i];
          acc += (val < 0 ? val + wv : val) * POW2[nb];
          nb += best.w;
          while (nb >= 16) {
            var word = acc % 65536;
            blk[wp++] = word >> 8; blk[wp++] = word & 0xFF;
            acc = (acc - word) / 65536; nb -= 16;
          }
        }
      }
      if (nb > 0) { blk[wp++] = acc >> 8; blk[wp++] = acc & 0xFF; }
      blocks.push(blk);
      s += best.F - OVERLAP;
      starts.push(starts[starts.length - 1] + best.F - OVERLAP);
    }
    return { blocks: blocks, starts: starts };
  }

  /** Replace a record's audio.  pcm: array per channel (integer values) incl. the 4 warm-up
   *  frames; loop: { start, length } on the stream timeline, or null.  Returns the length. */
  function setAudio(doc, rec, pcm, loop) {
    var ch = doc.channels, B = doc.blockSize, bits = Math.floor((B - 2) * 8 / ch);
    if (pcm.length !== ch || pcm[0].length < WARMUP + 1) throw new Error('Wrong channel count or empty audio.');
    var n = pcm[0].length, sig, target, ls = 0, ll = 0, c, i, enc;
    if (loop) {
      ls = loop.start;
      var p = loop.length, m = Math.max(1, Math.ceil(MIN_LOOP / p));
      if (p < 1 || ls < 0 || WARMUP + ls + p > n) throw new Error('Loop lies outside the audio.');
      // A loop shorter than MIN_LOOP frames (or than the block it starts in) is repeated m times:
      // the same sound, but a loop as long as those in the Nord files.
      for (var tries = 0; tries < 4; tries++) {
        ll = m * p;
        var body = WARMUP + ls + p, ext = (m - 1) * p + LOOKAHEAD + bits + OVERLAP;
        sig = [];
        for (c = 0; c < ch; c++) {
          var a = new Float64Array(body + ext);
          for (i = 0; i < body; i++) a[i] = clip16(pcm[c][i]);
          for (i = 1; i <= SEAM; i++) a[WARMUP + ls - i] = a[WARMUP + ls + (((p - i) % p) + p) % p];   // the frames before the loop start = the loop's last frames
          for (i = 0; i < ext; i++) a[body + i] = a[WARMUP + ls + (i % p)];
          sig.push(a);
        }
        target = ls + ll + LOOKAHEAD;
        enc = encode(sig, ch, B, target);
        var kk = 0;
        for (i = 0; i < enc.blocks.length; i++) if (enc.starts[i] <= ls) kk = i;
        var fk = enc.starts[kk + 1] - enc.starts[kk] + OVERLAP;
        if (ll >= fk) break;
        m = Math.ceil(fk / p);
      }
    } else {
      sig = [];
      for (c = 0; c < ch; c++) {
        var b = new Float64Array(n + bits + OVERLAP);
        for (i = 0; i < n; i++) b[i] = clip16(pcm[c][i]);
        sig.push(b);
      }
      target = n - WARMUP;
      enc = encode(sig, ch, B, target);
    }
    var length = enc.starts[enc.starts.length - 1];
    var audio = new Uint8Array(enc.blocks.length * B);
    enc.blocks.forEach(function (blk, k) { audio.set(blk, k * B); });
    rec.audio = audio;
    put16(rec.raw, 10, enc.blocks.length);
    put32(rec.raw, 6, length);
    for (i = 0; i < 8; i++) {
      var cc = i >> 2, v = cc < ch ? sig[cc][i & 3] : 0;
      put16(rec.raw, 12 + 2 * i, v);
    }
    put32(rec.raw, 28, ls); put32(rec.raw, 32, ll);
    if (ll) {
      var k = 0;
      for (i = 0; i < enc.blocks.length; i++) if (enc.starts[i] <= ls) k = i;
      put32(rec.raw, 36, enc.starts[k]); put32(rec.raw, 40, enc.starts[k + 1]); put16(rec.raw, 44, k);
    } else { put32(rec.raw, 36, 0); put32(rec.raw, 40, 0); put16(rec.raw, 44, 0); }
    return length;
  }
  function clip16(v) { return v < -32768 ? -32768 : (v > 32767 ? 32767 : v); }

  // ------------------------------------------------------------ WAV import
  function parseWav(bytes) {
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    function tag(o) { return String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]); }
    if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Not a WAV file.');
    var pos = 12, fmt = null, data = null, smpl = null;
    while (pos + 8 <= bytes.length) {
      var id = tag(pos), n = dv.getUint32(pos + 4, true), body = [pos + 8, Math.min(bytes.length, pos + 8 + n)];
      if (id === 'fmt ') fmt = body; else if (id === 'data') data = body; else if (id === 'smpl') smpl = body;
      pos += 8 + n + (n & 1);
    }
    if (!fmt || !data) throw new Error('WAV file without fmt or data chunk.');
    var ftag = dv.getUint16(fmt[0], true), ch = dv.getUint16(fmt[0] + 2, true), rate = dv.getUint32(fmt[0] + 4, true);
    var bitsPer = dv.getUint16(fmt[0] + 14, true);
    if (ftag === 0xFFFE && fmt[1] - fmt[0] >= 26) ftag = dv.getUint16(fmt[0] + 24, true);
    var bps = bitsPer >> 3, frames = Math.floor((data[1] - data[0]) / (bps * ch)), x = [], c, i;
    if (!ch || !frames) throw new Error('Empty WAV file.');
    for (c = 0; c < ch; c++) x.push(new Float64Array(frames));
    var o = data[0];
    for (i = 0; i < frames; i++) {
      for (c = 0; c < ch; c++, o += bps) {
        var v;
        if (ftag === 3 && bitsPer === 32) v = dv.getFloat32(o, true);
        else if (ftag === 3 && bitsPer === 64) v = dv.getFloat64(o, true);
        else if (ftag === 1 && bitsPer === 8) v = (bytes[o] - 128) / 128;
        else if (ftag === 1 && bitsPer === 16) v = dv.getInt16(o, true) / 32768;
        else if (ftag === 1 && bitsPer === 24) {
          var u = bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16);
          v = (u >= 8388608 ? u - 16777216 : u) / 8388608;
        } else if (ftag === 1 && bitsPer === 32) v = dv.getInt32(o, true) / 2147483648;
        else throw new Error('Unsupported WAV format (' + bitsPer + ' bit, type ' + ftag + ').');
        x[c][i] = v;
      }
    }
    var loop = null, unity = null, fraction = 0;
    if (smpl && smpl[1] - smpl[0] >= 36) {
      unity = dv.getUint32(smpl[0] + 12, true);
      fraction = dv.getUint32(smpl[0] + 16, true) / 4294967296;
      if (dv.getUint32(smpl[0] + 28, true) >= 1 && smpl[1] - smpl[0] >= 60) {
        var a = dv.getUint32(smpl[0] + 44, true), b = dv.getUint32(smpl[0] + 48, true);
        if (a < b && b < frames) loop = [a, b];
      }
      if (unity > 127) unity = null;
    }
    return { rate: rate, channels: ch, frames: frames, x: x, loop: loop, unity: unity, fraction: fraction };
  }

  /** Replace rec's audio with a parsed WAV (see npnoedit.import_audio). */
  function importAudio(doc, rec, wav, opts) {
    opts = opts || {};
    var level = opts.level || 'peak', gainDb = opts.gainDb || 0, useLoop = opts.useLoop !== false;
    var transpose = opts.transpose || 0, ch = doc.channels, x = wav.x, i, c;
    if (x.length === 1 && ch === 2) x = [x[0], x[0]];
    else if (x.length >= 2 && ch === 1) {
      var m = new Float64Array(x[0].length);
      for (i = 0; i < m.length; i++) m[i] = (x[0][i] + x[1][i]) / 2;
      x = [m];
    } else x = x.slice(0, ch);
    var loop = useLoop ? wav.loop : null;
    var srIn = transpose ? wav.rate * Math.pow(2, transpose / 12) : wav.rate;
    var y, k0 = null, nl = null, cents = 0;
    if (loop) {
      var a = loop[0], b = loop[1], ll = b - a + 1;
      x = x.map(function (xc) {
        var e = new Float64Array(b + 1 + 64);
        e.set(xc.subarray(0, b + 1), 0);
        for (var j = 0; j < 64; j++) e[b + 1 + j] = xc[a + (j % ll)];
        return e;
      });
      var rs = NPNO.resampleLooped(x, srIn, SAMPLE_RATE, a, ll);
      k0 = rs.loopStart; nl = rs.loopLength; cents = rs.cents;
      y = rs.y.map(function (yc) { return yc.subarray(0, k0 + nl); });
      if (k0 < WARMUP) {
        var mm = Math.ceil((WARMUP - k0) / nl);
        y = y.map(function (yc) {
          var e2 = new Float64Array(k0 + nl + mm * nl);
          e2.set(yc, 0);
          for (var j = 0; j < mm * nl; j++) e2[k0 + nl + j] = yc[k0 + (j % nl)];
          return e2;
        });
        k0 += mm * nl;
      }
    } else {
      var rs2 = NPNO.resampleLooped(x, srIn, SAMPLE_RATE);
      y = rs2.y; cents = rs2.cents;
    }
    var target = PEAK;
    if (level === 'peak') {
      var old = decode(doc, rec), op = 0;
      old.forEach(function (oc) { for (var j = 0; j < oc.length; j++) { var v = oc[j] < 0 ? -oc[j] : oc[j]; if (v > op) op = v; } });
      target = op ? op : PEAK;
    }
    var pk = 0;
    y.forEach(function (yc) { for (var j = 0; j < yc.length; j++) { var v = yc[j] < 0 ? -yc[j] : yc[j]; if (v > pk) pk = v; } });
    var scale = (level === 'peak' && pk > 0 ? target / pk : PEAK) * (gainDb ? Math.pow(10, gainDb / 20) : 1);
    var clipped = 0, pcm = [], peak = 0;
    for (c = 0; c < y.length; c++) {
      var out = new Float64Array(y[c].length);
      for (i = 0; i < out.length; i++) {
        var q = roundHalfEven(y[c][i] * scale);
        if (q > 32767 || q < -32767) { clipped++; q = q > 0 ? 32767 : -32767; }
        out[i] = q;
        if ((q < 0 ? -q : q) > peak) peak = q < 0 ? -q : q;
      }
      pcm.push(out);
    }
    var length = setAudio(doc, rec, pcm, loop ? { start: k0 - WARMUP, length: nl } : null);
    return { length: length, cents: cents, clipped: clipped, peak: peak, loopRepeats: loop ? F.loopLength(rec) / nl : 0 };
  }

  // ------------------------------------------------------------ WAV export
  /** 16-bit WAV at 35 kHz with a smpl chunk (root key, loop). pcm includes the warm-up frames. */
  function wavBytes(pcm, root, loop) {
    var ch = pcm.length, n = pcm[0].length, data = n * ch * 2;
    var smpl = 36 + (loop ? 24 : 0), total = 12 + 24 + 8 + smpl + 8 + data;
    var b = new Uint8Array(total), dv = new DataView(b.buffer), o = 0;
    function tag(s) { for (var i = 0; i < 4; i++) b[o + i] = s.charCodeAt(i); o += 4; }
    function u32(v) { dv.setUint32(o, v, true); o += 4; }
    function u16(v) { dv.setUint16(o, v, true); o += 2; }
    tag('RIFF'); u32(total - 8); tag('WAVE');
    tag('fmt '); u32(16); u16(1); u16(ch); u32(SAMPLE_RATE); u32(SAMPLE_RATE * ch * 2); u16(ch * 2); u16(16);
    tag('smpl'); u32(smpl); u32(0); u32(0); u32(Math.round(1e9 / SAMPLE_RATE)); u32(root); u32(0); u32(0); u32(0);
    u32(loop ? 1 : 0); u32(0);
    if (loop) { u32(0); u32(0); u32(WARMUP + loop.start); u32(WARMUP + loop.start + loop.length - 1); u32(0); u32(0); }
    tag('data'); u32(data);
    for (var i = 0; i < n; i++) for (var c = 0; c < ch; c++) { dv.setInt16(o, clip16(pcm[c][i]), true); o += 2; }
    return b;
  }

  // ------------------------------------------------------------ example instrument
  /** A small synthetic piano (mono, v6 layout) so the editor has something to show before a file
   *  is opened.  Not meant for a Nord. */
  function example() {
    var R = 0x2C, cbin = new Uint8Array(R), head = new Uint8Array(HDR), i, k;
    'CBIN'.split('').forEach(function (ch, j) { cbin[j] = ch.charCodeAt(0); });
    cbin[4] = 1; 'npno'.split('').forEach(function (ch, j) { cbin[8 + j] = ch.charCodeAt(0); });
    for (i = 0x0C; i < 0x14; i++) cbin[i] = 0xFF;
    cbin[0x14] = 630 & 0xFF; cbin[0x15] = 630 >> 8;
    'CNSP'.split('').forEach(function (ch, j) { head[j] = ch.charCodeAt(0); });
    put16(head, 4, 0x0464); put16(head, 0x16, 0x0464); put16(head, 0x61C, 0x0464); put16(head, 0x61E, 1);
    head[0x18] = 5; head[0x19] = 1; head[0x1A] = 3; head[0x1B] = 2;
    var doc = { R: R, cbin: cbin, fmt: 1, version: 630, head: head, records: [], channels: 1, blockSize: 1022 };
    setText(doc, 0x1C, 'Example Piano#Demo      Sml'); setText(doc, 0x3C, 'Example Piano'); setText(doc, 0x5C, 'Demo');
    var roots = [36, 48, 60, 72, 84, 96, 107];
    for (k = 0; k < 128; k++) {                 // laid out like the Nord files: one value per zone
      var z = k <= 108 ? zoneFor(roots, k) : 255, damped = z < 100;
      head[0x8C + k] = z;
      if (z === 255) { for (i = 0; i < ZONE_TABLES.length; i++) if (ZONE_TABLES[i][0] + k < TABLE_END) head[ZONE_TABLES[i][0] + k] = ZONE_TABLES[i][1]; continue; }
      head[0x20C + k] = 50 - Math.round((z - 21) / 6);
      head[0x28C + k] = damped ? 240 : 0;
      head[0x30C + k] = damped ? 40 - Math.round((z - 21) / 8) : 0;
      head[0x520 + k] = head[0x30C + k];
      head[0x5A2 + k] = damped ? 256 - 60 : 0;
      head[0x49D + k] = Math.max(10, 80 - Math.round((z - 21) * 0.7));
    }
    head[0x40D] = 98; head[0x40F] = 108;
    var take = 1, atts = [0, 50, 100];
    roots.forEach(function (rt) {
      var f0 = 440 * Math.pow(2, (rt - 69) / 12), secs = 1.9 - 1.1 * (rt - 33) / 60;
      atts.forEach(function (att, j) {
        var raw = new Uint8Array(REC);
        raw[4] = TYPE_NOTE; raw[5] = att;
        var rec = { uid: ++uidCounter, zone: rt, raw: raw, audio: new Uint8Array(0) };
        var n = Math.round(secs * SAMPLE_RATE), amp = PEAK * Math.pow(10, -j * 6 / 20), x = new Float64Array(n);
        var period = SAMPLE_RATE / f0, ll = Math.max(1, Math.round(Math.round(0.25 * SAMPLE_RATE / period) * period));
        var ls = n - ll - 4 - 200;
        for (i = 0; i < n; i++) {
          var t = i / SAMPLE_RATE, env = Math.exp(-t * (1.2 + (rt - 33) / 20)), hb = 0.35 / (1 + j);
          var idx = i < WARMUP + ls + ll ? i : WARMUP + ls + ((i - WARMUP - ls) % ll);
          var tt = idx / SAMPLE_RATE, e2 = idx < WARMUP + ls ? env : Math.exp(-(WARMUP + ls) / SAMPLE_RATE * (1.2 + (rt - 33) / 20));
          x[i] = roundHalfEven(amp * (idx < WARMUP + ls ? env : e2) * (0.75 * Math.sin(2 * Math.PI * f0 * tt) + hb * Math.sin(4 * Math.PI * f0 * tt + 0.4)));
        }
        setAudio(doc, rec, [x], { start: ls, length: ll });
        put32(raw, 46, Q23 - Math.round(80 + (rt - 21) * 6 + j * 4));
        var d0 = 60 + (rt - 21) / 2;
        for (i = 0; i < 14; i++) put32(raw, 54 + 4 * i, Q23 - Math.round(d0 * Math.pow(2, -i / 12)));
        put16(raw, 50, att); put16(raw, 52, 30 - j * 60); put32(raw, 110, take++);
        raw[114] = head[0x20C + rt]; raw[115] = raw[114] + 5;
        doc.records.push(rec);
      });
      var rraw = new Uint8Array(REC);
      rraw[4] = TYPE_RELEASE; rraw[5] = 20;
      var rrec = { uid: ++uidCounter, zone: rt, raw: rraw, audio: new Uint8Array(0) };
      var nr = Math.round(0.35 * SAMPLE_RATE), y = new Float64Array(nr), seed = rt * 7919;
      for (i = 0; i < nr; i++) {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        y[i] = roundHalfEven(PEAK * 0.25 * Math.exp(-i / SAMPLE_RATE * 18) * ((seed / 2147483648) * 2 - 1));
      }
      setAudio(doc, rrec, [y], null);
      put16(rraw, 52, -50); put32(rraw, 110, take++); rraw[114] = 59; rraw[115] = 52;
      for (i = 0; i < 14; i++) put32(rraw, 54 + 4 * i, Q23 - 2000);
      doc.records.push(rrec);
    });
    sortRecords(doc);
    fixFloors(doc, null);
    return doc;
  }

  /** File name for a saved document: display name without the model part, plus the version. */
  function fileName(doc) {
    var dn = text(doc, 0x1C, 32), base = dn, size = '';
    if (dn.indexOf('#') >= 0) {
      var rest = dn.slice(dn.indexOf('#') + 1).trim().split(/\s+/);
      base = dn.slice(0, dn.indexOf('#'));
      if (['Sml', 'Med', 'Lrg', 'XL'].indexOf(rest[rest.length - 1]) >= 0) size = rest[rest.length - 1];
    }
    var name = (base.trim() + ' ' + size).trim().replace(/\s+/g, ' ').replace(/[\/\\:*?"<>|]/g, '-') || 'Piano';
    return name + ' ' + (doc.version / 100).toFixed(1) + '.npno';
  }

  /** Snapshot for undo: header bytes and records (audio arrays are never changed in place). */
  function snapshot(doc) {
    return { head: doc.head.slice(), cbin: doc.cbin.slice(),
      recs: doc.records.map(function (r) { return { uid: r.uid, zone: r.zone, raw: r.raw.slice(), audio: r.audio }; }) };
  }
  function restore(doc, s) {
    doc.head = s.head.slice(); doc.cbin = s.cbin.slice();
    doc.records = s.recs.map(function (r) { return { uid: r.uid, zone: r.zone, raw: r.raw.slice(), audio: r.audio }; });
  }

  /** Copy a record as a new layer of the same zone and set (new take number, same audio). */
  function duplicate(doc, rec) {
    var maxTake = 0;
    doc.records.forEach(function (r) { maxTake = Math.max(maxTake, be32(r.raw, 110)); });
    var copy = { uid: ++uidCounter, zone: rec.zone, raw: rec.raw.slice(), audio: rec.audio };
    put32(copy.raw, 110, maxTake + 1);
    copy.raw[5] = Math.min(255, rec.raw[5] + 1);
    doc.records.push(copy);
    sortRecords(doc);
    var z = {}; z[rec.zone] = 1;
    fixFloors(doc, z); fixPartners(doc, z);
    return copy;
  }

  // ------------------------------------------------------------ units
  // decay multipliers <-> dB per second at the engine's 22,050 updates a second
  function q23ToDbs(q) { return q ? -20 * Math.log10(q / Q23) * ENV_RATE : 0; }
  function dbsToQ23At(dbs, rate) { return Math.max(1, Math.min(Q23, Math.round(Q23 * Math.pow(10, -dbs / (20 * rate))))); }
  function dbsToQ23(dbs) { return dbsToQ23At(dbs, ENV_RATE); }

  return {
    REC: REC, HDR: HDR, WARMUP: WARMUP, SAMPLE_RATE: SAMPLE_RATE, ENV_RATE: ENV_RATE, PEAK: PEAK, LOOKAHEAD: LOOKAHEAD, Q23: Q23,
    TYPE_NOTE: TYPE_NOTE, TYPE_PEDAL: TYPE_PEDAL, TYPE_RELEASE: TYPE_RELEASE,
    open: open, toBytes: toBytes, isV6: isV6, keymap: keymap, setKeymap: setKeymap, table: table, setTable: setTable,
    text: text, setText: setText, sortRecords: sortRecords, fixFloors: fixFloors, fixPartners: fixPartners,
    roots: roots, remapEmptyZones: remapEmptyZones, remove: remove, setAtt: setAtt, F: F, SET: SET,
    MAX_UP: MAX_UP, zoneFor: zoneFor, applyKeymap: applyKeymap, keyProblems: keyProblems, fixKeymap: fixKeymap, addZone: addZone,
    layerPositions: layerPositions, spaceLayers: spaceLayers,
    loopProblems: loopProblems, fixLoops: fixLoops, lengthenLoops: fixLoops, seamOk: seamOk, seamKnown: seamKnown, shortLoop: shortLoop,
    SEAM: SEAM, MIN_LOOP: MIN_LOOP,
    fitReleaseLevel: fitReleaseLevel, measureDecay: measureDecay, naturalDecay: naturalDecay, setLoopDecay: setLoopDecay,
    DECAY_FACTOR: DECAY_FACTOR, DECAY_MIN: DECAY_MIN, DECAY_MAX: DECAY_MAX,
    decode: decode, encode: encode, setAudio: setAudio, parseWav: parseWav, importAudio: importAudio, wavBytes: wavBytes,
    example: example, fileName: fileName, snapshot: snapshot, restore: restore, duplicate: duplicate,
    q23ToDbs: q23ToDbs, dbsToQ23: dbsToQ23, crc16: crc16, be16: be16, be32: be32, bes16: bes16, put16: put16, put32: put32
  };
})(typeof NPNO !== 'undefined' ? NPNO : require('./npno_core.js'));
if (typeof module !== 'undefined' && module.exports) module.exports = NPNOEDIT;
