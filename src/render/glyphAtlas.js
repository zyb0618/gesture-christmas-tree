// Glyph atlas: every character the scene can plot, rasterised once per cell size into a texture
// grid. Cells are an integer number of device pixels, so glyphs are sampled 1:1 and stay crisp.

export const MONO = '"Cascadia Mono", "JetBrains Mono", "SF Mono", Menlo, Consolas, "Courier New", monospace';

// Printable ASCII plus a few symbols that exist in every monospace font
const TEXT_GLYPHS =
  '!"#$%&\'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~·•°';

// Hand-drawn glyphs (vector shapes, identical on every platform)
// (new shapes are appended so existing glyph indices never move)
export const SHAPES = ['dot', 'ball', 'ring', 'spark', 'flake', 'diamond', 'heart', 'block', 'dash', 'speck', 'lantern'];

export const ATLAS_COLS = 16;

// Glyph index 0 is "empty cell"
const INDEX = new Map();
let count = 1;
for (const ch of TEXT_GLYPHS) INDEX.set(ch, count++);
const SHAPE_BASE = count;
for (const name of SHAPES) INDEX.set(`<${name}>`, count++);
export const GLYPH_COUNT = count;

// G('@') -> atlas index of a character; G('<ball>') -> index of a hand-drawn shape
export function G(key) {
  const idx = INDEX.get(key);
  if (idx === undefined) throw new Error(`Glyph not in atlas: ${key}`);
  return idx;
}

// Convert a string into an array of glyph indices (luminance ramps etc.)
export function glyphs(str) {
  return Array.from(str, (ch) => G(ch));
}

export function glyphChar(index) {
  if (index <= 0 || index >= SHAPE_BASE) return null;
  return TEXT_GLYPHS[index - 1];
}

export function glyphShape(index) {
  return index >= SHAPE_BASE ? SHAPES[index - SHAPE_BASE] : null;
}

// Draws one hand-made shape centred in a w x h box
export function drawShape(ctx, name, cx, cy, w, h) {
  const r = Math.min(w, h) * 0.5;
  ctx.beginPath();
  switch (name) {
    case 'dot':
      ctx.arc(cx, cy, r * 0.5, 0, Math.PI * 2);
      ctx.fill();
      break;
    case 'ball':
      ctx.arc(cx, cy, r * 0.92, 0, Math.PI * 2);
      ctx.fill();
      break;
    case 'ring':
      ctx.lineWidth = Math.max(1, r * 0.3);
      ctx.arc(cx, cy, r * 0.7, 0, Math.PI * 2);
      ctx.stroke();
      break;
    case 'spark': {
      // four-point star with concave sides
      const a = h * 0.5;
      const b = w * 0.5;
      const k = 0.16;
      ctx.moveTo(cx, cy - a);
      ctx.quadraticCurveTo(cx + b * k, cy - a * k, cx + b, cy);
      ctx.quadraticCurveTo(cx + b * k, cy + a * k, cx, cy + a);
      ctx.quadraticCurveTo(cx - b * k, cy + a * k, cx - b, cy);
      ctx.quadraticCurveTo(cx - b * k, cy - a * k, cx, cy - a);
      ctx.fill();
      break;
    }
    case 'flake': {
      ctx.lineWidth = Math.max(1, r * 0.24);
      ctx.lineCap = 'round';
      for (let i = 0; i < 3; i++) {
        const ang = (i / 3) * Math.PI + Math.PI / 2;
        ctx.moveTo(cx - Math.cos(ang) * r * 0.85, cy - Math.sin(ang) * r * 0.85);
        ctx.lineTo(cx + Math.cos(ang) * r * 0.85, cy + Math.sin(ang) * r * 0.85);
      }
      ctx.stroke();
      break;
    }
    case 'diamond':
      ctx.moveTo(cx, cy - h * 0.42);
      ctx.lineTo(cx + w * 0.42, cy);
      ctx.lineTo(cx, cy + h * 0.42);
      ctx.lineTo(cx - w * 0.42, cy);
      ctx.closePath();
      ctx.fill();
      break;
    case 'heart': {
      const s = r * 0.95;
      ctx.moveTo(cx, cy + s * 0.75);
      ctx.bezierCurveTo(cx - s * 1.5, cy - s * 0.2, cx - s * 0.6, cy - s * 1.1, cx, cy - s * 0.35);
      ctx.bezierCurveTo(cx + s * 0.6, cy - s * 1.1, cx + s * 1.5, cy - s * 0.2, cx, cy + s * 0.75);
      ctx.fill();
      break;
    }
    case 'block':
      ctx.fillRect(cx - w * 0.5, cy - h * 0.5, w, h);
      break;
    case 'dash':
      ctx.fillRect(cx - w * 0.42, cy - Math.max(0.5, h * 0.07), w * 0.84, Math.max(1, h * 0.14));
      break;
    case 'speck':
      ctx.arc(cx, cy, Math.max(0.6, r * 0.24), 0, Math.PI * 2);
      ctx.fill();
      break;
    case 'lantern':
      // paper sky lantern: domed top, sides tapering to a narrower open base
      ctx.moveTo(cx - w * 0.46, cy - h * 0.1);
      ctx.quadraticCurveTo(cx, cy - h * 0.72, cx + w * 0.46, cy - h * 0.1);
      ctx.lineTo(cx + w * 0.3, cy + h * 0.42);
      ctx.lineTo(cx - w * 0.3, cy + h * 0.42);
      ctx.closePath();
      ctx.fill();
      break;
    default:
      break;
  }
}

