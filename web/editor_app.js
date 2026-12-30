(function () {
  'use strict';
  var E = NPNOEDIT, C = NPNO;
  var $ = function (id) { return document.getElementById(id); };
  var hosted = !!(window.claude && typeof window.claude.use === 'function');
  var downloads = null;
  var downloadsP = hosted ? window.claude.use('downloads').catch(function () { return null; }) : Promise.resolve(null);

  var SETS = [
    { type: 0, label: 'Notes, pedal up', short: 'Pedal up', color: 'var(--set-up)' },
    { type: 1, label: 'Notes, pedal down', short: 'Pedal down', color: 'var(--set-down)' },
    { type: 2, label: 'Key-release samples', short: 'Release', color: 'var(--set-rel)' }
  ];
  var SIZES = ['', 'Sml', 'Med', 'Lrg', 'XL'];
  var TABLES = [
    { id: 'tune', off: 0x18C, signed: true, name: 'Tuning', unit: 'cents', conf: 'strong',
      desc: 'Pitch correction per key in cents. The Nord adds it to the sample of the key’s zone. v5 files store it with the opposite sign; the editor shows the value as played.' },
    { id: 'dtime', off: 0x30C, name: 'Damper time', unit: '', conf: 'strong',
      desc: 'How fast a note dies when the key is released, on a log scale: +6 is about twice as slow. 0 on keys without dampers. The release samples carry the matching decay.' },
    { id: 'damp', off: 0x28C, name: 'Damper amount', unit: '', conf: 'strong',
      desc: 'Damper parameter: about 227–252 on damped keys, 0 on keys without dampers. One value per zone in the Nord files; exact role unknown.' },
    { id: 'keymap', off: 0x8C, name: 'Key map', unit: '', conf: 'verified',
      desc: 'Which zone each key plays. A zone is one sampled root key with its velocity layers. Keys play it transposed: any distance down, but at most one semitone up, as in every Nord file (a Nord froze on a file that went further). A key that gets another zone also takes that zone’s values in the other tables.' },
    { id: 't20c', off: 0x20C, name: 'Time value (R+0x20C)', unit: '', conf: 'unknown',
      desc: '35–50 on pianos, falling with pitch; copied into every note record. Role unknown.' },
    { id: 't520', off: 0x520, signed: true, name: 'Damper time copy (R+0x520)', unit: '', conf: 'strong', desc: 'Usually identical to the damper time.' },
    { id: 't5a2', off: 0x5A2, signed: true, name: 'Damper value (R+0x5A2)', unit: '', conf: 'unknown', desc: '−14 to −120 on damped keys, 0 above them. Role unknown.' },
    { id: 't10c', off: 0x10C, signed: true, name: 'Zone value (R+0x10C)', unit: '', conf: 'unknown', desc: 'Usually one value per zone; zero for most digital sources. Role unknown.' },
    { id: 't49d', off: 0x49D, name: 'Curve (R+0x49D)', unit: '', conf: 'unknown', desc: 'A smooth curve falling about 0.7 per key on acoustic pianos, 30 on electric pianos. Read elsewhere as a damper cut-off curve.' },
    { id: 't41c', off: 0x41C, name: 'Key ranges (R+0x41C)', unit: '', conf: 'unknown', desc: '0, 127 or 128 per key. Role unknown.' },
    { id: 't38c', off: 0x38C, name: 'R+0x38C', unit: '', conf: '', desc: 'Always 0 in the Nord files.' }
  ];
  var HEADER_FIELDS = [
    { off: 0x19, name: 'Model index', desc: 'Model number within the category.', conf: 'likely' },
    { off: 0x1A, name: 'Minor version digit', desc: 'The 3 of version 6.3.', conf: 'verified' },
    { off: 0x88, name: 'Feature flags 1', desc: 'Byte 0x88: always 0.', conf: '' },
    { off: 0x89, name: 'Feature flags 2', desc: '1 on v6 acoustic pianos, 2 on tine EPs, Wurlitzer 1 and Marimba.', conf: 'unknown' },
    { off: 0x8A, name: 'Feature flags 3', desc: '2 on electric pianos and Wurlitzers.', conf: 'unknown' },
    { off: 0x8B, name: 'Feature flags 4', desc: '2 on electric pianos, Wurlitzers and Clavinet.', conf: 'unknown' },
    { off: 0x40C, name: 'Instrument constant', desc: 'Same for every size of a piano (−80…+119). Read elsewhere as a global level in 0.1 dB; unconfirmed.', conf: 'unknown', signed: true },
    { off: 0x40E, name: 'Value 0x40E', desc: '9…29 per instrument.', conf: 'unknown' },
    { off: 0x40F, name: 'Highest mapped key', desc: 'Kept up to date when the key map changes.', conf: 'likely' },
    { off: 0x410, name: 'Value 0x410', desc: '0 or 1.', conf: 'unknown' },
    { off: 0x49C, name: 'Value 0x49C', desc: '0 on pianos, 2 on EPs, Wurlitzer and Clavinet.', conf: 'unknown' },
    { off: 0x51D, name: 'Flags 0x51D', desc: 'Unknown.', conf: 'unknown' },
    { off: 0x51E, name: 'Flags 0x51E', desc: 'Unknown.', conf: 'unknown' }
  ];

  var S = { doc: null, example: false, file: null, orig: null, undo: [], redo: [], log: [], sel: null, tab: 'inst',
    table: 'tune', ksel: null, wave: null, loopEdit: null, model: null, stale: {},
    imp: { rows: [], octave: 'c3', level: 'peak', gain: 0, loops: true, tune: true, order: 'loud', between: 'new', setMode: 'auto',
      decay: 'measure', decayFactor: E.DECAY_FACTOR, running: false },
    bulk: { set: 'all', lo: null, hi: null, withTab: true } };
  var nextRow = 1;

  // ------------------------------------------------------------- helpers
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; })
      .replace(/[^\x00-\x7f]/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; });
  }
  var NN = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  function noteY(k) { return NN[k % 12] + (Math.floor(k / 12) - 2); }
  function mb(n) { return (n / 1e6).toFixed(n >= 1e8 ? 0 : 1) + ' MB'; }
  function fmtSec(v) { return v.toFixed(v < 10 ? 2 : 1) + ' s'; }
  function fmtDb(v) { return (v > 0.05 ? '+' : (v < -0.05 ? '−' : '')) + Math.abs(v).toFixed(1) + ' dB'; }
  function signed(v) { return (v > 0 ? '+' : (v < 0 ? '−' : '')) + Math.abs(v); }
  function plural(n, w) { return n + ' ' + w + (n === 1 ? '' : 's'); }
  function keyRanges(keys) {          // [93, 94, 95, 108] -> 'A6–B6, C8'
    var out = [], i = 0;
    while (i < keys.length) {
      var j = i;
      while (j + 1 < keys.length && keys[j + 1] === keys[j] + 1) j++;
      out.push(noteY(keys[i]) + (j > i ? '–' + noteY(keys[j]) : ''));
      i = j + 1;
    }
    return out.join(', ');
  }
  function v6() { return E.isV6(S.doc); }
  // the level field is an attenuation: v6 in 0.1 dB, v5 in whole dB (the engine's level sum, see FORMAT.md)
  function levelDb(r) { var v = E.F.level(r); return v6() ? -v / 10 : -v; }
  function levelRaw(db) { var v = v6() ? Math.round(-db * 10) : Math.round(-db); return Math.max(-32768, Math.min(32767, v)); }
  function tuneCents(k) { var t = E.table(S.doc, 0x18C, true)[k]; return v6() ? t : -t; }
  function recByUid(uid) { for (var i = 0; i < S.doc.records.length; i++) if (S.doc.records[i].uid === uid) return S.doc.records[i]; return null; }
  function token(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888'; }
  function audioBytes() { var n = 0; S.doc.records.forEach(function (r) { n += r.audio.length; }); return n; }
  function estSize() {
    var d = S.doc, n = d.records.length, dirEnd = E.HDR + E.REC * n, B = d.blockSize;
    var first = dirEnd + (((-(dirEnd + 192)) % B) + B) % B;
    return d.R + first + audioBytes() + (d.fmt === 0 ? 2 : 0);
  }

  // ------------------------------------------------------------- model for the maps
  function buildModel() {
    var d = S.doc;
    var fv = { keymap: E.keymap(d), tuneTable: E.table(d, 0x18C, true), version: d.version, displayName: E.text(d, 0x1C, 32).trim(),
      category: d.head[0x18], firstUndampedKey: d.head[0x40D], channels: d.channels,
      records: d.records.map(function (r, i) {
        return { index: i, type: r.raw[4], att: r.raw[5], zone: r.zone, length: E.F.length(r), loopStart: E.F.loopStart(r),
          loopLength: E.F.loopLength(r), levelRaw: E.F.level(r) };
      }) };
    var inst = C.instrument(fv, [0, 1, 2]), sets = SETS.map(function (def) { return { def: def, samples: [], zones: 0 }; });
    var byUid = {}, reach = {};
    inst.zones.forEach(function (z) {
      [0, 1, 2].forEach(function (t) {
        var L = z.layers[t];
        if (!L || !L.length) return;
        sets[t].zones++;
        L.forEach(function (lay, j) {
          var rec = d.records[lay.record];
          var x = { uid: rec.uid, rec: rec, zone: z, layer: lay, index: j, count: L.length, type: t, set: sets[t] };
          sets[t].samples.push(x); byUid[rec.uid] = x; reach[rec.uid] = 1;
        });
      });
    });
    var lost = d.records.filter(function (r) { return !reach[r.uid]; }).length;
    return { inst: inst, sets: sets, byUid: byUid, lost: lost,
      zones: inst.zones.map(function (z) { var L = z.layers[0] || z.layers[1] || z.layers[2] || []; return { keyLo: z.keyLo, keyHi: z.keyHi, root: z.root, layers: L.length }; }) };
  }

  // ------------------------------------------------------------- edit, undo, redo
  function edit(label, fn) {
    if (!S.doc) return null;
    var snap = E.snapshot(S.doc), res;
    try { res = fn(); }
    catch (e) { E.restore(S.doc, snap); flash((e && e.message) || String(e), 'err'); render(); return null; }
    if (sameAs(snap)) { render(); return res === undefined ? true : res; }
    S.undo.push({ snap: snap, label: label });
    if (S.undo.length > 200) S.undo.shift();
    S.redo = [];
    S.log.push(label);
    render();
    return res === undefined ? true : res;
  }
  function sameAs(snap) {
    var d = S.doc, i, j;
    if (snap.recs.length !== d.records.length) return false;
    for (i = 0; i < snap.head.length; i++) if (snap.head[i] !== d.head[i]) return false;
    for (i = 0; i < snap.recs.length; i++) {
      var a = snap.recs[i], b = d.records[i];
      if (a.uid !== b.uid || a.zone !== b.zone || a.audio !== b.audio) return false;
      for (j = 4; j < 118; j++) if (a.raw[j] !== b.raw[j]) return false;
    }
    return true;
  }
  function undo() {
    var u = S.undo.pop();
    if (!u) return;
    S.redo.push({ snap: E.snapshot(S.doc), label: u.label });
    E.restore(S.doc, u.snap); S.log.pop();
    flash('Undone: ' + u.label, '');
    render();
  }
  function redo() {
    var r = S.redo.pop();
    if (!r) return;
    S.undo.push({ snap: E.snapshot(S.doc), label: r.label });
    E.restore(S.doc, r.snap); S.log.push(r.label);
    flash('Redone: ' + r.label, '');
    render();
  }
  var flashTimer = null;
  function flash(text, cls) {
    var st = $('save-status');
    st.textContent = text; st.className = 'status' + (cls ? ' ' + cls : '');
    clearTimeout(flashTimer);
    if (cls !== 'err') flashTimer = setTimeout(function () { st.textContent = ''; }, 6000);
  }

  // ------------------------------------------------------------- opening
  function openBytes(bytes, name, example) {
    var doc = E.open(bytes);
    setDoc(doc, name, example, bytes);
  }
  function setDoc(doc, name, example, bytes) {
    S.doc = doc; S.example = !!example; S.file = name; S.orig = bytes || null; S.origName = E.text(doc, 0x1C, 32);
    S.undo = []; S.redo = []; S.log = []; S.sel = null; S.ksel = null; S.wave = null; S.loopEdit = null;
    S.imp.rows.forEach(function (r) { r.result = null; });
    $('doc').hidden = false;
    $('save-name').value = example ? '' : E.fileName(doc);
    $('drop-title').textContent = example ? 'Open a .npno file' : 'Open another .npno file';
    $('drop-text').textContent = example ? 'Drop a Nord Piano Library file here. Saving writes a new file with fresh checksums; the original stays untouched.'
      : 'Opening another file closes this one; save your changes first.';
    render(true);
  }
  function openFile(file) {
    if (!/\.npno$/i.test(file.name)) { flash(file.name + ' is not a .npno file.', 'err'); return; }
    if (S.doc && !S.example && S.log.length && !openFile.confirmed) {
      openFile.pending = file;
      flash('Unsaved changes. Drop the file again (or choose it again) to discard them and open ' + file.name + '.', 'warn');
      openFile.confirmed = true;
      setTimeout(function () { openFile.confirmed = false; }, 15000);
      return;
    }
    openFile.confirmed = false;
    flash('Reading ' + file.name + '…', '');
    file.arrayBuffer().then(function (buf) {
      try { openBytes(new Uint8Array(buf), file.name, false); flash('Opened ' + file.name + '.', 'ok'); }
      catch (e) { flash(file.name + ': ' + ((e && e.message) || e), 'err'); }
    });
  }

  // ------------------------------------------------------------- rendering
  function render(all) {
    if (!S.doc) return;
    S.model = buildModel();
    if (S.sel === null || !S.model.byUid[S.sel]) {
      var first = S.model.sets.filter(function (s) { return s.samples.length; })[0];
      var keep = S.sel !== null && recByUid(S.sel);
      if (!keep) S.sel = first ? first.samples[Math.floor(first.samples.length / 2)].uid : (S.doc.records[0] ? S.doc.records[0].uid : null);
    }
    renderDocBar();
    ['inst', 'keys', 'samples', 'remove', 'import'].forEach(function (t) { S.stale[t] = true; });
    renderPanel(S.tab);
    renderLog();
    scanSeams();
  }
  function renderPanel(t) {
    if (!S.stale[t]) return;
    S.stale[t] = false;
    if (t === 'inst') renderInst();
    else if (t === 'keys') renderKeys();
    else if (t === 'samples') renderSamples();
    else if (t === 'remove') renderRemove();
    else if (t === 'import') renderImport();
  }
  function setTab(t) {
    S.tab = t;
    ['inst', 'keys', 'samples', 'remove', 'import'].forEach(function (x) {
      $('tab-' + x).setAttribute('aria-selected', x === t ? 'true' : 'false');
      $('p-' + x).hidden = x !== t;
    });
    renderPanel(t);
    try { localStorage.setItem('npno-editor-tab', t); } catch (e) { /* storage unavailable */ }
  }

  function renderDocBar() {
    var d = S.doc, m = S.model, counts = [0, 0, 0];
    d.records.forEach(function (r) { counts[r.raw[4]]++; });
    var pn = splitName(E.text(d, 0x1C, 32));
    $('doc-title').textContent = (pn.name.trim() + (pn.size ? ' ' + pn.size : '')) || 'Untitled';
    var chips = [];
    if (S.example) chips.push('<span class="chip accent">Example</span>');
    if (pn.mid.trim()) chips.push('<span class="chip">' + esc(pn.mid.trim()) + '</span>');
    chips.push('<span class="chip">v' + (d.version / 100).toFixed(1) + '</span>');
    chips.push('<span class="chip">' + esc(C.CATEGORIES[d.head[0x18]] || 'Category ' + d.head[0x18]) + '</span>');
    chips.push('<span class="chip">' + (d.channels === 2 ? 'Stereo' : 'Mono') + '</span>');
    chips.push('<span class="chip">' + plural(d.records.length, 'sample') + '</span>');
    chips.push('<span class="chip">≈ ' + mb(estSize()) + '</span>');
    if (S.log.length) chips.push('<span class="chip dirty">' + plural(S.log.length, 'change') + '</span>');
    $('doc-chips').innerHTML = chips.join('');
    $('n-samples').textContent = d.records.length;
    $('undo').disabled = !S.undo.length; $('redo').disabled = !S.redo.length;
    $('undo').title = S.undo.length ? 'Undo: ' + S.undo[S.undo.length - 1].label : 'Nothing to undo';
    $('redo').title = S.redo.length ? 'Redo: ' + S.redo[S.redo.length - 1].label : 'Nothing to redo';
    $('revert').disabled = S.example || !S.log.length;
    $('save').disabled = S.example || (hosted && !downloads);
    $('save-name').disabled = S.example;
    var note;
    if (S.example) note = 'This is a small synthetic example so you can try the editor. Open your own .npno file to edit and save it.';
    else if (hosted && !downloads) note = 'This view cannot save files. Open the page file editor.html directly in your browser to save.';
    else {
      var same = S.origName === E.text(d, 0x1C, 32);
      note = (hosted ? 'The .npno comes inside a .zip, because this page can only hand over certain file types. ' : '') +
        (same && S.log.length ? 'The piano still has its original name: rename it on the Instrument tab if your Nord should keep the original as well. ' : '') +
        'Try an edited file on the Nord with a small piano first, and keep the original file.';
    }
    $('save-note').textContent = note;
    var bad = E.keyProblems(d);
    $('key-warn').hidden = !bad.length;
    $('key-warn').innerHTML = bad.length ? '<span><b>' + esc(plural(bad.length, 'key') + ' (' + keyRanges(bad) + ')') + '</b> ' +
      (bad.length === 1 ? 'plays its zone' : 'play their zones') + ' more than a semitone above the root, or a zone without samples. ' +
      'No Nord file does that, and a Nord froze on such a file, so this file cannot be saved until the key map is fixed. ' +
      'The fix moves these keys to the nearest zone above them, or makes them silent.</span>' +
      '<button class="btn small" id="fix-keys">Fix the key map</button>' : '';
    renderLoopWarn();
    $('log-sum').textContent = S.log.length ? 'Changes (' + S.log.length + ')' : 'Changes (none yet)';
  }
  function sampleName(r) {
    var m = S.model, x = m && m.byUid[r.uid];
    return x ? noteY(x.zone.root) + ' ' + x.set.def.short.toLowerCase() + ' ' + (x.index + 1) : noteY(r.zone);
  }
  function nameList(list) { return list.slice(0, 8).map(sampleName).join(', ') + (list.length > 8 ? ', …' : ''); }
  // Loop problems use the seam results checked so far; scanSeams() checks the rest in the background.
  function renderLoopWarn() {
    var d = S.doc, bad = E.loopProblems(d, true), el = $('loop-warn');
    el.hidden = !bad.length;
    if (!bad.length) { el.innerHTML = ''; return; }
    var seam = bad.filter(function (r) { return E.seamKnown(r) === false; });
    var tooShort = bad.filter(function (r) { return E.seamKnown(r) !== false; });
    var parts = [];
    if (seam.length) parts.push('<b>' + esc(plural(seam.length, 'loop') + ' that can turn into noise on a Nord') + '</b> (' + esc(nameList(seam)) + '). ' +
      'At a loop end the Nord jumps back and decodes on from the last 4 frames it played, so those must equal the 4 frames before the loop start, as in every Nord file. Here they differ.');
    if (tooShort.length) {
      var shortest = Math.min.apply(null, tooShort.map(function (r) { return E.F.loopLength(r); }));
      parts.push('<b>' + esc(plural(tooShort.length, 'loop') + ' shorter than any in the Nord files') + '</b> (' + esc(nameList(tooShort)) + '; the shortest ' + (shortest / 35).toFixed(1) + ' ms).');
    }
    el.innerHTML = '<span>' + parts.join(' ') + ' Fixing copies the last 4 frames of each loop to just before its start and repeats short loops; the loops sound the same.</span>' +
      '<button class="btn small" id="fix-loops">' + (bad.length === 1 ? 'Fix this loop' : 'Fix these loops') + '</button>';
  }
  $('loop-warn').addEventListener('click', function (e) {
    if (!e.target.closest('#fix-loops') || !S.doc) return;
    flash('Checking and re-encoding loops…', '');
    setTimeout(function () {
      var bad = E.loopProblems(S.doc);              // also checks the seams the background scan has not reached
      edit('Fixed ' + plural(bad.length, 'loop'), function () { E.fixLoops(S.doc, bad); });
      flash('Fixed ' + plural(bad.length, 'loop') + '.', 'ok');
    }, 30);
  });
  // Checking a seam decodes the whole sample, so the samples of a file are checked a few at a
  // time after it opens (and after each change); results are kept per audio buffer.
  var seamTimer = null;
  function scanSeams() {
    clearTimeout(seamTimer);
    var d = S.doc;
    if (!d) return;
    var todo = d.records.filter(function (r) { return E.seamKnown(r) === undefined; }), i = 0;
    if (!todo.length) return;
    (function step() {
      if (S.doc !== d) return;
      var t0 = Date.now(), found = false;
      while (i < todo.length && Date.now() - t0 < 40) if (!E.seamOk(d, todo[i++])) found = true;
      if (found) renderLoopWarn();
      if (i < todo.length) seamTimer = setTimeout(step, 10);
    })();
  }
  $('key-warn').addEventListener('click', function (e) {
    if (!e.target.closest('#fix-keys') || !S.doc) return;
    var n = E.keyProblems(S.doc).length;
    edit('Fixed the key map (' + plural(n, 'key') + ')', function () { E.fixKeymap(S.doc); });
  });
  function renderLog() {
    $('log-list').innerHTML = S.log.map(function (l) { return '<li>' + esc(l) + '</li>'; }).join('');
  }

  // ------------------------------------------------------------- keyboard geometry (as in npno2montage)
  var BLACK = { 1: 1, 3: 1, 6: 1, 8: 1, 10: 1 };
  function keyGeom(k) {
    var w = 0;
    for (var i = 21; i < k; i++) if (!BLACK[i % 12]) w++;
    if (!BLACK[k % 12]) return { x: w * 10, w: 10, cx: w * 10 + 5, black: false };
    return { x: w * 10 - 3.2, w: 6.4, cx: w * 10, black: true };
  }
  var GEOM = [];
  for (var gk = 21; gk <= 108; gk++) GEOM[gk] = keyGeom(gk);
  function keySpan(lo, hi) {
    var a = GEOM[Math.max(21, lo)], b = GEOM[Math.min(108, hi)];
    return { x0: a.black ? a.cx : a.x, x1: b.black ? b.cx : b.x + b.w };
  }
  function keyboardSvg(zones, undampedFrom, sel) {
    var W = 520, ZH = 20, KY = 24, KH = 46, H = KY + KH + 2, s = [];
    s.push('<svg viewBox="-1 -1 ' + (W + 2) + ' ' + (H + 2) + '" role="img" aria-label="Key map: ' + zones.length + ' zones">');
    zones.forEach(function (z, i) {
      if (z.keyHi < 21 || z.keyLo > 108) return;
      var sp = keySpan(z.keyLo, z.keyHi);
      if (sp.x1 <= sp.x0) return;
      s.push('<rect x="' + (sp.x0 + 0.4).toFixed(1) + '" y="0" width="' + (sp.x1 - sp.x0 - 0.8).toFixed(1) + '" height="' + ZH + '" rx="2" style="fill:var(--' + (i % 2 ? 'zone-b' : 'zone-a') + ')"/>');
      if (sp.x1 - sp.x0 >= 9) s.push('<text x="' + ((sp.x0 + sp.x1) / 2).toFixed(1) + '" y="13.5" text-anchor="middle" font-size="8.5" style="font-family:var(--font-mono);fill:var(--zone-ink)">' + z.layers + '</text>');
    });
    for (var k = 21; k <= 108; k++) { var g = GEOM[k]; if (!g.black) s.push('<rect x="' + g.x + '" y="' + KY + '" width="10" height="' + KH + '" style="fill:var(--key-white);stroke:var(--key-line);stroke-width:0.6"/>'); }
    if (undampedFrom && undampedFrom <= 108) {
      var u = GEOM[Math.max(21, undampedFrom)], ux = u.black ? u.cx : u.x;
      s.push('<rect x="' + ux.toFixed(1) + '" y="' + KY + '" width="' + (W - ux).toFixed(1) + '" height="' + KH + '" style="fill:var(--undamped)"/>');
    }
    for (k = 21; k <= 108; k++) { g = GEOM[k]; if (g.black) s.push('<rect x="' + g.x.toFixed(1) + '" y="' + KY + '" width="' + g.w + '" height="' + (KH * 0.62).toFixed(1) + '" rx="0.8" style="fill:var(--key-black)"/>'); }
    if (sel) {
      var sp2 = keySpan(sel.lo, sel.hi);
      s.push('<rect x="' + sp2.x0.toFixed(1) + '" y="' + KY + '" width="' + (sp2.x1 - sp2.x0).toFixed(1) + '" height="' + KH + '" style="fill:var(--sel)"/>');
    }
    zones.forEach(function (z) {
      if (z.root < 21 || z.root > 108) return;
      var g = GEOM[z.root];
      s.push('<circle cx="' + g.cx.toFixed(1) + '" cy="' + (g.black ? KY + KH * 0.62 - 4 : KY + KH - 5) + '" r="2.1" style="fill:var(--dot)"/>');
    });
    s.push('</svg>');
    return s.join('');
  }

  // ------------------------------------------------------------- instrument tab
  function splitName(dn) {
    var i = dn.indexOf('#');
    if (i < 0) return { name: dn.replace(/\s+$/, ''), mid: '', size: '', hash: false };
    var rest = dn.slice(i + 1), m = rest.match(/^([\s\S]*?)(Sml|Med|Lrg|XL)\s*$/);
    return m ? { name: dn.slice(0, i), mid: m[1], size: m[2], hash: true } : { name: dn.slice(0, i), mid: rest, size: '', hash: true };
  }
  function joinName(p) { return p.hash ? p.name + '#' + p.mid + p.size : (p.name + (p.size ? ' ' + p.size : '')); }
  function confChip(c) { return c ? '<span class="conf">' + esc(c) + '</span>' : ''; }

  function renderInst() {
    var d = S.doc, dn = E.text(d, 0x1C, 32), p = splitName(dn), h = [];
    if (S.example) h.push('<p class="example-note">Example piano: try any edit here. Open your own .npno file above to edit and save it.</p>');
    h.push('<div class="box"><h3>Name and type</h3><div class="fields">');
    h.push('<div class="field"><label class="label" for="i-name">Name</label><input type="text" id="i-name" maxlength="31" spellcheck="false" value="' + esc(p.name.replace(/\s+$/, '')) + '">' +
      '<span class="hint">Give an edited piano a new name if your Nord should keep the original too.</span></div>');
    h.push('<div class="field"><label class="label" for="i-size">Size label</label><select id="i-size">' +
      SIZES.map(function (s) { return '<option value="' + s + '"' + (s === p.size ? ' selected' : '') + '>' + (s || 'None') + '</option>'; }).join('') + '</select>' +
      '<span class="hint">Sml, Med, Lrg and XL tell the sizes of one piano apart.</span></div>');
    h.push('<div class="field"><label class="label" for="i-cat">Category</label><select id="i-cat">' +
      Object.keys(C.CATEGORIES).map(function (k) { return '<option value="' + k + '"' + (Number(k) === d.head[0x18] ? ' selected' : '') + '>' + esc(C.CATEGORIES[k]) + '</option>'; }).join('') +
      (C.CATEGORIES[d.head[0x18]] ? '' : '<option value="' + d.head[0x18] + '" selected>Category ' + d.head[0x18] + '</option>') + '</select></div>');
    h.push('<div class="field"><label class="label" for="i-full">Full name in the file</label><input type="text" id="i-full" class="mono" maxlength="32" spellcheck="false" value="' + esc(dn) + '">' +
      '<span class="hint">Name#Model, then the size label; 32 characters at most.</span></div>');
    if (v6()) {
      h.push('<div class="field"><label class="label" for="i-name2">Second name field</label><input type="text" id="i-name2" maxlength="32" spellcheck="false" value="' + esc(E.text(d, 0x3C, 32)) + '"><span class="hint">v6 files repeat the name here; it follows the Name field.</span></div>');
      h.push('<div class="field"><label class="label" for="i-model">Model</label><input type="text" id="i-model" maxlength="32" spellcheck="false" value="' + esc(E.text(d, 0x5C, 32)) + '"><span class="hint">The recorded instrument, for example Stw B.</span></div>');
    }
    h.push('</div></div>');

    var pedal = d.records.some(function (r) { return r.raw[4] === 1; });
    h.push('<div class="box"><h3>Keyboard</h3><div class="fields">');
    h.push('<div class="field"><label class="label" for="i-undamped">First key without dampers</label><div class="inline"><input type="number" id="i-undamped" min="21" max="109" value="' + d.head[0x40D] + '"><span class="unit" id="i-undamped-n">' +
      (d.head[0x40D] <= 108 ? noteY(d.head[0x40D]) + ' and up' : 'all keys damped') + '</span></div><span class="hint">109 means every key has a damper.</span></div>');
    h.push('<div class="field"><span class="label">Pedal-down set</span><label class="check"><input type="checkbox" id="i-pedal"' + (d.head[0x51F] ? ' checked' : '') + '> Marked as having pedal-down samples</label>' +
      '<span class="hint">' + (pedal ? 'This file has pedal-down samples.' : 'This file has no pedal-down samples.') + ' Removing them clears the mark, as in the Sml files.</span></div>');
    h.push('</div>' + '<div class="kbd"><div class="kbd-inner">' + keyboardSvg(S.model.zones, d.head[0x40D]) + '</div></div></div>');

    var counts = [0, 0, 0];
    d.records.forEach(function (r) { counts[r.raw[4]]++; });
    h.push('<div class="box"><h3>File</h3><div class="fields">' +
      fact('Version', (d.version / 100).toFixed(1) + (v6() ? ' (format with CRC-32)' : ' (format with CRC-16)')) +
      fact('Audio', (d.channels === 2 ? 'Stereo' : 'Mono') + ', 35 kHz') +
      fact('Samples', counts[0] + ' pedal up, ' + counts[1] + ' pedal down, ' + counts[2] + ' release') +
      fact('Zones', String(S.model.zones.length)) +
      fact('Size when saved', '≈ ' + mb(estSize())) + '</div></div>');

    h.push('<div class="box"><details class="adv"><summary>Other header values</summary><div class="grid-table"><table><thead><tr><th>Offset</th><th>Field</th><th>Value</th><th>What is known</th><th></th></tr></thead><tbody>' +
      HEADER_FIELDS.map(function (f) {
        var v = d.head[f.off]; if (f.signed && v > 127) v -= 256;
        return '<tr><td class="off">R+0x' + f.off.toString(16).toUpperCase() + '</td><td>' + esc(f.name) + '</td><td><input type="number" data-hf="' + f.off + '" id="hf-' + f.off + '" min="' + (f.signed ? -128 : 0) + '" max="' + (f.signed ? 127 : 255) + '" value="' + v + '" aria-label="' + esc(f.name) + '"></td><td class="meaning">' + esc(f.desc) + '</td><td>' + confChip(f.conf) + '</td></tr>';
      }).join('') +
      '<tr><td class="off">0x0C</td><td>Container words</td><td class="mono">' + hex(S.doc.cbin, 0x0C, 8) + '</td><td class="meaning">Kept as they are (slot or bank provenance).</td><td>' + confChip('unknown') + '</td></tr>' +
      '</tbody></table></div></details></div>');
    $('p-inst').innerHTML = h.join('');
  }
  function fact(k, v) { return '<div class="field"><span class="label">' + esc(k) + '</span><span class="num">' + esc(v) + '</span></div>'; }
  function hex(b, o, n) { var s = []; for (var i = 0; i < n; i++) s.push(('0' + b[o + i].toString(16)).slice(-2)); return s.join(' '); }

  $('p-inst').addEventListener('change', function (e) {
    var t = e.target, d = S.doc;
    if (t.id === 'i-name' || t.id === 'i-size') {
      var p = splitName(E.text(d, 0x1C, 32)), nm = $('i-name').value.replace(/\s+$/, '');
      if (!nm) { flash('The name cannot be empty.', 'err'); render(); return; }
      if (t.id === 'i-name') p.name = nm; else p.size = $('i-size').value;
      if (t.id === 'i-size' && !p.hash && p.size) p = { name: p.name, mid: '', size: p.size, hash: false };
      var full = joinName(p);
      if (full.length > 32) { flash('The full name would be ' + full.length + ' characters; the file holds 32.', 'err'); render(); return; }
      edit(t.id === 'i-name' ? 'Renamed to ' + nm : 'Size label set to ' + (p.size || 'none'), function () {
        E.setText(d, 0x1C, full, 32);
        if (v6() && t.id === 'i-name') E.setText(d, 0x3C, nm, 32);
      });
      $('save-name').value = E.fileName(d);
    } else if (t.id === 'i-full') {
      var v = t.value;
      edit('Full name set to ' + v, function () { E.setText(d, 0x1C, v, 32); });
      $('save-name').value = E.fileName(d);
    } else if (t.id === 'i-name2') {
      edit('Second name field set to ' + t.value, function () { E.setText(d, 0x3C, t.value, 32); });
    } else if (t.id === 'i-model') {
      edit('Model set to ' + t.value, function () { E.setText(d, 0x5C, t.value, 32); });
    } else if (t.id === 'i-cat') {
      edit('Category set to ' + (C.CATEGORIES[t.value] || t.value), function () { d.head[0x18] = Number(t.value); });
    } else if (t.id === 'i-undamped') {
      var k = Math.max(21, Math.min(109, Math.round(Number(t.value) || 109)));
      edit('First key without dampers set to ' + (k <= 108 ? noteY(k) : 'none'), function () { d.head[0x40D] = k; });
    } else if (t.id === 'i-pedal') {
      edit(t.checked ? 'Marked as having pedal-down samples' : 'Pedal-down mark cleared', function () { d.head[0x51F] = t.checked ? 1 : 0; });
    } else if (t.hasAttribute('data-hf')) {
      var off = Number(t.getAttribute('data-hf')), f = HEADER_FIELDS.filter(function (x) { return x.off === off; })[0];
      var val = Math.round(Number(t.value));
      if (!isFinite(val) || val < (f.signed ? -128 : 0) || val > (f.signed ? 127 : 255)) { flash('Value out of range for ' + f.name + '.', 'err'); render(); return; }
      edit(f.name + ' set to ' + val, function () { d.head[off] = val & 0xFF; });
    }
  });

  // ------------------------------------------------------------- keyboard tab
  function tableDef(id) { return TABLES.filter(function (t) { return t.id === id; })[0]; }
  function tableValues(t) {
    if (t.id === 'keymap') return E.keymap(S.doc);
    var v = E.table(S.doc, t.off, !!t.signed);
    if (t.id === 'tune' && !v6()) v = v.map(function (x) { return -x; });
    return v;
  }
  function chartSvg(t, vals, sel) {
    var W = 520, H = 120, s = [], m = S.model, k;
    s.push('<svg class="chart" id="k-chart" viewBox="-1 0 522 ' + H + '" role="img" aria-label="' + esc(t.name) + ' per key">');
    m.zones.forEach(function (z, i) {
      if (z.keyHi < 21 || z.keyLo > 108) return;
      var sp = keySpan(z.keyLo, z.keyHi);
      if (sp.x1 > sp.x0) s.push('<rect x="' + sp.x0.toFixed(1) + '" y="0" width="' + (sp.x1 - sp.x0).toFixed(1) + '" height="' + H + '" style="fill:var(--' + (i % 2 ? 'zone-b' : 'zone-a') + ');opacity:0.45"/>');
    });
    if (sel) { var sp2 = keySpan(sel.lo, sel.hi); s.push('<rect x="' + sp2.x0.toFixed(1) + '" y="0" width="' + (sp2.x1 - sp2.x0).toFixed(1) + '" height="' + H + '" style="fill:var(--sel)"/>'); }
    if (t.id === 'keymap') {
      for (k = 21; k <= 108; k++) {
        var r = vals[k]; if (r === 255) continue;
        var y = H - 6 - (Math.max(0, Math.min(127, r)) - 15) / 100 * (H - 12);
        s.push('<circle cx="' + GEOM[k].cx.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="2" style="fill:var(--wave)"/>');
      }
      s.push('<text x="2" y="10" font-size="8" style="font-family:var(--font-mono);fill:var(--muted)">root key played (higher = higher root)</text>');
    } else {
      var lo = 0, hi = 0;
      for (k = 21; k <= 108; k++) { lo = Math.min(lo, vals[k]); hi = Math.max(hi, vals[k]); }
      var mid, scale;
      if (t.signed) { var a = Math.max(t.id === 'tune' ? 10 : 1, -lo, hi); mid = H / 2; scale = (H / 2 - 8) / a; s.push('<line x1="0" x2="520" y1="' + mid + '" y2="' + mid + '" style="stroke:var(--line);stroke-width:0.8"/>'); }
      else { mid = H - 4; scale = (H - 14) / Math.max(1, hi); }
      for (k = 21; k <= 108; k++) {
        var v = vals[k], g = GEOM[k], hgt = Math.abs(v) * scale, y0 = v >= 0 ? mid - hgt : mid;
        s.push('<rect x="' + (g.cx - 2.1).toFixed(1) + '" y="' + y0.toFixed(1) + '" width="4.2" height="' + Math.max(0.6, hgt).toFixed(1) + '" style="fill:' + (g.black ? 'var(--wave-2)' : 'var(--wave)') + '"/>');
      }
      s.push('<text x="2" y="10" font-size="8" style="font-family:var(--font-mono);fill:var(--muted)">' + esc((t.signed ? 'range ' + signed(lo) + ' to ' + signed(hi) : 'max ' + hi) + (t.unit ? ' ' + t.unit : '')) + '</text>');
    }
    s.push('</svg>');
    return s.join('');
  }
  function renderKeys() {
    var t = tableDef(S.table), vals = tableValues(t), sel = S.ksel, h = [];
    h.push('<div class="box"><div class="row"><span class="label">Table</span><div class="seg" role="group" aria-label="Table">' +
      TABLES.slice(0, 4).map(function (x) { return '<button type="button" data-tbl="' + x.id + '" aria-pressed="' + (x.id === t.id) + '">' + esc(x.name) + '</button>'; }).join('') + '</div>' +
      '<select id="k-more" aria-label="Other tables"><option value="">Other tables…</option>' +
      TABLES.slice(4).map(function (x) { return '<option value="' + x.id + '"' + (x.id === t.id ? ' selected' : '') + '>' + esc(x.name) + '</option>'; }).join('') + '</select></div>');
    h.push('<p class="hint">' + esc(t.desc) + ' ' + (t.conf ? '(' + esc(t.conf) + ')' : '') + '</p>');
    h.push('<div class="kbd"><div class="kbd-inner">' + chartSvg(t, vals, sel) + keyboardSvg(S.model.zones, S.doc.head[0x40D], sel) + '</div></div>');
    h.push('<div class="legend"><span>Click a key, or drag across keys, to select them. Background bands are zones; the shaded keys have no dampers.</span></div>');
    var label = sel ? (sel.lo === sel.hi ? noteY(sel.lo) : noteY(sel.lo) + '–' + noteY(sel.hi) + ' (' + (sel.hi - sel.lo + 1) + ' keys)') : 'No keys selected';
    h.push('<div class="keyedit"><span class="sel" id="k-sel">' + esc(label) + '</span>');
    if (t.id === 'keymap') {
      var roots = E.roots(S.doc), cur = sel ? vals[sel.lo] : 255;
      var canPlay = function (r) { return !sel || sel.hi - r <= E.MAX_UP; };
      if (cur !== 255 && !canPlay(cur)) cur = E.zoneFor(roots, sel.hi);
      h.push('<label class="label" for="k-root">Plays zone</label><select id="k-root"' + (sel ? '' : ' disabled') + '>' +
        roots.map(function (r) {
          var ok = canPlay(r);
          return '<option value="' + r + '"' + (r === cur ? ' selected' : '') + (ok ? '' : ' disabled') + '>' + noteY(r) + ' (MIDI ' + r + ')' + (ok ? '' : ' – too low') + '</option>';
        }).join('') +
        '<option value="255"' + (cur === 255 ? ' selected' : '') + '>No zone (silent)</option></select>' +
        '<button class="btn small" data-act="k-assign"' + (sel ? '' : ' disabled') + '>Assign</button>');
    } else {
      h.push('<label class="label" for="k-val">Value</label><input type="number" id="k-val" value="' + (sel ? vals[sel.lo] : '') + '"' + (sel ? '' : ' disabled') + '>' +
        '<button class="btn small" data-act="k-set"' + (sel ? '' : ' disabled') + '>Set</button>' +
        '<button class="btn small" data-act="k-inc"' + (sel ? '' : ' disabled') + '>+1</button>' +
        '<button class="btn small" data-act="k-dec"' + (sel ? '' : ' disabled') + '>−1</button>');
    }
    h.push('<button class="btn small" data-act="k-zones"' + (sel ? '' : ' disabled') + '>Select whole zones</button><button class="btn small" data-act="k-all">Select all keys</button></div>');
    if (sel) {
      var rows = [];
      for (var k = sel.lo; k <= sel.hi && rows.length < 24; k++) rows.push(noteY(k) + ' ' + (t.id === 'keymap' ? (vals[k] === 255 ? 'none' : noteY(vals[k])) : signed(vals[k])));
      h.push('<p class="hint mono">' + esc(rows.join(' · ') + (sel.hi - sel.lo + 1 > 24 ? ' …' : '')) + '</p>');
    }
    h.push('</div>');
    $('p-keys').innerHTML = h.join('');
  }
  function keyAtClient(svg, clientX) {
    var r = svg.getBoundingClientRect(), vx = (clientX - r.left) / r.width * 522 - 1, best = 21, bd = 1e9;
    for (var k = 21; k <= 108; k++) { var dd = Math.abs(GEOM[k].cx - vx); if (dd < bd) { bd = dd; best = k; } }
    return best;
  }
  var kdrag = null;
  $('p-keys').addEventListener('pointerdown', function (e) {
    var svg = e.target.closest && e.target.closest('svg.chart');
    if (!svg) return;
    e.preventDefault();
    var k = keyAtClient(svg, e.clientX);
    kdrag = { a: k };
    S.ksel = { lo: k, hi: k };
    svg.setPointerCapture && svg.setPointerCapture(e.pointerId);
    S.stale.keys = true; renderPanel('keys');
  });
  $('p-keys').addEventListener('pointermove', function (e) {
    var svg = e.target.closest && e.target.closest('svg.chart');
    if (svg && !kdrag) {
      var k0 = keyAtClient(svg, e.clientX), t = tableDef(S.table), v = tableValues(t)[k0];
      showTip(e, [['strong', noteY(k0) + ' (MIDI ' + k0 + ')'], ['', t.name + ': ' + (t.id === 'keymap' ? (v === 255 ? 'no zone' : 'zone ' + noteY(v)) : signed(v) + (t.unit ? ' ' + t.unit : ''))]]);
      return;
    }
    if (!kdrag) { hideTip(); return; }
    var chart = $('k-chart'); if (!chart) return;
    var k = keyAtClient(chart, e.clientX);
    var lo = Math.min(kdrag.a, k), hi = Math.max(kdrag.a, k);
    if (!S.ksel || S.ksel.lo !== lo || S.ksel.hi !== hi) { S.ksel = { lo: lo, hi: hi }; S.stale.keys = true; renderPanel('keys'); }
  });
  document.addEventListener('pointerup', function () { kdrag = null; });
  $('p-keys').addEventListener('pointerleave', hideTip);
  $('p-keys').addEventListener('click', function (e) {
    var b = e.target.closest('button');
    if (!b) return;
    var tb = b.getAttribute('data-tbl');
    if (tb) { S.table = tb; S.stale.keys = true; renderPanel('keys'); return; }
    var act = b.getAttribute('data-act'), t = tableDef(S.table), sel = S.ksel, d = S.doc;
    if (act === 'k-all') { S.ksel = { lo: 21, hi: 108 }; S.stale.keys = true; renderPanel('keys'); return; }
    if (!sel) return;
    if (act === 'k-zones') {
      var km = E.keymap(d), lo = sel.lo, hi = sel.hi;
      var rootsIn = {};
      for (var k = sel.lo; k <= sel.hi; k++) if (km[k] !== 255) rootsIn[km[k]] = 1;
      for (k = 0; k < 128; k++) if (rootsIn[km[k]]) { lo = Math.min(lo, k); hi = Math.max(hi, k); }
      S.ksel = { lo: Math.max(21, lo), hi: Math.min(108, hi) }; S.stale.keys = true; renderPanel('keys'); return;
    }
    var range = noteY(sel.lo) + (sel.hi > sel.lo ? '–' + noteY(sel.hi) : '');
    if (act === 'k-assign') {
      var root = Number($('k-root').value);
      if (root !== 255 && sel.hi - root > E.MAX_UP) {
        flash('Zone ' + noteY(root) + ' cannot play ' + noteY(sel.hi) + ': a key plays a zone at most one semitone above its root.', 'err');
        return;
      }
      edit('Keys ' + range + ' now play ' + (root === 255 ? 'no zone' : 'zone ' + noteY(root)), function () {
        var km2 = E.keymap(d);
        for (var k = sel.lo; k <= sel.hi; k++) km2[k] = root;
        E.applyKeymap(d, km2);
      });
      return;
    }
    if (act === 'k-set' || act === 'k-inc' || act === 'k-dec') {
      var vals = tableValues(t), val = Math.round(Number($('k-val').value));
      if (act === 'k-set' && !isFinite(val)) { flash('Enter a number first.', 'err'); return; }
      var lim = t.signed ? [-128, 127] : [0, 255], bad = false;
      var nv = vals.slice();
      for (var k2 = sel.lo; k2 <= sel.hi; k2++) {
        var x = act === 'k-set' ? val : vals[k2] + (act === 'k-inc' ? 1 : -1);
        if (x < lim[0] || x > lim[1]) bad = true;
        nv[k2] = Math.max(lim[0], Math.min(lim[1], x));
      }
      if (bad) flash('Some values were limited to ' + lim[0] + '…' + lim[1] + '.', 'warn');
      edit(t.name + ' of ' + range + (act === 'k-set' ? ' set to ' + signed(val) : (act === 'k-inc' ? ' raised by 1' : ' lowered by 1')), function () {
        if (t.id === 'tune' && !v6()) nv = nv.map(function (x) { return -x; });
        E.setTable(d, t.off, nv);
      });
    }
  });
  $('p-keys').addEventListener('change', function (e) {
    if (e.target.id === 'k-more' && e.target.value) { S.table = e.target.value; S.stale.keys = true; renderPanel('keys'); }
  });

  // ------------------------------------------------------------- tooltip
  var tip = $('tip');
  function showTip(e, lines) {
    tip.textContent = '';
    lines.forEach(function (l) { var d = document.createElement('div'); if (l[0]) d.className = l[0]; d.textContent = l[1]; tip.appendChild(d); });
    tip.hidden = false;
    var r = tip.getBoundingClientRect(), vw = document.documentElement.clientWidth, vh = window.innerHeight;
    var x0 = Math.min(vw - r.width - 8, e.clientX + 14), y0 = e.clientY + 16;
    if (y0 + r.height > vh - 8) y0 = e.clientY - r.height - 12;
    tip.style.left = Math.max(8, x0) + 'px'; tip.style.top = Math.max(8, y0) + 'px';
  }
  function hideTip() { tip.hidden = true; }
  document.addEventListener('scroll', hideTip, true);

  // ------------------------------------------------------------- samples tab
  var MAP_H = 46;
  function mapSvg(set) {
    var s = ['<svg class="map" viewBox="-1 0 522 ' + MAP_H + '" role="img" aria-label="' + esc(set.def.label) + ': ' + set.samples.length + ' samples by key and velocity">'];
    set.samples.forEach(function (x) {
      if (x.zone.keyHi < 21 || x.zone.keyLo > 108) return;
      var sp = keySpan(x.zone.keyLo, x.zone.keyHi), L = x.layer;
      var y0 = (127 - L.velHi) / 127 * MAP_H, y1 = (128 - L.velLo) / 127 * MAP_H;
      var w = sp.x1 - sp.x0 - 1.2, hh = Math.max(0.6, y1 - y0 - 1.2);
      if (w <= 0) return;
      s.push('<rect class="s' + (x.uid === S.sel ? ' cur' : '') + '" data-uid="' + x.uid + '" x="' + (sp.x0 + 0.6).toFixed(1) + '" y="' + (y0 + 0.6).toFixed(2) +
        '" width="' + w.toFixed(1) + '" height="' + hh.toFixed(2) + '" rx="0.8" style="fill:' + set.def.color + '"/>');
    });
    s.push('</svg>');
    return s.join('');
  }
  function describe(x) {
    var z = x.zone;
    return x.set.def.label + ' · zone ' + noteY(z.root) + ' (keys ' + noteY(Math.max(21, z.keyLo)) + '–' + noteY(Math.min(108, z.keyHi)) + ') · layer ' + (x.index + 1) + ' of ' + x.count;
  }
  function decodeSel() {
    var r = recByUid(S.sel);
    if (!r) { S.wave = null; return null; }
    if (!S.wave || S.wave.uid !== r.uid || S.wave.audio !== r.audio) {
      S.wave = { uid: r.uid, audio: r.audio, x: E.decode(S.doc, r) };
      S.loopEdit = E.F.loopLength(r) ? { start: E.F.loopStart(r), length: E.F.loopLength(r) } : null;
    }
    return S.wave;
  }
  function renderSamples() {
    var m = S.model, d = S.doc, h = [];
    if (S.example) h.push('<p class="example-note">Example piano: try any edit here. Open your own .npno file above to edit and save it.</p>');
    h.push('<div class="box"><div class="kbd"><div class="kbd-inner">' + keyboardSvg(m.zones, d.head[0x40D]));
    m.sets.forEach(function (set) {
      if (!set.samples.length) return;
      h.push('<div class="map-label"><i class="sw" style="background:' + set.def.color + '"></i><b>' + esc(set.def.label) + '</b><span>' + plural(set.samples.length, 'sample') + ' in ' + plural(set.zones, 'zone') + '</span></div>');
      h.push(mapSvg(set));
    });
    h.push('</div></div><div class="legend"><span>Each block is one sample: width = the keys it plays, height = the velocities it is likely to play (127 at the top; an estimate from the layer positions, the Nord applies its own velocity curve). Click a block to edit that sample.</span>' +
      (m.lost ? '<span class="status warn">' + plural(m.lost, 'sample') + ' belong to zones that no key plays (see the key map).</span>' : '') + '</div></div>');
    var r = recByUid(S.sel), x = m.byUid[S.sel];
    h.push(bulkBox());
    if (r) h.push(sampleBox(r, x));
    h.push('<div class="box"><details class="adv" id="s-all"' + (renderSamples.listOpen ? ' open' : '') + '><summary>All ' + plural(d.records.length, 'sample') + '</summary><div class="table-wrap"><table><thead><tr><th>Set</th><th>Zone</th><th>Keys</th><th>Layer</th><th>att</th><th>Length</th><th>Loop</th><th>Level</th><th>Decay</th><th>Take</th></tr></thead><tbody>' +
      sampleRows() + '</tbody></table></div></details></div>');
    $('p-samples').innerHTML = h.join('');
    if (r) { drawWave(); drawSeam(); }
  }
  function sampleRows() {
    var out = [];
    S.model.sets.forEach(function (set) {
      set.samples.forEach(function (x) {
        var r = x.rec, z = x.zone, ll = E.F.loopLength(r);
        out.push('<tr data-uid="' + x.uid + '"' + (x.uid === S.sel ? ' class="cur"' : '') + '><td><i class="sw" style="background:' + set.def.color + '"></i>' + esc(set.def.short) + '</td><td>' + noteY(z.root) + '</td><td>' +
          esc(noteY(Math.max(21, z.keyLo)) + '–' + noteY(Math.min(108, z.keyHi))) + '</td><td>' + (x.index + 1) + '/' + x.count + '</td><td>' + r.raw[5] + '</td><td>' +
          esc(fmtSec((E.F.length(r) + 4) / 35000)) + '</td><td>' + (ll ? esc(fmtSec((E.F.loopStart(r) + 4) / 35000) + ' + ' + fmtSec(ll / 35000)) : 'one-shot') + '</td><td>' + esc(fmtDb(levelDb(r))) + '</td><td>' +
          (r.raw[4] < 2 ? esc(E.q23ToDbs(E.F.decay(r)).toFixed(1)) : '—') + '</td><td>' + E.F.take(r) + '</td></tr>');
      });
    });
    return out.join('');
  }
  function sampleBox(r, x) {
    var w = decodeSel(), n = w.x[0].length, len = E.F.length(r), ll = E.F.loopLength(r), note = r.raw[4] < 2, L = S.loopEdit, h = [];
    var dt = E.F.decayTable(r), dmin = Infinity, dmax = 0;
    dt.forEach(function (q) { var v = E.q23ToDbs(q); dmin = Math.min(dmin, v); dmax = Math.max(dmax, v); });
    h.push('<div class="box" id="s-box"><div class="sample-head"><h3>' + esc(x ? describe(x) : 'Sample (no key plays its zone)') + '</h3><div class="chips">' +
      '<span class="chip">att ' + r.raw[5] + '</span>' + (v6() ? '<span class="chip">floor ' + E.F.floor(r) + '</span>' : '') + '<span class="chip">take ' + E.F.take(r) + '</span>' +
      '<span class="chip">' + fmtSec(n / 35000) + '</span>' + '<span class="chip">' + (ll ? 'looped' : 'one-shot') + '</span></div></div>');
    h.push('<div class="wave-wrap"><canvas class="wave" id="s-wave" aria-label="Waveform"></canvas><div class="wave-meta"><span>0 s</span><span id="s-wave-info">' +
      (L ? 'Loop ' + fmtSec((4 + L.start) / 35000) + '–' + fmtSec((4 + L.start + L.length) / 35000) + '. Drag the loop edges to move them.' : 'One-shot. Set a loop below to add one.') + '</span><span>' + fmtSec(n / 35000) + '</span></div></div>');
    h.push('<div class="row"><button class="btn small" data-act="play">Play</button><button class="btn small" data-act="stop">Stop</button>' +
      '<label class="check"><input type="checkbox" id="s-playloop"' + (playLoop ? ' checked' : '') + '> Repeat the loop</label>' +
      '<span class="hint">Plays the sample at its root key, without the Nord’s level and decay.</span></div>');
    if (L) h.push('<div class="wave-wrap"><span class="label">Loop seam: the end of the loop runs into its start</span><canvas class="seam" id="s-seam" aria-label="Loop seam"></canvas><span class="hint" id="s-seam-info"></span></div>');
    h.push('<div class="fields">');
    var nl = layersOf(r.zone, r.raw[4]).length;
    h.push('<div class="field"><label class="label" for="s-att">Layer position (att)</label><div class="inline"><input type="number" id="s-att" min="0" max="255" value="' + r.raw[5] + '">' +
      '<button class="btn small" data-act="space"' + (nl > 1 ? '' : ' disabled') + ' title="Positions ' + E.layerPositions(S.doc, Math.max(2, nl)).join(', ') + (v6() ? '' : ', with levels to match') + '">Space all ' + nl + ' layers</button></div><span class="hint">0 = hardest strike, higher = softer' + (v6() ? '; also sets the layer floors' : '') +
      '. The file stores no velocity ranges: the Nord picks the layer whose position fits the strike best, on its own velocity curve. ' +
      'One layer takes over from the next about halfway between their positions. ' + (x ? 'This page\'s rough estimate now: velocity ' + x.layer.velLo + '–' + x.layer.velHi + '. ' : '') + 'Nord\'s own 3-layer zones sit at about ' + E.layerPositions(S.doc, 3).join(', ') + (v6() ? '' : ' (dB below the loudest layer)') + '. ' +
      (nl > 1 ? 'Space all ' + nl + ' layers sets this zone to ' + E.layerPositions(S.doc, nl).join(', ') + ', loudest first' + (v6() ? '' : ', and its levels to match') + '.' : '') + '</span></div>');
    h.push('<div class="field"><label class="label" for="s-level">Level</label><div class="inline"><input type="number" id="s-level" step="' + (v6() ? '0.1' : '1') + '" value="' + levelDb(r) + '"><span class="unit">dB (field ' + E.F.level(r) + ')</span></div><span class="hint">' +
      (v6() ? 'v6: stored as an attenuation in 0.1 dB; the layers of a key normally come out equal, and the Nord adds 0.2 dB per position unit of touch.' : 'v5: stored in whole dB; a layer normally plays att dB below the loudest.') + '</span></div>');
    if (note) {
      h.push('<div class="field"><label class="label" for="s-decay">Decay while looping</label><div class="inline"><input type="number" id="s-decay" step="0.1" min="0" value="' + E.q23ToDbs(E.F.decay(r)).toFixed(2) + '"><span class="unit">dB/s</span></div><span class="hint">The fade the Nord adds while the loop repeats (22,050 steps a second).</span></div>');
      h.push('<div class="field"><label class="label" for="s-dscale">Decay table</label><div class="inline"><input type="number" id="s-dscale" step="0.05" min="0" value="1"><span class="unit">×</span><button class="btn small" data-act="dscale">Scale</button></div><span class="hint">14 decay rates on a semitone grid, ' + dmin.toFixed(1) + '–' + dmax.toFixed(1) + ' dB/s now.</span></div>');
    }
    h.push('</div>');
    h.push('<div class="fields"><div class="field"><label class="label" for="s-ls">Loop start</label><div class="inline"><input type="number" id="s-ls" min="0" value="' + (L ? L.start : '') + '"><span class="unit" id="s-ls-s">' + (L ? fmtSec((4 + L.start) / 35000) : 'frames') + '</span></div></div>' +
      '<div class="field"><label class="label" for="s-ll">Loop length</label><div class="inline"><input type="number" id="s-ll" min="1" value="' + (L ? L.length : '') + '"><span class="unit" id="s-ll-s">' + (L ? fmtSec(L.length / 35000) : 'frames') + '</span></div></div>' +
      '<div class="field"><span class="label">Loop</span><div class="inline">' +
      '<button class="btn small" data-act="loop-apply">' + (ll ? 'Apply loop' : 'Add loop') + '</button>' +
      '<button class="btn small" data-act="loop-snap">Snap to zero crossings</button>' +
      (ll ? '<button class="btn small" data-act="loop-remove">Remove loop</button>' : '') + '</div><span class="hint">Frames at 35 kHz after the 4 warm-up frames. Applying re-encodes the sample; a loop shorter than ' + (E.MIN_LOOP / 35).toFixed(0) + ' ms is repeated until it is that long (no Nord file has a loop under 76 ms).</span></div>');
    if (!ll) h.push('<div class="field"><label class="label" for="s-trim">Length</label><div class="inline"><input type="number" id="s-trim" step="0.01" min="0.01" value="' + ((len + 4) / 35000).toFixed(2) + '"><span class="unit">s</span><button class="btn small" data-act="trim">Shorten</button></div></div>');
    h.push('</div>');
    h.push('<div class="row"><label class="btn small" for="s-wav">Replace audio from WAV…</label><input type="file" id="s-wav" accept=".wav,audio/wav,audio/x-wav" hidden>' +
      '<button class="btn small" data-act="export">Export WAV</button><button class="btn small" data-act="dup">Duplicate as new layer</button>' +
      '<button class="btn small danger" data-act="delete">Delete sample</button></div>');
    h.push('<p class="hint">Replacing uses the settings on the Import WAVs tab: ' + esc(impSummary()) + '.</p>');
    h.push('<details class="adv"><summary>Record values</summary><div class="fields">' +
      numField('s-partner', 'Partner layer (+50)', E.F.partner(r), 0, 65535, 'att of the matching layer in the other note set; kept up to date.') +
      numField('s-take', 'Take number (+110)', E.F.take(r), 0, 4294967295, 'Recording number, shared by the sizes of a piano.') +
      numField('s-b114', 'Value +114', r.raw[114], 0, 255, 'Notes: copy of the time value (R+0x20C) of the zone.') +
      numField('s-b115', 'Value +115', r.raw[115], 0, 255, 'Unknown.') +
      '</div><p class="hint mono" style="overflow-wrap:anywhere">' + hex(r.raw, 0, 118) + '</p></details>');
    h.push('</div>');
    return h.join('');
  }
  // change many samples at once
  function bulkScope() {
    var d = S.doc, B = S.bulk, roots = E.roots(d);
    var lo = roots.indexOf(B.lo) >= 0 ? B.lo : roots[0], hi = roots.indexOf(B.hi) >= 0 ? B.hi : roots[roots.length - 1];
    if (hi < lo) { var t = lo; lo = hi; hi = t; }
    var recs = d.records.filter(function (r) { return (B.set === 'all' || r.raw[4] === Number(B.set)) && r.zone >= lo && r.zone <= hi; });
    return { lo: lo, hi: hi, recs: recs, roots: roots };
  }
  function range(vals, fmt) {
    if (!vals.length) return '—';
    var a = Math.min.apply(null, vals), b = Math.max.apply(null, vals);
    return a === b ? fmt(a) : fmt(a) + ' to ' + fmt(b);
  }
  function bulkBox() {
    var d = S.doc, s = bulkScope(), B = S.bulk;
    var types = [0, 1, 2].filter(function (t) { return d.records.some(function (r) { return r.raw[4] === t; }); });
    var notes = s.recs.filter(function (r) { return r.raw[4] !== 2; }), looped = notes.filter(function (r) { return E.F.loopLength(r); });
    var dec = notes.map(function (r) { return E.q23ToDbs(E.F.decay(r)); });
    var tabs = [];
    notes.forEach(function (r) { E.F.decayTable(r).forEach(function (q) { tabs.push(E.q23ToDbs(q)); }); });
    var med = dec.slice().sort(function (a, b) { return a - b; })[Math.floor(dec.length / 2)] || 0;
    var rootOpts = function (cur) { return s.roots.map(function (r) { return '<option value="' + r + '"' + (r === cur ? ' selected' : '') + '>' + noteY(r) + '</option>'; }).join(''); };
    var h = ['<div class="box" id="bulk"><h3>Change many samples</h3><div class="row">' +
      '<label class="label" for="b-set">Samples</label><select id="b-set"><option value="all"' + (B.set === 'all' ? ' selected' : '') + '>All sets</option>' +
      types.map(function (t) { return '<option value="' + t + '"' + (String(t) === String(B.set) ? ' selected' : '') + '>' + SETS[t].label + '</option>'; }).join('') + '</select>' +
      '<label class="label" for="b-lo">zones</label><select id="b-lo">' + rootOpts(s.lo) + '</select><label class="label" for="b-hi">to</label><select id="b-hi">' + rootOpts(s.hi) + '</select>' +
      '<span class="status">' + plural(s.recs.length, 'sample') + (notes.length && notes.length < s.recs.length ? ', ' + plural(notes.length, 'note') : '') + '</span></div><div class="fields">'];
    h.push('<div class="field"><label class="label" for="b-level">Level</label><div class="inline"><input type="number" id="b-level" step="' + (v6() ? '0.1' : '1') + '" value="0"><span class="unit">dB</span>' +
      '<button class="btn small" data-act="b-level"' + (s.recs.length ? '' : ' disabled') + '>Change</button></div><span class="hint">Added to the level of each sample (now ' + esc(range(s.recs.map(levelDb), fmtDb)) + ').</span></div>');
    if (notes.length) {
      h.push('<div class="field"><label class="label" for="b-dfactor">Decay while looping</label>' +
        '<div class="inline"><input type="number" id="b-dfactor" step="0.1" min="0.1" max="10" value="' + S.imp.decayFactor + '"><span class="unit">× own fade</span><button class="btn small" data-act="b-measure"' + (looped.length ? '' : ' disabled') + '>From the recordings</button></div>' +
        '<div class="inline"><input type="number" id="b-decay" step="0.1" min="0" value="' + med.toFixed(1) + '"><span class="unit">dB/s</span><button class="btn small" data-act="b-decay">Set all</button></div>' +
        '<label class="check"><input type="checkbox" id="b-withtab"' + (B.withTab ? ' checked' : '') + '> Scale the decay tables along</label>' +
        '<span class="hint">Now ' + esc(range(dec, function (v) { return v.toFixed(1); })) + ' dB/s. <b>From the recordings</b> measures how fast each recording fades just before its loop and sets the loop decay to that times the factor: the Nord’s own instruments use 0.8 to 5.5 ×, 1.6 × in the middle, so the fade carries on smoothly when the loop starts.</span></div>');
      h.push('<div class="field"><label class="label" for="b-dtab">Decay table</label><div class="inline"><input type="number" id="b-dtab" step="0.05" min="0" value="1"><span class="unit">×</span><button class="btn small" data-act="b-dtab">Scale</button></div>' +
        '<span class="hint">14 rates one semitone apart (now ' + esc(range(tabs, function (v) { return v.toFixed(1); })) + ' dB/s). Not the loop fade: its use is unknown, and in 6.0 files such as the Vibraphone it is “no decay” on every note.</span></div>');
    }
    h.push('</div></div>');
    return h.join('');
  }
  function bulkAction(act) {
    var d = S.doc, s = bulkScope(), notes = s.recs.filter(function (r) { return r.raw[4] !== 2; });
    var scope = (S.bulk.set === 'all' ? 'all' : SETS[Number(S.bulk.set)].short.toLowerCase()) + ' samples ' + noteY(s.lo) + (s.hi > s.lo ? '–' + noteY(s.hi) : '');
    var withTab = $('b-withtab') ? $('b-withtab').checked : true;
    S.bulk.withTab = withTab;
    if (act === 'b-level') {
      var dv = Number($('b-level').value);
      if (!isFinite(dv) || !dv) { flash('Enter a level change in dB.', 'err'); return; }
      edit('Level of ' + scope + ' changed by ' + fmtDb(dv), function () { s.recs.forEach(function (r) { E.SET.level(r, levelRaw(levelDb(r) + dv)); }); });
    } else if (act === 'b-decay') {
      var v = Number($('b-decay').value);
      if (!(v >= 0)) { flash('Decay cannot be negative.', 'err'); return; }
      var q = v === 0 ? E.Q23 : E.dbsToQ23(v);
      edit('Decay while looping of ' + scope + ' set to ' + v.toFixed(2) + ' dB/s', function () { notes.forEach(function (r) { E.setLoopDecay(r, q, withTab); }); });
    } else if (act === 'b-measure') {
      var f = Number($('b-dfactor').value);
      if (!(f > 0 && f <= 10)) { flash('Enter a factor between 0.1 and 10.', 'err'); return; }
      S.imp.decayFactor = f;
      flash('Measuring ' + plural(notes.length, 'recording') + '…', '');
      setTimeout(function () {
        var done = 0, skipped = 0;
        edit('Decay while looping of ' + scope + ' from the recordings (' + f + ' ×)', function () {
          notes.forEach(function (r) {
            var q2 = E.naturalDecay(d, r, f);
            if (q2 === null) { skipped++; return; }
            E.setLoopDecay(r, q2, withTab); done++;
          });
        });
        flash('Set the loop decay of ' + plural(done, 'sample') + ' from its recording' + (skipped ? '; ' + skipped + ' without a loop or with too little sound before it kept theirs' : '') + '.', skipped ? 'warn' : 'ok');
      }, 30);
    } else if (act === 'b-dtab') {
      var k = Number($('b-dtab').value);
      if (!(k >= 0)) { flash('Enter a factor of 0 or more.', 'err'); return; }
      edit('Decay tables of ' + scope + ' scaled by ' + k, function () {
        notes.forEach(function (r) { E.SET.decayTable(r, E.F.decayTable(r).map(function (q3) { return Math.max(1, Math.min(E.Q23, E.Q23 - Math.round((E.Q23 - q3) * k))); })); });
      });
    }
  }
  function numField(id, label, v, mn, mx, hint) {
    return '<div class="field"><label class="label" for="' + id + '">' + esc(label) + '</label><input type="number" id="' + id + '" min="' + mn + '" max="' + mx + '" value="' + v + '"><span class="hint">' + esc(hint) + '</span></div>';
  }

  // waveform drawing
  function fitCanvas(cv, cssH) {
    var dpr = window.devicePixelRatio || 1, w = Math.max(50, cv.clientWidth);
    cv.width = Math.round(w * dpr); cv.height = Math.round(cssH * dpr);
    var g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { g: g, w: w, h: cssH };
  }
  function drawWave() {
    var cv = $('s-wave'); if (!cv || !S.wave) return;
    var f = fitCanvas(cv, 150), g = f.g, x = S.wave.x, n = x[0].length, W = f.w, H = f.h, L = S.loopEdit;
    g.clearRect(0, 0, W, H);
    if (L) {
      var a = (4 + L.start) / n * W, b = (4 + L.start + L.length) / n * W;
      g.fillStyle = token('--loop'); g.fillRect(a, 0, Math.max(1, b - a), H);
      g.fillStyle = token('--accent'); g.fillRect(a - 1, 0, 2, H); g.fillRect(b - 1, 0, 2, H);
    }
    var peak = 1;
    x.forEach(function (c) { for (var i = 0; i < n; i += 7) { var v = c[i] < 0 ? -c[i] : c[i]; if (v > peak) peak = v; } });
    var lanes = x.length, laneH = H / lanes;
    x.forEach(function (c, ci) {
      var mid = laneH * ci + laneH / 2, sc = (laneH / 2 - 3) / peak;
      g.fillStyle = token(ci ? '--wave-2' : '--wave');
      for (var px = 0; px < W; px++) {
        var i0 = Math.floor(px / W * n), i1 = Math.max(i0 + 1, Math.floor((px + 1) / W * n)), lo = 0, hi = 0;
        for (var i = i0; i < i1; i++) { var v = c[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
        g.fillRect(px, mid - hi * sc, 1, Math.max(1, (hi - lo) * sc));
      }
    });
    if (playhead !== null) { g.fillStyle = token('--ink'); g.fillRect(playhead / n * W, 0, 1, H); }
  }
  function drawSeam() {
    var cv = $('s-seam'), info = $('s-seam-info'); if (!cv || !S.wave || !S.loopEdit) return;
    var f = fitCanvas(cv, 96), g = f.g, x = S.wave.x, L = S.loopEdit, N = 160, W = f.w, H = f.h;
    var a = 4 + L.start, e = 4 + L.start + L.length, n = x[0].length;
    g.clearRect(0, 0, W, H);
    var peak = 1, seq = x.map(function (c) {
      var out = [];
      for (var i = e - N; i < e; i++) out.push(c[Math.max(0, Math.min(n - 1, i))]);
      for (i = a; i < a + N; i++) out.push(c[Math.max(0, Math.min(n - 1, i))]);
      out.forEach(function (v) { if (Math.abs(v) > peak) peak = Math.abs(v); });
      return out;
    });
    g.fillStyle = token('--accent'); g.fillRect(W / 2 - 0.5, 0, 1, H);
    seq.forEach(function (s, ci) {
      g.strokeStyle = token(ci ? '--wave-2' : '--wave'); g.lineWidth = 1.2; g.beginPath();
      s.forEach(function (v, i) { var px = i / (s.length - 1) * W, py = H / 2 - v / peak * (H / 2 - 4); if (i) g.lineTo(px, py); else g.moveTo(px, py); });
      g.stroke();
    });
    var steps = [], c0 = x[0];
    for (var i = Math.max(1, e - 400); i < e; i++) steps.push(Math.abs(c0[i] - c0[i - 1]));
    steps.sort(function (p, q) { return p - q; });
    var typical = steps.length ? steps[steps.length >> 1] : 0, jump = Math.abs(c0[Math.min(n - 1, a)] - c0[Math.max(0, e - 1)]);
    var same = true;
    for (var ci = 0; ci < x.length && same; ci++) for (var j = 1; j <= E.SEAM; j++) if (x[ci][Math.max(0, e - j)] !== x[ci][Math.max(0, a - j)]) { same = false; break; }
    if (info) info.textContent = 'Step at the seam: ' + jump + ' (typical step nearby: ' + typical + '). A seam step close to the typical step plays without a click. ' +
      (same ? 'The 4 frames before the loop end equal the 4 before the loop start, as a Nord needs.'
        : 'The 4 frames before the loop end differ from the 4 before the loop start; a Nord needs them equal (else the loop can turn into noise), and Apply loop copies them.');
  }
  var wdrag = null;
  $('p-samples').addEventListener('pointerdown', function (e) {
    var cv = e.target.closest && e.target.closest('#s-wave');
    if (!cv || !S.loopEdit || !S.wave) return;
    var r = cv.getBoundingClientRect(), n = S.wave.x[0].length, px = e.clientX - r.left, L = S.loopEdit;
    var a = (4 + L.start) / n * r.width, b = (4 + L.start + L.length) / n * r.width;
    if (Math.abs(px - a) < 8) wdrag = 'start'; else if (Math.abs(px - b) < 8) wdrag = 'end'; else return;
    e.preventDefault(); cv.setPointerCapture && cv.setPointerCapture(e.pointerId);
  });
  $('p-samples').addEventListener('pointermove', function (e) {
    var cv = $('s-wave');
    if (wdrag && cv && S.wave) {
      var r = cv.getBoundingClientRect(), n = S.wave.x[0].length, fr = Math.round((e.clientX - r.left) / r.width * n) - 4, L = S.loopEdit;
      var end = L.start + L.length;
      if (wdrag === 'start') { var st = Math.max(0, Math.min(end - 16, fr)); L.length = end - st; L.start = st; }
      else { var en = Math.max(L.start + 16, Math.min(n - 4, fr)); L.length = en - L.start; }
      $('s-ls').value = L.start; $('s-ll').value = L.length;
      $('s-ls-s').textContent = fmtSec((4 + L.start) / 35000); $('s-ll-s').textContent = fmtSec(L.length / 35000);
      drawWave(); drawSeam();
      return;
    }
    var t = e.target.closest && e.target.closest('rect.s');
    if (!t) { hideTip(); return; }
    var x = S.model.byUid[Number(t.getAttribute('data-uid'))];
    if (!x) return;
    var rr = x.rec, ll = E.F.loopLength(rr);
    showTip(e, [['strong', 'Velocity ≈ ' + x.layer.velLo + '–' + x.layer.velHi + ' · layer ' + (x.index + 1) + ' of ' + x.count],
      ['', describe(x)], ['', fmtSec((E.F.length(rr) + 4) / 35000) + (ll ? ', loop ' + fmtSec(ll / 35000) : ', one-shot') + ' · level ' + fmtDb(levelDb(rr))]]);
  });
  document.addEventListener('pointerup', function () { if (wdrag) { wdrag = null; flash('Loop moved: Apply loop to keep it.', 'warn'); } });
  $('p-samples').addEventListener('pointerleave', hideTip);
  $('p-samples').addEventListener('toggle', function (e) { if (e.target.id === 's-all') renderSamples.listOpen = e.target.open; }, true);

  function selectUid(uid) {
    stopAudio();
    S.sel = uid; S.wave = null; S.loopEdit = null;
    S.stale.samples = true; renderPanel('samples');
  }
  $('p-samples').addEventListener('click', function (e) {
    var rect = e.target.closest && e.target.closest('rect.s');
    if (rect) { selectUid(Number(rect.getAttribute('data-uid'))); return; }
    var tr = e.target.closest && e.target.closest('tr[data-uid]');
    if (tr) { selectUid(Number(tr.getAttribute('data-uid'))); var box = $('s-box'); if (box) box.scrollIntoView({ block: 'nearest' }); return; }
    var b = e.target.closest && e.target.closest('button[data-act]');
    if (!b) return;
    var act = b.getAttribute('data-act');
    if (act.indexOf('b-') === 0) bulkAction(act); else sampleAction(act);
  });
  $('p-samples').addEventListener('change', function (e) {
    var t = e.target, r = recByUid(S.sel), d = S.doc;
    if (t.id === 'b-set' || t.id === 'b-lo' || t.id === 'b-hi') {
      var B = S.bulk;
      if (t.id === 'b-set') B.set = t.value; else B[t.id === 'b-lo' ? 'lo' : 'hi'] = Number(t.value);
      S.stale.samples = true; renderPanel('samples'); return;
    }
    if (/^b-/.test(t.id)) return;
    if (!r) return;
    var x = S.model.byUid[S.sel], what = x ? noteY(x.zone.root) + ' ' + x.set.def.short.toLowerCase() + ' layer ' + (x.index + 1) : 'sample';
    if (t.id === 's-playloop') { playLoop = t.checked; return; }
    if (t.id === 's-wav') { if (t.files[0]) replaceAudio(r, t.files[0], what); t.value = ''; return; }
    if (t.id === 's-ls' || t.id === 's-ll') {
      var ls = Math.round(Number($('s-ls').value)), ll = Math.round(Number($('s-ll').value)), n = S.wave.x[0].length;
      if (isFinite(ls) && isFinite(ll) && ll >= 16 && ls >= 0 && 4 + ls + ll <= n) {
        S.loopEdit = { start: ls, length: ll };
        $('s-ls-s').textContent = fmtSec((4 + ls) / 35000); $('s-ll-s').textContent = fmtSec(ll / 35000);
        drawWave(); drawSeam();
      } else flash('The loop must lie inside the sample and be at least 16 frames long.', 'err');
      return;
    }
    var v = Number(t.value);
    if (!isFinite(v)) { flash('Enter a number.', 'err'); return; }
    if (t.id === 's-att') {
      v = Math.round(v);
      if (v < 0 || v > 255) { flash('att is 0…255.', 'err'); return; }
      edit('Layer position of ' + what + ' set to ' + v, function () { E.setAtt(d, r, v); });
    } else if (t.id === 's-level') {
      edit('Level of ' + what + ' set to ' + fmtDb(v), function () { E.SET.level(r, levelRaw(v)); });
    } else if (t.id === 's-decay') {
      if (v < 0) { flash('Decay cannot be negative.', 'err'); return; }
      edit('Decay of ' + what + ' set to ' + v.toFixed(2) + ' dB/s', function () { E.SET.decay(r, v === 0 ? E.Q23 : E.dbsToQ23(v)); });
    } else if (t.id === 's-partner' || t.id === 's-take' || t.id === 's-b114' || t.id === 's-b115') {
      var lim = { 's-partner': 65535, 's-take': 4294967295, 's-b114': 255, 's-b115': 255 }[t.id];
      v = Math.round(v);
      if (v < 0 || v > lim) { flash('Value out of range (0…' + lim + ').', 'err'); return; }
      edit(t.previousElementSibling.textContent + ' of ' + what + ' set to ' + v, function () {
        if (t.id === 's-partner') E.SET.partner(r, v); else if (t.id === 's-take') E.SET.take(r, v); else E.SET.byte(r, t.id === 's-b114' ? 114 : 115, v);
      });
    }
  });
  function sampleAction(act) {
    var r = recByUid(S.sel), d = S.doc;
    if (!r) return;
    var x = S.model.byUid[S.sel], what = x ? noteY(x.zone.root) + ' ' + x.set.def.short.toLowerCase() + ' layer ' + (x.index + 1) : 'sample';
    if (act === 'play') { playSel(); return; }
    if (act === 'stop') { stopAudio(); return; }
    var w = decodeSel();
    if (act === 'loop-apply') {
      var ls = Math.round(Number($('s-ls').value)), ll = Math.round(Number($('s-ll').value)), n = w.x[0].length;
      if (!(ll >= 16 && ls >= 0 && 4 + ls + ll <= n)) {
        if (!E.F.loopLength(r) && !$('s-ls').value) { ll = Math.round(Math.min(n * 0.25, 35000 * 0.5)); ls = n - 4 - ll; }
        else { flash('The loop must lie inside the sample and be at least 16 frames long.', 'err'); return; }
      }
      edit('Loop of ' + what + ' set to ' + ls + ' + ' + ll + ' frames', function () { E.setAudio(d, r, w.x, { start: ls, length: ll }); });
    } else if (act === 'loop-remove') {
      edit('Loop of ' + what + ' removed', function () { E.setAudio(d, r, w.x, null); });
    } else if (act === 'loop-snap') {
      var L = S.loopEdit || { start: Math.round(Number($('s-ls').value)), length: Math.round(Number($('s-ll').value)) };
      if (!(L.length >= 16)) { flash('Set a loop first.', 'err'); return; }
      var c = w.x[0], nn = c.length;
      var zc = function (i) { for (var dd = 0; dd < 2000; dd++) { var j = i + dd; if (j > 4 && j < nn && c[j - 1] < 0 && c[j] >= 0) return j; j = i - dd; if (j > 4 && j < nn && c[j - 1] < 0 && c[j] >= 0) return j; } return i; };
      var a = zc(4 + L.start), b = zc(4 + L.start + L.length);
      if (b - a < 16 || b > nn) { flash('No suitable zero crossings found.', 'warn'); return; }
      S.loopEdit = { start: a - 4, length: b - a };
      $('s-ls').value = a - 4; $('s-ll').value = b - a;
      $('s-ls-s').textContent = fmtSec(a / 35000); $('s-ll-s').textContent = fmtSec((b - a) / 35000);
      drawWave(); drawSeam();
      flash('Loop snapped to rising zero crossings: Apply loop to keep it.', 'warn');
    } else if (act === 'trim') {
      var secs = Number($('s-trim').value), frames = Math.round(secs * 35000);
      if (!(frames > 4 && frames <= w.x[0].length)) { flash('The new length must be shorter than the sample.', 'err'); return; }
      edit('Shortened ' + what + ' to ' + fmtSec(frames / 35000), function () {
        E.setAudio(d, r, w.x.map(function (c) { return c.subarray(0, frames); }), null);
      });
    } else if (act === 'dscale') {
      var f = Number($('s-dscale').value);
      if (!(f >= 0)) { flash('Enter a factor of 0 or more.', 'err'); return; }
      edit('Decay table of ' + what + ' scaled by ' + f, function () {
        E.SET.decayTable(r, E.F.decayTable(r).map(function (q) { return Math.max(1, Math.min(E.Q23, E.Q23 - Math.round((E.Q23 - q) * f))); }));
      });
    } else if (act === 'export') {
      var lp = E.F.loopLength(r) ? { start: E.F.loopStart(r), length: E.F.loopLength(r) } : null;
      var base = E.fileName(d).replace(/ [0-9.]+\.npno$/, '');
      var fn = (base + ' ' + (x ? x.set.def.short + ' ' + noteY(x.zone.root) + ' L' + (x.index + 1) : 'sample')).replace(/[\/\\:*?"<>|]/g, '-') + '.wav';
      deliver(E.wavBytes(w.x, r.zone, lp), fn, function (t, cls) { flash(t, cls); });
    } else if (act === 'space') {
      var lays = layersOf(r.zone, r.raw[4]), pos = null;
      if (lays.length < 2) { flash('This zone has only one layer of this set.', 'err'); return; }
      edit('Spaced the ' + lays.length + ' layers of ' + noteY(r.zone) + ' ' + SETS[r.raw[4]].short.toLowerCase(), function () { pos = E.spaceLayers(d, lays); });
      if (pos) flash('Layer positions of ' + noteY(r.zone) + ' now ' + pos.join(', ') + (v6() ? '' : ', levels to match') + '.', 'ok');
    } else if (act === 'dup') {
      var copy = edit('Duplicated ' + what + ' as a new layer', function () { return E.duplicate(d, r); });
      if (copy && copy.uid) selectUid(copy.uid);
    } else if (act === 'delete') {
      edit('Deleted ' + what, function () { E.remove(d, function (q) { return q.uid === r.uid; }); });
    }
  }

  // playback
  var actx = null, src = null, playLoop = true, playhead = null, phTimer = null, phStart = 0;
  function playSel() {
    stopAudio();
    var w = decodeSel(); if (!w) return;
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      if (actx.resume) actx.resume();
      var x = w.x, n = x[0].length, buf = actx.createBuffer(x.length, n, 35000), k = 3.8 / 32768;
      x.forEach(function (c, ci) { var dch = buf.getChannelData(ci); for (var i = 0; i < n; i++) dch[i] = c[i] * k; });
      src = actx.createBufferSource(); src.buffer = buf;
      var L = S.loopEdit;
      if (playLoop && L) { src.loop = true; src.loopStart = (4 + L.start) / 35000; src.loopEnd = (4 + L.start + L.length) / 35000; }
      src.connect(actx.destination);
      src.onended = function () { if (src === this) { src = null; playhead = null; clearInterval(phTimer); drawWave(); } };
      src.start(); phStart = actx.currentTime;
      clearInterval(phTimer);
      phTimer = setInterval(function () {
        if (!src) return;
        var t = (actx.currentTime - phStart) * 35000, L2 = S.loopEdit;
        if (src.loop && L2 && t > 4 + L2.start + L2.length) t = 4 + L2.start + ((t - 4 - L2.start) % L2.length);
        playhead = Math.min(t, n - 1); drawWave();
      }, 50);
    } catch (e) { flash('Playback is not available here.', 'err'); }
  }
  function stopAudio() {
    if (src) { try { src.stop(); } catch (e) { /* already stopped */ } src = null; }
    clearInterval(phTimer); playhead = null;
    if ($('s-wave')) drawWave();
  }

  // ------------------------------------------------------------- WAV import (single and batch)
  function impSummary() {
    var o = S.imp;
    return (o.level === 'peak' ? 'level matched to the replaced sample' : 'level from the WAV') + (o.gain ? ' ' + signed(o.gain) + ' dB' : '') +
      ', ' + (o.loops ? 'loops from the WAV' : 'no loops') + ', ' + (o.tune ? 'tuned to the zone' : 'pitch as recorded') +
      ', ' + (o.decay === 'measure' ? 'decay while looping ' + o.decayFactor + ' × the recording’s own fade' : 'decay while looping kept');
  }
  /** After new audio went into rec: loop decay from the recording (notes), level of a made-up release. */
  function afterImport(rec) {
    var t = rec.raw[4], out = '';
    if (t !== 2 && S.imp.decay === 'measure' && E.F.loopLength(rec)) {
      var q = E.naturalDecay(S.doc, rec, S.imp.decayFactor);
      if (q !== null) { E.setLoopDecay(rec, q, true); out = 'loop decay ' + E.q23ToDbs(q).toFixed(1) + ' dB/s'; }
    }
    if (t === 2 && rec.synth) { E.fitReleaseLevel(S.doc, rec); delete rec.synth; }
    return out;
  }
  function transposeFor(rec, wav, nameNote) {
    if (!S.imp.tune) return { t: 0, note: '', big: false };
    var root = wav.unity !== null ? wav.unity + wav.fraction : (nameNote !== null && nameNote !== undefined ? nameNote : null);
    if (root === null) return { t: 0, note: 'no root note found, pitch as recorded', big: false };
    var t = rec.zone - root - tuneCents(rec.zone) / 100;
    return { t: t, big: Math.abs(t) >= 1, note: Math.abs(t) > 0.004 ? 'shifted ' + (t > 0 ? '+' : '−') + Math.abs(t).toFixed(2) + ' semitones' + (Math.abs(t) >= 1 ? ' to the zone root ' + noteY(rec.zone) : '') : '' };
  }
  function importOne(rec, wav, nameNote) {
    var tr = transposeFor(rec, wav, nameNote);
    var info = E.importAudio(S.doc, rec, wav, { level: S.imp.level, gainDb: S.imp.gain, useLoop: S.imp.loops, transpose: tr.t });
    var parts = [tr.note, afterImport(rec)];
    if (info.loopRepeats > 1) parts.push('loop repeated ' + info.loopRepeats + '× (' + (E.F.loopLength(rec) / info.loopRepeats / 35).toFixed(1) + ' ms is shorter than any loop in the Nord files)');
    return { info: info, note: parts.filter(Boolean).join(', '), big: !!tr.big };
  }
  function replaceAudio(rec, file, what) {
    flash('Reading ' + file.name + '…', '');
    file.arrayBuffer().then(function (buf) {
      var wav;
      try { wav = E.parseWav(new Uint8Array(buf)); } catch (e) { flash(file.name + ': ' + e.message, 'err'); return; }
      var res = edit('Replaced audio of ' + what + ' with ' + file.name, function () { return importOne(rec, wav, null); });
      if (res && res.info) flash('Imported ' + file.name + ': ' + fmtSec((res.info.length + 4) / 35000) + (res.info.clipped ? ', ' + res.info.clipped + ' values clipped' : '') + (res.note ? ', ' + res.note : '') + '.', res.info.clipped ? 'warn' : 'ok');
    });
  }

  // dynamics markings in file names, as a velocity for ordering layers
  var DYN = { ppp: 16, pp: 32, p: 48, mp: 64, mf: 80, f: 96, ff: 112, fff: 127 };
  function parseName(name) {
    var base = name.replace(/\.[^.]*$/, ''), note = null, noteSpan = null, m = base.match(/(?:^|[^A-Za-z])([A-Ga-g])(#|b|s)?(-?[0-9])(?![0-9])/);
    if (m) {
      var pc = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 }[m[1].toLowerCase()] + (m[2] === '#' || m[2] === 's' ? 1 : (m[2] === 'b' ? -1 : 0));
      note = (Number(m[3]) + (S.imp.octave === 'c3' ? 2 : 1)) * 12 + pc;
      noteSpan = [m.index + m[0].length - m[1].length - (m[2] || '').length - m[3].length, m.index + m[0].length];
    } else {
      var mn = base.match(/(?:^|[^0-9])([0-9]{2,3})(?![0-9])/);
      if (mn && Number(mn[1]) >= 21 && Number(mn[1]) <= 108) {
        note = Number(mn[1]);
        noteSpan = [mn.index + mn[0].length - mn[1].length, mn.index + mn[0].length];
      }
    }
    // a velocity range: the last pair of whole numbers, low before high and at most 127 ("_81_127",
    // "41-80"), not counting the note's own digits
    var vel = null, velSpan = null, re = /([0-9]{1,3})[ _-]+([0-9]{1,3})(?![0-9])/g, mm;
    while ((mm = re.exec(base)) !== null) {
      var at = mm.index;
      re.lastIndex = at + 1;
      if (at > 0 && /[0-9]/.test(base.charAt(at - 1))) continue;
      if (noteSpan && at < noteSpan[1] && at + mm[0].length > noteSpan[0]) continue;
      var lo = Number(mm[1]), hi = Number(mm[2]);
      if (lo < hi && hi <= 127) { vel = { lo: lo, hi: hi }; velSpan = [at, at + mm[0].length]; }
    }
    function inVel(i) { return velSpan && i >= velSpan[0] && i < velSpan[1]; }
    var lm = base.match(/(?:^|[^A-Za-z])(?:v|vel|l|lay|layer)[ _-]?([0-9]{1,2})(?![0-9])/i), layer = null;
    if (lm && !inVel(lm.index + lm[0].length - lm[1].length)) layer = Number(lm[1]);
    var dm = base.match(/(?:^|[^A-Za-z])(ppp|pp|p|mp|mf|f|ff|fff)(?![A-Za-z0-9#])/i), dyn = dm ? dm[1].toLowerCase() : null;
    var set = /rel|release/i.test(base) ? 2 : (/ped|pedal|pdown|sus/i.test(base) ? 1 : 0);
    // how loud the file is meant to play: its velocity range, or else its dynamics marking
    var loud = vel ? vel.hi * 1000 + vel.lo : (dyn ? DYN[dyn] * 1000 : null);
    return { note: note, layer: layer, set: set, vel: vel, dyn: dyn, loud: loud };
  }
  function layersOf(root, type) {
    return S.doc.records.filter(function (r) { return r.zone === root && r.raw[4] === type; }).sort(function (a, b) { return a.raw[5] - b.raw[5]; });
  }
  function autoMap(row) {
    if (row.manual || !row.wav) return;
    var p = parseName(row.file.name), d = S.doc, roots = E.roots(d), km = E.keymap(d), wn = row.wav.unity;
    var note = wn !== null ? wn : p.note;
    row.nameNote = p.note;
    row.note = note;
    row.src = wn !== null ? 'WAV' : (p.note !== null ? 'name' : '');
    row.conflict = wn !== null && p.note !== null && wn !== p.note ? p.note : null;
    var types = setTypes(), want = row.forceSet !== undefined ? row.forceSet : (S.imp.setMode === 'auto' ? p.set : S.imp.setMode);
    row.set = types.indexOf(want) >= 0 ? want : types[0];
    var okNote = note !== null && note !== undefined && note >= 0 && note <= 127;
    row.isNew = false;
    if (!okNote) row.root = null;
    else if (layersOf(note, row.set).length) row.root = note;                     // the zone on the WAV's note
    else if (row.set === 2) {                                                     // releases go to the zone that plays the note
      var z = roots.indexOf(note) >= 0 ? note : (km[note] !== 255 ? km[note] : null);
      row.root = z;
      if (z !== null && !layersOf(z, 2).length) { if (canAdd(z, 2)) row.isNew = true; else row.root = null; }
    }
    else if (S.imp.between === 'new' && canAdd(note, row.set)) { row.root = note; row.isNew = true; }
    else row.root = roots.indexOf(note) >= 0 ? note : (km[note] !== 255 ? km[note] : null);   // the zone that plays the note
    row.nameLayer = p.layer;
    row.loud = p.loud;
    row.velText = p.vel ? 'velocity ' + p.vel.lo + '–' + p.vel.hi : (p.dyn ? p.dyn : '');
    if (row.isNew) { row.layer = p.layer !== null ? p.layer : 1; return; }
    var lays = row.root === null ? [] : layersOf(row.root, row.set);
    var idx = p.layer !== null ? p.layer : 1;
    if (S.imp.order === 'soft' && p.layer !== null) idx = lays.length - p.layer + 1;
    row.layer = Math.max(1, Math.min(Math.max(1, lays.length), idx));
  }
  /** WAVs that go to the same zone and set and carry a velocity range or a dynamics marking in
   *  their names (and no layer number) become that zone's layers, loudest first.  Files of that
   *  zone imported earlier in this session count along and keep their layers.  A new zone gets one
   *  layer per loudness; an existing zone takes the files in its other layers, loudest first, and
   *  gets more layers when it has too few.  When the files then make up every layer of the zone,
   *  the import spaces the layers like the Nord's own (E.spaceLayers).  Files that play equally
   *  loud (alternative takes) land on one layer, so the list asks to pick one. */
  function rankLayers() {
    var groups = {};
    S.imp.vgroups = {};
    S.imp.rows.forEach(function (row) {
      row.velRank = false; row.extra = 0; row.targetUid = null; row.growIdx = 0; row.vg = null;
      if (row.manual || !row.wav || row.error || row.loud === null || row.loud === undefined) return;
      if ((row.nameLayer !== null && row.nameLayer !== undefined) || row.root === null || row.root === undefined) return;
      if (row.result && (row.result.err || !row.uid)) return;
      var k = (row.isNew ? 'n' : 'r') + row.root + ':' + row.set;
      (groups[k] = groups[k] || []).push(row);
    });
    Object.keys(groups).forEach(function (k) {
      var g = groups[k], pend = g.filter(function (r) { return !r.result; });
      if (!pend.length || g.length < 2) return;
      var root = g[0].root, set = g[0].set, isNew = g[0].isNew, lays = isNew ? [] : layersOf(root, set), pinned = [];
      g.forEach(function (r) { var rec = r.result ? recByUid(r.uid) : null; if (rec && rec.audio === r.audio && lays.indexOf(rec) >= 0) pinned.push({ row: r, rec: rec }); });   // still holds that import (not undone)
      var free = lays.filter(function (rec) { return !pinned.some(function (q) { return q.rec === rec; }); }), f = free.length;
      var keys = [];
      pend.forEach(function (r) { if (keys.indexOf(r.loud) < 0) keys.push(r.loud); });
      keys.sort(function (a, b) { return b - a; });
      var n = keys.length, vg = { root: root, set: set, isNew: isNew, grow: 0, space: false, rows: pend, pinned: pinned };
      pend.forEach(function (r) { r.velRank = true; r.vg = k; });
      if (isNew) {
        pend.forEach(function (r) { r.layer = keys.indexOf(r.loud) + 1; r.rankOf = n; });
        vg.space = n > 1;
      } else if (f > n) {                       // more layers than files: spread, the rest keep their samples
        pend.forEach(function (r) {
          var i = keys.indexOf(r.loud), t = free[n === 1 ? 0 : Math.round(i * (f - 1) / (n - 1))];
          r.targetUid = t.uid; r.layer = lays.indexOf(t) + 1; r.rankOf = lays.length; r.extra = f - n;
        });
      } else {                                  // every other layer gets a file; more layers if needed
        vg.grow = n - f;
        pend.forEach(function (r) {
          var i = keys.indexOf(r.loud);
          if (i < f) { r.targetUid = free[i].uid; r.layer = lays.indexOf(free[i]) + 1; }
          else { r.growIdx = i - f + 1; r.layer = lays.length + r.growIdx; }
          r.rankOf = lays.length + vg.grow;
        });
        vg.space = lays.length + vg.grow > 1;
      }
      S.imp.vgroups[k] = vg;
    });
  }
  /** A WAV can become a new zone (or new samples of a set in a zone) at a key 0-108 when the file
   *  has samples of that set to copy settings from.  Release samples go into an existing zone with
   *  notes and dampers, and can be made from scratch when the file has none. */
  function canAdd(note, type) {
    var d = S.doc;
    if (!(note >= 0 && note <= 108) || layersOf(note, type).length) return false;
    if (type === 2) return d.head[0x30C + note] > 0 && d.records.some(function (r) { return r.zone === note && r.raw[4] !== 2; });
    return d.records.some(function (r) { return r.raw[4] === type; });
  }
  /** Sets a WAV can go into: those the file has, plus release samples when a zone has dampers. */
  function setTypes() {
    var d = S.doc, t = [0, 1, 2].filter(function (ty) { return d.records.some(function (r) { return r.raw[4] === ty; }); });
    if (t.indexOf(2) < 0 && d.records.some(function (r) { return r.raw[4] !== 2 && d.head[0x30C + r.zone] > 0; })) t.push(2);
    return t;
  }
  function targetOf(row) {
    if (row.isNew || row.root === null || row.root === undefined) return null;
    if (row.velRank) return row.targetUid ? recByUid(row.targetUid) : null;
    var lays = layersOf(row.root, row.set);
    return lays[row.layer - 1] || null;
  }
  /** Identifies what a row writes to, so two rows on the same target can be flagged. */
  function targetKey(row) {
    if (row.isNew) return row.root === null || row.root === undefined ? null : 'n' + row.root + ':' + row.set + ':' + row.layer;
    if (row.velRank && row.growIdx) return 'g' + row.root + ':' + row.set + ':' + row.growIdx;
    var t = targetOf(row);
    return t ? 'r' + t.uid : null;
  }
  function addWavs(list) {
    var files = Array.prototype.filter.call(list, function (f) { return /\.wav$/i.test(f.name); });
    if (!files.length) { flash('No .wav files among those.', 'err'); return; }
    Promise.all(files.map(function (f) {
      return f.arrayBuffer().then(function (b) {
        var row = { id: nextRow++, file: f, wav: null, error: null, result: null, manual: false };
        try { row.wav = E.parseWav(new Uint8Array(b)); } catch (e) { row.error = e.message; }
        autoMap(row);
        return row;
      });
    })).then(function (rows) {
      S.imp.rows = S.imp.rows.concat(rows);
      setTab('import'); S.stale.import = true; renderPanel('import');
    });
  }
  function renderImport() {
    var o = S.imp, d = S.doc;
    rankLayers();
    $('imp-opts').innerHTML = '<h3>Settings</h3><div class="fields">' +
      '<div class="field"><span class="label">Note names in file names</span><div class="seg" role="radiogroup" aria-label="Octave numbering">' +
      '<label><input type="radio" name="imp-oct" id="imp-oct-c3" value="c3"' + (o.octave === 'c3' ? ' checked' : '') + '><span>C3 = MIDI 60</span></label>' +
      '<label><input type="radio" name="imp-oct" id="imp-oct-c4" value="c4"' + (o.octave === 'c4' ? ' checked' : '') + '><span>C4 = MIDI 60</span></label></div>' +
      '<span class="hint">Yamaha and this page call middle C &#8220;C3&#8221;; many sample tools call it &#8220;C4&#8221;.</span></div>' +
      '<div class="field"><span class="label">Layer numbers in file names</span><div class="seg" role="radiogroup" aria-label="Layer order">' +
      '<label><input type="radio" name="imp-order" id="imp-order-loud" value="loud"' + (o.order === 'loud' ? ' checked' : '') + '><span>1 = loudest</span></label>' +
      '<label><input type="radio" name="imp-order" id="imp-order-soft" value="soft"' + (o.order === 'soft' ? ' checked' : '') + '><span>1 = softest</span></label></div></div>' +
      '<div class="field"><span class="label">Level</span><div class="seg" role="radiogroup" aria-label="Level">' +
      '<label><input type="radio" name="imp-level" id="imp-level-peak" value="peak"' + (o.level === 'peak' ? ' checked' : '') + '><span>Match replaced sample</span></label>' +
      '<label><input type="radio" name="imp-level" id="imp-level-wav" value="wav"' + (o.level === 'wav' ? ' checked' : '') + '><span>WAV level</span></label></div>' +
      '<div class="inline"><label class="hint" for="imp-gain">Extra gain</label><input type="number" id="imp-gain" step="0.5" value="' + o.gain + '"><span class="unit">dB</span></div></div>' +
      '<div class="field"><span class="label">Loops and pitch</span><label class="check"><input type="checkbox" id="imp-loops"' + (o.loops ? ' checked' : '') + '> Use the loop stored in the WAV</label>' +
      '<label class="check"><input type="checkbox" id="imp-tune"' + (o.tune ? ' checked' : '') + '> Tune to the zone (root note from the WAV or its name)</label>' +
      '<span class="hint">Tuning also undoes the zone’s tuning correction, so the new sample plays in tune.</span></div>' +
      '<div class="field"><span class="label">WAVs between zones</span><div class="seg" role="radiogroup" aria-label="WAVs between zones">' +
      '<label><input type="radio" name="imp-between" id="imp-between-new" value="new"' + (o.between === 'new' ? ' checked' : '') + '><span>New zone at the WAV’s note</span></label>' +
      '<label><input type="radio" name="imp-between" id="imp-between-play" value="play"' + (o.between === 'play' ? ' checked' : '') + '><span>Zone that plays the note</span></label></div>' +
      '<span class="hint">A WAV whose note is a zone’s root replaces a sample of that zone. Any other WAV becomes a new zone at its own note, played by the keys around it (at most a semitone above it), or replaces a sample of the zone that plays its note.</span></div>' +
      '<div class="field"><span class="label">Import as</span><div class="seg" role="radiogroup" aria-label="Import as">' +
      '<label><input type="radio" name="imp-setmode" value="auto"' + (o.setMode === 'auto' ? ' checked' : '') + '><span>From the names</span></label>' +
      setTypes().map(function (t) { return '<label><input type="radio" name="imp-setmode" value="' + t + '"' + (o.setMode === t ? ' checked' : '') + '><span>' + ['Notes', 'Pedal down', 'Releases'][t] + '</span></label>'; }).join('') + '</div>' +
      '<span class="hint">From the names: “rel” or “release” in a file name makes it a release sample, “ped” or “sus” a pedal-down note. A release WAV goes into the zone that plays its note' +
      (d.records.some(function (r) { return r.raw[4] === 2; }) ? '' : '; this file has none yet, so the first ones are made by the rules of the Nord files (only on keys with dampers)') + '.</span></div>' +
      '<div class="field"><span class="label">Decay while looping</span><div class="seg" role="radiogroup" aria-label="Decay while looping">' +
      '<label><input type="radio" name="imp-decay" value="measure"' + (o.decay === 'measure' ? ' checked' : '') + '><span>From the recording</span></label>' +
      '<label><input type="radio" name="imp-decay" value="keep"' + (o.decay === 'keep' ? ' checked' : '') + '><span>Keep the zone’s</span></label></div>' +
      '<div class="inline"><input type="number" id="imp-dfactor" step="0.1" min="0.1" max="10" value="' + o.decayFactor + '"><span class="unit">× the recording’s own fade before its loop</span></div>' +
      '<span class="hint">The Nord’s own instruments use 0.8 to 5.5 ×, 1.6 × in the middle.</span></div></div>';
    var rows = o.rows, h = [];
    if (!rows.length) {
      h.push('<p class="hint">No WAV files yet. Every file you add appears here with the sample it will replace or the zone it will add.</p>');
    } else {
      var roots = E.roots(d), types = setTypes(), hasRel = d.records.some(function (r) { return r.raw[4] === 2; });
      var seen = {}, ready = 0, adds = {};
      rows.forEach(function (row) { var k = targetKey(row); if (k) seen[k] = (seen[k] || 0) + 1; });
      h.push('<div class="table-wrap"><table><thead><tr><th>File</th><th>Note</th><th>Set</th><th>Zone</th><th>Layer</th><th>Status</th><th></th></tr></thead><tbody>');
      rows.forEach(function (row) {
        var key = targetKey(row), st;
        if (row.error) st = '<span class="status err">' + esc(row.error) + '</span>';
        else if (row.result) st = '<span class="status ' + (row.result.err ? 'err' : (row.result.warn ? 'warn' : 'ok')) + '">' + esc(row.result.text) + '</span>';
        else if (!key) st = '<span class="status warn">Choose a zone and layer</span>';
        else if (seen[key] > 1) st = '<span class="status warn">Same ' + (row.isNew ? 'new zone and layer' : 'sample') + ' as another file' + (row.velRank ? ' (equally loud)' : '') + '</span>';
        else {
          st = '<span class="status">Ready' + (row.isNew ? (row.set === 2 ? ', new release sample' + (hasRel ? '' : ' (made by the Nord rules)') : (roots.indexOf(row.root) >= 0 ? ', new samples in this zone' : ', new zone')) : (row.growIdx ? ', new layer' : '')) + (row.wav.loop && o.loops && row.set !== 2 ? ', looped' : '') +
            (row.extra ? ', ' + plural(row.extra, 'other layer') + ' of the zone keep' + (row.extra === 1 ? 's' : '') + ' ' + (row.extra === 1 ? 'its' : 'their') + ' sample' + (row.extra === 1 ? '' : 's') : '') + '</span>'; ready++;
          if (row.isNew && roots.indexOf(row.root) < 0) adds[row.root] = 1;
        }
        var lays = row.isNew || row.root === null || row.root === undefined ? [] : layersOf(row.root, row.set);
        var newOpt = row.set !== 2 && row.note !== null && row.note !== undefined && canAdd(row.note, row.set)
          ? '<option value="new"' + (row.isNew ? ' selected' : '') + '>' + (roots.indexOf(row.note) >= 0 ? noteY(row.note) + ' (add samples)' : 'New zone ' + noteY(row.note)) + '</option>' : '';
        h.push('<tr><td title="' + esc(row.file.name) + '">' + esc(row.file.name.length > 34 ? row.file.name.slice(0, 32) + '…' : row.file.name) + '</td><td>' + (row.note !== null && row.note !== undefined ? noteY(row.note) + ' <span class="muted">(' + row.src + ')</span>' : '—') +
          (row.conflict !== null && row.conflict !== undefined ? '<br><span class="status warn">name says ' + noteY(row.conflict) + '</span>' : '') +
          (row.velText ? '<br><span class="muted">' + esc(row.velText) + '</span>' : '') + '</td>' +
          '<td><select data-row="' + row.id + '" data-f="set" aria-label="Set">' + types.map(function (ty) { return '<option value="' + ty + '"' + (ty === row.set ? ' selected' : '') + '>' + SETS[ty].short + '</option>'; }).join('') + '</select></td>' +
          '<td><select data-row="' + row.id + '" data-f="root" aria-label="Zone"><option value="">—</option>' + newOpt + roots.map(function (r) { return '<option value="' + r + '"' + ((!row.isNew || row.set === 2) && r === row.root ? ' selected' : '') + '>' + noteY(r) + '</option>'; }).join('') + '</select></td>' +
          '<td>' + (row.isNew || row.growIdx ? '<select data-row="' + row.id + '" data-f="layer" aria-label="Layer" disabled><option>' + row.layer + (row.velRank ? ' of ' + row.rankOf : '') + ' (new)</option></select>'
            : '<select data-row="' + row.id + '" data-f="layer" aria-label="Layer">' + (lays.length ? lays.map(function (L, i) { return '<option value="' + (i + 1) + '"' + (i + 1 === row.layer ? ' selected' : '') + '>' + (i + 1) + ' of ' + lays.length + ' (att ' + L.raw[5] + ')</option>'; }).join('') : '<option value="1">—</option>') + '</select>') + '</td>' +
          '<td>' + st + '</td><td><button class="btn small" data-rm="' + row.id + '">Remove</button></td></tr>');
      });
      h.push('</tbody></table></div>');
      var nAdd = Object.keys(adds).length;
      h.push('<div class="row"><button class="btn primary" id="imp-run"' + (ready && !o.running ? '' : ' disabled') + '>Import ' + plural(ready, 'file') + '</button><button class="btn small" id="imp-clear">Clear list</button><span class="status" id="imp-status"></span></div>' +
        (nAdd ? '<p class="hint">Adds ' + plural(nAdd, 'zone') + '. A new zone takes the settings of the zone next to it (decay, damper values, layer positions, spread over as many layers as it gets files); its keys are the ones nearer to it than to their old zone, up to a semitone above its root.</p>' : '') +
        (rows.some(function (r) { return r.extra; }) ? '<p class="hint">Some zones have more layers than you have files for them. To keep only your layers, first reduce the layers per zone (Remove, Velocity layers), then add the files again.</p>' : '') +
        (rows.some(function (r) { return r.velRank; }) ? '<p class="hint">Files of one note with a velocity range or a dynamics marking in their names (like <code>_81_127</code> or <code>mf</code>) become the layers of one zone, loudest first; the zone gets more layers if it has too few. ' +
          'A .npno file stores no velocity ranges, only each layer\'s position, and the Nord\'s own velocity curve decides where one layer takes over from the next (about halfway between their positions). ' +
          'So when your files make up all layers of a zone, the import spaces them like the Nord\'s own zones with that many layers: ' + E.layerPositions(d, 3).join(', ') + ' for three layers in this file' +
          (d.version >= 600 ? '' : ', with each layer playing that many dB below the loudest') + '. To move where a layer starts, change its position (Samples, Layer position).</p>' : ''));
    }
    $('imp-list').innerHTML = h.join('');
  }
  $('p-import').addEventListener('change', function (e) {
    var t = e.target, o = S.imp;
    if (t.name === 'imp-oct') { o.octave = t.value; o.rows.forEach(autoMap); }
    else if (t.name === 'imp-order') { o.order = t.value; o.rows.forEach(autoMap); }
    else if (t.name === 'imp-between') { o.between = t.value; o.rows.forEach(autoMap); }
    else if (t.name === 'imp-setmode') { o.setMode = t.value === 'auto' ? 'auto' : Number(t.value); o.rows.forEach(function (r) { delete r.forceSet; if (!r.result) r.manual = false; autoMap(r); }); }
    else if (t.name === 'imp-decay') o.decay = t.value;
    else if (t.id === 'imp-dfactor') { var fv = Number(t.value); if (fv > 0 && fv <= 10) o.decayFactor = fv; else flash('Enter a factor between 0.1 and 10.', 'err'); }
    else if (t.name === 'imp-level') o.level = t.value;
    else if (t.id === 'imp-gain') o.gain = Number(t.value) || 0;
    else if (t.id === 'imp-loops') o.loops = t.checked;
    else if (t.id === 'imp-tune') o.tune = t.checked;
    else if (t.hasAttribute('data-row')) {
      var row = o.rows.filter(function (r) { return r.id === Number(t.getAttribute('data-row')); })[0], f = t.getAttribute('data-f');
      if (!row) return;
      row.result = null;
      if (f === 'set') {                       // map the row again as that set
        row.forceSet = Number(t.value); row.manual = false; autoMap(row);
        S.stale.import = true; renderPanel('import'); return;
      }
      row.manual = true;
      if (f === 'root' && row.set === 2) {     // releases: the chosen zone gets a new release or one is replaced
        row.root = t.value === '' ? null : Number(t.value);
        row.isNew = row.root !== null && !layersOf(row.root, 2).length && canAdd(row.root, 2);
        if (row.isNew) row.layer = row.nameLayer !== null && row.nameLayer !== undefined ? row.nameLayer : 1;
      } else if (f === 'root') {
        row.isNew = t.value === 'new';
        row.root = t.value === '' ? null : (row.isNew ? row.note : Number(t.value));
        if (row.isNew) row.layer = row.nameLayer !== null && row.nameLayer !== undefined ? row.nameLayer : 1;
      } else row.layer = Number(t.value);
      if (!row.isNew) {
        var lays = row.root === null ? [] : layersOf(row.root, row.set);
        row.layer = Math.max(1, Math.min(Math.max(1, lays.length), row.layer));
      }
    } else if (t.id === 'wav-pick') { if (t.files.length) addWavs(t.files); t.value = ''; return; }
    S.stale.import = true; renderPanel('import');
    S.stale.samples = true;
  });
  $('p-import').addEventListener('click', function (e) {
    var b = e.target.closest('button');
    if (!b) return;
    if (b.hasAttribute('data-rm')) {
      var id = Number(b.getAttribute('data-rm'));
      S.imp.rows = S.imp.rows.filter(function (r) { return r.id !== id; });
      S.stale.import = true; renderPanel('import'); return;
    }
    if (b.id === 'imp-clear') { S.imp.rows = []; S.stale.import = true; renderPanel('import'); return; }
    if (b.id === 'imp-run') runImport();
  });
  function runImport() {
    rankLayers();
    var o = S.imp, d = S.doc, seen = {}, jobs = [], groups = {}, grow = {}, rootsBefore = E.roots(d), added = 0;
    o.rows.forEach(function (row) { var k = targetKey(row); if (k && !row.error && !row.result) seen[k] = (seen[k] || 0) + 1; });
    o.rows.forEach(function (row) {
      var k = targetKey(row);
      if (!k || row.error || row.result || seen[k] !== 1) return;
      if (!row.isNew && row.growIdx) { (grow[row.vg] = grow[row.vg] || []).push(row); return; }
      if (!row.isNew) { jobs.push({ row: row, uid: targetOf(row).uid }); return; }
      var g = row.root + ':' + row.set;
      (groups[g] = groups[g] || { root: row.root, set: row.set, rows: [] }).rows.push(row);
    });
    var glist = Object.keys(groups).map(function (k) { return groups[k]; });
    if (!jobs.length && !glist.length && !Object.keys(grow).length) return;
    var snap = E.snapshot(d), done = 0, ok = 0, vgs = o.vgroups || {}, spaced = [];
    // zones that get more layers for velocity-ranked files: copies of their softest layer, filled below
    Object.keys(grow).forEach(function (k) {
      var vg = vgs[k], src = layersOf(vg.root, vg.set).slice(-1)[0];
      grow[k].sort(function (a, b) { return a.growIdx - b.growIdx; }).forEach(function (row) { jobs.push({ row: row, uid: E.duplicate(d, src).uid, made: true }); });
    });
    // new zones first, lowest root first: each takes the keys nearer to it than to their zone
    glist.sort(function (a, b) { return (a.root - b.root) || (a.set - b.set); }).forEach(function (g) {
      g.rows.sort(function (a, b) { return a.layer - b.layer; });
      if (o.order === 'soft' && !g.rows.some(function (r) { return r.velRank; })) g.rows.reverse();   // records come back loudest first
      try {
        var recs = E.addZone(d, g.root, g.set, g.rows.length);
        if (rootsBefore.indexOf(g.root) < 0) added++;
        g.rows.forEach(function (row, i) { jobs.push({ row: row, uid: recs[i].uid, made: true }); });
      } catch (e) { g.rows.forEach(function (row) { row.result = { err: true, text: (e && e.message) || String(e) }; }); }
    });
    if (!jobs.length) { render(); setTab('import'); return; }
    o.running = true; S.stale.import = true; renderPanel('import');
    (function step() {
      if (done >= jobs.length) {
        o.running = false;
        // zones whose layers all came from velocity-ranked files: positions like the Nord's own zones
        Object.keys(vgs).forEach(function (k) {
          var vg = vgs[k];
          if (!vg.space) return;
          var mem = vg.pinned.map(function (q) { return { loud: q.row.loud, rec: recByUid(q.row.uid) }; })
            .concat(vg.rows.filter(function (r) { return r.result && !r.result.err && r.uid; }).map(function (r) { return { loud: r.loud, rec: recByUid(r.uid) }; }));
          var lays = mem.length && mem[0].rec ? layersOf(mem[0].rec.zone, vg.set) : [];
          if (mem.length < 2 || mem.length !== lays.length || mem.some(function (x) { return !x.rec || lays.indexOf(x.rec) < 0; })) return;
          mem.sort(function (a, b) { return b.loud - a.loud; });
          spaced.push(noteY(lays[0].zone) + ' ' + E.spaceLayers(d, mem.map(function (x) { return x.rec; })).join('/'));
        });
        o.rows.forEach(function (r) { if (r.uid && r.result && !r.result.err) { var rr = recByUid(r.uid); if (rr) r.layer = layersOf(rr.zone, rr.raw[4]).indexOf(rr) + 1; } });
        var label = 'Imported ' + plural(ok, 'WAV file') + (added ? ' (' + plural(added, 'new zone') + ')' : '') + (spaced.length ? ', layer positions ' + spaced.slice(0, 3).join(', ') + (spaced.length > 3 ? ', …' : '') : '');
        if (ok || added) { S.undo.push({ snap: snap, label: label }); S.redo = []; S.log.push(label); }
        render(); setTab('import');
        var st = $('imp-status'); if (st) { st.textContent = 'Imported ' + ok + ' of ' + jobs.length + (added ? ', ' + plural(added, 'new zone') : '') + (spaced.length ? '; layers spaced: ' + spaced.slice(0, 4).join(', ') + (spaced.length > 4 ? ', …' : '') : '') + '.'; st.className = 'status ' + (ok === jobs.length ? 'ok' : 'warn'); }
        return;
      }
      var j = jobs[done++], rec = recByUid(j.uid);
      try {
        var res = importOne(rec, j.row.wav, j.row.nameNote);
        j.row.result = { warn: res.big || res.info.clipped > 0, text: 'Imported' + (j.made ? ' as a new ' + (rootsBefore.indexOf(rec.zone) < 0 ? 'zone' : 'sample') : '') + ': ' + fmtSec((res.info.length + 4) / 35000) + (rec && E.F.loopLength(rec) ? ', looped' : '') + (res.info.clipped ? ', ' + res.info.clipped + ' clipped' : '') + (res.note ? ', ' + res.note : '') };
        j.row.uid = rec.uid; j.row.audio = rec.audio;
        if (j.made) { j.row.isNew = false; j.row.root = rec.zone; j.row.layer = layersOf(rec.zone, rec.raw[4]).indexOf(rec) + 1; }   // show where it went
        ok++;
      } catch (e) {
        j.row.result = { err: true, text: (e && e.message) || String(e) };
        // a new record still holds the copied template audio: take it out again
        if (j.made && rec) { try { E.remove(d, function (r) { return r.uid === j.uid; }); } catch (e2) { /* last sample: keep */ } }
      }
      var st2 = $('imp-status'); if (st2) st2.textContent = 'Importing ' + done + ' of ' + jobs.length + '…';
      setTimeout(step, 0);
    })();
  }
  var wdrop = $('wav-drop');
  ['dragenter', 'dragover'].forEach(function (t) { wdrop.addEventListener(t, function (e) { e.preventDefault(); e.stopPropagation(); wdrop.classList.add('over'); }); });
  ['dragleave', 'drop'].forEach(function (t) { wdrop.addEventListener(t, function (e) { e.preventDefault(); e.stopPropagation(); wdrop.classList.remove('over'); }); });
  wdrop.addEventListener('drop', function (e) { if (e.dataTransfer && e.dataTransfer.files.length) addWavs(e.dataTransfer.files); });

  // ------------------------------------------------------------- remove tab
  function sizeOf(pred) { var n = 0, b = 0; S.doc.records.forEach(function (r) { if (pred(r)) { n++; b += r.audio.length; } }); return { n: n, b: b }; }
  function layerPred(type, keep) {
    var drop = {};
    E.roots(S.doc).forEach(function (root) {
      var lays = layersOf(root, type);
      if (lays.length <= keep) return;
      var keepIdx = {};
      if (keep === 1) keepIdx[0] = 1;
      else for (var i = 0; i < keep; i++) keepIdx[Math.round(i * (lays.length - 1) / (keep - 1))] = 1;
      lays.forEach(function (r, i) { if (!keepIdx[i]) drop[r.uid] = 1; });
    });
    return function (r) { return !!drop[r.uid]; };
  }
  function zonePred(lo, hi) { return function (r) { return r.zone >= lo && r.zone <= hi; }; }
  function renderRemove() {
    var d = S.doc, h = [], types = [0, 1, 2].filter(function (t) { return d.records.some(function (r) { return r.raw[4] === t; }); });
    var ped = sizeOf(function (r) { return r.raw[4] === 1; }), rel = sizeOf(function (r) { return r.raw[4] === 2; });
    if (S.example) h.push('<p class="example-note">Example piano: try any edit here. Open your own .npno file above to edit and save it.</p>');
    h.push('<div class="ops">');
    h.push('<div class="op"><h4>Pedal-down samples</h4><p>' + (ped.n ? plural(ped.n, 'sample') + ', ' + mb(ped.b) + '. Without them the piano works like a Sml file: no separate set for notes played with the sustain pedal down.' : 'This file has none.') + '</p>' +
      '<div class="row"><button class="btn" data-act="rm-pedal"' + (ped.n ? '' : ' disabled') + '>Remove pedal-down samples</button></div></div>');
    h.push('<div class="op"><h4>Key-release samples</h4><p>' + (rel.n ? plural(rel.n, 'sample') + ', ' + mb(rel.b) + '. The sounds of the key and damper when a key is let go.' : 'This file has none.') + '</p>' +
      '<div class="row"><button class="btn" data-act="rm-rel"' + (rel.n ? '' : ' disabled') + '>Remove release samples</button></div></div>');
    var lt = S.rmLayerType !== undefined && types.indexOf(S.rmLayerType) >= 0 ? S.rmLayerType : types[0], maxL = 1;
    E.roots(d).forEach(function (root) { maxL = Math.max(maxL, layersOf(root, lt).length); });
    var keep = Math.min(S.rmKeep || Math.max(1, maxL - 1), maxL), lp = sizeOf(layerPred(lt, keep));
    h.push('<div class="op"><h4>Velocity layers</h4><div class="row"><label for="rm-keep">Keep</label><select id="rm-keep">' +
      Array.apply(null, Array(maxL)).map(function (_, i) { return '<option value="' + (i + 1) + '"' + (i + 1 === keep ? ' selected' : '') + '>' + (i + 1) + '</option>'; }).join('') +
      '</select><label for="rm-ltype">layers per zone of</label><select id="rm-ltype">' + types.map(function (t) { return '<option value="' + t + '"' + (t === lt ? ' selected' : '') + '>' + SETS[t].short + '</option>'; }).join('') + '</select></div>' +
      '<p class="hint">Keeps the loudest and the softest layer and spreads the rest between them. Removes ' + plural(lp.n, 'sample') + ', ' + mb(lp.b) + '.</p>' +
      '<div class="row"><button class="btn" data-act="rm-layers"' + (lp.n ? '' : ' disabled') + '>Remove layers</button></div></div>');
    var roots = E.roots(d), zlo = S.rmZlo !== undefined ? S.rmZlo : roots[0], zhi = S.rmZhi !== undefined ? S.rmZhi : roots[0];
    var zp = sizeOf(zonePred(zlo, zhi)), allGone = zp.n === d.records.length;
    var rest = roots.filter(function (r) { return r < zlo || r > zhi; }), kmz = E.keymap(d), silent = [];
    if (rest.length) for (var sk = 21; sk <= 108; sk++) if (kmz[sk] >= zlo && kmz[sk] <= zhi && E.zoneFor(rest, sk) === 255) silent.push(sk);
    h.push('<div class="op"><h4>Zones</h4><div class="row"><label for="rm-zlo">Roots from</label><select id="rm-zlo">' + roots.map(function (r) { return '<option value="' + r + '"' + (r === zlo ? ' selected' : '') + '>' + noteY(r) + '</option>'; }).join('') + '</select>' +
      '<label for="rm-zhi">to</label><select id="rm-zhi">' + roots.map(function (r) { return '<option value="' + r + '"' + (r === zhi ? ' selected' : '') + '>' + noteY(r) + '</option>'; }).join('') + '</select></div>' +
      '<p class="hint">Their keys then play the nearest remaining zone that can play them: one above them, transposed down, or one just a semitone below. The Nord files never play a zone further above its root, and a Nord froze on a file that did, so keys above the highest remaining zone go silent.' +
      (silent.length ? ' <b class="warn-text">' + esc(keyRanges(silent)) + (silent.length === 1 ? ' goes' : ' go') + ' silent.</b>' : '') +
      ' Removes ' + plural(zp.n, 'sample') + ', ' + mb(zp.b) + '.' + (allGone ? ' That is every sample: keep at least one zone.' : '') + '</p>' +
      '<div class="row"><button class="btn" data-act="rm-zones"' + (zp.n && !allGone ? '' : ' disabled') + '>Remove zones</button></div></div>');
    h.push('</div><p class="hint">The file is now about ' + mb(estSize()) + '. Every removal can be undone until you open another file.</p>');
    $('p-remove').innerHTML = h.join('');
  }
  $('p-remove').addEventListener('change', function (e) {
    var t = e.target;
    if (t.id === 'rm-keep') S.rmKeep = Number(t.value);
    else if (t.id === 'rm-ltype') { S.rmLayerType = Number(t.value); S.rmKeep = 0; }
    else if (t.id === 'rm-zlo') { S.rmZlo = Number(t.value); if (S.rmZhi === undefined || S.rmZhi < S.rmZlo) S.rmZhi = S.rmZlo; }
    else if (t.id === 'rm-zhi') { S.rmZhi = Number(t.value); if (S.rmZlo === undefined || S.rmZlo > S.rmZhi) S.rmZlo = S.rmZhi; }
    S.stale.remove = true; renderPanel('remove');
  });
  $('p-remove').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-act]'), d = S.doc;
    if (!b) return;
    var act = b.getAttribute('data-act');
    if (act === 'rm-pedal') edit('Removed the pedal-down samples', function () { E.remove(d, function (r) { return r.raw[4] === 1; }); });
    else if (act === 'rm-rel') edit('Removed the key-release samples', function () { E.remove(d, function (r) { return r.raw[4] === 2; }); });
    else if (act === 'rm-layers') {
      var lt = Number($('rm-ltype').value), keep = Number($('rm-keep').value), p = layerPred(lt, keep);
      edit('Kept ' + keep + ' ' + SETS[lt].short.toLowerCase() + ' layers per zone', function () { E.remove(d, p); });
      S.rmKeep = 0;
    } else if (act === 'rm-zones') {
      var lo = Number($('rm-zlo').value), hi = Number($('rm-zhi').value);
      edit('Removed the zones ' + noteY(lo) + (hi > lo ? '–' + noteY(hi) : ''), function () { E.remove(d, zonePred(lo, hi)); });
      S.rmZlo = S.rmZhi = undefined;
    }
  });

  // ------------------------------------------------------------- saving
  function deliver(bytes, name, statusFn) {
    if (hosted) {
      if (!downloads) { statusFn('This view cannot save files. Open editor.html directly in your browser.', 'err'); return Promise.resolve(); }
      var crc = C.crc32Update(0, bytes), z = C.zipWrap(name, bytes.length, crc);
      var zip = new Blob([z.head, bytes, z.tail], { type: 'application/zip' });
      return downloads.save({ filename: name.replace(/\.[^.]+$/, '') + '.zip', data: zip }).then(function () {
        statusFn('Saved ' + name.replace(/\.[^.]+$/, '') + '.zip. Unzip it to get ' + name + '.', 'ok');
      }, function (e) {
        var code = e && e.code;
        if (code === 'declined') statusFn('Not saved.', '');
        else if (code === 'rate_limited') statusFn('Another save is still open; try again in a moment.', 'warn');
        else statusFn('Saving is not available here (' + (code || 'error') + ').', 'err');
      });
    }
    var url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' })), a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 120000);
    statusFn('Saved ' + name + ' to your downloads folder.', 'ok');
    return Promise.resolve();
  }
  function save() {
    if (!S.doc || S.example) return;
    var bad = E.keyProblems(S.doc);
    if (bad.length) { flash('Not saved: fix the key map first (' + keyRanges(bad) + ', see above).', 'err'); return; }
    var name = ($('save-name').value || E.fileName(S.doc)).trim();
    if (!/\.npno$/i.test(name)) name += '.npno';
    name = name.replace(/[\/\\:*?"<>|]/g, '-');
    $('save').disabled = true;
    flash('Building the file…', '');
    setTimeout(function () {
      var bytes;
      try {
        bytes = E.toBytes(S.doc);
        var chk = E.open(bytes), checked = 0;
        if (chk.records.length !== S.doc.records.length) throw new Error('record count check failed');
        chk.records.forEach(function (r, i) {
          if (!S.orig || S.doc.records[i].audio.buffer !== S.orig.buffer) { E.decode(chk, r); checked++; }
        });
      } catch (e) { $('save').disabled = false; flash('Not saved: ' + ((e && e.message) || e) + '.', 'err'); return; }
      deliver(bytes, name, function (t, cls) { $('save').disabled = false; flash(t + ' ' + mb(bytes.length) + '.', cls); });
    }, 30);
  }
  $('save').addEventListener('click', save);
  $('undo').addEventListener('click', undo);
  $('redo').addEventListener('click', redo);
  $('revert').addEventListener('click', function () {
    if (!S.orig) return;
    if (!$('revert').classList.contains('armed')) {
      $('revert').classList.add('armed'); $('revert').textContent = 'Click again to revert';
      setTimeout(function () { $('revert').classList.remove('armed'); $('revert').textContent = 'Revert to file'; }, 4000);
      return;
    }
    $('revert').classList.remove('armed'); $('revert').textContent = 'Revert to file';
    openBytes(S.orig, S.file, false); flash('Reverted to the file as opened.', 'ok');
  });
  document.addEventListener('keydown', function (e) {
    var tag = (e.target && e.target.tagName) || '';
    if (/INPUT|SELECT|TEXTAREA/.test(tag)) return;
    if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
    else if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) { e.preventDefault(); redo(); }
  });

  // ------------------------------------------------------------- tabs, files, start
  ['inst', 'keys', 'samples', 'remove', 'import'].forEach(function (t) { $('tab-' + t).addEventListener('click', function () { setTab(t); }); });
  document.querySelector('.tabs').addEventListener('keydown', function (e) {
    var order = ['inst', 'keys', 'samples', 'remove', 'import'], i = order.indexOf(S.tab);
    if (e.key === 'ArrowRight') { setTab(order[(i + 1) % order.length]); $('tab-' + S.tab).focus(); }
    else if (e.key === 'ArrowLeft') { setTab(order[(i + order.length - 1) % order.length]); $('tab-' + S.tab).focus(); }
  });
  $('pick').addEventListener('change', function (e) { if (e.target.files[0]) openFile(e.target.files[0]); e.target.value = ''; });
  $('wav-pick').addEventListener('change', function (e) { if (e.target.files.length) addWavs(e.target.files); e.target.value = ''; });
  var drop = $('drop');
  ['dragenter', 'dragover'].forEach(function (t) { drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.add('over'); }); });
  ['dragleave', 'drop'].forEach(function (t) { drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.remove('over'); }); });
  drop.addEventListener('drop', function (e) { if (e.dataTransfer && e.dataTransfer.files[0]) openFile(e.dataTransfer.files[0]); });
  document.addEventListener('dragover', function (e) { e.preventDefault(); });
  document.addEventListener('drop', function (e) {
    e.preventDefault();
    if (!e.dataTransfer || !e.dataTransfer.files.length || drop.contains(e.target) || wdrop.contains(e.target)) return;
    var f = e.dataTransfer.files;
    if (/\.npno$/i.test(f[0].name)) openFile(f[0]); else addWavs(f);
  });
  window.addEventListener('resize', function () { if (S.tab === 'samples') { drawWave(); drawSeam(); } });

  function modeNote() {
    $('mode-note').textContent = hosted
      ? (downloads ? 'Saved files come as a .zip with the .npno inside, because this page can only hand over certain file types.'
                   : 'This view cannot save files. Open the page file editor.html directly in your browser instead.')
      : 'Running as a local page: files are saved directly as .npno.';
  }
  downloadsP.then(function (d) { downloads = d; modeNote(); if (S.doc) renderDocBar(); });
  modeNote();
  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('a.spec-link');
    if (!a || !downloads) return;
    e.preventDefault();
    fetch(a.getAttribute('href')).then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.blob(); })
      .then(function (b) { return downloads.save({ filename: 'npno file format.pdf', data: b }); })
      .catch(function () {});
  });

  try { var savedTab = localStorage.getItem('npno-editor-tab'); if (savedTab && $('tab-' + savedTab)) S.tab = savedTab; } catch (e) { /* storage unavailable */ }
  setTimeout(function () {
    if (S.doc) return;
    setDoc(E.example(), 'Example Piano', true, null);
    setTab(S.tab);
  }, 0);

  window.npnoEditor = { state: S, openBytes: openBytes, addWavs: addWavs, edit: edit, setTab: setTab, render: render };   // for scripted use and tests
})();
