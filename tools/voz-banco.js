// Voice test bench: Fx.java's DSP with knobs (keep the two in step) + measurements: robot echo, distance from the
// natural voice, band balance. Render a raw sample on the Echo (JarvisHost.sample), pull it, then: node tools/voz-banco.js raw.wav
const fs = require('fs'), path = require('path');

function readWav(f) {
  const b = fs.readFileSync(f); let off = 12, rate = 0, d = null;
  while (off < b.length - 8) { const id = b.toString('ascii', off, off + 4), n = b.readUInt32LE(off + 4);
    if (id === 'fmt ') rate = b.readUInt32LE(off + 12); if (id === 'data') { d = b.subarray(off + 8, off + 8 + Math.min(n, b.length - off - 8)); break; } off += 8 + n + (n & 1); }
  const x = new Float32Array(d.length >> 1); for (let i = 0; i < x.length; i++) x[i] = d.readInt16LE(i * 2) / 32768;
  return { x, rate };
}
function writeWav(f, x, rate) {
  const b = Buffer.alloc(44 + x.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + x.length * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(x.length * 2, 40);
  for (let i = 0; i < x.length; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x[i])) * 32767), 44 + i * 2);
  fs.writeFileSync(f, b);
}

// ---- DSP (mirrors Fx.java) ----
const norm = (b0, b1, b2, a0, a1, a2) => [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
const hp = (f, r) => { const w = 2 * Math.PI * f / r, a = Math.sin(w) / (2 * .707), c = Math.cos(w); return norm((1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + a, -2 * c, 1 - a); };
const lp = (f, r) => { const w = 2 * Math.PI * f / r, a = Math.sin(w) / (2 * .707), c = Math.cos(w); return norm((1 - c) / 2, 1 - c, (1 - c) / 2, 1 + a, -2 * c, 1 - a); };
const pk = (f, q, db, r) => { const w = 2 * Math.PI * f / r, a = Math.sin(w) / (2 * q), c = Math.cos(w), g = Math.pow(10, db / 40); return norm(1 + a * g, -2 * c, 1 - a * g, 1 + a / g, -2 * c, 1 - a / g); };
const shelfLo = (f, db, r) => { const A = Math.pow(10, db / 40), w = 2 * Math.PI * f / r, c = Math.cos(w), s = Math.sin(w), al = s / 2 * Math.sqrt(2), sq = 2 * Math.sqrt(A) * al;
  return norm(A * ((A + 1) - (A - 1) * c + sq), 2 * A * ((A - 1) - (A + 1) * c), A * ((A + 1) - (A - 1) * c - sq), (A + 1) + (A - 1) * c + sq, -2 * ((A - 1) + (A + 1) * c), (A + 1) + (A - 1) * c - sq); };
const shelfHi = (f, db, r) => { const A = Math.pow(10, db / 40), w = 2 * Math.PI * f / r, c = Math.cos(w), s = Math.sin(w), al = s / 2 * Math.sqrt(2), sq = 2 * Math.sqrt(A) * al;
  return norm(A * ((A + 1) + (A - 1) * c + sq), -2 * A * ((A - 1) + (A + 1) * c), A * ((A + 1) + (A - 1) * c - sq), (A + 1) - (A - 1) * c + sq, 2 * ((A - 1) - (A + 1) * c), (A + 1) - (A - 1) * c - sq); };
function biquad(x, c) { let x1 = 0, x2 = 0, y1 = 0, y2 = 0; for (let i = 0; i < x.length; i++) { const y = c[0] * x[i] + c[1] * x1 + c[2] * x2 - c[3] * y1 - c[4] * y2; x2 = x1; x1 = x[i]; y2 = y1; y1 = y; x[i] = y; } }

function fxProcess(inp, rate, p) {
  const n = inp.length + Math.round(rate * (p.tail ?? .1)), x = new Float32Array(n); x.set(inp);
  for (const f of p.eq) biquad(x, f[0] === 'hp' ? hp(f[1], rate) : f[0] === 'lp' ? lp(f[1], rate) : f[0] === 'ls' ? shelfLo(f[1], f[2], rate) : f[0] === 'hs' ? shelfHi(f[1], f[2], rate) : pk(f[1], f[2], f[3], rate));
  let y = x;
  if (p.chorus) { y = new Float32Array(n); for (let i = 0; i < n; i++) { const d = (.018 + .002 * Math.sin(2 * Math.PI * .6 * i / rate)) * rate, j = i - d, k = Math.floor(j), fr = j - k;
    y[i] = x[i] + p.chorus * (k >= 0 && k + 1 < n ? x[k] * (1 - fr) + x[k + 1] * fr : 0); } }
  if (p.combs) { const room = new Float32Array(n); for (const L of [.023, .031].map(s => Math.round(s * rate))) { const buf = new Float32Array(L); let q = 0;
    for (let i = 0; i < n; i++) { const o = buf[q]; buf[q] = y[i] + o * .35; room[i] += o; q = (q + 1) % L; } } for (let i = 0; i < n; i++) y[i] += room[i] * p.combs; }
  if (p.room) { // small diffuse room: 4 damped combs at unrelated lengths + 2 allpasses (Schroeder/Freeverb style), mostly dry
    const wet = new Float32Array(n);
    for (const ms of [29.7, 37.1, 41.1, 43.7]) { const L = Math.round(ms * rate / 1000), buf = new Float32Array(L); let q = 0, lpS = 0;
      for (let i = 0; i < n; i++) { const o = buf[q]; lpS = o * .6 + lpS * .4; buf[q] = y[i] + lpS * .55; wet[i] += o * .25; q = (q + 1) % L; } }
    for (const ms of [5, 1.7]) { const L = Math.round(ms * rate / 1000), buf = new Float32Array(L); let q = 0;
      for (let i = 0; i < n; i++) { const bo = buf[q], v = wet[i] + bo * .5; buf[q] = v; wet[i] = bo - v * .5; q = (q + 1) % L; } }
    const out = new Float32Array(n); for (let i = 0; i < n; i++) out[i] = y[i] + wet[i] * p.room; y = out; }
  if (p.warm) { const k = p.warm; for (let i = 0; i < n; i++) y[i] = Math.tanh(y[i] * (1 + k)) / Math.tanh(1 + k) ; }
  let m = 1e-6; for (const v of y) m = Math.max(m, Math.abs(v)); const g = .89 / m; for (let i = 0; i < n; i++) y[i] *= g;
  return y;
}

// ---- measurements ----
function fft(re, im) { const n = re.length; for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let len = 2; len <= n; len <<= 1) { const a = -2 * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) { let cr = 1, ci = 0; for (let k = 0; k < len / 2; k++) { const ur = re[i + k], ui = im[i + k], vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
      re[i + k] = ur + vr; im[i + k] = ui + vi; re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi; const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t; } } } }
