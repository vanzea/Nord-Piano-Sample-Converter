// node node_convert.js <file.npno> <outdir> [--pedal-down] [--no-release] [--loop-block=16]
//                     [--sf2] [--max-layers=16] [--keep-rate] [--v6-levels=att|field] [--no-pre-decay]
// Command-line use of the page's converter core (used to check it against npno2montage.py).
const fs = require('fs'), path = require('path');
const NPNO = require('./npno_core.js');
const tdir = path.join(__dirname, '..', 'templates');
const templates = { one: new Uint8Array(fs.readFileSync(path.join(tdir, 'InitPerf405.bin'))),
                    eight: new Uint8Array(fs.readFileSync(path.join(tdir, 'InitPerf405-8.bin'))) };
if (process.argv[2] === '--loop-test') {            // node node_convert.js --loop-test <outdir>
  const out = NPNO.loopTest(templates), dir = process.argv[3];
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, NPNO.LOOP_TEST_NAME + '.X7L'), Buffer.concat(out.parts.map((p) => Buffer.from(p))));
  process.exit(0);
}
const [file, outdir, ...flags] = process.argv.slice(2);
const val = (name, dflt) => { const x = flags.find((a) => a.startsWith(name + '=')); return x ? Number(x.split('=')[1]) : dflt; };
const sf2 = flags.includes('--sf2');
const opts = { pedalDown: flags.includes('--pedal-down'), noRelease: flags.includes('--no-release'),
               releaseDb: -6.0, velSens: 24, loopBlock: val('--loop-block', NPNO.LOOP_BLOCK),
               maxLayers: val('--max-layers', NPNO.SF2_MAX_LAYERS), keepRate: flags.includes('--keep-rate'),
               v6Levels: (flags.find((a) => a.startsWith('--v6-levels=')) || '=att').split('=')[1],
               preDecay: !flags.includes('--no-pre-decay') };
const t0 = Date.now();
const bytes = new Uint8Array(fs.readFileSync(file));
const f = NPNO.parseNpno(bytes);
const pl = sf2 ? NPNO.planSf2(f, path.basename(file), opts) : NPNO.plan(f, path.basename(file), opts);
const results = pl.order.map((s) => {
  const task = sf2 ? NPNO.makeTask(f, bytes, s, 1, { keepRate: opts.keepRate, seam: true, preDecay: opts.preDecay })
                   : NPNO.makeTask(f, bytes, s, opts.loopBlock, { preDecay: opts.preDecay });
  const r = NPNO.renderSample(task);
  r.channels = r.pcm.map((a) => ({ part: new Uint8Array(a.buffer), size: a.byteLength }));
  delete r.pcm;
  return r;
});
const t1 = Date.now();
const out = sf2 ? NPNO.assembleSf2(pl, f, results, path.basename(file)) : NPNO.assemble(pl, f, results, opts, templates);
fs.mkdirSync(outdir, { recursive: true });
const dest = path.join(outdir, pl.name.replace(/\//g, '-') + (sf2 ? '.sf2' : '.X7L'));
const fd = fs.openSync(dest, 'w');
out.parts.forEach((p) => fs.writeSync(fd, p));
fs.closeSync(fd);
console.log(`${path.basename(file)}: "${pl.name}" ${pl.order.length} samples, ` +
            (sf2 ? `${out.bands} velocity band(s), estimate ${(NPNO.predictSf2Size(pl, f, opts.keepRate) / 1e6).toFixed(2)} MB, `
                 : `${out.waveforms} waveforms, ${pl.parts.length} part(s), `) +
            `${(out.size / 1e6).toFixed(2)} MB, render ${((t1 - t0) / 1000).toFixed(1)} s, clipped ${out.clipped}`);
if (fs.statSync(dest).size !== out.size) { console.error('SIZE MISMATCH'); process.exit(1); }
