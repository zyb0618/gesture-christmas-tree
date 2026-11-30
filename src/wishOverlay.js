// Finale blessing overlay: two lines of English set in the same monospace "glyph field" language as the
// tree. Each letter first flickers through ASCII ramp characters (. : + * # @), then locks into its
// letter with a white-hot flash that cools to gold. No seal, no backing panel: the strip under the tree
// is empty sky/ground, so nothing covers the tree. Canvas based so it is also composited into videos.

const TAU = Math.PI * 2;
const LINE1 = 'MERRY CHRISTMAS';
const LINE2 = 'MAY EVERY LIGHT FIND YOU';
const MONO = '"Cascadia Mono", Consolas, "SFMono-Regular", Menlo, "DejaVu Sans Mono", monospace';
const RAMP = ['.', ':', '+', '*', '#', '@'];

const T1 = 0.25; // first letter starts to resolve
const STEP1 = 0.085; // delay between letters of line 1
const SCRAMBLE = 0.34; // how long a letter flickers before it locks
const T2 = T1 + LINE1.length * STEP1 + 0.2;
const STEP2 = 0.034;

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);
const mix = (a, b, t) => Math.round(a + (b - a) * t);

// white-hot -> warm gold (k: 1 = hot, 0 = cooled)
function heat(k, alpha = 1) {
  return `rgba(${mix(246, 255, k)},${mix(210, 250, k)},${mix(142, 226, k)},${alpha.toFixed(3)})`;
}

function star4(g, x, y, r) {
  g.beginPath();
  g.moveTo(x, y - r);
  g.quadraticCurveTo(x, y, x + r * 0.7, y);
  g.quadraticCurveTo(x, y, x, y + r);
  g.quadraticCurveTo(x, y, x - r * 0.7, y);
  g.quadraticCurveTo(x, y, x, y - r);
  g.fill();
}

