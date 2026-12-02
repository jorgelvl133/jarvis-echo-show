// How much electricity this PC uses, every 30 s, sent to the brain every 5 min (it turns it into soles).
// No power meter on the wall, so it's an estimate: the graphics card's real draw (nvidia-smi), the CPU from its load,
// a fixed share for the rest (board, RAM, disks, fans), the power supply's loss, and the monitor while you're using it.
const { execFile } = require('child_process');
const os = require('os');

// i7-10700 (65 W, ~10 W idle) + B460 + GTX 1660 Ti on an ~87% efficient supply; monitor ~22 W. Override in settings.json "energy".
const DEFAULTS = { cpuIdleW: 10, cpuMaxW: 85, restW: 22, psuEff: 0.87, monitorW: 22, gpuFallbackW: 9, screenOffMin: 10 };

function gpuWatts() {
  return new Promise(res => execFile('nvidia-smi', ['--query-gpu=power.draw', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 5000 },
    (err, out) => { const w = parseFloat(String(out || '').split('\n')[0]); res(err || !Number.isFinite(w) ? null : w); }));
}
function cpuTimes() { return os.cpus().reduce((a, c) => { const t = c.times; a.idle += t.idle; a.total += t.user + t.nice + t.sys + t.irq + t.idle; return a; }, { idle: 0, total: 0 }); }

class EnergyMeter {
  /** send(body) posts to /api/energy; idleState(sec) is Electron's powerMonitor.getSystemIdleState. */
  constructor({ send, idleState, config = {} }) {
    this.send = send; this.idleState = idleState; this.c = { ...DEFAULTS, ...config };
    this.pendingWh = 0; this.last = null; this.prevCpu = cpuTimes(); this.watts = 0; this.parts = {}; this.todayWh = 0; this.day = new Date().toDateString();
  }
  start() { setTimeout(() => this.sample(), 5000); this.timer = setInterval(() => this.sample(), 30000); this.flushT = setInterval(() => this.flush(), 5 * 60000); }
  stop() { clearInterval(this.timer); clearInterval(this.flushT); return this.flush(); }
  /** After sleep/hibernate: don't count the time the PC was off. */
  resume() { this.last = null; this.prevCpu = cpuTimes(); }

  async sample() {
    const now = Date.now(), c = this.c, t = cpuTimes();
    const busy = 1 - (t.idle - this.prevCpu.idle) / Math.max(1, t.total - this.prevCpu.total); this.prevCpu = t;
    const gpu = (await gpuWatts()) ?? c.gpuFallbackW;
    const cpu = c.cpuIdleW + Math.max(0, Math.min(1, busy)) * (c.cpuMaxW - c.cpuIdleW);
    const screenOn = this.idleState(c.screenOffMin * 60) === 'active'; // locked or idle 10 min: the screen is most likely off
    const monitor = screenOn ? c.monitorW : 0.5;
    const watts = (cpu + gpu + c.restW) / c.psuEff + monitor;
    this.parts = { cpu: Math.round(cpu), gpu: Math.round(gpu * 10) / 10, rest: c.restW, monitor, psuLoss: Math.round((cpu + gpu + c.restW) * (1 / c.psuEff - 1)) };
    if (this.last) {
      const dt = Math.min(120, (now - this.last) / 1000); // longer gaps = the PC was asleep: not counted
      const wh = (this.watts + watts) / 2 * dt / 3600;
      this.pendingWh += wh;
      if (new Date().toDateString() !== this.day) { this.day = new Date().toDateString(); this.todayWh = 0; }
      this.todayWh += wh;
    }
    this.last = now; this.watts = Math.round(watts * 10) / 10;
  }
  async flush() {
    const wh = Math.round(this.pendingWh * 100) / 100;
    this.pendingWh = 0;
    try { await this.send({ wh, watts: this.watts, parts: this.parts }); }
    catch { this.pendingWh += wh; } // offline: it goes with the next report
  }
  state() { return { watts: this.watts, parts: this.parts, todayWh: Math.round(this.todayWh) }; }
}
module.exports = { EnergyMeter, DEFAULTS };

// self-check: node energy.js
if (require.main === module) {
  const m = new EnergyMeter({ send: async b => console.log('send', b), idleState: () => 'active' });
  m.sample().then(() => { console.log('now', m.state()); m.last = Date.now() - 30000; m.watts = 100; return m.sample(); })
    .then(() => { console.assert(m.pendingWh > 0.5 && m.pendingWh < 3, 'about 30 s at ~100 W'); console.log('pendingWh', m.pendingWh.toFixed(3), m.state()); });
}