/** Long-term spectrum (power per bin) and mean cepstrum of voiced frames. */
function analyze(x, rate) {
  const N = 4096, ps = new Float64Array(N / 2), cep = new Float64Array(N / 2); let frames = 0;
  for (let s = 0; s + N <= x.length; s += N / 2) {
    let e = 0; for (let i = 0; i < N; i++) e += x[s + i] ** 2; if (e / N < 2e-4) continue;
    const re = new Float64Array(N), im = new Float64Array(N); for (let i = 0; i < N; i++) re[i] = x[s + i] * (.5 - .5 * Math.cos(2 * Math.PI * i / N));
    fft(re, im); const lg = new Float64Array(N), z = new Float64Array(N);
    for (let k = 0; k < N; k++) { const p = re[k] ** 2 + im[k] ** 2; if (k < N / 2) ps[k] += p; lg[k] = Math.log(p + 1e-12); }
    fft(lg, z); for (let q = 0; q < N / 2; q++) cep[q] += Math.abs(lg[q]) / N; frames++;
  }
  return { ps, cep, rate, N, frames };
}
const bandDb = (a, lo, hi) => { let s = 0; for (let k = 0; k < a.N / 2; k++) { const f = k * a.rate / a.N; if (f >= lo && f < hi) s += a.ps[k]; } return 10 * Math.log10(s + 1e-20); };
/** Robot buzz: cepstral energy at 12-40 ms (comb/doubling echoes), above the raw voice's level, in dB. */
// sharpest echo peak at 12-40 ms over the typical level there (an echo at a fixed delay rings like a metal tube)
const buzz = a => { const v = []; for (let q = 0; q < a.N / 2; q++) { const ms = q * 1000 / a.rate; if (ms >= 12 && ms <= 40) v.push(a.cep[q]); }
  const sorted = [...v].sort((x, y) => x - y); return Math.max(...v) / sorted[sorted.length >> 1]; };
/** 1/3-octave curve in dB (relative to its own 100-300 Hz). */
const thirds = [100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000];
const curve = a => { const ref = bandDb(a, 100, 300); return thirds.map(f => bandDb(a, f / 1.12, f * 1.12) - ref); };

// ---- variants ----
const r = readWav(process.argv[2]), BODY = .88;
const OLD = [['hp', 85], ['pk', 190, .8, 4], ['pk', 1100, 1.4, -5], ['pk', 2200, 2, -2], ['pk', 3400, 1.2, 1.5], ['lp', 8000]];
const GENTLE = [['hp', 70], ['ls', 220, 3], ['pk', 1000, .9, -2.5], ['pk', 3000, 1, 1], ['hs', 7000, -3]];
const GENTLE2 = [['hp', 70], ['ls', 200, 4], ['pk', 450, 1.2, -1.5], ['pk', 1050, 1.0, -3], ['pk', 2800, 1.1, 1.5], ['hs', 6500, -4]];
const V = {
  actual: { eq: OLD, chorus: .2, combs: .06, tail: .45 },
  sinRobot: { eq: OLD, tail: .12 },
  suave: { eq: GENTLE, tail: .12 },
  suave2: { eq: GENTLE2, tail: .12 },
  suave2sala: { eq: GENTLE2, room: .12, tail: .2 },
  suave2calido: { eq: GENTLE2, warm: .6, tail: .12 },
  suave2salaCalido: { eq: GENTLE2, room: .1, warm: .5, tail: .2 },
};
const rawA = analyze(r.x, r.rate * BODY), rawBuzz = buzz(rawA), rawCurve = curve(rawA);
console.log('variant'.padEnd(18), 'robot', 'desvío', ' pecho  medios nasal  caja  presencia aire  (dB vs 100-300 Hz)');
const show = (name, a) => {
  const c = curve(a), dev = Math.max(...c.map((v, i) => Math.abs(v - rawCurve[i])));
  const b = [[300, 700], [800, 1400], [1800, 2600], [2600, 4500], [5000, 8000]].map(([lo, hi]) => (bandDb(a, lo, hi) - bandDb(a, 100, 300)).toFixed(1).padStart(6));
  console.log(name.padEnd(18), (10 * Math.log10(buzz(a) / rawBuzz)).toFixed(2).padStart(5), dev.toFixed(1).padStart(6), '   0.0', b.join(' '));
};
show('crudo', rawA);
for (const [name, p] of Object.entries(V)) { const y = fxProcess(r.x, r.rate, p); writeWav(path.join(path.dirname(process.argv[2]), `v-${name}.wav`), y, Math.round(r.rate * BODY)); show(name, analyze(y, r.rate * BODY)); }
module.exports = { fxProcess };