export class WishOverlayRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.W = 0;
    this.H = 0;
    this.dpr = 1;
    this.active = false;
    this.blank = true;
    this.elapsed = 0;
    this.energy = 0; // 0..1, hands pressed together keep feeding the light
    this.energyTarget = 0;
    this.seed = 1;
    this.motes = [];
    for (let i = 0; i < 14; i++) this.motes.push({ x: Math.random(), y: Math.random(), s: 0.4 + Math.random() * 0.6, p: Math.random() * TAU });
    this.reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    this.resize();
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = Math.max(200, Math.round(rect.width * dpr));
    const H = Math.max(200, Math.round(rect.height * dpr));
    if (W === this.W && H === this.H) return;
    this.W = W;
    this.H = H;
    this.dpr = dpr;
    this.canvas.width = W;
    this.canvas.height = H;
    this.blank = true;
  }

  reset() {
    this.active = false;
    this.elapsed = 0;
    this.energy = 0;
    this.ctx.clearRect(0, 0, this.W, this.H);
    this.blank = true;
  }

  trigger() {
    this.active = true;
    this.elapsed = 0;
    this.energy = 0;
    this.ctx.clearRect(0, 0, this.W, this.H);
    this.blank = false;
  }

  // deterministic per-frame-ish flicker so letters do not strobe at 60 fps
  _ramp(i, t) {
    const n = Math.floor(t * 22) + i * 7;
    const r = Math.sin(n * 12.9898 + i * 78.233) * 43758.5453;
    return RAMP[Math.floor((r - Math.floor(r)) * RAMP.length)];
  }

  _line(text, cy, size, track, t0, step, { gold, glow, scramble, tickBase }) {
    const { ctx: g, W, dpr } = this;
    const t = this.elapsed;
    const adv = size * 0.6 + track;
    const total = (text.length - 1) * adv;
    const x0 = W / 2 - total / 2;
    g.font = `700 ${Math.round(size)}px ${MONO}`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const sweep = ((t - 4) % 6.5) / 1.6; // slow glint travelling left to right every few seconds
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === ' ') continue;
      const start = t0 + i * step;
      const local = t - start;
      if (local < 0) continue;
      const x = x0 + i * adv;
      const settled = this.reduceMotion || !scramble || local >= SCRAMBLE;
      let glyph = ch;
      let alpha = 1;
      let hot = 0;
      let y = cy;
      if (!settled) {
        glyph = this._ramp(i, t);
        alpha = 0.35 + 0.5 * (local / SCRAMBLE);
        hot = 0.4;
      } else {
        const since = scramble && !this.reduceMotion ? local - SCRAMBLE : 1;
        hot = Math.max(0, 1 - since / 0.7);
        y = cy - (1 - easeOutCubic(clamp(since / 0.3, 0, 1))) * size * 0.18;
        alpha = this.reduceMotion ? easeOutCubic(clamp(local / 1, 0, 1)) : 1;
        // slow glint
        if (t > 4 && sweep >= 0 && sweep < 1) {
          const d = Math.abs(i / (text.length - 1) - sweep);
          hot = Math.max(hot, Math.max(0, 1 - d * 6) * 0.8);
        }
      }
      const e = this.energy;
      hot = Math.min(1, hot + e * 0.45);
      g.save();
      g.globalAlpha = alpha;
      // contact shadow keeps letters readable over snow / aurora without a panel
      g.shadowColor = 'rgba(2, 5, 16, 0.9)';
      g.shadowBlur = size * 0.3;
      g.fillStyle = 'rgba(2,5,16,0.5)';
      g.fillText(glyph, x, y);
      // warm bloom
      g.shadowColor = `rgba(255, 190, 96, ${(glow * (0.55 + 0.45 * hot) + e * 0.3).toFixed(3)})`;
      g.shadowBlur = size * (0.5 + 0.6 * hot + e * 0.5);
      g.fillStyle = gold ? heat(hot) : `rgba(240, 218, 170, ${(0.82 + 0.18 * hot).toFixed(3)})`;
      g.fillText(glyph, x, y);
      g.restore();
      // sparkle when a letter locks in
      if (settled && scramble && !this.reduceMotion) {
        const since = local - SCRAMBLE;
        if (since >= 0 && since < 0.45) {
          const k = Math.sin((since / 0.45) * Math.PI);
          g.fillStyle = `rgba(255,246,214,${(0.9 * k).toFixed(3)})`;
          star4(g, x + size * 0.34, y - size * 0.46, size * 0.5 * k + dpr);
        }
      }
    }
    return { x0, total, adv };
  }

  updateAndRender(dt, paused) {
    const g = this.ctx;
    if (!this.active) {
      if (!this.blank) {
        g.clearRect(0, 0, this.W, this.H);
        this.blank = true;
      }
      return;
    }
    const step = paused ? 0 : clamp(dt, 0, 0.05);
    this.elapsed += step;
    this.energy += (this.energyTarget - this.energy) * Math.min(1, step * 6);
    const t = this.elapsed;
    const { W, H, dpr } = this;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalAlpha = 1;
    g.globalCompositeOperation = 'source-over';
    g.clearRect(0, 0, W, H);
    this.blank = false;

    const size1 = Math.round(clamp(Math.min(W * 0.058, H * 0.048), 13 * dpr, 44 * dpr));
    const track1 = size1 * 0.26;
    const size2 = Math.max(Math.round(size1 * 0.4), Math.round(8 * dpr));
    const track2 = size2 * 0.5;
    // the strip under the tree (below the gift boxes) is the one band that is always empty
    const y1 = H * 0.924;
    const yRule = H * 0.951;
    const y2 = H * 0.972;

    // soft floor of warm light behind the strip so the text sits in the scene
    const bloom = easeOutCubic(clamp((t - 0.1) / 1.2, 0, 1));
    const bg = g.createRadialGradient(W / 2, y1 + size1 * 0.6, 0, W / 2, y1 + size1 * 0.6, W * 0.46);
    bg.addColorStop(0, `rgba(255, 190, 100, ${(0.14 * bloom + this.energy * 0.12).toFixed(3)})`);
    bg.addColorStop(1, 'rgba(255, 190, 100, 0)');
    g.save();
    g.translate(0, y1);
    g.scale(1, 0.32);
    g.translate(0, -y1);
    g.fillStyle = bg;
    g.fillRect(0, y1 - W, W, W * 2);
    g.restore();

    const m1 = this._line(LINE1, y1, size1, track1, T1, STEP1, { gold: true, glow: 0.85, scramble: true });

    // hairline with fading ends, drawn from the centre outwards
    const lineT = easeOutCubic(clamp((t - (T2 - 0.25)) / 0.8, 0, 1));
    if (lineT > 0.01) {
      const half = (m1.total / 2 + size1 * 0.6) * lineT;
      const lg = g.createLinearGradient(W / 2 - half, 0, W / 2 + half, 0);
      lg.addColorStop(0, 'rgba(246,220,156,0)');
      lg.addColorStop(0.5, `rgba(255,240,200,${(0.75 + this.energy * 0.25).toFixed(3)})`);
      lg.addColorStop(1, 'rgba(246,220,156,0)');
      g.fillStyle = lg;
      g.fillRect(W / 2 - half, yRule, half * 2, Math.max(1, dpr));
      g.fillStyle = `rgba(255,246,214,${(0.9 * lineT).toFixed(3)})`;
      star4(g, W / 2, yRule + 0.5 * dpr, size2 * 0.75 * lineT);
    }

    this._line(LINE2, y2, size2, track2, T2, STEP2, { gold: false, glow: 0.35, scramble: false });

    // a few drifting ASCII motes above the lettering
    const appear = easeOutCubic(clamp((t - T2) / 1.5, 0, 1));
    if (appear > 0.01 && !this.reduceMotion) {
      g.font = `700 ${Math.round(size2 * 1.1)}px ${MONO}`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      for (let i = 0; i < this.motes.length; i++) {
        const m = this.motes[i];
        if (step > 0) {
          m.y -= step * 0.04 * m.s;
          m.x += Math.sin(t * 0.7 + m.p) * step * 0.01;
          if (m.y < 0) {
            m.y = 1;
            m.x = Math.random();
          }
        }
        const top = y1 - size1 * 3.2;
        const py = top + m.y * (y2 - top + size2);
        const edge = Math.min(m.y, 1 - m.y) * 4;
        const tw = 0.5 + 0.5 * Math.sin(t * 2.1 + m.p);
        g.fillStyle = `rgba(255, 224, 160, ${(appear * clamp(edge, 0, 1) * (0.1 + 0.4 * tw)).toFixed(3)})`;
        g.fillText(RAMP[i % 4], W * (0.12 + m.x * 0.76), py);
      }
    }
  }
}
