// Trajectory recognisers working on a short sliding window of fingertip / palm positions.
// Positions are expected in "palm lengths" (screen position divided by the on-screen hand size),
// so thresholds mean the same thing whether the hand is near the lens or far away.

const TAU = Math.PI * 2;

// Ring buffer of timestamped 2D points
export class Trail {
  constructor(capacity = 96) {
    this.cap = capacity;
    this.t = new Float64Array(capacity);
    this.x = new Float32Array(capacity);
    this.y = new Float32Array(capacity);
    this.head = 0;
    this.size = 0;
  }

  clear() {
    this.head = 0;
    this.size = 0;
  }

  push(t, x, y) {
    this.t[this.head] = t;
    this.x[this.head] = x;
    this.y[this.head] = y;
    this.head = (this.head + 1) % this.cap;
    if (this.size < this.cap) this.size++;
  }

  // Index of the i-th most recent sample (0 = newest)
  at(i) {
    return (this.head - 1 - i + this.cap * 2) % this.cap;
  }

  // Number of samples newer than `since`
  countSince(since) {
    let n = 0;
    while (n < this.size && this.t[this.at(n)] >= since) n++;
    return n;
  }

  // Largest x among the samples newer than `since` (-Infinity when there are none)
  maxXSince(since) {
    let best = -Infinity;
    for (let i = 0; i < this.size; i++) {
      const k = this.at(i);
      if (this.t[k] < since) break;
      if (this.x[k] > best) best = this.x[k];
    }
    return best;
  }
}

// Shape of the path drawn during the last `window` seconds.
//   winding   signed number of turns around the path's own centre (+ = clockwise on screen)
//   roundness 0 for a straight back-and-forth line, 1 for a perfect circle
//   radius    RMS distance from the centre
//   spreadX/Y standard deviation along each screen axis
export function analyzePath(trail, now, window, out = {}) {
  const n = trail.countSince(now - window);
  out.n = n;
  out.winding = 0;
  out.roundness = 0;
  out.radius = 0;
  out.spreadX = 0;
  out.spreadY = 0;
  out.duration = 0;
  if (n < 6) return out;

  let cx = 0;
  let cy = 0;
  for (let i = 0; i < n; i++) {
    const k = trail.at(i);
    cx += trail.x[k];
    cy += trail.y[k];
  }
  cx /= n;
  cy /= n;

  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const k = trail.at(i);
    const dx = trail.x[k] - cx;
    const dy = trail.y[k] - cy;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  sxx /= n;
  syy /= n;
  sxy /= n;

  const tr = sxx + syy;
  const det = sxx * syy - sxy * sxy;
  const disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
  const l1 = tr / 2 + disc;
  const l2 = Math.max(0, tr / 2 - disc);
  const radius = Math.sqrt(tr);

  out.radius = radius;
  out.roundness = l1 > 1e-9 ? Math.sqrt(l2 / l1) : 0;
  out.spreadX = Math.sqrt(sxx);
  out.spreadY = Math.sqrt(syy);
  out.duration = trail.t[trail.at(0)] - trail.t[trail.at(n - 1)];

  // Signed angle swept around the centre; samples sitting on the centre carry no direction
  const minR = radius * 0.3;
  let sweep = 0;
  let px = 0;
  let py = 0;
  let have = false;
  for (let i = n - 1; i >= 0; i--) {
    const k = trail.at(i);
    const dx = trail.x[k] - cx;
    const dy = trail.y[k] - cy;
    if (Math.hypot(dx, dy) < minR) continue;
    if (have) sweep += Math.atan2(px * dy - py * dx, px * dx + py * dy);
    px = dx;
    py = dy;
    have = true;
  }
  out.winding = sweep / TAU;
  return out;
}

// Counts direction reversals of a 1D signal with hysteresis: a reversal only registers once the
// value has travelled `minSwing` back from its last extreme, so tremor never counts as a wag.
export class SwingCounter {
  constructor(minSwing = 0.32, memory = 8) {
    this.minSwing = minSwing;
    this.times = new Float64Array(memory);
    this.reset();
  }

  reset() {
    this.dir = 0;
    this.extreme = null;
    this.count = 0;
    this.times.fill(-1e9);
  }

  // Returns true on the frame a reversal completes
  push(t, v) {
    if (this.extreme === null) {
      this.extreme = v;
      return false;
    }
    if (this.dir === 0) {
      if (Math.abs(v - this.extreme) > this.minSwing) {
        this.dir = v > this.extreme ? 1 : -1;
        this.extreme = v;
      }
      return false;
    }
    if ((v - this.extreme) * this.dir > 0) {
      this.extreme = v;
      return false;
    }
    if ((this.extreme - v) * this.dir > this.minSwing) {
      this.dir = -this.dir;
      this.extreme = v;
      this.times[this.count % this.times.length] = t;
      this.count++;
      return true;
    }
    return false;
  }

  // Progress toward the next confirmed reversal. This fills the gaps between counted wags without
  // changing the recognition threshold: 1 is reached on the same frame that push() counts a swing.
  pending(v) {
    if (this.dir === 0 || this.extreme === null || this.minSwing <= 0) return 0;
    const travelled = (this.extreme - v) * this.dir;
    return Math.max(0, Math.min(1, travelled / this.minSwing));
  }

  // Reversals completed during the last `window` seconds
  recent(now, window) {
    let n = 0;
    for (let i = 0; i < this.times.length; i++) {
      if (now - this.times[i] <= window) n++;
    }
    return n;
  }
}
