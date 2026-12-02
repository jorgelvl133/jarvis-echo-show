// Jarvis's face for the PC: the Echo's squircle eyes, in a faint glass frame. Springs for motion, blinks,
// moods. Draws only while something moves (cheap when idle). Use: const face = Eyes(canvas); face.mood('thinking'); face.look(x, y)
function Eyes(cv, { frame = true, fps = 24, scale = 1 } = {}) {
  // scale < 1 leaves a margin inside the canvas: the face moves toward the mouse and must never touch the window's edge
  // A transparent always-on-top window is painted by the CPU on Windows: draw only when something changes, ≤ fps.
  let lastDraw = 0;
  const ctx = cv.getContext('2d');
  const MOODS = {
    idle:      { w: .25, h: .40, lid: 0,   bot: 0,   col: [235, 245, 255], glow: .7 },
    thinking:  { w: .23, h: .34, lid: .22, bot: 0,   col: [205, 195, 255], glow: .8, lookUp: 1 },
    listening: { w: .27, h: .45, lid: 0,   bot: 0,   col: [94, 231, 255],  glow: 1.1 },
    speaking:  { w: .26, h: .38, lid: 0,   bot: .12, col: [235, 245, 255], glow: .9 },
    happy:     { w: .27, h: .36, lid: 0,   bot: .55, col: [255, 236, 200], glow: 1 },
    confused:  { w: .24, h: .36, lid: .3,  bot: 0,   col: [235, 245, 255], glow: .7, lidR: 0 },
  };
  let m = 'idle', target = { x: 0, y: 0 };
  const P = { w: .25, h: .4, lid: 0, lidR: 0, bot: 0, lx: 0, ly: 0, glow: .7, B: 0 }, V = {};
  for (const k in P) V[k] = 0;
  const col = [235, 245, 255];
  let blinkAt = performance.now() + 1500, blinkUntil = 0, last = performance.now(), amp = 0, rest = 0;

  function sq(w, h, r) { // superellipse squircle
    const n = 4.2, e = 2 / n; ctx.beginPath();
    for (let i = 0; i < 40; i++) { const t = i / 40 * Math.PI * 2, c = Math.cos(t), s = Math.sin(t);
      const x = Math.sign(c) * Math.pow(Math.abs(c), e) * w / 2, y = Math.sign(s) * Math.pow(Math.abs(s), e) * h / 2; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
    ctx.closePath(); void r;
  }
  const frameBox = (W, H) => ({ x: W / 2 + P.lx * .12 * W, y: H / 2 + P.ly * .1 * H, w: W * .88, h: H * .66 });
  function frameDraw(W, H) {
    const b = frameBox(W, H);
    ctx.save(); ctx.translate(b.x, b.y);
    const fw = b.w, fh = b.h; sq(fw, fh);
    const f = ctx.createLinearGradient(0, -fh / 2, 0, fh / 2);
    f.addColorStop(0, 'rgba(30,33,42,.92)'); f.addColorStop(1, 'rgba(12,13,17,.92)'); // the bubble needs a body: it floats over any window
    ctx.fillStyle = f; ctx.fill();
    const e = ctx.createLinearGradient(-fw / 2, -fh / 2, fw / 2, fh / 2);
    e.addColorStop(0, 'rgba(255,255,255,.32)'); e.addColorStop(.35, 'rgba(255,255,255,.08)'); e.addColorStop(1, 'rgba(255,255,255,.16)');
    ctx.strokeStyle = e; ctx.lineWidth = 1.2; ctx.stroke(); ctx.restore();
  }
  function eye(x, y, w, h, lid, bot, c, glow) {
    ctx.save(); ctx.translate(x, y);
    const R = Math.max(w, h) * 1.2, g = ctx.createRadialGradient(0, 0, 0, 0, 0, R);
    g.addColorStop(0, `rgba(${c},${.25 * glow})`); g.addColorStop(1, `rgba(${c},0)`); ctx.fillStyle = g; ctx.fillRect(-R, -R, 2 * R, 2 * R);
    ctx.beginPath(); ctx.rect(-w, -h / 2 + lid * h, w * 2, h * 2);
    if (bot > .01) { const ry = h * .62, cy = h / 2 + ry - bot * h * 1.05; ctx.moveTo(w * .85, cy); ctx.ellipse(0, cy, w * .85, ry, 0, 0, Math.PI * 2); ctx.clip('evenodd'); } else ctx.clip();
    const lg = ctx.createLinearGradient(0, -h / 2, 0, h / 2); lg.addColorStop(0, `rgb(${c})`); lg.addColorStop(1, `rgba(${c},.8)`);
    if (h > 2) { ctx.fillStyle = lg; sq(w, h); ctx.fill(); }
    ctx.restore();
  }
  function step(now) {
    requestAnimationFrame(step);
    const dt = Math.min((now - last) / 1000, .05); last = now;
    const M = MOODS[m] || MOODS.idle;
    if (!blinkUntil && now > blinkAt) blinkUntil = now + 90;
    if (blinkUntil && now > blinkUntil) { blinkUntil = 0; blinkAt = now + 1800 + Math.random() * 3800; }
    const T = { w: M.w, h: M.h, lid: M.lid, lidR: M.lidR ?? M.lid, bot: M.bot, glow: M.glow, B: blinkUntil ? 1 : 0,
                lx: m === 'thinking' ? Math.sin(now / 420) * .6 : target.x, ly: M.lookUp ? -.5 : target.y };
    let moving = false;
    for (const k in T) { const K = k === 'B' ? 900 : k === 'lx' || k === 'ly' ? 260 : 140, D = 2 * Math.sqrt(K) * (k === 'B' ? .5 : .75);
      V[k] += (K * (T[k] - P[k]) - D * V[k]) * dt; P[k] += V[k] * dt; if (Math.abs(V[k]) > .002 || Math.abs(T[k] - P[k]) > .002) moving = true; }
    for (let i = 0; i < 3; i++) col[i] += (M.col[i] - col[i]) * (1 - Math.exp(-dt * 6));
    amp += ((m === 'speaking' ? .3 + Math.random() * .7 : 0) - amp) * .25;
    const animated = m === 'thinking' || m === 'speaking' || m === 'listening';
    if (!moving && !animated && rest++ > 2) return; // still: nothing to repaint (a couple of extra frames settle the springs)
    if (moving || animated) rest = 0;
    if (now - lastDraw < 1000 / fps) return;
    lastDraw = now;
    const W = cv.width, H = cv.height, c = col.map(Math.round).join(',');
    ctx.clearRect(0, 0, W, H);
    ctx.save();
    if (scale !== 1) { ctx.translate(W / 2, H / 2); ctx.scale(scale, scale); ctx.translate(-W / 2, -H / 2); }
    if (frame) { // the eyes and their glow stay inside the glass: nothing spills out and gets sliced by the window
      frameDraw(W, H);
      const b = frameBox(W, H); ctx.save(); ctx.translate(b.x, b.y); sq(b.w - 2, b.h - 2); ctx.restore(); ctx.clip();
    }
    const cx = W / 2 + P.lx * .16 * W, cy = H / 2 + P.ly * .12 * H - amp * 2;
    const w = P.w * W, h = Math.max(2, P.h * H * (1 - .94 * Math.min(1, Math.max(0, P.B))) * (1 - amp * .12));
    eye(cx - w * .62, cy, w, h, P.lid, P.bot, c, P.glow);
    eye(cx + w * .62, cy, w, h, P.lidR, P.bot, c, P.glow);
    if (m === 'thinking') for (let i = 0; i < 3; i++) { const a = .3 + .7 * Math.max(0, Math.sin(now / 160 - i * .9)); ctx.fillStyle = `rgba(${c},${a})`; ctx.beginPath(); ctx.arc(W / 2 + (i - 1) * W * .06, H * .74, W * .018, 0, 7); ctx.fill(); }
    ctx.restore();
  }
  requestAnimationFrame(step);
  return {
    mood(x) { m = MOODS[x] ? x : 'idle'; },
    look(x, y) { // ignore tiny changes: a still mouse shouldn't keep the face repainting
      x = Math.max(-1, Math.min(1, x)); y = Math.max(-1, Math.min(1, y));
      if (Math.abs(x - target.x) + Math.abs(y - target.y) > .03) target = { x, y };
    },
  };
}
