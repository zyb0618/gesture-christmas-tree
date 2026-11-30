// Canvas 2D fallback for browsers without WebGL2. Consumes the same frame data as
// GlyphRendererGL, with a simpler sky and a blurred low-resolution glow instead of HDR bloom.

import { MONO, drawShape, glyphChar, glyphShape } from './glyphAtlas.js';
import { SPRITE_FLOATS } from './glRenderer.js';

function toSrgb(v) {
  return Math.round(255 * Math.min(1, Math.pow(Math.max(0, v), 1 / 2.2)));
}

export class GlyphRenderer2D {
  constructor(canvas) {
    this.kind = 'canvas2d';
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.glowCanvas = document.createElement('canvas');
    this.glowCtx = this.glowCanvas.getContext('2d');
    this.supportsFilter = typeof this.ctx.filter === 'string';
    this.layout = null;
  }

  resize(layout) {
    this.layout = layout;
    const { W, H, cellH } = layout;
    this.glowCanvas.width = Math.max(50, Math.ceil(W / 4));
    this.glowCanvas.height = Math.max(50, Math.ceil(H / 4));
    this.font = `700 ${Math.max(5, Math.round(cellH * 0.95))}px ${MONO}`;

    const ctx = this.ctx;
    this.sky = ctx.createLinearGradient(0, 0, 0, H);
    this.sky.addColorStop(0, '#05070f');
    this.sky.addColorStop(0.62, '#0b1424');
    this.sky.addColorStop(0.7, '#122133');
    this.sky.addColorStop(1, '#070b14');

    const maxDim = Math.max(W, H);
    this.vignette = ctx.createRadialGradient(W / 2, H * 0.46, maxDim * 0.3, W / 2, H * 0.46, maxDim * 0.8);
    this.vignette.addColorStop(0, 'rgba(0,0,0,0)');
    this.vignette.addColorStop(1, 'rgba(0,0,0,0.55)');

    // Fixed star field
    this.stars = [];
    let seed = 7;
    const rnd = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    for (let i = 0; i < 160; i++) {
      this.stars.push({ x: rnd() * W, y: rnd() * H * 0.62, p: rnd() * 6.28, s: 0.6 + rnd() * 1.8, big: rnd() < 0.1 });
    }
  }

  render(frame) {
    const L = this.layout;
    if (!L) return;
    const { ctx } = this;
    const { W, H, cols, rows, cellW, cellH, originX, originY, scale } = L;

    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.filter = 'none';
    ctx.fillStyle = this.sky;
    ctx.fillRect(0, 0, W, H);

    const px = Math.max(1, Math.round(scale));
    for (const st of this.stars) {
      const tw = 0.3 + 0.7 * (0.5 + 0.5 * Math.sin(frame.time * st.s + st.p));
      ctx.fillStyle = `rgba(225,232,255,${(tw * (st.big ? 0.9 : 0.55)).toFixed(3)})`;
      ctx.fillRect(st.x, st.y, px * (st.big ? 2 : 1), px * (st.big ? 2 : 1));
    }

    if (frame.floorGlow > 0.01) {
      ctx.save();
      ctx.translate(frame.centerX, frame.groundY);
      ctx.scale(1, 0.3);
      const g = ctx.createRadialGradient(0, 0, 0, 0, 0, frame.unit * 1.5);
      g.addColorStop(0, `rgba(240,190,110,${(0.16 * frame.floorGlow).toFixed(3)})`);
      g.addColorStop(1, 'rgba(240,190,110,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(0, 0, frame.unit * 1.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // glyphs
    const gctx = this.glowCtx;
    const gw = this.glowCanvas.width;
    const gh = this.glowCanvas.height;
    gctx.clearRect(0, 0, gw, gh);
    const gsx = gw / W;
    const gsy = gh / H;

    ctx.font = this.font;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const cells = frame.cells;
    const aux = frame.aux;
    for (let r = 0; r < rows; r++) {
      const y0 = originY + r * cellH;
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        const gi = cells[idx * 4 + 3];
        if (gi === 0) continue;
        const cr = cells[idx * 4];
        const cg = cells[idx * 4 + 1];
        const cb = cells[idx * 4 + 2];
        const x0 = originX + c * cellW;
        const back = aux[idx * 2 + 1] / 255;
        if (back > 0.1) {
          ctx.fillStyle = `rgba(${cr >> 4},${cg >> 4},${cb >> 4},${back.toFixed(2)})`;
          ctx.fillRect(x0, y0, cellW, cellH);
        }
        const color = `rgb(${cr},${cg},${cb})`;
        ctx.fillStyle = color;
        ctx.strokeStyle = color;
        const ch = glyphChar(gi);
        if (ch) ctx.fillText(ch, x0 + cellW / 2, y0 + cellH / 2);
        else drawShape(ctx, glyphShape(gi), x0 + cellW / 2, y0 + cellH / 2, cellW, cellH);
        const glow = aux[idx * 2] / 255;
        if (glow > 0.1) {
          gctx.fillStyle = `rgba(${cr},${cg},${cb},${Math.min(1, glow * 1.2).toFixed(2)})`;
          gctx.fillRect(x0 * gsx, y0 * gsy, cellW * gsx + 1, cellH * gsy + 1);
        }
      }
    }

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.globalAlpha = 0.7;
    ctx.imageSmoothingEnabled = true;
    if (this.supportsFilter) ctx.filter = `blur(${Math.round(5 * scale)}px)`;
    ctx.drawImage(this.glowCanvas, 0, 0, W, H);
    ctx.restore();

    // light sprites
    if (frame.spriteCount > 0) {
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      const s = frame.sprites;
      for (let i = 0; i < frame.spriteCount; i++) {
        const o = i * SPRITE_FLOATS;
        const x = s[o];
        const y = s[o + 1];
        const rad = s[o + 2];
        const kind = s[o + 3];
        const k = kind === 1 ? 0.6 : kind === 2 ? 0.35 : 0.5;
        const col = `${toSrgb(s[o + 4] * k)},${toSrgb(s[o + 5] * k)},${toSrgb(s[o + 6] * k)}`;
        const g = ctx.createRadialGradient(x, y, 0, x, y, rad);
        g.addColorStop(0, `rgba(${col},0.9)`);
        g.addColorStop(kind === 2 ? 0.7 : 0.25, `rgba(${col},${kind === 2 ? 0.5 : 0.25})`);
        g.addColorStop(1, `rgba(${col},0)`);
        ctx.fillStyle = g;
        ctx.fillRect(x - rad, y - rad, rad * 2, rad * 2);
      }
      ctx.restore();
    }

    if (frame.flash > 0.001) {
      ctx.fillStyle = `rgba(255,240,210,${Math.min(0.3, frame.flash * 2).toFixed(3)})`;
      ctx.fillRect(0, 0, W, H);
    }

    ctx.fillStyle = this.vignette;
    ctx.fillRect(0, 0, W, H);
  }
}