// Rasterises the atlas for cells of cellW x cellH device pixels.
// Returns { canvas, cellW, cellH, pad, pitchX, pitchY, cols, rows }.
export function buildAtlas(cellW, cellH) {
  const pad = 1; // transparent gutter so neighbouring glyphs never bleed under linear filtering
  const pitchX = cellW + pad * 2;
  const pitchY = cellH + pad * 2;
  const cols = ATLAS_COLS;
  const rows = Math.ceil(GLYPH_COUNT / cols);

  const canvas = document.createElement('canvas');
  canvas.width = cols * pitchX;
  canvas.height = rows * pitchY;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#fff';
  ctx.strokeStyle = '#fff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';

  // Size the font so a capital letter spans ~78% of the cell height and never exceeds its width
  let fontPx = cellH;
  ctx.font = `700 ${fontPx}px ${MONO}`;
  const probe = ctx.measureText('M');
  const capH = probe.actualBoundingBoxAscent || fontPx * 0.7;
  const adv = probe.width || fontPx * 0.6;
  fontPx *= Math.min((cellH * 0.78) / capH, (cellW * 1.12) / adv);
  fontPx = Math.max(5, fontPx);
  ctx.font = `700 ${fontPx.toFixed(2)}px ${MONO}`;
  const m = ctx.measureText('M');
  const ascent = m.actualBoundingBoxAscent || fontPx * 0.7;

  for (const [key, idx] of INDEX) {
    const cx = (idx % cols) * pitchX + pad + cellW / 2;
    const cy = Math.floor(idx / cols) * pitchY + pad + cellH / 2;
    ctx.save();
    ctx.beginPath();
    ctx.rect(cx - cellW / 2 - pad, cy - cellH / 2 - pad, pitchX, pitchY);
    ctx.clip();
    if (key.length > 1 && key[0] === '<') {
      drawShape(ctx, key.slice(1, -1), cx, cy, cellW, cellH);
    } else {
      // Baseline placed so capitals are vertically centred in the cell
      ctx.fillText(key, cx, cy + ascent / 2);
    }
    ctx.restore();
  }

  return { canvas, cellW, cellH, pad, pitchX, pitchY, cols, rows, fontPx };
}
