// One-Euro filter (Casiez et al. 2012): an adaptive low-pass whose cutoff rises with speed.
// Slow motion -> heavy smoothing (no jitter); fast motion -> light smoothing (no lag).

const TAU = Math.PI * 2;

function alphaFor(cutoff, dt) {
  const r = TAU * cutoff * dt;
  return r / (r + 1);
}

export class OneEuro {
  constructor(minCutoff = 1.5, beta = 0.05, dCutoff = 1.0) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.x = null;
    this.dx = 0;
  }

  reset() {
    this.x = null;
    this.dx = 0;
  }

  filter(value, dt) {
    if (this.x === null) {
      this.x = value;
      this.dx = 0;
      return value;
    }
    const step = Math.max(1e-4, dt);
    const rawDx = (value - this.x) / step;
    this.dx += (rawDx - this.dx) * alphaFor(this.dCutoff, step);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx);
    this.x += (value - this.x) * alphaFor(cutoff, step);
    return this.x;
  }
}

// Filters a full set of landmarks ({x, y, z}[]) in place of the caller allocating per frame.
export class LandmarkFilter {
  constructor(count, minCutoff, beta) {
    this.filters = [];
    for (let i = 0; i < count * 3; i++) this.filters.push(new OneEuro(minCutoff, beta));
    this.out = [];
    for (let i = 0; i < count; i++) this.out.push({ x: 0, y: 0, z: 0 });
  }

  reset() {
    for (const f of this.filters) f.reset();
  }

  apply(points, dt) {
    const { filters, out } = this;
    for (let i = 0; i < out.length; i++) {
      const p = points[i];
      const o = out[i];
      o.x = filters[i * 3].filter(p.x, dt);
      o.y = filters[i * 3 + 1].filter(p.y, dt);
      o.z = filters[i * 3 + 2].filter(p.z || 0, dt);
    }
    return out;
  }
}
