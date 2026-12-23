/**
 * Lunar heightfield. Pure math with no three.js import, so the page, the bake
 * worker and Node checks all use the same deterministic surface.
 *
 * Frame: metres, +Y up, -Z toward the basin. The Sun and Earth hang 18 degrees
 * right of -Z.
 *
 * The visitor starts in a cleft between split breccia megablocks, on the rim of an
 * impact basin 11 km wide and 480 m deep. The land is a set of landforms, each a
 * plain height function, joined by a smooth maximum:
 *   rim     upland, the 31 degree near slope, and the low broken far rim
 *   slump   the left flank: four offset fault blocks cut by transverse ravines
 *   massif  the hero mountain: a tilted fault block with a broken crown, a west scarp and an east bastion
 *   floor   mare, craters and a sinuous rille
 *   rear    weathered highlands behind the visitor, so no horizon is a ruled line
 * A fault gorge at the end of the side path is cut out at the end. The split rock stands on its
 * threshold, and the gap through that rock is the only way to the lip.
 */

const DEG = Math.PI / 180;

/** The basin rim is an ellipse. Its crest passes 23.5 m in front of the origin. */
export const CRATER = { x: 0, z: -5250, rx: 5900, rz: 5226.5, floor: -480 };
export const OVERLOOK = { x: 0, z: -22 };
export const NEAR = { minX: -24, maxX: 74, minZ: -58, maxZ: 24, nx: 393, nz: 329 };
export const WORLD_RADIUS = 11800;
export const EYE = 1.68;
/** Level direction toward the Sun. Every baked shadow uses it. */
export const LIGHT_AZIMUTH = 18 * DEG;
export const SPAWN = { x: -1.5, z: 14, yaw: 0, pitch: 2 };

// --- Small helpers

export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, k) => a + (b - a) * k;
export const smooth = (a, b, v) => {
  const k = clamp((v - a) / (b - a), 0, 1);
  return k * k * (3 - 2 * k);
};
const gauss = (v) => Math.exp(-v * v);
/** Much faster than Math.hypot, and nothing here can overflow. */
const dist = (x, z) => Math.sqrt(x * x + z * z);

export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hash(ix, iz, seed) {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iz, 668265263) ^ Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = Math.imul(h ^ (h >>> 15), 1911520717);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

const PERM = new Uint8Array(512);
const GX = new Float64Array(256);
const GZ = new Float64Array(256);
{
  const r = rng(90210);
  const p = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [p[i], p[j]] = [p[j], p[i]];
  }
  for (let i = 0; i < 512; i++) PERM[i] = p[i & 255];
  for (let i = 0; i < 256; i++) {
    GX[i] = Math.cos((i / 256) * 2 * Math.PI) * 1.5;
    GZ[i] = Math.sin((i / 256) * 2 * Math.PI) * 1.5;
  }
}

/** Gradient noise, about -1 to 1. `seed` picks an unrelated field. */
export function noise(x, z, seed = 0) {
  const fx = Math.floor(x);
  const fz = Math.floor(z);
  const dx = x - fx;
  const dz = z - fz;
  const ix = (fx + seed * 57) & 255;
  const iz = (fz + seed * 131) & 255;
  const a = PERM[ix];
  const b = PERM[(ix + 1) & 255];
  const g00 = PERM[a + iz];
  const g10 = PERM[b + iz];
  const g01 = PERM[a + ((iz + 1) & 255)];
  const g11 = PERM[b + ((iz + 1) & 255)];
  const u = dx * dx * dx * (dx * (dx * 6 - 15) + 10);
  const v = dz * dz * dz * (dz * (dz * 6 - 15) + 10);
  const n00 = GX[g00] * dx + GZ[g00] * dz;
  const n10 = GX[g10] * (dx - 1) + GZ[g10] * dz;
  const n01 = GX[g01] * dx + GZ[g01] * (dz - 1);
  const n11 = GX[g11] * (dx - 1) + GZ[g11] * (dz - 1);
  return lerp(lerp(n00, n10, u), lerp(n01, n11, u), v);
}

/** Monotone cubic through [x, y] knots. */
function curve(knots) {
  const n = knots.length;
  const xs = knots.map((k) => k[0]);
  const ys = knots.map((k) => k[1]);
  const d = [];
  for (let i = 0; i < n - 1; i++) d.push((ys[i + 1] - ys[i]) / (xs[i + 1] - xs[i]));
  const m = ys.map((_, i) => {
    if (i === 0) return 0; // Every curve here starts flat.
    if (i === n - 1) return 0;
    return d[i - 1] * d[i] <= 0 ? 0 : (2 * d[i - 1] * d[i]) / (d[i - 1] + d[i]);
  });
  return (x) => {
    if (x <= xs[0]) return ys[0];
    if (x >= xs[n - 1]) return ys[n - 1];
    let i = 0;
    while (x > xs[i + 1]) i++;
    const h = xs[i + 1] - xs[i];
    const t = (x - xs[i]) / h;
    const t2 = t * t;
    const t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * ys[i] + (t3 - 2 * t2 + t) * h * m[i]
      + (3 * t2 - 2 * t3) * ys[i + 1] + (t3 - t2) * h * m[i + 1];
  };
}


// --- Craters

/**
 * Height of a crater on flat ground. `q` is distance / radius. Slopes stay below 34 degrees. `whole`
 * joins the bowl to its rim exactly. Without it the rim drops by 2 percent, a few millimetres on a small
 * pit, and the ground at the feet of the visitor keeps that shape.
 */
function bowl(q, depth, rim, soft, whole = false) {
  if (q > 2.6) return 0;
  const old = -depth * gauss(q * 1.45) + rim * gauss((q - 1.08) / 0.36);
  if (soft >= 1) return old;
  const fresh = q < 1 ? -depth + (depth + rim) * q * q : rim * (q ** -3.2 - (whole ? (q - 1) / 1.6 : q / 2.6) * 0.047);
  return lerp(fresh, old, soft);
}

/**
 * One layer of random craters: at most one per cell. `skip` can refuse a crater by its centre.
 * Each cell keeps the short list of craters that can reach it, so a sample costs little.
 */
function craterLayer(cell, chance, rMin, rMax, ratio, seed, skip, whole) {
  const cells = new Map();
  const none = [];
  const build = (cx, cz) => {
    const list = [];
    for (let j = cz - 1; j <= cz + 1; j++) {
      for (let i = cx - 1; i <= cx + 1; i++) {
        if (hash(i, j, seed) > chance) continue;
        const u = hash(i, j, seed + 1);
        const r = rMin + (rMax - rMin) * u * u;
        const x = (i + 0.1 + 0.8 * hash(i, j, seed + 2)) * cell;
        const z = (j + 0.1 + 0.8 * hash(i, j, seed + 3)) * cell;
        const gapX = Math.max(cx * cell - x, 0, x - (cx + 1) * cell);
        const gapZ = Math.max(cz * cell - z, 0, z - (cz + 1) * cell);
        if (gapX * gapX + gapZ * gapZ > r * r * 6.76) continue;
        if (skip && skip(x, z, r)) continue;
        const age = hash(i, j, seed + 4);
        list.push({ x, z, r, reach: r * r * 6.76, depth: 2 * r * ratio * lerp(1, 0.45, age), soft: 0.25 + 0.75 * age });
      }
    }
    return list.length ? list : none;
  };
  let lastX = NaN;
  let lastZ = NaN;
  let last = none;
  return (x, z) => {
    const cx = Math.floor(x / cell);
    const cz = Math.floor(z / cell);
    if (cx !== lastX || cz !== lastZ) {
      lastX = cx;
      lastZ = cz;
      const key = cx * 65536 + cz;
      last = cells.get(key);
      if (!last) cells.set(key, (last = build(cx, cz)));
    }
    let h = 0;
    for (let i = 0; i < last.length; i++) {
      const c = last[i];
      const d2 = (x - c.x) * (x - c.x) + (z - c.z) * (z - c.z);
      if (d2 > c.reach) continue;
      const q = Math.sqrt(d2) / c.r;
      // Fade to exactly zero at the reach, so cells never show an edge.
      h += bowl(q, c.depth, c.depth * 0.2, c.soft, whole) * (1 - smooth(1.7, 2.6, q));
    }
    return h;
  };
}

/** Radius of one impact between a and b. Small ones are far more common: the count above r falls as r to the power -k. */
const impactSize = (a, b, k, v) => a * (1 - v * (1 - (a / b) ** k)) ** (-1 / k);

/**
 * One impact. The rim stands higher and the ejecta reach farther on the side `ax, az` that the ejecta went to, and
 * three weak lobes keep the outline from being a circle. A young crater has a sharp raised rim, an old one is a
 * muted hollow. `age` is 0 to 1.
 */
function impact(x, z, r, ratio, age, turn, skew = 0.5) {
  const depth = 2 * r * ratio * lerp(1, 0.3, age);
  return { x, z, r, reach: r * r * 6.76, depth, rim: depth * lerp(0.27, 0.12, age), soft: age, ax: Math.cos(turn), az: Math.sin(turn), skew: skew * (1 - 0.6 * age), lobe: 0.075 * (1 - 0.5 * age) };
}

function impactHeight(c, x, z) {
  const dx = x - c.x;
  const dz = z - c.z;
  const d2 = dx * dx + dz * dz;
  if (d2 > c.reach) return 0;
  const d = Math.sqrt(d2);
  const o = d / c.r;
  const k = d > 1e-9 ? (dx * c.ax + dz * c.az) / d : 0;
  // The middle stays round, so the lobes never pinch it.
  const q = o * (1 + c.lobe * smooth(0.2, 0.9, o) * (4 * k * k * k - 3 * k));
  return bowl(q, c.depth, c.rim * (1 + c.skew * k * smooth(0.3, 1, o)), c.soft, true) * (1 - smooth(1.55, 2.6, o));
}

const NO_IMPACTS = [];
/** Change of height at a place. `near` gives the impacts that can reach it, from `impactField` or `impactLayer`. */
function dent(near, x, z) {
  let h = 0;
  for (const c of near(x, z)) h += impactHeight(c, x, z);
  return h;
}
/** Change of albedo there: fresh ejecta are pale, most of all on the rim, and dark fines collect in an old hollow. */
function ejectaTone(near, x, z) {
  let v = 0;
  for (const c of near(x, z)) {
    const q = dist(x - c.x, z - c.z) / c.r;
    if (q < 2.6) v += (0.85 * smooth(0.45, 0, c.soft) - 0.2 * smooth(0.55, 1, c.soft) * smooth(1, 0.3, q)) * smooth(2.6, 0.9, q);
  }
  return v;
}

/** The impacts near a place, by cell, so a sample visits only the few that can reach it. */
function impactField(list, cell) {
  const cells = new Map();
  for (const c of list) {
    for (let i = Math.floor((c.x - c.r * 2.6) / cell); i <= Math.floor((c.x + c.r * 2.6) / cell); i++) {
      for (let j = Math.floor((c.z - c.r * 2.6) / cell); j <= Math.floor((c.z + c.r * 2.6) / cell); j++) {
        const key = i * 65536 + j;
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push(c);
      }
    }
  }
  return (x, z) => cells.get(Math.floor(x / cell) * 65536 + Math.floor(z / cell)) ?? NO_IMPACTS;
}

/**
 * As `impactField`, for random impacts without end: at most one per cell, with the size law of the Moon. `patch` is the size of the
 * clusters in metres: some ground is crowded and some is nearly bare. `old` pushes the ages up. `place` can move,
 * change or refuse (null) an impact. 2.6 times rMax must be less than the cell.
 */
function impactLayer({ cell, chance, rMin, rMax, law, ratio, seed, patch, old = 1, place }) {
  const cells = new Map();
  const make = (i, j) => {
    const x = (i + 0.06 + 0.88 * hash(i, j, seed + 2)) * cell;
    const z = (j + 0.06 + 0.88 * hash(i, j, seed + 3)) * cell;
    if (hash(i, j, seed) > chance * (0.3 + 0.95 * smooth(-0.35, 0.4, noise(x / patch, z / patch, seed)))) return null;
    const r = impactSize(rMin, rMax, law, hash(i, j, seed + 1));
    const c = impact(x, z, r, ratio, hash(i, j, seed + 4) ** old, 2 * Math.PI * hash(i, j, seed + 5));
    return place ? place(c) : c;
  };
  const made = new Map();
  const at = (i, j) => {
    const key = i * 65536 + j;
    let c = made.get(key);
    if (c === undefined) made.set(key, (c = make(i, j)));
    return c;
  };
  let lastX = NaN;
  let lastZ = NaN;
  let last = NO_IMPACTS;
  return (x, z) => {
    const cx = Math.floor(x / cell);
    const cz = Math.floor(z / cell);
    if (cx !== lastX || cz !== lastZ) {
      lastX = cx;
      lastZ = cz;
      const key = cx * 65536 + cz;
      last = cells.get(key);
      if (!last) {
        last = [];
        for (let j = cz - 1; j <= cz + 1; j++) for (let i = cx - 1; i <= cx + 1; i++) if (at(i, j)) last.push(at(i, j));
        cells.set(key, last);
      }
    }
    return last;
  };
}

/** Smooth maximum. The surfaces blend where they differ by less than k. */
const smax = (a, b, k) => {
  const h = k - Math.abs(a - b);
  return (a > b ? a : b) + (h > 0 ? (h * h) / (4 * k) : 0);
};
const smin = (a, b, k) => -smax(-a, -b, k);

/** Distance outside the detailed near field. */
const outside = (x, z) => dist(Math.max(NEAR.minX - x, 0, x - NEAR.maxX), Math.max(NEAR.minZ - z, 0, z - NEAR.maxZ));

// --- Rim: plan and height, tabled by angle around the basin. phi = 0 is the point nearest the visitor.

const TABLE = 8192;
const rimRadius = new Float64Array(TABLE + 1);
const rimHeight = new Float64Array(TABLE + 1);
const rimSlope = new Float64Array(TABLE + 1);

/** Skyline of the far rim in degrees from the overlook. It stays low, so Earth hangs in open sky. */
const rimLine = curve([[-80, 1.2], [-30, 1.9], [-15, 1.5], [-6, 0.95], [3, 0.95], [6, 1.25], [9.5, 2.25], [12, 1.75], [15, 2.35], [19, 1.9], [21.5, 2.15], [25.5, 2.7], [28, 2.1], [30.5, 2.75], [33, 3.5], [36, 2.5], [41, 2.9], [46, 3.6], [51, 2.6], [60, 2.3], [80, 1.4]]);

for (let i = 0; i <= TABLE; i++) {
  const phi = (i / TABLE) * 2 * Math.PI - Math.PI;
  const c = Math.cos(phi);
  const q = Math.sin(phi);
  const away = smooth(0.05, 0.3, Math.abs(phi));
  const r = 1 / Math.sqrt((q / CRATER.rx) ** 2 + (c / CRATER.rz) ** 2);
  rimRadius[i] = r + away * (330 * noise(c * 2.6 + 5, q * 2.6, 3) + 120 * noise(c * 8.1, q * 8.1 + 9, 4) + 38 * noise(c * 25, q * 25, 5));
  const x = CRATER.x + rimRadius[i] * q - OVERLOOK.x;
  const z = CRATER.z + rimRadius[i] * c - OVERLOOK.z;
  const a = Math.atan2(x, -z) / DEG;
  const D = dist(x, z);
  const calm = lerp(0.35, 1, smooth(3, 10, Math.abs(a - 1)));
  const crag = calm * (0.4 * noise(a / 6.1, 1.3, 6) + 0.2 * noise(a / 2.1, 4.4, 7) + 0.07 * noise(a / 0.8, 2.2, 8));
  rimHeight[i] = (EYE + D * Math.tan((rimLine(a) + crag) * DEG)) * smooth(600, 3600, D);
  rimSlope[i] = lerp(0.6, 0.36, smooth(0.12, 0.7, Math.abs(phi)));
}

function table(t, phi) {
  const f = ((phi + Math.PI) / (2 * Math.PI)) * TABLE;
  const i = Math.min(TABLE - 1, Math.max(0, Math.floor(f)));
  return t[i] + (t[i + 1] - t[i]) * (f - i);
}

// --- Rim crest near the visitor, by x. The land juts out at the overlook, along the side path and, past
// the gorge, as the headland that carries the far wall.

const CREST_STEP = 0.5;
const CREST_X = 420;
const jut = curve([[13, 0], [24, 3.4], [34, 10.8], [42, 15.6], [48, 16.8], [60, 27], [92, 52], [130, 70], [180, 84], [230, 84], [380, 0]]);
const crestShift = new Float64Array((2 * CREST_X) / CREST_STEP + 2);
const crestTurn = new Float64Array(crestShift.length);
{
  const at = (x) => -jut(x) - 1.7 * gauss(x / 2.3) + 1.0 * noise(x / 17, 3.7, 1) + 0.42 * noise(x / 5.1, 8.1, 2)
    + smooth(40, 260, Math.abs(x)) * 22 * noise(x / 130, 5.5, 9);
  for (let i = 0; i < crestShift.length; i++) {
    const x = i * CREST_STEP - CREST_X;
    crestShift[i] = at(x) * smooth(CREST_X, CREST_X - 90, Math.abs(x));
    const slope = jut(x + 2) - jut(x - 2);
    crestTurn[i] = 1 / Math.sqrt(1 + (slope * slope) / 16);
  }
}
function crestAt(t, x) {
  const f = clamp((x + CREST_X) / CREST_STEP, 0, t.length - 1.001);
  const i = f | 0;
  return t[i] + (t[i + 1] - t[i]) * (f - i);
}

/** z of the rim crest for x near the visitor. */
export const crestZ = (x) => CRATER.z + 1 / Math.sqrt((x / CRATER.rx) ** 2 + 1) * CRATER.rz + crestAt(crestShift, x);

/** Signed distance to the rim crest. Positive is outside the basin. */
export function crestDistance(x, z) {
  const dx = x - CRATER.x;
  const dz = z - CRATER.z;
  let u = dist(dx, dz) - table(rimRadius, Math.atan2(dx, dz));
  if (z > -1600 && x > -CREST_X && x < CREST_X) u -= crestAt(crestShift, x) * smooth(-1600, -400, z);
  return u;
}

// --- Slump wall on the left flank. s runs along the strike, 22 degrees west of -Z. q climbs the wall.

const FLANK = { x: -120, z: -180, tx: -0.3746, tz: -0.9272 };
const flankCrest = curve([[-900, 40], [0, 170], [1400, 330], [2600, 500], [3700, 640], [4900, 850], [6000, 950], [7000, 760], [8000, 330], [9000, 40]]);
/** Fault blocks: middle, half length along the strike, foot of the scarp, bow, throw, scarp run, bench. */
const SLUMPS = [
  { s: 850, half: 980, q: 150, bow: 210, throw: 95, run: 300, bench: 290 },
  { s: 2350, half: 1050, q: 560, bow: -260, throw: 165, run: 500, bench: 400 },
  { s: 3950, half: 1250, q: 190, bow: 420, throw: 185, run: 560, bench: 500 },
  { s: 5650, half: 1500, q: 840, bow: -330, throw: 225, run: 680, bench: 560 },
];
/** Transverse ravines between the blocks: place on the strike, half width, depth, drift down the wall. */
const RAVINES = [[1560, 230, 100, 0.32], [2980, 300, 138, -0.22], [4730, 330, 150, 0.38], [6420, 310, 130, 0.1], [520, 140, 48, -0.2]];

/** Crease with a rounded bottom: 0 at the line, 1 at the edge of the cut. */
const vee = (v) => (v > 1 ? 1 : (Math.sqrt(v * v + 0.004) - 0.0632) / 0.9388);

/** Height of the slump wall, or a low value where it cannot rise above `low`. */
function slumpWall(x, z, low) {
  const dx = x - FLANK.x;
  const dz = z - FLANK.z;
  const s = dx * FLANK.tx + dz * FLANK.tz;
  let q = dx * FLANK.tz - dz * FLANK.tx;
  if (s < -900 || s > 9000 || q < -1050) return -1e4;
  // The noise moves q by 251 m at most, the gullies add 35 m, and two scarps at once add 410 m.
  if (CRATER.floor + 0.36 * (q + 251) + 35 + (s < -130 ? 0 : 410) < low) return -1e4;
  q -= 150 * noise(s / 1500, 2.2, 10) + 75 * noise(s / 470, 6.1, 11) + 26 * noise(s / 170, q / 500, 12);
  if (q < -750) return -1e4; // Lower than the deepest cut in the floor.
  const crest = flankCrest(s);
  let y = CRATER.floor + 0.36 * q;
  let steep = 0.62; // Gullies cut the scarps. The benches stay level.
  for (const b of SLUMPS) {
    const k = (s - b.s) / b.half;
    if (k < -1 || k > 1) continue;
    const e = q - b.q - b.bow * k * k - 40 * noise(s / 260, b.q, 13);
    if (e <= 0 || e >= b.run + b.bench) continue;
    // A planar scarp with a sharp brow, then a bench that tilts back into the wall.
    const up = e < b.run ? e / b.run : 1 - (e - b.run) / b.bench;
    const hold = smooth(1, 0.72, Math.abs(k));
    y += b.throw * up * hold;
    const cut = e < b.run ? 1 : 0.22 + 0.78 * smooth(b.run + 90, b.run, e);
    steep = lerp(steep, cut, hold * smooth(0, 90, e) * smooth(b.run + b.bench, b.run + b.bench - 90, e));
  }
  const body = smooth(20, 260, q);
  // Gullies run straight down the wall. Their sides are flat, so light and shade meet at a line.
  const bent = s + 46 * noise(s / 210, q / 300, 14);
  const g1 = Math.abs(noise(bent / 330, q / 1700, 15));
  const g2 = Math.abs(noise(bent / 128, q / 760, 16));
  y -= body * (steep * (74 * (Math.min(g1, 0.6) - 0.25) + 24 * (Math.min(g2, 0.6) - 0.25)) + 4 * noise(x / 61, z / 61, 17));
  let mouth = -1e4;
  for (const [at, half, depth, drift] of RAVINES) {
    const v = (s - at - drift * q - 70 * noise(q / 420, at, 18)) / half;
    if (v < 1 && v > -1) y -= depth * body * (1 - vee(Math.abs(v)));
    // Talus cone at the foot of the ravine, at the angle of repose.
    const d = dist(s - at + 10, q - 150);
    if (d < 520) mouth = Math.max(mouth, CRATER.floor + 0.62 * depth + 60 - 0.52 * d);
  }
  y = smin(y, crest + 34 * noise(s / 620, q / 620, 19) + 13 * (g2 - 0.3) - 0.05 * Math.max(0, q - 2400) - 0.28 * Math.max(0, z - 150), 60);
  return mouth > y - 20 ? smax(y, mouth, 20) : y;
}

// --- Mountains: convex solids. Each facet is [azimuth it faces, slope, setback]. A gentle facet with
// no setback is a crest: the steep ones break off from it. `reach` must pass the foot of the longest
// spine, or the ground jumps there.

const GULLY_CELL = 200;
const GULLY_CELLS = 48;
const gullyAt = (g, drop) => g.a * (0.42 + drop / 2600) + g.lean * (g.join - drop);

/**
 * Gullies of one facet, as a drainage tree. Trunks fan out from the summit at uneven spacing, each with
 * its own head, foot, width and depth. Side gullies join them at a slant. Nothing here repeats.
 * The result is a list for each 200 m of the facet, so a sample visits only the few near it. `more` carries
 * the trunks that many metres farther down and cuts them deeper, for a facet whose foot lies far below the summit.
 */
function drainage(seed, more = 0) {
  const r = rng(seed);
  const list = [];
  for (let a = -3300 + 500 * r(); a < 3300; a += 300 + 820 * r() ** 1.4) {
    const trunk = { a, lean: 0, join: 0, head: 90 + 620 * r() ** 1.5, foot: 1250 + more + 800 * r(), wide: 170 + 230 * r(), skew: 0.6 + 0.8 * r(), depth: (70 + 115 * r()) * (1 + more / 1800), wander: 60 + 90 * r(), id: list.length * 7.3 };
    list.push(trunk);
    for (let n = Math.floor(3.4 * r()), side = r() < 0.5 ? -1 : 1; n > 0; n--, side *= r() < 0.7 ? -1 : 1) {
      const join = trunk.head + 330 + 800 * r();
      list.push({ ...trunk, lean: side * (0.32 + 0.45 * r()), join, head: Math.max(60, join - 260 - 520 * r()), foot: join + 90, wide: 85 + 110 * r(), skew: 0.6 + 0.8 * r(), depth: trunk.depth * (0.35 + 0.4 * r()) });
    }
  }
  const cells = Array.from({ length: GULLY_CELLS }, () => []);
  for (const g of list) {
    const ends = [gullyAt(g, g.head), gullyAt(g, g.foot)];
    const reach = 1.4 * g.wide + 1.4 * g.wander;
    const last = (Math.max(...ends) + reach) / GULLY_CELL + GULLY_CELLS / 2;
    for (let i = Math.max(0, Math.floor((Math.min(...ends) - reach) / GULLY_CELL + GULLY_CELLS / 2)); i <= last && i < GULLY_CELLS; i++) cells[i].push(g);
  }
  return cells;
}

const facets = (list) => list.map(([a, t, back = 0, more = 0]) => [Math.sin(a * DEG) * t, -Math.cos(a * DEG) * t, back, Math.cos(a * DEG), Math.sin(a * DEG), drainage(a * 31 + back, more), smooth(0.2, 0.6, -Math.cos(a * DEG - LIGHT_AZIMUTH))]);

export const MASSIF = { x: -1950, z: -8400, y: 1570 };
/**
 * The hero is a tilted fault block, after Mons Hadley. The summit stands at the west edge of a canted
 * crest. West of it a scarp of 38 degrees, steeper below, falls into a shoulder crag. East of it the crest breaks off into
 * a deep notch, and a bastion like Silver Spur and a low forward spur step down to the floor. The Sun
 * stands at azimuth 18, so a facet is sunlit up to about azimuth 125. The visitor sees the facets that
 * face 100 to 115, and the light rakes them. `ledge` is the strength of the tilted beds near the top.
 */
const PEAKS = [
  { ...MASSIF, reach: 6700, rib: 1, bend: 80, ledge: 0.42, rills: 72, seed: 60, faces: facets([[88, 0.26], [262, 0.12], [170, 0.16], [98, 0.85, 220], [110, 0.68, 96], [150, 0.72, 1560, 900], [184, 0.74, 1610, 900], [241, 0.78, 10, 700], [258, 0.8, 42, 700], [244, 1.15, 140], [247, 2.2, 800], [288, 0.66, 30], [345, 0.55, 50], [30, 0.62, 40]]) },
  // The lower block of the broken crown.
  { x: -1500, z: -8345, y: 1408, reach: 6500, rib: 1, bend: 70, ledge: 0.28, rills: 64, seed: 91, faces: facets([[86, 0.17], [250, 0.14], [98, 1.05, 70], [112, 0.68, 40], [158, 0.76, 1690, 900], [233, 0.78, 40], [244, 1.15, 140], [264, 0.9, 40], [288, 0.66, 30], [345, 0.5, 60], [30, 0.5, 60]]) },
  // The broken end of the long south spur, where it once was one smooth triangle. Fault blocks step down to the
  // floor side by side, each turned and offset from the last, so the low Sun rakes a flank of every one.
  // Each has a steep scarp to the west that ends right of azimuth -21, so a phone shows all of them.
  { x: -1306, z: -4482, y: 430, reach: 3000, rib: 0.7, bend: 50, ledge: 0.22, rills: 66, edge: 80, seed: 141, faces: facets([[170, 0.36], [101, 1.0, 14], [150, 1.05, 300], [214, 1.1, 90], [251, 2.5, 10], [300, 1.3, 40], [350, 0.5, 20], [40, 0.7, 40]]) },
  { x: -1168, z: -3795, y: -40, reach: 2700, rib: 0.6, bend: 45, ledge: 0.25, rills: 62, edge: 80, seed: 147, faces: facets([[163, 0.44], [98, 0.92, 12], [145, 1.0, 190], [205, 1.1, 120], [251, 2, 10], [290, 1.3, 30], [345, 0.45, 20], [35, 0.7, 30]]) },
  { x: -900, z: -3919, y: 90, reach: 2500, rib: 0.6, bend: 45, ledge: 0.25, rills: 62, edge: 80, seed: 153, faces: facets([[165, 0.42], [102, 0.95, 12], [140, 1.0, 150], [200, 1.15, 90], [251, 1.8, 12], [310, 0.7, 30], [10, 0.5, 20]]) },
  { x: -1082, z: -3351, y: -190, reach: 2400, rib: 0.5, bend: 40, ledge: 0.25, rills: 58, edge: 70, seed: 159, faces: facets([[158, 0.46], [97, 0.95, 10], [138, 1.0, 130], [210, 1.1, 60], [251, 1.8, 8], [320, 0.6, 20], [30, 0.5, 20]]) },
  { x: -618, z: -3528, y: -140, reach: 2000, rib: 0.5, bend: 40, ledge: 0.25, rills: 50, edge: 60, seed: 163, faces: facets([[160, 0.4], [92, 0.9, 10], [140, 1.0, 80], [205, 1.05, 50], [240, 1.0, 10], [320, 0.6, 20], [25, 0.5, 20]]) },
  // The east bastion.
  { x: -980, z: -8400, y: 1245, reach: 6300, rib: 0.9, bend: 80, ledge: 0.36, rills: 45, seed: 64, faces: facets([[84, 0.14], [97, 0.7, 110], [115, 0.71, 95], [185, 0.61, 318], [239, 1.02, 14], [285, 0.6, 30], [345, 0.5, 40], [30, 0.5, 40]]) },
  // The forward spur.
  { x: -360, z: -8300, y: 780, reach: 5200, rib: 0.85, bend: 80, ledge: 0.3, rills: 40, seed: 74, faces: facets([[80, 0.12], [97, 0.58, 90], [112, 0.63, 60], [190, 0.64, 77], [250, 0.75, 20], [285, 0.5, 40], [350, 0.5, 40], [30, 0.5, 40]]) },
  // The shoulder crag at the foot of the west scarp. It ends right of azimuth -19, so a phone shows all of it.
  { x: -2495, z: -8440, y: 1288, reach: 5900, rib: 1, bend: 60, ledge: 0.42, rills: 34, seed: 67, faces: facets([[78, 0.85, 8], [120, 0.75, 40], [175, 0.8, 20], [215, 1.2, 20], [262, 1.7, 36], [300, 0.9, 30], [345, 0.6, 40], [30, 0.6, 40]]) },
  // The foothill of the west scarp. Its top hides behind the shoulder crag, and its crest falls to the west all the
  // way. So a phone, whose left edge is at azimuth -22, sees the massif run out to a low horizon and no cut summit.
  { x: -2960, z: -8700, y: 800, reach: 4700, rib: 0.9, bend: 110, seed: 88, faces: facets([[84, 0.09], [262, 0.45], [106, 0.55, 90], [168, 0.52, 420], [214, 0.5, 90], [244, 0.52, 120], [290, 0.5, 60], [350, 0.5, 40]]) },
  // Low shoulders behind the slump wall. They leave the massif alone in the last light.
  { x: -5250, z: -8000, y: 885, reach: 4600, rib: 0.9, seed: 70, faces: facets([[80, 0.1], [260, 0.12], [104, 0.52, 80], [165, 0.55, 600], [205, 0.5, 160], [232, 0.48, 60], [290, 0.45, 40], [350, 0.42, 40]]) },
  { x: -7700, z: -5900, y: 740, reach: 4200, rib: 0.7, seed: 80, faces: facets([[60, 0.42], [105, 0.44], [170, 0.42], [250, 0.45], [330, 0.4]]) },
];
/**
 * Fault notches cut right across the crest: x and z of the middle, strike (0 = -Z, positive to the
 * east), half width of the west and of the east bank, depth, half length along the strike.
 */
const FAULTS = [
  [-1110, -8250, -13, 150, 100, 120, 1200], [-1710, -8380, -20, 60, 130, 119, 1900], [-1900, -7900, 38, 70, 170, 55, 1300],
  [-2400, -8430, -14, 110, 90, 150, 620], [-780, -8060, -28, 90, 130, 48, 700],
].map(([x, z, a, west, east, deep, long]) => ({ x, z, c: Math.cos(a * DEG), s: Math.sin(a * DEG), west, east, deep, long }));
function faults(x, z) {
  let cut = 0;
  for (const f of FAULTS) {
    const dx = x - f.x;
    const dz = z - f.z;
    const along = Math.abs(dx * f.s - dz * f.c) / f.long;
    if (along >= 1) continue;
    const v = dx * f.c + dz * f.s + 26 * noise(z / 210, f.x, 109);
    const k = v < 0 ? -v / f.west : v / f.east;
    if (k < 1) cut = Math.max(cut, f.deep * (1 - vee(k)) * smooth(1, 0.35, along));
  }
  return cut;
}

/**
 * Relief of one facet, as extra depth below it: -80 to 175 m. `across` is the place along the level
 * lines of the facet, `drop` the depth below the summit.
 */
function spurs(seed, gullies, x, z, across, drop) {
  let cut = 0;
  for (const g of gullies[Math.floor(across / GULLY_CELL) + GULLY_CELLS / 2] ?? []) {
    if (drop < g.head || drop > g.foot) continue;
    let v = across - gullyAt(g, drop);
    if (Math.abs(v) > 1.4 * (g.wide + g.wander) || cut >= g.depth) continue;
    v -= g.wander * noise(drop / 560, g.id, seed + 4) + 0.3 * g.wander * noise(drop / 190, g.id, seed + 9);
    // One bank is steeper than the other.
    v = Math.abs(v) / (g.wide * (v > 0 ? g.skew : 2 - g.skew));
    if (v < 1) cut = Math.max(cut, g.depth * (1 - vee(v)) * smooth(g.head, g.head + 260, drop) * smooth(g.foot, g.foot - (g.lean ? 180 : 520), drop));
  }
  // Broad swells keep the facet from lying flat. Small rills cross only a part of it.
  const swell = 46 * noise(x / 1050, z / 1050, seed + 5);
  const rough = smooth(-0.3, 0.45, noise(x / 640, z / 640, seed + 6));
  const rill = Math.min(0.6, Math.abs(noise((across / (0.6 + drop / 2100) + 60 * noise(x / 340, z / 340, seed + 10)) / 150, drop / 420, seed + 11)));
  return cut - 24 + swell + rough * 40 * (rill - 0.25);
}

/** Sharp ribs down the fall line of a facet, about -1 to 1: `across` and `drop` are as in `spurs`. */
function ribs(seed, x, z, across, drop) {
  const bent = across + 34 * noise(x / 210, z / 210, seed + 16) + 60 * noise(drop / 340, across / 900, seed + 17);
  const large = Math.min(0.55, Math.abs(noise(bent / 165, drop / 780, seed + 18)));
  const small = Math.min(0.5, Math.abs(noise(bent / 68 + 3.1 * large, drop / 330, seed + 19)));
  const sound = 0.35 + 0.65 * smooth(-0.3, 0.35, noise(x / 380, z / 380, seed + 20));
  return sound * (2.6 * (0.27 - large) + 1.1 * (0.25 - small));
}

/**
 * The finest relief of a facet, for a tall screen: landslide chutes that start under a cliff, each with its own
 * head, length, width and levees, thin beds that break the face into benches, and small sharp spurs between them.
 * Metres above the facet. `across` and `drop` are as in `spurs`, and `dip` is the depth below the tilted beds.
 */
function flutes(seed, x, z, across, drop, dip) {
  const bent = across + 30 * noise(drop / 270, across / 800, seed + 21) + 9 * noise(drop / 80, across / 300, seed + 22);
  const lane = Math.floor(bent / 118);
  let y = 0;
  for (let i = lane - 1; i <= lane + 1; i++) {
    const own = hash(i, seed, 23);
    if (own < 0.25) continue;
    const head = 90 + 1000 * hash(i, seed, 24) ** 1.3;
    const long = 380 + 900 * hash(i, seed, 25);
    if (drop < head || drop > head + long) continue;
    const down = (drop - head) / long;
    const v = Math.abs(bent - (i + 0.2 + 0.6 * hash(i, seed, 26)) * 118) / ((11 + 20 * own) * (0.7 + 0.9 * down));
    if (v > 2.2) continue;
    const deep = (5 + 12 * own) * smooth(0, 0.1, down) * smooth(1, 0.55, down);
    y += deep * (0.24 * gauss((v - 1.3) / 0.34) - (1 - vee(v)));
  }
  const sound = smooth(-0.3, 0.3, noise(x / 310, z / 310, seed + 27));
  const bed = dip + 16 * noise(x / 190, z / 190, seed + 28);
  y += 0.42 * (0.25 + 0.75 * sound) * (bed - 11 - ledges(bed, 46, seed + 29));
  const large = Math.min(0.5, Math.abs(noise(bent / 62, drop / 300, seed + 30)));
  const small = Math.min(0.5, Math.abs(noise(bent / 29 + 2 * large, drop / 150, seed + 31)));
  return y + (0.4 + 0.6 * sound) * (15 * (0.24 - large) + 6 * (0.24 - small));
}

/** Height of one mountain, or a low value where it cannot rise above `best`. */
function mountain(p, x, z, best) {
  let dx = x - p.x;
  let dz = z - p.z;
  const d2 = dx * dx + dz * dz;
  if (d2 > p.reach * p.reach) return -1e4;
  // Bends move the facets by 230 m and ribs by 85 m at most, so a far lower solid needs no noise.
  let rough = -1e9;
  for (const f of p.faces) rough = Math.max(rough, f[0] * dx + f[1] * dz - f[2]);
  if (p.y - rough + 410 < best) return -1e4;
  const d = Math.sqrt(d2);
  // Bend the facets a little. The spine stays a line, but not a ruled one.
  const loose = smooth(60, 900, d);
  const bend = p.bend ?? 190;
  dx += loose * (bend * noise(x / 1150, z / 1150, p.seed) + 0.18 * bend * noise(x / 330, z / 330, p.seed + 1));
  dz += loose * (bend * noise(x / 1150, z / 1150, p.seed + 2) + 0.18 * bend * noise(x / 330, z / 330, p.seed + 3));
  let g1 = -1e9;
  let g2 = -1e9;
  let face = null;
  for (const f of p.faces) {
    const g = f[0] * dx + f[1] * dz - f[2];
    if (g > g1) {
      g2 = g1;
      g1 = g;
      face = f;
    } else if (g > g2) g2 = g;
  }
  const h = 14 - (g1 - g2); // The spines are rounded over a few metres only.
  let drop = g1 + (h > 0 ? (h * h) / 56 : 0);
  // Spurs, ribs, crags and ledges lift it by 270 m at most, so a buried place needs none of them.
  if (p.y - drop + 280 < best) return -1e4;
  // Spurs run down each facet and die out at the spines.
  const across = face[3] * dx + face[4] * dz;
  const wide = p.edge ?? 210; // A small block needs a narrow spine, or none of its faces is wide enough for relief.
  const inner = smooth(0, wide, g1 - g2) * smooth(wide / 6, wide * 1.33, drop);
  if (inner > 0) {
    // The Sun rakes an east facet along its own level lines, so a high rib there would shade it all.
    const rib = p.rib * (face[4] > 0.82 ? 0.45 : 1);
    drop += inner * rib * spurs(p.seed, face[5], x, z, across, drop);
    // Only bounce light reaches a face turned from the Sun, so its form must be stronger to read there: sharp
    // ribs between chutes, small ones on the large, and each set only as long as its patch of sound rock.
    const cut = p.edge ? Math.max(face[6], 0.3) : face[6];
    if (p.rills && cut > 0) drop -= inner * cut * p.rills * ribs(p.seed, x, z, across, drop);
    // Weaker where the Sun rakes the face, or the small spurs would shade all of it. None near the top, which must shine
    // in the last light.
    if (p.rills) drop -= inner * smooth(110, 290, drop) * (face[4] > 0.82 ? 0.5 : 1) * flutes(p.seed, x, z, across, drop, drop - 0.3 * dx + 0.12 * dz);
  }
  // The crest is a row of broken blocks.
  let crag = 30 * smooth(60, 240, d) * smooth(230, 120, drop) * noise(x / 150, z / 150, p.seed + 8);
  // What follows is the same on every facet, so it cuts right across the spines and breaks the skyline.
  if (p.ledge) {
    const high = smooth(1250, 420, drop);
    if (high > 0) {
      // Thick beds that dip to the east: treads and steep risers, in patches.
      const v = drop - 0.3 * dx + 0.12 * dz + 55 * noise(x / 420, z / 420, p.seed + 12);
      const bed = p.ledge * (0.45 + 0.55 * smooth(-0.35, 0.3, noise(x / 520, z / 520, p.seed + 13)));
      crag += high * smooth(20, 160, drop) * (bed * (v - 34 - ledges(v, 135, p.seed)) + 20 * noise(x / 230, z / 230, p.seed + 14));
      drop += high * faults(x, z);
    }
  }
  return p.y - drop + crag + smooth(100, 600, d) * 4 * noise(x / 74, z / 74, p.seed + 7);
}

// --- Basin floor

/** Middle line of the sinuous rille: x, z. It starts below the overlook and bends away to the right. */
const RILLE = [[-300, -640], [30, -1180], [440, -1700], [540, -2330], [330, -2920], [560, -3560], [1250, -3960], [1880, -4420], [2150, -5080], [2700, -5600], [3500, -5900]];
const RILLE_CELL = 100;
/** Natural cubic spline through the knots: for each span, x and z as [a, b, c, d] in t. */
const rilleSpans = [];
{
  const n = RILLE.length;
  const axis = (k) => {
    const y = RILLE.map((p) => p[k]);
    const c = new Array(n).fill(0);
    const w = new Array(n).fill(0);
    for (let i = 1; i < n - 1; i++) {
      const p = 4 + w[i - 1];
      w[i] = -1 / p;
      c[i] = (6 * (y[i + 1] - 2 * y[i] + y[i - 1]) - c[i - 1]) / p;
    }
    for (let i = n - 2; i > 0; i--) c[i] += w[i] * c[i + 1];
    return y.slice(1).map((next, i) => [y[i], next - y[i] - (2 * c[i] + c[i + 1]) / 6, c[i] / 2, (c[i + 1] - c[i]) / 6]);
  };
  const xs = axis(0);
  const zs = axis(1);
  xs.forEach((x, i) => rilleSpans.push([...x, ...zs[i]]));
}
/** Nearest place on the line for each 100 m cell corner: the start for a search that is then exact. */
const rilleBox = { x: -1700, z: -7400, nx: 62, nz: 78 };
const rilleNear = new Float32Array(rilleBox.nx * rilleBox.nz);
{
  const line = [];
  for (let i = 0; i <= rilleSpans.length * 16; i++) {
    const k = Math.min(rilleSpans.length - 1, i >> 4);
    const t = i / 16 - k;
    const s = rilleSpans[k];
    line.push([s[0] + t * (s[1] + t * (s[2] + t * s[3])), s[4] + t * (s[5] + t * (s[6] + t * s[7])), i / 16]);
  }
  for (let j = 0; j < rilleBox.nz; j++) {
    for (let i = 0; i < rilleBox.nx; i++) {
      const x = rilleBox.x + i * RILLE_CELL;
      const z = rilleBox.z + j * RILLE_CELL;
      let best = 1e12;
      for (const p of line) {
        const d = (p[0] - x) * (p[0] - x) + (p[1] - z) * (p[1] - z);
        if (d < best) [best, rilleNear[j * rilleBox.nx + i]] = [d, p[2]];
      }
      if (best > 900 * 900) rilleNear[j * rilleBox.nx + i] = NaN; // Out of reach.
    }
  }
}

/** Share of the ground that keeps its own small craters: 1 on the plain, little in the rille. */
let rilleCalm = 1;
/**
 * Depth of the rille: rounded shoulders 215 m wide ease into talus walls of 24 to 27 degrees, and
 * those ease into a narrow floor. The slope never jumps, so no mesh edge can draw steps.
 */
function rille(x, z) {
  rilleCalm = 1;
  const fx = (x - rilleBox.x) / RILLE_CELL;
  const fz = (z - rilleBox.z) / RILLE_CELL;
  if (fx < 0 || fz < 0 || fx >= rilleBox.nx - 1 || fz >= rilleBox.nz - 1) return 0;
  let v = rilleNear[Math.round(fz) * rilleBox.nx + Math.round(fx)];
  if (v !== v) return 0;
  let px = 0;
  let pz = 0;
  let side = 0;
  for (let i = 0; i < 4; i++) {
    const k = clamp(Math.floor(v), 0, rilleSpans.length - 1);
    const t = v - k;
    const s = rilleSpans[k];
    px = s[0] + t * (s[1] + t * (s[2] + t * s[3])) - x;
    pz = s[4] + t * (s[5] + t * (s[6] + t * s[7])) - z;
    const tx = s[1] + t * (2 * s[2] + 3 * t * s[3]);
    const tz = s[5] + t * (2 * s[6] + 3 * t * s[7]);
    side = px * tz - pz * tx;
    if (i === 3) break;
    const speed = tx * tx + tz * tz;
    const bend = px * (2 * s[2] + 6 * t * s[3]) + pz * (2 * s[6] + 6 * t * s[7]);
    v = clamp(v - (px * tx + pz * tz) / Math.max(speed + bend, 0.3 * speed), 0, rilleSpans.length);
  }
  const e = dist(px, pz);
  if (e >= 640) return 0;
  // 800 to 1200 m from rim to rim. Slumps push each bank in and out on its own, by 35 m at most, and
  // `even` then keeps one depth for both, so the floor is level across.
  const mean = 508 + 100 * noise(v * 0.8, 3.2, 90);
  const bank = side > 0 ? 1.4 : 7.7;
  const half = mean + 26 * noise(v * 1.7, bank, 91) + 9 * noise(v * 1.9, e / 260 + bank, 92);
  const k = half - e;
  if (k <= 0) return 0;
  const SHOULDER = 215;
  const TOE = 90;
  const FLOOR = 70;
  const STEEP = 0.465;
  const lost = FLOOR + (SHOULDER + TOE) / 2;
  const even = (mean - lost) / (half - lost);
  // Slope 0 at the rim, STEEP on the wall, 0 on the floor. This is its integral from the rim.
  const c = Math.min(k, half - FLOOR);
  const inside = Math.max(0, c - (half - FLOOR - TOE));
  const depth = even * STEEP * ((c < SHOULDER ? (c * c * c * (1 - c / (2 * SHOULDER))) / (SHOULDER * SHOULDER) : c - SHOULDER / 2) - (inside * inside) / (2 * TOE));
  const ends = smooth(0, 1.6, v) * smooth(rilleSpans.length, rilleSpans.length - 1.6, v);
  rilleCalm = 1 - 0.92 * ends * smooth(20, 160, k);
  return -depth * ends;
}

/** Craters by cell, so a sample visits only the few that can reach it. */
function craterField(list, cell) {
  const cells = new Map();
  for (const [x, z, r, ratio, soft] of list) {
    const c = { x, z, r, reach: r * r * 6.76, depth: 2 * r * ratio, soft };
    for (let i = Math.floor((x - r * 2.6) / cell); i <= Math.floor((x + r * 2.6) / cell); i++) {
      for (let j = Math.floor((z - r * 2.6) / cell); j <= Math.floor((z + r * 2.6) / cell); j++) {
        const key = i * 65536 + j;
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push(c);
      }
    }
  }
  return (x, z) => {
    const near = cells.get(Math.floor(x / cell) * 65536 + Math.floor(z / cell));
    if (!near) return 0;
    let h = 0;
    for (const c of near) {
      const d2 = (x - c.x) ** 2 + (z - c.z) ** 2;
      if (d2 > c.reach) continue;
      const q = Math.sqrt(d2) / c.r;
      h += bowl(q, c.depth, c.depth * 0.22, c.soft, true) * (1 - smooth(1.7, 2.6, q));
    }
    return h;
  };
}

/** The large craters of the floor: x, z, radius, depth / diameter, age. They carry the scale. */
const FLOOR_CRATERS = [
  [1690, -1930, 215, 0.13, 0.1], [-1020, -2050, 160, 0.12, 0.3], [1500, -2550, 430, 0.115, 0.2], [-420, -3150, 300, 0.12, 0.15],
  [2650, -3900, 340, 0.1, 0.6], [-1050, -4350, 255, 0.125, 0.1], [3050, -4800, 180, 0.13, 0.05], [3300, -5600, 475, 0.1, 0.35],
  [-250, -5650, 390, 0.115, 0.2], [600, -7300, 440, 0.11, 0.3], [2500, -7500, 380, 0.12, 0.15], [4300, -4300, 300, 0.11, 0.5],
  [860, -1130, 74, 0.14, 0.05], [1180, -1420, 105, 0.12, 0.4], [-720, -1500, 62, 0.14, 0.1], [2250, -1750, 150, 0.12, 0.25],
  [1000, -2900, 95, 0.14, 0.05], [3600, -2700, 210, 0.12, 0.3], [1500, -5450, 130, 0.14, 0.05], [3900, -7600, 300, 0.11, 0.4], [1650, -8700, 260, 0.12, 0.3],
];
const largeCraters = impactField(FLOOR_CRATERS.map(([x, z, r, ratio, age], i) => impact(x, z, r, ratio * 1.05, age, 2.4 * i, 0.4)), 512);
/** Craters of the upland. Its ground reaches the visitor, so these keep their old places and shapes. */
const basins = craterLayer(760, 0.72, 48, 185, 0.095, 310, null, true);
const midCraters = craterLayer(260, 0.78, 15, 58, 0.11, 320);
/** The mare: broad old hollows, then younger craters of every size down to what the far mesh can draw. */
const oldBasins = impactLayer({ cell: 760, chance: 0.8, rMin: 70, rMax: 290, law: 1.6, ratio: 0.075, seed: 1310, patch: 2600, old: 0.35 });
const mareCraters = impactLayer({ cell: 250, chance: 0.72, rMin: 19, rMax: 95, law: 2.1, ratio: 0.115, seed: 1320, patch: 900 });
const marePits = impactLayer({ cell: 92, chance: 0.62, rMin: 10, rMax: 35, law: 2.6, ratio: 0.105, seed: 1330, patch: 430 });
/**
 * Chains of secondary craters: blocks that the young large impacts threw out. Each chain runs away from its
 * parent, its pits shrink and spread with the distance, and their own ejecta point the same way.
 */
const secondaries = impactField(FLOOR_CRATERS.flatMap(([x, z, r, , age], n) => {
  if (age > 0.2 || r < 100) return [];
  const v = rng(5200 + n);
  const list = [];
  const first = v() * 2 * Math.PI;
  for (let chain = 0; chain < 4; chain++) {
    let a = first + chain * 1.57 + 0.9 * (v() - 0.5);
    let d = r * (1.9 + 0.8 * v());
    let size = clamp(r * (0.075 + 0.05 * v()), 13, 30);
    for (let i = 4 + Math.floor(8 * v()); i > 0; i--) {
      const own = size * (0.7 + 0.6 * v());
      list.push(impact(x + Math.cos(a) * d, z + Math.sin(a) * d, own, 0.085, 0.15 + 0.35 * v(), a, 0.9));
      d += own * (1.5 + 1.3 * v());
      a += 0.05 * (v() - 0.5);
      size = Math.max(11, size * 0.94);
    }
  }
  return list;
}), 128);

function basinFloor(x, z) {
  let y = CRATER.floor + 11 * noise(x / 1500, z / 1500, 21) + 5 * noise(x / 430, z / 430, 22) + 1.6 * noise(x / 120, z / 120, 23);
  // Wrinkle ridges: long low swells of the mare.
  const w = noise(x / 1900 + 2, z / 2700, 24) * 8;
  if (w > -2 && w < 2) y += 26 * (gauss(w) - 0.018);
  y += rille(x, z) + rilleCalm * (dent(largeCraters, x, z) + dent(oldBasins, x, z) + dent(mareCraters, x, z) + dent(secondaries, x, z));
  if (z > -3400) y += rilleCalm * dent(marePits, x, z) * smooth(-3400, -2400, z);
  return y;
}

// --- Fault gorge below the end of the side path: x, z and floor height along its axis. It bends to the
// right of the light, so the near wall keeps the floor in shade and the Sun rakes the far wall.

const GORGE = [[54, 8, -8], [57, -12, -46], [62, -34, -84], [72, -60, -103], [86, -88, -117], [105, -124, -129], [130, -170, -146], [166, -240, -184], [204, -320, -226], [228, -400, -262], [254, -530, -350], [285, -660, -402]];
const GORGE_REACH = 170;
/** Height of the slide that fills the gorge below the lip. */
const SLIDE = -66;
/**
 * Crest of the slide, by the distance across the gorge, positive to the east. A tall block leans on the
 * near wall, a breach shows the depth behind it, and a lower block lies against the talus.
 */
const slideCrest = curve([[-26, 3], [-13, 9], [-4, 5], [5, -8], [14, -25], [22, -21], [31, -5], [42, 1], [54, -7], [80, -2]]);
/**
 * A broken buttress steps down from the near wall into the gorge: middle x and z, half length, half width,
 * turn, height of the top, its fall toward the Sun, and its slope across the light. The benches stand
 * clear of the shadow of the slide, so the Sun rakes them while the floor behind them is dark.
 */
const BENCHES = [
  [60, -96, 8, 6, 0.5, -27, 0.12, 0.08], [73, -83, 8.5, 9, 0.25, -46, 0.12, -0.04], [84, -76, 8.5, 6.5, 0.7, -49.5, 0.17, 0.05],
  [76.5, -69.5, 5.5, 4.4, 0.95, -52, 0.1, 0.06], [92, -69, 4.4, 5.2, 0.3, -58, 0.22, -0.12], [98, -63.5, 4.6, 3.4, 1.0, -86, 0.15, 0.05],
].map(([x, z, a, b, turn, top, fall, slope]) => ({ x, z, a, b, c: Math.cos(turn), s: Math.sin(turn), top, fall, slope }));
const SUN_X = Math.sin(LIGHT_AZIMUTH);
const SUN_Z = -Math.cos(LIGHT_AZIMUTH);
function benches(x, z) {
  if (x < 28 || x > 128 || z < -134 || z > -36) return -1e4; // Every side is under the floor at this box.
  let y = -1e4;
  // The joints bend a little, so no side is a ruled plane.
  const wx = x + 1.6 * noise(x / 9, z / 9, 111) + 0.6 * noise(x / 3.1, z / 3.1, 112);
  const wz = z + 1.6 * noise(x / 9, z / 9, 113) + 0.6 * noise(x / 3.1, z / 3.1, 114);
  for (const b of BENCHES) {
    const dx = wx - b.x;
    const dz = wz - b.z;
    const u = dx * b.c - dz * b.s;
    const v = dx * b.s + dz * b.c;
    const out = Math.max(Math.abs(u) - b.a, Math.abs(v) - b.b, 0.72 * (Math.abs(u) - b.a + Math.abs(v) - b.b) + 1.2);
    const top = b.top - b.fall * (dx * SUN_X + dz * SUN_Z) + b.slope * (dz * SUN_X - dx * SUN_Z);
    y = Math.max(y, out > 0 ? top - 3.4 * out : top);
  }
  return y + 1.3 * crags(x, z, 7.7, 470) + 0.35 * noise(x / 4.3, z / 4.3, 115);
}

/** The cut at one place: ground height, distance from the axis, place along it, and the share of the far (east) wall. */
const gorge = { y: 0, e: 0, along: 0, east: 0 };
/** The gorge keeps its old line where it meets the ground of the visitor. 1 well below the lip. */
const belowLip = (y) => smooth(-9, -20, y);
/** Uneven ledges as a change of height, 0 on the whole. It starts at 0 where `v` is 0. */
const stepped = (v, step, seed) => smooth(0, step, v) * (ledges(v, step, seed) - v + 0.25 * step);
/** 1 in a gully of the far wall, 0 on a buttress. */
const gorgeGully = (x, z) => {
  const n = noise((0.45 * x - 0.89 * z) / 31, 1.7, 92);
  return 1 - smooth(-0.1, 1.1, 2.2 * Math.sqrt(n * n + 0.004));
};
/** Angular blocks of bedrock, 0 to about 1: at most one per cell, with four steep sides and a tilted top. */
function crags(x, z, cell, seed) {
  const cx = Math.floor(x / cell);
  const cz = Math.floor(z / cell);
  let top = 0;
  for (let j = cz - 1; j <= cz + 1; j++) {
    for (let i = cx - 1; i <= cx + 1; i++) {
      const size = hash(i, j, seed);
      if (size < 0.3) continue;
      const dx = x / cell - i - 0.2 - 0.6 * hash(i, j, seed + 1);
      const dz = z / cell - j - 0.2 - 0.6 * hash(i, j, seed + 2);
      const a = hash(i, j, seed + 3) * Math.PI;
      const c = Math.cos(a);
      const s = Math.sin(a);
      // Within 0.8 of a cell on every side, so the nine cells here always hold the whole block.
      const u = Math.abs(dx * c + dz * s) * 1.25;
      const v = Math.abs(dz * c - dx * s) * lerp(1.25, 2.2, hash(i, j, seed + 4));
      const side = 2.4 * (1 - Math.max(u, v, 0.72 * (u + v)));
      if (side > 0) top = Math.max(top, size * Math.min(side, 0.8 + 0.45 * dx - 0.3 * dz + 0.12 * side));
    }
  }
  return top;
}

/** Ledges of uneven height: rises by `v` on the whole, as treads and steep risers. */
function ledges(v, step, seed) {
  const i = Math.floor(v / step);
  const a = (i + 0.7 * hash(i, 0, seed)) * step;
  const b = (i + 1 + 0.7 * hash(i + 1, 0, seed)) * step;
  if (v < a) {
    const c = (i - 1 + 0.7 * hash(i - 1, 0, seed)) * step;
    return c + (a - c) * smooth(0.45, 0.95, (v - c) / (a - c));
  }
  return a + (b - a) * smooth(0.45, 0.95, (v - a) / (b - a));
}

/** Old impact scars on the far wall: x, z, radius, depth / diameter, age. */
const wallScars = craterField([
  [116, -40, 7.5, 0.1, 0.45], [136, -62, 5, 0.12, 0.3], [146, -98, 9, 0.095, 0.6], [109, -59, 3.6, 0.12, 0.25],
  [171, -124, 6.5, 0.11, 0.4], [121, -26, 3.2, 0.12, 0.3], [164, -70, 4, 0.12, 0.35], [194, -164, 11, 0.09, 0.6],
], 32);

/** Broken relief of the far wall, in metres. `cliff` is 1 on bedrock and 0 on the talus. */
function wallRelief(x, z, best, cliff) {
  // `s` runs along the wall. The warp keeps chutes from standing in line.
  const s = 0.45 * x - 0.89 * z + 6 * noise(x / 27, z / 27, 97);
  const c1 = Math.min(0.5, Math.abs(noise(s / 15, best / 70, 98)));
  const c2 = Math.min(0.5, Math.abs(noise((s + 0.35 * best) / 7.5, best / 26, 99)));
  const cut = smooth(-0.35, 0.35, noise(x / 34, z / 34, 100));
  const chutes = lerp(4.5, 5, cliff) * (0.35 + 0.65 * cut) * (c1 - 0.2) + lerp(1.8, 4, cliff) * (c2 - 0.2);
  // Bedrock stands out of the talus in patches, and as broken blocks on the cliff.
  const bare = Math.max(cliff, smooth(0.12, 0.42, noise(x / 23, z / 23, 101)));
  const blocks = bare * (lerp(2.8, 6, cliff) * crags(x, z, 13, 410) + lerp(1.2, 4, cliff) * crags(x, z, 6.1, 420));
  return chutes + blocks + (1 - 0.6 * cliff) * wallScars(x, z);
}

/** A broken line through uneven knots, -1 to 1: straight faces that meet at corners, as rock parts along its joints. */
function joints(v, seed) {
  const knot = (i) => i + 0.5 * hash(i, 0, seed);
  let i = Math.floor(v);
  if (v < knot(i)) i--;
  return lerp(hash(i, 1, seed), hash(i + 1, 1, seed), (v - knot(i)) / (knot(i + 1) - knot(i))) * 2 - 1;
}
/**
 * False until every rock, block and walking bound has its place. They all go by the whole lip and the plain overlook,
 * so the broken lip and the little craters in front of the overlook, which come after them, cannot move any.
 */
let dressed = false;
/** Distance from the free ground round the lip, from a table with 5 cm steps. Each entry is solved once, when asked. */
const FREE = { x: 34, z: -38, step: 0.05, nx: 250, nz: 250 };
const freeTable = new Float32Array(FREE.nx * FREE.nz).fill(NaN);
function freeDistance(x, z) {
  const fx = (x - FREE.x) / FREE.step;
  const fz = (z - FREE.z) / FREE.step;
  const i = Math.floor(fx);
  const j = Math.floor(fz);
  const at = (a, b) => {
    const k = b * FREE.nx + a;
    if (freeTable[k] !== freeTable[k]) freeTable[k] = walkDistance(FREE.x + a * FREE.step, FREE.z + b * FREE.step);
    return freeTable[k];
  };
  return lerp(lerp(at(i, j), at(i + 1, j), fx - i), lerp(at(i, j + 1), at(i + 1, j + 1), fx - i), fz - j);
}
/**
 * Metres by which the edge of the near lip stands out into the gorge, or is bitten back where it is less than 0.
 * Large joint blocks, then chips. `y` is the height of the whole cliff there. Nothing moves within 0.36 m of the
 * free ground, more than one cell of the near grid, so neither the ground nor its drawn triangles change underfoot.
 */
function lipBreak(x, z, y) {
  if (!dressed || y > 4) return 0; // So far up the cliff the plateau hides it.
  const here = smooth(5.3, 4.1, dist(x - LIP.x, z - LIP.z)) * smooth(-10, -4, y);
  if (here <= 0) return 0;
  // `s` runs along the lip. The joints lean a little. More would fold the steep cliff over itself.
  const s = (x - LIP.x) * SPLIT.cos + (z - LIP.z) * SPLIT.sin + 0.03 * y;
  const out = 0.1 + 0.48 * joints(s / 0.92, 746) + 0.18 * joints(s / 0.33, 747) + 0.06 * joints(s / 0.19, 748);
  return here * out * smooth(0.38, out > 0 ? 0.5 : 0.7, freeDistance(x, z));
}

/** Fill `gorge` with the cut at one place. False where there is none. */
function gorgeAt(x, z) {
  if (x < 20 || x > 460 || z > 90 || z < -790) return false;
  let best = 1e9;
  let sum = 0;
  let y = 0;
  let along = 0;
  let side = 0;
  let behind = 0; // How far the place lies past either end of the axis.
  for (let i = 0; i < GORGE.length - 1; i++) {
    const [ax, az, ay] = GORGE[i];
    const [bx, bz, by] = GORGE[i + 1];
    const ex = bx - ax;
    const ez = bz - az;
    const l2 = ex * ex + ez * ez;
    const t = clamp(((x - ax) * ex + (z - az) * ez) / l2, 0, 1);
    const d = dist(x - ax - t * ex, z - az - t * ez);
    // The floor height and the place along it are means by nearness, so the walls do not step inside a bend.
    const near = Math.exp(d * -0.16);
    sum += near;
    y += near * (ay + (by - ay) * t);
    along += near * (i + t);
    if (d < best) {
      best = d;
      side = ((x - ax) * -ez + (z - az) * ex) / Math.sqrt(l2);
      const on = (x - ax) * ex + (z - az) * ez;
      behind = i === 0 ? -Math.min(0, on) / Math.sqrt(l2) : i === GORGE.length - 2 ? Math.max(0, on - l2) / Math.sqrt(l2) : 0;
    }
  }
  if (best > GORGE_REACH) return false;
  // The last term lifts the cut out of the ground before it ends.
  gorge.y = y / sum + 0.012 * Math.max(0, best - 95) ** 2;
  gorge.along = along / sum;
  gorge.e = best;
  // One wall turns into the other round the head, behind the first point of the axis, and past the last.
  gorge.east = behind > 0 ? smooth(-0.8, 0.8, side / behind) : side > 0 ? 1 : 0;
  // Down the basin wall the slot opens into a plain chute.
  const slot = smooth(6.4, 4.4, gorge.along);
  const rough = (1.5 * noise(x / 7, z / 7, 94) + 0.9 * noise(x / 3.7, z / 3.7, 95)) * smooth(26, 10, best);
  let far = 0;
  let near = 0;
  if (gorge.east > 0) {
    // The far wall: jointed cliffs over long talus cones at 32 degrees. The gullies feed the cones.
    const g = gorgeGully(x, z);
    // The floor is wide below the lip, so the visitor sees down to its boulders.
    const wide = 5 + 12 * smooth(1.6, 2.6, gorge.along) * smooth(4.9, 3.9, gorge.along);
    const talus = 0.61 * Math.max(0, best - wide) + 3.4 * g * smooth(12, 50, best);
    // Nothing changes at the head, on the floor, or where the slot has opened into a chute.
    const wild = smooth(7.6, 6, gorge.along) * smooth(4, -20, z) * smooth(8, 22, best);
    const back = best - 66 - lerp(11, 5, wild) * g + 2.2 * noise(x / 11, z / 11, 96);
    const cliff = 37 + (back > 0 ? lerp(0.6, 2.1, slot) * back + slot * 0.42 * stepped(back, 7.5, 431) : 2.1 * back);
    if (wild > 0) {
      const lift = back + 5 * noise(x / 19, z / 19, 102);
      const steps = 0.8 * smooth(-0.3, 0.25, noise(x / 29, z / 29, 103)) * (ledges(lift, 8.5, 430) - lift);
      const rock = cliff + wild * 2.1 * (back > 0 ? steps - 0.2 * slot * stepped(back, 7.5, 431) : steps);
      far = smax(talus, rock, 9 - 6 * wild) + rough + wild * wallRelief(x, z, best, smooth(-8, 8, rock - talus));
    } else far = smax(talus, cliff, 9) + rough;
  }
  if (gorge.east < 1) {
    // The near wall: a jointed cliff straight below the lip.
    const e = best + smooth(0, 9, best) * (4.2 * noise(x / 23 + 0.4, z / 17, 92) + 1.7 * (Math.abs(noise(x / 9, z / 6.5, 93)) - 0.3));
    const whole = 3 + lerp(0.6, 5.2, slot) * Math.max(0, e - 9) + rough;
    const cliff = Math.max(0, e - 9 + lipBreak(x, z, gorge.y + whole));
    near = 0.6 * Math.max(0, Math.min(e, 9) - 4) + lerp(0.6, 5.2, slot) * cliff + rough;
    // Benches of uneven height break the face. They fade out below the lip.
    const deep = slot * belowLip(gorge.y + near);
    const warp = 9 * noise(x / 13, z / 13, 116) + 4 * noise(x / 5.5, z / 5.5, 117);
    near += slot * (1 - deep) * 0.9 * Math.sin(cliff * 0.95) + deep * 0.75 * smooth(0, 3, cliff) * (stepped(5.2 * cliff + warp + 14, 15, 432) + 2.4 * crags(x, z, 7.4, 480) - 3);
  }
  gorge.y += lerp(near, far, gorge.east);
  // The floor sinks into a basin where the visitor on the lip sees past the benches.
  gorge.y -= 7 * smooth(46, 18, Math.hypot(x - 129, z + 59));
  // A slide fills the gorge downstream. It stands toward the Sun, so its shadow covers most of the floor.
  // Its blocks differ in height, size and place along the gorge, so the crest never repeats.
  const slide = 50 * Math.abs(gorge.along - 4.62 - 0.17 * noise(x / 26, z / 26, 118)) + 7 * noise(x / 24, z / 24, 104);
  if (slide < 130) {
    const top = SLIDE + slideCrest(gorge.east > 0.5 ? best : -best) + 4 * noise(x / 33, z / 33, 105) + 7 * crags(x, z, 21, 440) + 3 * crags(x, z, 8.7, 445);
    gorge.y = smax(gorge.y, top - 0.05 * Math.max(0, slide) - 1.25 * Math.max(0, slide - 9), 5);
  }
  const bench = benches(x, z);
  if (bench > gorge.y - 3) gorge.y = smax(gorge.y, bench, 3);
  return true;
}

// --- The split rock: middle of the fracture, and the line through it. It points from the side path to
// the far wall of the gorge.

const SPLIT = { x: 32.6, z: -28.2, sin: Math.sin(67 * DEG), cos: Math.cos(67 * DEG) };
/** Place `along` metres past the middle of the fracture and `right` metres to the right of its line: x, z. */
function splitAt(along, right = 0) {
  return [SPLIT.x + SPLIT.sin * along + SPLIT.cos * right, SPLIT.z - SPLIT.cos * along + SPLIT.sin * right];
}
/** Where the visitor stands over the gorge. */
const LIP = { x: splitAt(8.2)[0], z: splitAt(8.2)[1] };
/** Half of the fracture at the ground, in metres. The faces step back from it, so it looks wider. */
const GAP = 0.95;

// --- Rear highlands. b is the angle from straight behind the overlook, positive to the east.

/**
 * Worn ranges, one behind the other. `at` is the distance of the crest and `line` its height as the
 * skyline in degrees from the overlook, by b. Each range is low where another one stands high, so
 * the crests overlap and end behind each other.
 */
const RANGES = [
  { at: 1450, sway: 260, seed: 110, line: curve([[-110, 0.7], [-84, 1.2], [-62, 2.5], [-46, 1.3], [-24, 0.6], [-4, 1.5], [12, 2.3], [27, 1.0], [48, 0.5], [66, 1.5], [84, 2.1], [110, 0.8]]) },
  { at: 2900, sway: 460, seed: 116, line: curve([[-110, 1.2], [-88, 2.9], [-70, 1.8], [-50, 2.4], [-34, 3.7], [-17, 2.6], [0, 1.6], [20, 1.9], [39, 3.6], [55, 2.5], [70, 1.5], [90, 1.9], [110, 1.2]]) },
  { at: 5300, sway: 620, seed: 122, line: curve([[-110, 1.6], [-90, 2.2], [-74, 3.7], [-57, 4.5], [-41, 2.9], [-20, 3.0], [-5, 4.4], [9, 3.6], [24, 2.7], [42, 2.3], [58, 4.0], [73, 3.3], [90, 2.4], [110, 1.7]]) },
];
/** Rims of old craters on the upland: x, z, radius, height, width of the rim as a share of the radius. */
const OLD_RIMS = [[-1010, 1700, 640, 62, 0.3], [1330, 1580, 760, 74, 0.27], [260, 2320, 540, 80, 0.3], [-2350, 900, 820, 118, 0.28]];

const FOOT = -120;
/** Height of the highlands, or a low value where there are none. Nothing here reaches the view of the basin. */
function highlands(x, z, u) {
  if (u < 180 || z < -2600) return -1e4;
  const dx = x - OVERLOOK.x;
  const dz = z - OVERLOOK.z;
  const D = dist(dx, dz);
  const b = Math.atan2(dx, dz) / DEG;
  const here = smooth(180, 950, D) * smooth(180, 700, u) * smooth(107, 86, Math.abs(b));
  if (here <= 0) return -1e4;
  let y = FOOT + 60; // Far enough over the foot of a range that a range ends without a step.
  // Spurs and hollows run down the flanks. Their sides are steep enough to part light from shade.
  const wx = x + 190 * noise(x / 900, z / 900, 130);
  const wz = z + 190 * noise(x / 900, z / 900, 131);
  const spur = 0.42 - Math.min(1, 1.9 * Math.abs(noise(wx / 560, wz / 900, 132)));
  const fine = 0.3 - Math.min(0.8, 1.7 * Math.abs(noise(wx / 230, wz / 330, 133)));
  for (const { at, sway, seed, line } of RANGES) {
    const crest = at + sway * noise(b / 19, 1.7, seed) + 0.35 * sway * noise(b / 7, 4.2, seed + 1);
    const high = crest * Math.tan((line(b) + 0.44 * noise(b / 5.2, 2.6, seed + 2) + 0.24 * noise(b / 2.3, 6.4, seed + 3)) * DEG);
    const q = (D - crest) / (240 + (D < crest ? 2.1 : 2.6) * high);
    if (q > 3.4 || q < -3.4) continue;
    const body = gauss(q);
    // The relief is weakest on the crest itself, so the skyline keeps the height it was given.
    const flank = body * (0.25 + 0.75 * smooth(0.05, 0.6, Math.abs(q)));
    y = smax(y, FOOT + (high - FOOT) * body + flank * (0.56 * high * spur + (16 + 0.2 * high) * fine), 40);
  }
  for (const [cx, cz, r, high, wide] of OLD_RIMS) {
    const ox = x - cx;
    const oz = z - cz;
    const q = (dist(ox, oz) / r - 1 - 0.1 * noise(ox / r + 3, oz / r, 134)) / wide;
    if (q > 4.2 || q < -3) continue;
    const worn = 0.72 + 0.5 * noise((1.6 * ox) / r, (1.6 * oz) / r, 135) + 0.16 * fine;
    y = smax(y, FOOT + (high * worn - FOOT) * gauss(q < 0 ? q * 1.25 : q * 0.8), 24);
  }
  return lerp(-160, y + 0.9 * basins(x, z) + 0.8 * midCraters(x, z), here);
}

// --- The surface

/** Relief of the rim wall: broad spurs, sharp crests between chutes, and fine gullies. Heights in metres. */
function chutes(c, s, w, k, x, z, size, spur, chute, fine) {
  const patch = 0.35 + 0.65 * smooth(-0.4, 0.5, noise(x / size, z / size, 34));
  return spur * noise(c * k * 0.36, s * k * 0.36 + w / 1500, 29)
    - patch * (chute * (Math.min(0.6, Math.abs(noise(c * k + w / 2600, s * k, 30))) - 0.3)
      + fine * (Math.min(0.6, Math.abs(noise(c * k * 2.7, s * k * 2.7 + w / 700, 31))) - 0.3));
}

/**
 * Fault blocks of the far wall, right of the massif: a change of height that is 0 on the whole. The rim broke
 * along arcs, and each block slid down on its own, so the benches of two neighbours never line up.
 */
function slumpSteps(phi, w, x, z) {
  const body = smooth(60, 260, w) * smooth(2100, 1500, w) * smooth(600, 1300, x) * smooth(-3000, -4200, z);
  if (body <= 0) return 0;
  const along = Math.abs(phi) * 5500 + 210 * noise(w / 700, 5.3, 140);
  const at = along / 760;
  const block = Math.floor(at);
  const t = at - block;
  // Neighbours meet in a ravine a tenth of a block wide.
  const own = (i) => {
    const v = w + 330 * hash(i, 1, 141) + 90 * noise(x / 420, z / 420, 142);
    const step = 300 + 170 * hash(i, 2, 141);
    return (0.3 + 0.24 * hash(i, 3, 141)) * (v - ledges(v, step, 143 + i));
  };
  const seam = smooth(0.12, 0, Math.min(t, 1 - t));
  const y = lerp(own(block), own(t < 0.5 ? block - 1 : block + 1), 0.5 * seam);
  // Thin beds crop out along the whole wall and break where a chute crosses them.
  const thin = w + 24 * noise(x / 260, z / 260, 145);
  const beds = 0.5 * smooth(-0.35, 0.25, noise(along / 520, w / 700, 158)) * (thin - 38 - ledges(thin, 150, 159));
  const runs = 26 * (0.24 - Math.min(0.5, Math.abs(noise(along / 58 + 0.5 * noise(w / 190, along / 400, 162), w / 330, 163))));
  return body * (y + beds + runs * smooth(80, 300, w) - 46 * seam * smooth(150, 420, w) - 22 * (0.3 - Math.min(0.6, Math.abs(noise(along / 120, w / 520, 144)))));
}

/**
 * Skyline of the worn highland behind the far rim, in degrees by azimuth from the overlook. It is low under
 * Earth, and nowhere high enough to keep the Sun at t = 0.392, when the massif must shine alone.
 */
const farLine = curve([[7, 0.6], [10.5, 2.35], [13, 1.5], [16.5, 2.5], [20, 2.05], [23, 2.2], [27.5, 2.65], [30, 2.2], [35.5, 2.95], [39, 2.5], [43, 3.1], [48, 2.4], [56, 0.8]]);
function farHighland(x, z, u) {
  if (u < 60 || z > -4000 || x < 700) return -1e4;
  const D = dist(x - OVERLOOK.x, z - OVERLOOK.z);
  const a = Math.atan2(x - OVERLOOK.x, OVERLOOK.z - z) / DEG;
  const q = (u - 990 - 170 * noise(a / 3.1, 1.9, 146)) / 640;
  if (q < -1.5 || q > 2.2) return -1e4;
  const high = D * Math.tan((farLine(a) + 0.2 * noise(a / 1.3, 3.3, 147) + 0.09 * noise(a / 0.45, 7.1, 148)) * DEG);
  const rib = 0.3 - Math.min(0.6, Math.abs(noise(a / 0.9 + 0.4 * noise(x / 500, z / 500, 149), u / 900, 150)));
  return high * (1 - 0.62 * Math.abs(q)) + 150 * rib * smooth(0.05, 0.5, Math.abs(q));
}

const slopePits = craterLayer(19, 0.62, 1.4, 4.2, 0.1, 510);
/**
 * The basin slope below the overlook, past the near grid: shelves of slumped rubble, chutes choked with
 * blocks, and small craters. A change of height that is exactly 0 on the near grid and in the gorge.
 */
function slopeShelves(x, z, w) {
  if (z > -61 || z < -230 || x < -130 || x > 24) return 0;
  const here = smooth(-61, -76, z) * smooth(-230, -165, z) * smooth(-130, -90, x) * smooth(24, 6, x);
  if (here <= 0) return 0;
  const v = w + 7 * noise(x / 31, z / 31, 151) + 2.5 * noise(x / 11, z / 11, 152);
  const shelf = 0.42 * smooth(-0.35, 0.25, noise(x / 47, z / 47, 153)) * (v - ledges(v, 13, 154));
  const chute = smooth(0.24, 0.05, Math.abs(noise((x + 4 * noise(z / 27, 2.4, 155)) / 27, z / 210, 156)));
  const blocks = 2.4 * crags(x, z, 8.5, 520) * smooth(-0.1, 0.35, noise(x / 24, z / 24, 157) + 0.4 * chute) + 0.9 * crags(x, z, 3.4, 530) * chute;
  return here * (shelf - 2.6 * chute + blocks + 0.8 * slopePits(x, z));
}

/** Height without boulder fillets. */
export function bareHeight(x, z) {
  const dx = x - CRATER.x;
  const dz = z - CRATER.z;
  const d = dist(dx, dz);
  const phi = Math.atan2(dx, dz);
  const c = dz / (d || 1);
  const s = dx / (d || 1);
  const u = crestDistance(x, z);
  const top = table(rimHeight, phi);
  const out = outside(x, z);
  const front = z > -1600 && Math.abs(x) < CREST_X;
  const far = smooth(0.12, 0.5, Math.abs(phi));
  let y;

  if (u >= 0) {
    // Ejecta: level for 12 m behind the crest, then a gentle fall.
    const run = Math.max(0, u - 11.5);
    y = top / (1 + (u / 2600) ** 2) - 30 * (1 - Math.exp((-0.062 * run) / 30));
    const land = smooth(30, 400, u);
    if (land > 0) y += land * (lerp(9, 26, far) * noise(x / 900, z / 900, 25) + 6 * noise(x / 260, z / 260, 26) + 1.6 * noise(x / 70, z / 70, 27) + 0.6 * midCraters(x, z));
    // Behind the visitor the upland rolls, so no line of it runs level, and highlands close the view.
    const swell = smooth(110, 420, u) * smooth(150, 420, z - OVERLOOK.z + 0.35 * Math.abs(x));
    if (swell > 0) y += swell * (15 * noise(x / 230, z / 170, 136) + 9 * (0.3 - Math.abs(noise(x / 120, z / 95, 137))));
    const hill = highlands(x, z, u);
    if (hill > y - 36) y = smax(y, hill, 36);
    const range = farHighland(x, z, u);
    if (range > y - 30) y = smax(y, range, 30);
  } else {
    // Where the crest runs aslant, u overstates the distance. Farther down, the wall runs straight.
    const w = front ? -u * lerp(crestAt(crestTurn, x), 1, smooth(6, 150, -u)) : -u;
    const round = lerp(2.3, 70, far);
    const t = table(rimSlope, phi);
    y = top - t * (Math.sqrt(w * w + round * round) - round);
    // A cap of hard rock breaks off just below the near lip.
    if (far < 1) y -= (1 - far) * (1.5 + 0.9 * noise(x / 7, 2.7, 28)) * smooth(4.2, 6.6, w);
    const wall = smooth(9, lerp(130, 420, far), w);
    if (wall > 0) {
      // Spurs and chutes follow the fall line. (c, s) is a circle, so the noise has no seam.
      let relief = 1.1 * noise(x / 17, z / 17, 32);
      if (far < 1) relief += (1 - far) * chutes(c, s, w, 62, x, z, 150, 16, 20, 5);
      if (far > 0) relief += far * chutes(c, s, w, 13, x, z, 900, 130, 105, 22);
      y += wall * relief;
      if (z < -3000 && x > 600) y += slumpSteps(phi, w, x, z);
      else if (front) y += slopeShelves(x, z, w);
    }
  }

  // Landforms that rise from the floor.
  if (x < 400 && z < 1600) {
    const wall = slumpWall(x, z, y - 50);
    if (wall > y - 50) y = smax(y, wall, 50);
  }
  // Every mountain is at least 200 m under the floor at this line, so no step shows.
  if (z < -2200) {
    let peak = -1e4;
    for (const p of PEAKS) peak = Math.max(peak, mountain(p, x, z, Math.max(peak, y - 60)));
    if (peak > y - 60) y = smax(y, peak, 60);
  }
  if (u < 0 && y < -330) {
    const f = basinFloor(x, z);
    if (f > y - 80) y = smax(y, f, 80);
  }

  if (front) {
    // The land past the gorge lies lower, so its far lip never shows from the overlook.
    if (x > 100 && u > -60) y -= 7.5 * smooth(100, 150, x) * smooth(420, 260, x) * smooth(-60, -20, u);
    if (out < 55) y += (1 - smooth(0, 55, out)) * nearRelief(x, z, u);
    if (dressed && z < -21.5 && z > -31 && x > -6 && x < 6) y += freshPits(x, z);
    if (dressed && out < 12) y += (1 - smooth(0, 12, out)) * nearImpacts(dent, x, z);
    const split = gorgeAt(x, z);
    // Broken rock lies on the headland behind the far wall, so its edge is no ruled line.
    if (split && gorge.east && gorge.e > 50) {
      const rim = gorge.east * smooth(50, 74, gorge.e) * smooth(168, 125, gorge.e) * smooth(8, -14, z) * smooth(-70, -20, u);
      if (rim > 0) y += rim * (2.6 * noise(x / 41, z / 41, 106) + 1.1 * noise(x / 13, z / 13, 107) + 3.4 * crags(x, z, 19, 450) + 1.6 * crags(x, z, 8, 460));
    }
    // The lip is a sharp edge of caprock where the visitor stands on it, and worn elsewhere.
    if (split && gorge.y < y + 2) y = smin(y, gorge.y, lerp(0.5, 1.7, smooth(7, 16, dist(x - LIP.x, z - LIP.z))));
  }
  return y;
}

// --- Walking distance

/** The side path: x, z of its middle line, from the overlook through the split rock to the lip of the gorge. */
export const SIDE_PATH = [[8, -20.5], [16.5, -21.9], splitAt(-10), splitAt(0), splitAt(8.2)];
/** The path climbs a low swell before the rock and then falls to the lip, so the gap frames the far wall. */
const ledgeHeight = curve([[12, 0], [17, -0.45], [23.5, 0.35], [27, 0.15], [30.5, -0.6], [40.4, -2.72], [44, -3.0], [58, -1.2], [74, 0], [110, -2]]);

/** Distance to the side path. */
function pathDistance(x, z) {
  let best = 1e9;
  for (let i = 0; i < SIDE_PATH.length - 1; i++) {
    const [ax, az] = SIDE_PATH[i];
    const ex = SIDE_PATH[i + 1][0] - ax;
    const ez = SIDE_PATH[i + 1][1] - az;
    const t = clamp(((x - ax) * ex + (z - az) * ez) / (ex * ex + ez * ez), 0, 1);
    best = Math.min(best, dist(x - ax - t * ex, z - az - t * ez));
  }
  return best;
}

/** Middle line of the cleft floor. */
const cleftX = (z) => -0.75 + 0.35 * Math.sin((z - 2) * 0.17);

/**
 * Banks of dust and scree along both walls of the cleft, at 24 to 30 degrees. The bedrock stands
 * in them. They close behind the visitor and run out on the plateau in front.
 */
function cleftBank(x, z) {
  const lane = Math.max(Math.abs(x - cleftX(z)) - 1.4 + 0.3 * noise(z / 3.3, x > 0 ? 2.2 : 6.6, 37), z - 17.2);
  const edge = Math.min(z + 13.4, x + 18, 20 - x) + 0.9 * noise(x / 4.1, z / 4.1, 38);
  const m = smin(lane, edge, 1.6);
  if (m <= 0) return 0;
  // It is low beside the right end of the gap, so the Sun reaches far into the cleft.
  // Behind the closed end the two banks are one, so there the two heights blend.
  const right = z > 17 ? smooth(17 - z, z - 17, x / 1.5) : x > 0 ? 1 : 0;
  const high = lerp(1.95, lerp(0.7, 2.25, smooth(-8, 0, z)), right) + 0.45 * noise(x / 5.2, z / 5.2, 39);
  return Math.max(0, smin((0.54 * m * m) / (m + 0.35), high, 0.9));
}

const onRoute = (x, z, r) => (z > -30 && Math.abs(x - cleftX(z)) < 1.6 + r * 1.3) || (x > 6 && pathDistance(x, z) < 1.4 + r * 1.2);
const nearPits = [
  craterLayer(19, 0.7, 1.5, 3.4, 0.06, 340, onRoute),
  craterLayer(6.1, 0.62, 0.55, 1.35, 0.078, 350, onRoute),
  craterLayer(2.9, 0.5, 0.42, 0.62, 0.075, 360, onRoute),
];

/** Little craters on the ground in front of the overlook: x, z, radius, depth / diameter, age. None is under five cells wide,
 * and all are shallow, so the low Sun shades them and does not fill them with black. A tall view shows them. */
const freshPits = craterField([
  [0.38, -24.75, 0.7, 0.066, 0.3], [-0.85, -24.15, 0.6, 0.056, 0.4], [1.75, -24.2, 0.8, 0.07, 0.3], [-1.9, -25.3, 0.85, 0.08, 0.3], [2.6, -25.7, 1, 0.085, 0.3],
], 8);

/**
 * Impacts on the ground of the visitor, from broad worn hollows to sharp young pits with a raised lip. They come after
 * every rock and walking bound has its place. On free ground each is at most 13 mm deep and all of them together
 * change the footing by less than 2 cm, but the low Sun still draws them. Beyond it they get their full depth. None lies
 * against a slab, under a boulder, or on the slab that is buried at the lip.
 */
const WALK_DENT = 0.013;
const onGround = (c) => {
  if (!slabClear(c.x, c.z, c.r * 1.3 + 0.15) || dist(c.x - LIP.x, c.z - LIP.z) < 3.2 + 2.6 * c.r) return null;
  if (BOULDERS.some((b) => b.r > 0.3 && !b.edge && dist(b.x - c.x, b.z - c.z) < b.r * 1.95 + c.r * 1.2)) return null;
  const free = Math.max(0, walkDistance(c.x, c.z) - 2.6 * c.r);
  const share = Math.min(1, (WALK_DENT + 0.09 * free) / c.depth);
  c.depth *= share;
  c.rim *= share;
  return c;
};
const nearLayers = [
  impactLayer({ cell: 17, chance: 0.75, rMin: 2.4, rMax: 6.4, law: 1.5, ratio: 0.05, seed: 1340, patch: 60, old: 0.3, place: onGround }),
  impactLayer({ cell: 6.3, chance: 0.6, rMin: 1, rMax: 2.4, law: 2, ratio: 0.075, seed: 1350, patch: 21, place: onGround }),
  impactLayer({ cell: 3.1, chance: 0.6, rMin: 0.62, rMax: 1.15, law: 2.6, ratio: 0.08, seed: 1360, patch: 9, place: onGround }),
];
/**
 * The ground at the lip of the gorge, where the visitor looks down longest: one worn hollow, one young pit and a short chain
 * of secondaries. x, z, radius, age, the way its ejecta went. The slab buried here has 18 mm of cover, so they are 11 mm deep at most.
 */
const lipImpacts = impactField([
  [38.35, -31.15, 1.3, 0.75, 0.4], [39.35, -29.75, 0.85, 0.05, 2.2], [37.75, -29.55, 0.66, 0.2, 5.1], [36.75, -30.75, 0.8, 0.1, 3.6],
  [40.15, -31.1, 0.72, 0.15, 0.9], [35.6, -29.1, 0.9, 0.3, 4.4],
].map(([x, z, r, age, turn]) => {
  const c = impact(x, z, r, 1, age, turn, 0.6);
  return { ...c, depth: 0.011, rim: 0.0055 * (1 - 0.5 * age) };
}), 4);
nearLayers.push(lipImpacts);
/** Sum of `what` (`dent` or `ejectaTone`) over the impacts near the visitor. */
function nearImpacts(what, x, z) {
  let v = 0;
  for (const layer of nearLayers) v += what(layer, x, z);
  return v;
}

function nearRelief(x, z, u) {
  const wall = smooth(-3, -12, u); // Fade on the basin slope.
  const cleft = smooth(5, 2, Math.abs(x - cleftX(z))) * smooth(-19, -14, z);
  const calm = (1 - 0.8 * wall) * (1 - 0.6 * cleft);
  let y = calm * (0.26 * noise(x / 15.5, z / 15.5, 41) + 0.095 * noise(x / 5.7, z / 5.7, 42)
    + 0.038 * noise(x / 2.3, z / 2.3, 43) + 0.02 * noise(x / 1.15, z / 1.15, 44));
  y += wall * (0.5 * noise(x / 6.1, z / 9.5, 45) + 0.18 * noise(x / 2.1, z / 2.6, 46));

  // A sill of debris lies across the mouth of the cleft. It hides the basin until the last steps.
  y += 0.66 * gauss((z + 12.4) / 2.9) * gauss(x / 8);

  if (x > -20 && x < 22 && z > -16) y += cleftBank(x, z);

  let worn = 0; // 1 on the way through the split rock and out to the lip, where the footing is even.
  if (x > 10) {
    const p = pathDistance(x, z);
    worn = 0.7 * smooth(27, 31, x) * smooth(3.4, 1.3, p);
    y *= 1 - worn;
    const ledgeway = smooth(17, 6, p) * smooth(-9, -2, u);
    y += ledgeHeight(x) * ledgeway;
    // Broken ground climbs behind the path and hides the gorge.
    y += 1.7 * smooth(22, 36, x) * smooth(3.6, 9.5, p) * smooth(7, 13, u) * smooth(34, 18, p);
  }
  if (calm > 0.3) y += calm * (nearPits[0](x, z) + nearPits[1](x, z) + nearPits[2](x, z));

  const rock = ledge(x, z, u);
  if (rock > 0) {
    // Low bedrock slabs with stepped edges.
    const t = (noise(x / 2.6 + 0.3 * z, z / 1.7, 47) + 1) * 2.2;
    const step = Math.floor(t) + smooth(0.35, 1, t - Math.floor(t));
    y += rock * (0.095 * (step - 2) + 0.05) * (1 - worn);
  }
  return y;
}

/** Bare caprock, 0 to 1: the lip, the overlook spur, the head of the gorge and its walls. */
function ledge(x, z, u) {
  const lip = smooth(2.6, 0.6, u) * smooth(-13, -6, u) * (0.62 + 0.3 * gauss(x / 5) + 0.4 * smooth(36, 44, x));
  const cape = x > 34 ? 0.85 * gauss(dist(x - LIP.x - 2.4, z - LIP.z + 0.8) / 3.4) : 0;
  const m = Math.max(lip, cape);
  return m < 0.05 ? 0 : smooth(0.34, 0.68, m + 0.26 * noise(x / 1.9, z / 1.9, 48) + 0.14 * noise(x / 6.3, z / 6.3, 49));
}

export function rockiness(x, z) {
  const bare = outside(x, z) > 40 ? 0 : ledge(x, z, crestDistance(x, z));
  if (!gorgeAt(x, z) || gorge.y >= 4) return bare;
  const wall = smooth(13, 17, gorge.e) * smooth(4, -2, gorge.y);
  if (wall === 1) return 1;
  // Near the axis only the steep faces of the slide and of the benches are bedrock. Dust lies on the rest.
  const y = bareHeight(x, z);
  const steep = dist(bareHeight(x + 0.7, z) - bareHeight(x - 0.7, z), bareHeight(x, z + 0.7) - bareHeight(x, z - 0.7)) / 1.4;
  return Math.max(bare, wall, smooth(0.34, 0.5, steep) * smooth(-5, -10, y));
}

/** 1 where the gorge takes all the sky glow and bounce, 0 on open ground. The far wall is open to the sky. */
export function gorgeDepth(x, z) {
  return gorgeAt(x, z) ? lerp(0.8, 0.4, gorge.east) * smooth(3, -40, gorge.y) * smooth(5, 2.2, gorge.along) : 0;
}

/** The youngest large craters of the mare: x, z, radius. Their ejecta are not yet darkened. */
const RAYED = FLOOR_CRATERS.filter((c) => c[4] <= 0.1);
/** Bright ejecta round a young crater: a blanket out to two radii, then thin rays. 0 to 1. */
function rays(x, z) {
  let v = 0;
  for (let i = 0; i < RAYED.length; i++) {
    const dx = x - RAYED[i][0];
    const dz = z - RAYED[i][1];
    const q = dist(dx, dz) / RAYED[i][2];
    if (q > 7) continue;
    const a = Math.atan2(dz, dx) / Math.PI; // The noise wraps with |a|, so no seam shows where a turns from 1 to -1.
    const streak = smooth(0.12, 0.5, noise(7 * Math.abs(a), 3 * i + (a > 0 ? 0 : 1.5 * smooth(0, 0.1, -a) * smooth(1, 0.9, -a)), 160) + 0.1 * noise(x / 60, z / 60, 161));
    v = Math.max(v, 0.8 * smooth(2.1, 0.9, q), 0.6 * streak * smooth(7, 1.6, q));
  }
  return v;
}

/** Change of albedo, -1 to 1: fresh slides and scarps are bright, old mare is dark. */
export function albedoShift(x, z, u = crestDistance(x, z)) {
  const near = outside(x, z) === 0;
  let v = near ? 0.25 * noise(x / 13, z / 13, 51) + 0.2 * noise(x / 4.1, z / 4.1, 52) : 0.25 * noise(x / 340, z / 340, 55);
  if (u < 0 && !near) {
    v += smooth(20, 200, -u) * smooth(1200, 600, -u) * (0.55 * noise(x / 26, z / 300, 53) + 0.3 * noise(x / 90, z / 700, 54));
    v -= 0.32 * smooth(900, 1600, -u);
    v += (0.55 * rays(x, z) + 0.5 * ejectaTone(mareCraters, x, z)) * smooth(900, 1300, -u);
  }
  if (near) v += nearImpacts(ejectaTone, x, z);
  if (gorgeAt(x, z)) {
    // The fresh boulder stream on the floor of the gorge.
    v += 1.1 * Math.max(smooth(17, 6, gorge.e + 5 * noise(x / 11, z / 19, 56)), gorge.east * smooth(0.35, 0.8, gorgeGully(x, z)) * smooth(95, 70, gorge.e));
  }
  return clamp(v, -1, 1);
}

// --- Megablocks: the cleft walls, the split rock and the caprock. Convex solids in world space.

/**
 * A slab is a list of planes [nx, ny, nz, d] with n . p <= d, plus its middle and half sizes.
 * No plane but the buried base faces down, so no underside can show.
 * @typedef {{planes:number[][], x:number, y:number, z:number, a:number, b:number, h:number, group:string, sunk:boolean, clean:number[]|null}} Slab
 */

/** @type {Slab[]} */
export const SLABS = [];

const plane = (nx, ny, nz, px, py, pz) => {
  const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
  return [nx / l, ny / l, nz / l, (nx * px + ny * py + nz * pz) / l];
};

/**
 * One block of bedrock, wide at the foot and cleaved toward the top. w and d are the full widths
 * at the ground, along x and z before the turn by `yaw`, and `top` is the height of its crest.
 * `tilt` is the slope of the crest as [x, z]. The side toward `face` (an angle, 0 = +x, a quarter
 * turn = +z) stays steep. `cuts` are extra planes [nx, ny, nz, px, py, pz]. A `sunk` block stands in
 * the wall of the gorge or flush with the ground: it takes no dust, no steps and no loose stones.
 * `root` is a deeper base, for a block on a cliff. The first cut is a clean break: it stays flatter.
 */
function buttress({ x, z, yaw = 0, w, d, top, tilt = [0, 0], face, cuts = [], group, sunk = false, root = 1e9 }, r) {
  const ground = bareHeight(x, z);
  let low = Math.min(ground, root);
  for (let i = 0; i < 8; i++) low = Math.min(low, bareHeight(x + 0.6 * w * Math.cos(i * 0.785), z + 0.6 * d * Math.sin(i * 0.785)));
  const h = top - ground;
  const planes = [];
  const n = 7;
  const turn = r() * 0.5;
  for (let i = 0; i < n; i++) {
    const a = ((i + turn + 0.32 * (r() - 0.5)) / n) * 2 * Math.PI;
    const c = Math.cos(a);
    const s = Math.sin(a);
    // Support of a box with broken corners.
    const out = Math.min((w / 2) * Math.abs(c) + (d / 2) * Math.abs(s), 0.56 * Math.sqrt((w * c) ** 2 + (d * s) ** 2) + 0.03 * (w + d)) * (0.94 + 0.1 * r());
    const nx = c * Math.cos(yaw) - s * Math.sin(yaw);
    const nz = c * Math.sin(yaw) + s * Math.cos(yaw);
    const steep = face !== undefined && nx * Math.cos(face) + nz * Math.sin(face) > 0.6;
    const taper = steep ? 0.05 + 0.09 * r() : 0.12 + 0.16 * r();
    planes.push(plane(nx, taper, nz, x + nx * out, ground, z + nz * out));
    // Most sides break back along a second, flatter joint higher up.
    if (r() < 0.2) continue;
    const at = h * (steep ? 0.6 + 0.24 * r() : 0.34 + 0.34 * r());
    const lean = steep ? 0.35 + 0.4 * r() : 0.55 + 0.75 * r();
    planes.push(plane(nx + 0.35 * (r() - 0.5), lean, nz + 0.35 * (r() - 0.5), x + nx * (out - taper * at), ground + at, z + nz * (out - taper * at)));
  }
  planes.push(plane(-tilt[0], 1, -tilt[1], x, top, z));
  for (const c of cuts) planes.push(plane(...c));
  planes.push([0, -1, 0, -(low - 2.6)]);
  SLABS.push({ planes, x, y: ground + h * 0.4, z, a: w / 2, b: d / 2, h: h / 2 + 0.6, group, sunk, clean: cuts.length ? plane(...cuts[0]) : null });
}

{
  const r = rng(1972);
  // Left wall of the cleft: 5 to 6.5 m over its floor. The blocks lock into each other.
  const left = (x, z, w, d, top, yaw, tilt) => buttress({ x, z, w, d, top, yaw, tilt, face: 0, group: 'cleftLeft' }, r);
  left(-8.3, 14.8, 7.4, 7.6, 4.5, 0.12, [0.16, -0.08]);
  left(-7.7, 8.6, 7.0, 7.4, 5.5, -0.22, [-0.14, 0.16]);
  left(-8.5, 2.6, 7.6, 7.4, 4.6, 0.3, [0.2, -0.2]);
  left(-7.7, -2.9, 7.2, 7.0, 5.9, -0.14, [-0.1, 0.2]);
  left(-5.3, -8.8, 6.2, 6.0, 4.5, 0.26, [-0.24, 0.1]);
  left(-13.1, 11.2, 6.6, 7.6, 3.3, 0.4, [0.3, 0.12]);
  left(-13.4, 4.0, 6.4, 7.0, 4.7, -0.32, [0.16, -0.2]);
  left(-12.4, -3.6, 6.4, 6.6, 3.2, 0.36, [0.3, 0.2]);

  // Right wall: 7 to 8.5 m.
  const right = (x, z, w, d, top, yaw, tilt) => buttress({ x, z, w, d, top, yaw, tilt, face: Math.PI, group: 'cleftRight' }, r);
  right(7.9, 15.6, 8.4, 8.2, 6.2, -0.1, [-0.12, 0.08]);
  right(7.3, 9.0, 8.2, 8.4, 7.5, 0.2, [0.14, -0.12]);
  right(8.1, 2.4, 8.8, 8.6, 7.9, -0.24, [-0.1, 0.16]);
  right(7.7, -3.6, 8.0, 7.8, 6.7, 0.16, [0.16, 0.18]);
  right(7.6, -8.2, 6.6, 6.2, 4.9, -0.3, [0.26, 0.12]);
  right(13.9, 12.2, 7.2, 7.4, 4.5, 0.42, [-0.3, 0.16]);
  right(14.2, 4.4, 6.8, 7.0, 6.1, -0.3, [-0.22, -0.2]);
  right(13.0, -3.9, 6.8, 6.4, 3.9, 0.44, [-0.34, 0.2]);
  // The closed end behind the visitor.
  buttress({ x: -3.4, z: 22.6, w: 7.6, d: 6.4, top: 4.3, yaw: 0.2, tilt: [0.12, 0.2], group: 'cleftRight' }, r);
  buttress({ x: 2.8, z: 22.9, w: 7.4, d: 6.6, top: 5.2, yaw: -0.24, tilt: [-0.16, 0.16], group: 'cleftRight' }, r);

  // The split rock on the threshold of the gorge (Apollo 17, station 6): one boulder that broke in
  // three. The side path goes straight through the fracture. `i` runs across it and `j` along it.
  const broken = rng(6117);
  const piece = (i, j, w, d, high, tilt, cuts) => {
    const [x, z] = splitAt(j, i);
    const y = bareHeight(x, z);
    buttress({ x, z, w, d, yaw: Math.atan2(SPLIT.sin, SPLIT.cos), top: y + high, tilt, group: 'spur', cuts: cuts.map(([side, lean, k, turn]) => {
      const [cx, cz] = splitAt(0, k);
      return [side * SPLIT.cos + turn * SPLIT.sin, lean, side * SPLIT.sin - turn * SPLIT.cos, cx, bareHeight(...splitAt(0)), cz];
    }) }, broken);
  };
  piece(-4.3, 0.1, 8.6, 7.0, 6.0, [0.1, 0.16], [[1, 0.035, -GAP, 0.05]]);
  piece(4.2, 0.4, 8.2, 6.6, 5.0, [-0.2, 0.1], [[-1, 0.05, GAP, -0.04], [1, 0.12, 7.2, 0.1]]);
  piece(9.4, -1.0, 6.0, 5.2, 3.2, [-0.2, 0.2], [[-1, 0.2, 7.7, -0.1]]);

  // Low caprock on both sides of the overlook, and two bastions below the lip that rise into the
  // lower corners of the view. The middle stays open.
  const low = rng(702440433);
  const cap = (x, z, w, d, high, yaw, tilt, random = low) => buttress({ x, z, w, d, top: bareHeight(x, z) + high, yaw, tilt, group: 'rim' }, random);
  cap(-6.1, -24.6, 3.6, 3.0, 1.15, 0.3, [0.12, -0.14]);
  cap(6.9, -24.5, 3.5, 2.9, 1.05, -0.4, [-0.12, -0.12]);
  cap(9.9, -26.0, 3.0, 3.0, 1.3, 0.5, [0.18, -0.1]);
  buttress({ x: -6.2, z: -30.4, w: 5.0, d: 5.4, top: -0.5, yaw: 0.3, tilt: [-0.22, 0.1], group: 'rim' }, low);
  buttress({ x: 6.6, z: -30.8, w: 5.4, d: 5.2, top: -0.75, yaw: -0.3, tilt: [0.2, 0.14], group: 'rim' }, low);

  // Broken ledges step down from the outer walls of the cleft to the plateau.
  const steps = rng(2203);
  const tier = (x, z, w, d, top, yaw, tilt, group) => buttress({ x, z, w, d, top, yaw, tilt, group }, steps);
  tier(17.9, 9.4, 4.4, 5.0, 2.7, 0.5, [-0.24, 0.12], 'cleftRight');
  tier(18.3, 1.2, 3.8, 4.4, 2.0, -0.2, [-0.3, -0.16], 'cleftRight');
  tier(17.0, -4.6, 3.6, 3.4, 2.4, 0.7, [-0.2, 0.22], 'cleftRight');
  tier(12.2, -9.6, 4.4, 3.2, 2.2, -0.36, [-0.1, 0.3], 'cleftRight');
  tier(-16.9, 7.2, 3.8, 4.6, 2.1, 0.3, [0.26, 0.1], 'cleftLeft');
  tier(-15.9, -4.8, 3.6, 3.8, 1.7, -0.4, [0.22, 0.24], 'cleftLeft');

  // Caprock on both sides of the side path. It slides past as the visitor walks.
  cap(13.7, -26.4, 3.4, 2.6, 1.0, 0.3, [0.14, -0.16], steps);
  cap(18.6, -27.2, 3.8, 3.2, 2.35, -0.25, [-0.1, -0.06], steps);
  cap(23.0, -29.6, 3.6, 3.2, 1.7, 0.5, [0.2, -0.1], steps);
  cap(14.9, -17.0, 3.5, 2.9, 1.45, -0.4, [0.12, 0.16], steps);
  cap(20.7, -18.6, 3.4, 2.8, 1.3, 0.35, [-0.2, 0.14], steps);
  cap(26.4, -19.8, 3.9, 3.4, 2.5, -0.3, [-0.12, 0.2], steps);

  // The lip of the gorge: one recessed slab lies buried under the ground where the visitor stands, and one
  // block stands low in each lower corner of the view. Broken blocks overlap down the near wall.
  const brink = (along, right, w, d, top, yaw, tilt, sunk = true) => {
    const [x, z] = splitAt(along, right);
    // The top is a clean break too, so it stays flatter than the sides.
    buttress({ x, z, w, d, top, yaw, tilt, group: 'spur', sunk, root: -95, cuts: [[-tilt[0], 1, -tilt[1], x, top, z]] }, steps);
  };
  {
    // The recessed slab under the walkable lip: sheer sides, each at an angle to the path and a distance from
    // its middle. Its drawn mesh stays under the drawn ground everywhere, so none of it shows.
    const [x, z] = splitAt(7.9, 0.3);
    const top = [-0.04, 1, 0.02, x, -2.73, z]; // Under all walkable ground, even before the cleavage. The sides keep their anchor at -2.5.
    const sides = [[-9, 0.34], [27, 0.98], [80, 3.2], [180, 1.3], [-97, 3.3], [-44, 1.2]].map(([a, out]) => {
      const nx = Math.sin((67 + a) * DEG);
      const nz = -Math.cos((67 + a) * DEG);
      return plane(nx, 0.03, nz, x + nx * out, -2.5, z + nz * out);
    });
    SLABS.push({ planes: [plane(...top), ...sides, [0, -1, 0, 95]], x, y: -4.5, z, a: 3.3, b: 1.5, h: 2.2, group: 'spur', sunk: true, clean: plane(...top) });
  }
  brink(9.7, -4.4, 3.2, 3.0, -2.45, 0.7, [0.16, -0.12], false);
  brink(9.4, 4.4, 3.4, 3.2, -2.2, 1.5, [-0.14, 0.12], false);
  brink(13.2, -7.2, 5.6, 5.0, -8.6, 0.4, [0.24, -0.14]);
  brink(12.6, 8.2, 5.4, 5.2, -7.8, 1.2, [0.2, 0.12]);
  brink(14.6, 1.4, 5.0, 4.4, -13.6, 0.9, [0.26, 0.05]);
}

/** Top of a slab over one place, or -Infinity beside it. */
export function slabTop({ planes }, x, z) {
  let top = 1e9;
  let low = -1e9;
  for (const [a, b, c, d] of planes) {
    const rest = d - a * x - c * z;
    if (b > 1e-6) top = Math.min(top, rest / b);
    else if (b < -1e-6) low = Math.max(low, rest / b);
    else if (rest < 0) return -Infinity;
  }
  return top > low ? top : -Infinity;
}

/** Level outline of a slab at height y: sides [nx, nz, d] with a unit normal, or null. */
function section({ planes, x, z, a, b }, y) {
  const reach = 2 * (a + b) + 4;
  let ring = [[x - reach, z - reach], [x + reach, z - reach], [x + reach, z + reach], [x - reach, z + reach]];
  const sides = [];
  for (const [nx, ny, nz, d] of planes) {
    const l = Math.hypot(nx, nz);
    const rest = d - ny * y;
    if (l < 1e-6) {
      if (rest < 0) return null;
      continue;
    }
    const side = [nx / l, nz / l, rest / l];
    const far = ring.map((p) => side[0] * p[0] + side[1] * p[1] - side[2]);
    if (far.every((v) => v <= 0)) continue;
    const next = [];
    ring.forEach((p, i) => {
      const j = (i + 1) % ring.length;
      if (far[i] <= 0) next.push(p);
      if (far[i] <= 0 !== far[j] <= 0) {
        const t = far[i] / (far[i] - far[j]);
        next.push([p[0] + (ring[j][0] - p[0]) * t, p[1] + (ring[j][1] - p[1]) * t]);
      }
    });
    if (next.length < 3) return null;
    ring = next;
    sides.push(side);
  }
  // Drop sides that later cuts removed, so a distance never comes from a side that is not there.
  return { ring, sides: sides.filter(([nx, nz, d]) => ring.filter((p) => Math.abs(nx * p[0] + nz * p[1] - d) < 1e-6).length > 1) };
}

/** Distance beyond an outline. Negative inside. */
function beyond({ sides }, x, z) {
  let far = -1e9;
  for (const [nx, nz, d] of sides) far = Math.max(far, nx * x + nz * z - d);
  return far;
}

/** Everything within reach of a place, by 4 m cell. */
class Cells {
  constructor() {
    this.map = new Map();
  }

  add(item, x0, x1, z0, z1) {
    for (let j = Math.floor(z0 / 4); j <= Math.floor(z1 / 4); j++) {
      for (let i = Math.floor(x0 / 4); i <= Math.floor(x1 / 4); i++) {
        const key = i * 4096 + j;
        if (!this.map.has(key)) this.map.set(key, []);
        this.map.get(key).push(item);
      }
    }
  }

  addRing(item, ring, pad) {
    const xs = ring.map((p) => p[0]);
    const zs = ring.map((p) => p[1]);
    this.add(item, Math.min(...xs) - pad, Math.max(...xs) + pad, Math.min(...zs) - pad, Math.max(...zs) + pad);
  }

  at(x, z) {
    return this.map.get(Math.floor(x / 4) * 4096 + Math.floor(z / 4));
  }
}

// The dust banks against the foot of each slab: a skirt at the angle of repose.
const TALUS = 0.47;
const skirts = new Cells();
const FEET = [];
function bank(slab) {
  if (slab.sunk) return;
  const foot = section(slab, bareHeight(slab.x, slab.z) + 0.3);
  if (!foot) return;
  const high = Math.min(0.6, 0.16 * slab.h) * (0.8 + 0.5 * hash(FEET.length, 3, 77));
  FEET.push({ slab, foot });
  skirts.addRing({ foot, high }, foot.ring, high * 1.6 / TALUS);
}
SLABS.forEach(bank);

// --- Boulders. They are part of the surface math because dust banks against them.

/**
 * x, z and r are metres. `shape` is 0 to 5. sx, sy and sz stretch the rock.
 * `edge` marks a rock at the end of the walk, which came after all the rest.
 * @typedef {{x:number,z:number,r:number,yaw:number,tilt:number,lean:number,shape:number,sx:number,sy:number,sz:number,edge?:boolean}} Boulder
 */

const FRAMING = [
  // Fallen pieces at the foot of the cleft walls.
  [-2.9, 9.4, 0.36, 1], [2.1, 11.2, 0.42, 3], [-2.95, 2.9, 0.33, 5], [2.0, 4.6, 0.34, 0], [2.0, -2.4, 0.38, 2],
  // Debris on the sill, beside the way out.
  [-3.6, -13.4, 0.72, 0], [-5.4, -14.4, 0.95, 4], [2.6, -11.6, 0.55, 5], [3.9, -12.9, 0.85, 1], [5.9, -13.0, 0.6, 3], [-7.9, -14.6, 0.6, 2],
  // The plateau.
  [-11.6, -17.8, 0.85, 1], [-13.2, -21.4, 1.05, 5], [9.6, -14.6, 0.7, 0], [14.2, -13.4, 1.1, 4], [19.4, -15.2, 0.8, 2], [-8.7, -19.7, 0.42, 3], [12.1, -17.4, 0.38, 1],
  // Caprock along the lip. The middle stays low, so the drop is open.
  [-15.4, -25.6, 1.25, 1], [-12.6, -26.3, 0.95, 3], [-10.1, -25.9, 0.6, 0],
  [11.2, -27.0, 1.0, 0], [15.9, -25.7, 0.5, 5], [16.0, -28.4, 1.2, 2], [20.7, -26.5, 0.55, 4],
  // Broken ground on both sides of the side path.
  [25.6, -32.2, 1.3, 1], [20.6, -30.6, 1.0, 5], [17.6, -19.9, 0.5, 0], [23.6, -17.4, 1.1, 3], [24.0, -20.9, 0.55, 2],
  [30.0, -17.6, 1.05, 3], [28.9, -20.9, 0.7, 0],
  // Scree at the foot of the split rock, on both sides of it.
  [26.4, -27.6, 0.6, 2], [29.6, -24.0, 0.62, 5], [27.9, -23.0, 0.42, 1], [28.2, -28.9, 0.38, 4], [37.6, -28.6, 0.45, 0],
  [36.0, -33.2, 0.6, 3], [35.4, -35.2, 0.95, 1], [39.4, -26.6, 0.85, 4], [38.2, -35.4, 0.5, 5], [40.6, -24.4, 1.0, 2],
];

function stretch(b, r) {
  b.yaw = r() * Math.PI * 2;
  b.tilt = (r() - 0.5) * 0.5;
  b.lean = r() * Math.PI * 2;
  b.sx = 0.9 + r() * 0.35;
  b.sy = 0.72 + r() * 0.34;
  b.sz = 0.85 + r() * 0.3;
  return b;
}

/** @type {Boulder[]} Every loose rock that stops the visitor. */
export const BOULDERS = [];
/** @type {Boulder[]} Loose stones. */
export const COBBLES = [];

/** Clear of the straight way out of the cleft and of the side path. */
const routeClear = (x, z, pad) => !(z > -26 && Math.abs(x + 0.75) < 1.35 + pad) && !(x > 4 && pathDistance(x, z) < 1.5 + pad);
/** False on ground too steep for a rock to rest on. */
const holds = (x, z, r) => dist(bareHeight(x + r, z) - bareHeight(x - r, z), bareHeight(x, z + r) - bareHeight(x, z - r)) < 1.4 * r;
const slabClear = (x, z, pad) => FEET.every(({ foot }) => beyond(foot, x, z) > pad);

{
  const r = rng(4711);
  for (const [x, z, size, shape] of FRAMING) BOULDERS.push(stretch({ x, z, r: size, shape }, r));
  const free = (x, z, size) => routeClear(x, z, size + 0.3) && slabClear(x, z, size * 0.9) &&
    BOULDERS.every((b) => Math.hypot(b.x - x, b.z - z) > (b.r + size) * 1.35 + 0.4);
  const scatter = (count, place, small, large, r) => {
    for (let i = 0, made = 0; i < 1500 && made < count; i++) {
      const [x, z] = place();
      const size = small + (large - small) * r() ** 3;
      if (x < NEAR.minX + 2.5 || x > NEAR.maxX - 2.5 || z < NEAR.minZ + 2.5 || z > NEAR.maxZ - 2.5) continue;
      if (gorgeAt(x, z) && gorge.y < 3) continue;
      if (!free(x, z, size) || !holds(x, z, size)) continue;
      BOULDERS.push(stretch({ x, z, r: size, shape: Math.floor(r() * 6) }, r));
      made++;
    }
  };
  // The basin slope below the lip, then the open upland.
  scatter(52, () => {
    const x = -22 + 70 * r();
    return [x, crestZ(x) - 5 - 27 * r() ** 1.3];
  }, 0.35, 1.7, r);
  scatter(26, () => [18 + 52 * r(), 20 - 40 * r()], 0.35, 1.25, r);
  // The rocks left of the overlook have their own draws, so nothing east of it can move them.
  const west = rng(1183667548);
  scatter(10, () => [-22 + 12 * west(), -13 - 12 * west()], 0.3, 0.8, west);

  // Cobbles: wall feet, plateau, lip, path, and the skirts of large rocks.
  for (let guard = 0; COBBLES.length < 780 && guard < 20000; guard++) {
    const pick = r();
    let x;
    let z;
    if (pick < 0.34) {
      const { foot } = FEET[Math.floor(r() * FEET.length)];
      const i = Math.floor(r() * foot.ring.length);
      const p = foot.ring[i];
      const q = foot.ring[(i + 1) % foot.ring.length];
      const t = r();
      const off = 0.1 + 1.6 * r() ** 2;
      const l = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      x = p[0] + (q[0] - p[0]) * t + ((q[1] - p[1]) / l) * off;
      z = p[1] + (q[1] - p[1]) * t - ((q[0] - p[0]) / l) * off;
    } else if (pick < 0.5) {
      x = -16 + 40 * r();
      z = -13 - 12 * r();
    } else if (pick < 0.7) {
      x = -22 + 82 * r();
      z = crestZ(x) + 1.5 - 5 * r();
    } else if (pick < 0.8) {
      x = -3.4 + 5.6 * r();
      z = 17 - 30 * r();
    } else {
      const b = BOULDERS[Math.floor(r() * BOULDERS.length)];
      const a = r() * Math.PI * 2;
      const d = b.r * (1.15 + 1.5 * r());
      x = b.x + Math.cos(a) * d;
      z = b.z + Math.sin(a) * d;
    }
    const size = 0.035 + 0.24 * r() ** 3.2;
    if (x < NEAR.minX + 1 || x > NEAR.maxX - 1 || z < NEAR.minZ + 1 || z > NEAR.maxZ - 1) continue;
    if (Math.hypot(x - SPAWN.x, z - SPAWN.z) < 1.2 || (size > 0.09 && !routeClear(x, z, -0.45))) continue;
    if (!slabClear(x, z, size * 0.3) || (gorgeAt(x, z) && gorge.y < 2)) continue;
    if (BOULDERS.some((b) => Math.hypot(b.x - x, b.z - z) < b.r * 0.95)) continue;
    COBBLES.push(stretch({ x, z, r: size, shape: Math.floor(r() * 6) }, r));
  }
}

/**
 * Fractured spurs of caprock on the slope below the lip. They stand in the lower left and lower right of
 * the overlook view, below eye level, and the middle stays open. They come after the loose rocks and
 * last in SLABS, so no draw, seed or dust skirt from before them can change. No walkable ground is near.
 */
{
  const first = SLABS.length;
  // Past 15 m they go with the split rock, whose mesh is coarser far under the lip. The first cut lies
  // over the block and cuts nothing, so every face that shows is rough. Each block has
  // its own seed, so a change to one leaves the others as they are.
  const spur = (seed, x, z, w, d, top, yaw, tilt, face, cuts, group = 'spur') => buttress({
    x, z, w, d, top, yaw, tilt, face, group, cuts: [[0, 1, 0, x, top + 9, z], ...cuts],
  }, rng(seed));
  // Left: a high block and a step toward the middle. The broken flanks and the tops face the Sun and the copper ring.
  spur(39, -12.6, -39.4, 9.2, 9.0, 0, 0.2, [-0.34, 0.04], 0, [[1, 0.5, -0.14, -9.9, -3, -39.4], [0.2, 1, 0.42, -12.6, -1.6, -36.6]]);
  spur(12, -9.3, -44.4, 9.2, 8.2, -2.4, -0.24, [-0.3, 0.05], 0, [[1, 0.42, 0.06, -6.3, -6, -44.4], [0.6, 1, -0.06, -7.8, -3.6, -44.4]]);
  // Right: three terraces that climb away from the lip, all lower than the left, so Earth and the side
  // path stay clear. The side toward the overlook is the steep one, so the tops reach its edge and take
  // the light at a graze.
  const back = 2.06;
  spur(40, 11.0, -38.8, 8.2, 7.4, -3.6, -0.26, [0.14, 0.03], back, [[-0.1, 1, 0.01, 9.2, -4.2, -38.8]]);
  spur(48, 13.4, -44.4, 9.4, 8.8, -2.6, 0.3, [0.14, 0.04], back, [[-0.12, 1, 0, 11, -3.4, -44.4]]);
  spur(59, 8.9, -44.2, 7.0, 7.0, -5.0, 0.1, [0.12, 0.04], back, [[-0.1, 1, -0.02, 7.6, -5.4, -44.2]]);
  // A broken shelf in each lower corner, below the two bastions.
  spur(15, -4.9, -33.4, 4.6, 4.4, -1.5, 0.36, [-0.3, 0.05], 0, [[1, 0.5, 0.05, -3.6, -2.9, -33.4]], 'rim');
  spur(13, 5.4, -33.9, 4.8, 4.4, -1.9, -0.3, [0.12, 0.03], back, [[-0.1, 1, 0, 4.4, -2.3, -33.9]], 'rim');

  const spurs = SLABS.slice(first);
  spurs.forEach(bank);

  // The broken lip of the gorge: thick angular blocks in steps, taller at both sides and low in the middle.
  // Each is a sheer prism with its foot at -24 m, inside the near wall: place along the path and to the right of it,
  // height of the top, its slope along and across, then its sides as an angle and a distance.
  const chunk = (along, right, top, up, tilt, sides) => {
    const [x, z] = splitAt(along, right);
    const slope = [SPLIT.sin * up + SPLIT.cos * tilt, -SPLIT.cos * up + SPLIT.sin * tilt];
    const lid = plane(-slope[0], 1, -slope[1], x, top, z);
    const walls = sides.map(([a, out], i) => {
      const nx = Math.sin((67 + a) * DEG);
      const nz = -Math.cos((67 + a) * DEG);
      return plane(nx, 0.03 + 0.05 * hash(i, along * 10, 481), nz, x + nx * out, top, z + nz * out);
    });
    const reach = Math.max(...sides.map((p) => p[1]));
    SLABS.push({ planes: [lid, ...walls, [0, -1, 0, 24]], x, y: top - 1.6, z, a: reach, b: reach, h: 1.9, group: 'spur', sunk: true, clean: null });
  };
  chunk(8.6, -2.75, -2.5, -0.2, 0.12, [[-14, 0.75], [38, 0.95], [94, 0.85], [180, 0.77], [-168, 0.75], [-66, 1.2]]);
  chunk(9.3, -2.15, -3.75, -0.26, 0.2, [[6, 0.7], [52, 0.75], [112, 0.8], [180, 1.0], [-110, 1.1], [-46, 0.8]]);
  chunk(8.7, 2.95, -2.6, -0.16, -0.14, [[-20, 0.8], [28, 1.1], [92, 1.3], [170, 0.9], [-122, 0.8], [-72, 0.75]]);
  chunk(9.35, 2.35, -3.3, -0.3, -0.12, [[-6, 0.62], [44, 0.85], [104, 1.0], [176, 1.0], [-116, 0.7], [-56, 0.72]]);
  chunk(8.95, 0.2, -5.2, -0.3, 0.06, [[-15, 0.55], [36, 0.9], [88, 1.2], [180, 1.0], [-94, 1.3], [-50, 0.9]]);
  // The loose rocks that lay where a spur stands now are gone.
  const under = ({ x, z, r: size }) => spurs.some((slab) => {
    for (let i = 0; i < 9; i++) {
      const px = x + (i && 0.9 * size * Math.cos(i * 0.785));
      const pz = z + (i && 0.9 * size * Math.sin(i * 0.785));
      if (slabTop(slab, px, pz) > bareHeight(px, pz)) return true;
    }
    return false;
  });
  for (const rocks of [BOULDERS, COBBLES]) rocks.splice(0, rocks.length, ...rocks.filter((b) => !under(b)));
}

/**
 * Boulders that fell from the far wall of the gorge. They follow the gullies down the talus, large
 * ones farthest. Nobody can walk to them, so they are scenery only.
 * @type {Boulder[]}
 */
export const CASCADE = [];
/** False where a ledge or a crease lies under a rock: the coarse mesh out there cuts across it by up to `gap`. */
const evenGround = (x, z, r, gap) => {
  for (const [i, j] of [[0, 0], [r, 0], [-r, 0], [0, r], [0, -r]]) {
    const y = 2 * bareHeight(x + i, z + j);
    if (Math.abs(bareHeight(x + i + 1.4, z + j) + bareHeight(x + i - 1.4, z + j) - y) > gap) return false;
    if (Math.abs(bareHeight(x + i, z + j + 1.4) + bareHeight(x + i, z + j - 1.4) - y) > gap) return false;
  }
  return true;
};
{
  const r = rng(1711);
  for (let i = 0; i < 16000 && CASCADE.length < 260; i++) {
    const k = r() * 4.6;
    const [ax, az] = GORGE[Math.floor(k)];
    const [bx, bz] = GORGE[Math.floor(k) + 1];
    const t = k % 1;
    const l = dist(bx - ax, bz - az);
    const down = r();
    const off = 3 + 66 * down;
    const x = ax + (bx - ax) * t - ((bz - az) / l) * off;
    const z = az + (bz - az) * t + ((bx - ax) / l) * off;
    const size = 0.7 + (4.4 - 2.4 * down) * r() ** 3;
    if (x > NEAR.maxX - size - 2 && outside(x, z) < size + 2) continue; // The two meshes meet here.
    if (z < NEAR.minZ + size + 2 && outside(x, z) < size + 2) continue;
    if (gorgeGully(x, z) < 0.75 * r()) continue;
    if (!gorgeAt(x, z) || gorge.y > -14 || !gorge.east) continue;
    if (CASCADE.some((b) => dist(b.x - x, b.z - z) < (b.r + size) * 1.1)) continue;
    if (!evenGround(x, z, size * 0.8, 0.45)) continue;
    CASCADE.push(stretch({ x, z, r: size, shape: Math.floor(r() * 6) }, r));
  }
}

const loose = new Cells();
for (const b of BOULDERS) {
  if (b.r < 0.36) continue; // Too small for the ground mesh. The rock shader banks dust on these.
  const reach = b.r * 1.95;
  loose.add(b, b.x - reach, b.x + reach, b.z - reach, b.z + reach);
}

/** Dust banked against the rocks. */
export function filletHeight(x, z) {
  let y = 0;
  const rocks = loose.at(x, z);
  if (rocks) {
    for (const b of rocks) {
      const d = dist(x - b.x, z - b.z) / b.r;
      if (d > 1.95) continue;
      const drift = 1 + 0.35 * noise(x / b.r, z / b.r, 61);
      y = Math.max(y, 0.27 * b.r * drift * (1 - smooth(0.8, 1.95, d)));
    }
  }
  const walls = skirts.at(x, z);
  if (walls) {
    const drift = 1 + 0.3 * noise(x / 2.7, z / 2.7, 62);
    // The dust is thin along the way out. This cap is a second slope, so the two never add up.
    const open = z > 18 ? 1e9 : x > 8 ? 0.32 * Math.max(0, pathDistance(x, z) - 0.4) : 0.55 * Math.max(0, Math.abs(x + 1.1) - 0.7);
    const film = lerp(0.2, 0.04, smooth(24, 29, x)); // Almost none where the way falls through the split rock.
    for (const { foot, high } of walls) {
      const v = Math.min(high * drift - TALUS * Math.max(0, beyond(foot, x, z)), film * high + open);
      if (v > 0) y = Math.max(y, (v * v) / (v + 0.12));
    }
  }
  return y;
}

/** The ground, exact. */
export const terrainHeight = (x, z) => {
  const y = bareHeight(x, z);
  return outside(x, z) > 6 ? y : y + filletHeight(x, z);
};

const tall = new Cells();
for (const { slab, foot } of FEET) tall.addRing(slab, foot.ring, 1.6);

/** Top of rocks above the ground, for baked shadows of rocks. `y` is the ground height there. */
export function rockTop(x, z, y) {
  let top = 0;
  const rocks = loose.at(x, z);
  if (rocks) {
    for (const b of rocks) {
      const q = dist(x - b.x, z - b.z) / b.r;
      if (q < 1) top = Math.max(top, b.r * b.sy * (0.3 + 0.7 * Math.sqrt(1 - q * q)));
    }
  }
  const slabs = tall.at(x, z);
  if (slabs) for (const s of slabs) top = Math.max(top, slabTop(s, x, z) - y);
  return top;
}

// --- Walk bounds

/**
 * The ground on which the art is laid out, from the back of the cleft along the drop to the spur, and back: x, z.
 * Pits, clasts and the broken lip go by it, so it stays as it is. `walkLimits` says where the visitor stops.
 */
let area = null;
export function walkArea() {
  if (area) return area;
  area = [[-2.95, 16], [-2.95, -12.2], [-15.2, -14.8], [-16, -20]];
  // Along the drop the free ground ends where the lip tilts to 23 degrees, and never past 1.75 m.
  const edge = [];
  for (let x = -15.5; x <= 27; x += 0.5) {
    const crest = crestZ(x);
    let z = crest + 1.4;
    while (z > crest - 1.75) {
      const fall = Math.abs(terrainHeight(x, z + 0.2) - terrainHeight(x, z - 0.6)) / 0.8;
      const lean = Math.abs(terrainHeight(x + 0.4, z - 0.2) - terrainHeight(x - 0.4, z - 0.2)) / 0.8;
      if (dist(fall, lean) > 0.42) break;
      z -= 0.15;
    }
    edge.push([x, z + 0.15]);
  }
  // No sharper than a person would walk, and never nearer to the drop than found.
  for (let pass = 0; pass < 4; pass++) {
    const was = edge.map((p) => p[1]);
    for (let i = 1; i < edge.length - 1; i++) edge[i][1] = Math.max(was[i], (was[i - 1] + 2 * was[i] + was[i + 1]) / 4);
  }
  area.push(...edge);
  // Through the split rock, whose walls close both sides, and round the lip as far as the ground holds:
  // a fan from its middle.
  area.push(splitAt(-1, -2.4), splitAt(1, -2.4));
  const [mx, mz] = splitAt(6);
  for (let a = -57; a <= 183; a += 7.5) {
    const dx = Math.sin(a * DEG);
    const dz = -Math.cos(a * DEG);
    let d = 1;
    while (d < 5 && Math.abs(terrainHeight(mx + dx * (d + 0.7), mz + dz * (d + 0.7)) - terrainHeight(mx + dx * d, mz + dz * d)) < 0.32) d += 0.1;
    area.push([mx + dx * (d - 0.1), mz + dz * (d - 0.1)]);
  }
  area.push(splitAt(1, 2.4), splitAt(-1, 2.4), [30, -23.6], [26, -19.6], [22.4, -14.6], [8, -13.6], [1.45, -12], [1.45, 16]);
  return area;
}

walkArea(); // The rocks below bank dust, so the old bound has its place first.

/**
 * Rocks that close the walk where the plateau runs on with no edge of its own: west of the overlook, and between the
 * outer blocks of the cleft and the side path. x, z, radius, shape, height as a share of the radius.
 * Each is thigh-high or more and lower than the eye, so it stops the visitor and lets one see over it.
 */
const EDGE_ROCKS = [
  // The west side, from the boulder on the crest to the foot of the bank, and along that foot.
  [-16.6, -23.9, 0.95, 4, 0.95], [-17.1, -22.1, 1.1, 2, 0.88], [-17.6, -20.15, 1.0, 5, 0.96], [-17.1, -18.2, 1.15, 0, 0.92], [-16.95, -16.0, 1.06, 1, 0.96], [-16.4, -14.2, 1.1, 3, 0.92],
  [-14.8, -13.3, 1.0, 5, 0.98], [-12.7, -13.1, 0.99, 2, 0.96], [-10.65, -12.8, 1.02, 4, 0.94],
  // The plateau behind the side path.
  [14.6, -11.8, 0.96, 1, 1], [16.0, -13.8, 0.98, 5, 0.94], [18.02, -14.55, 1.06, 3, 0.92], [20.9, -15.6, 1.06, 1, 0.9], [22.3, -16.6, 0.82, 4, 1.02], [30.5, -23.0, 0.94, 5, 0.95],
  // The end of the shelf over the gorge, behind the visitor who looks into it.
  [39.0, -24.6, 1.0, 1, 0.94],
  // At the corner of the left wall, and beside the tall slab behind the side path.
  [-8.5, -11.9, 1.05, 1, 0.92], [24.8, -17.8, 0.8, 2, 1.04],
  // On the crest at both sides of the overlook, before hollows too steep to climb out of.
  [-9.2, -26.7, 0.96, 5, 0.96], [-11.0, -26.9, 0.94, 4, 0.98], [8.9, -28.0, 0.94, 3, 1.02], [20.2, -28.6, 0.9, 5, 0.98], [-13.9, -26.4, 0.88, 1, 1],
  // Beside the low rock at the north end of the slab behind the side path.
  [29.6, -21.8, 0.86, 4, 1.02],
  // At the tip of the shelf over the gorge, where a narrow ridge runs on down.
  [39.32, -42.95, 0.8, 2, 1.0],
];
/** Where those rocks and the caprock beside them end the walk before the brink does: x from and to, and z. */
const SHUT = [[-12.7, -8.4, -26.9], [8.3, 11.2, -27.5], [19.2, 21.2, -28.4], [25.3, 27.3, -31.5]];
/** Rocks at hand that stood knee-high, and stopped the visitor as a wall does. They are as tall as they are wide: x, z, height. */
const TALLER = [[-3.6, -13.4, 1.04], [3.9, -12.9, 1.0], [-12.2, -15.1, 1.1], [26.4, -27.6, 1.26], [19.4, -15.2, 0.95], [39.4, -26.6, 1.12], [29.6, -24.0, 1.2], [9.6, -14.6, 1.1], [28.9, -20.9, 1.1], [-11.7, -13.1, 1.35]];
{
  const r = rng(6202);
  for (const [x, z, size, shape, high] of EDGE_ROCKS) {
    const b = { ...stretch({ x, z, r: size, shape }, r), sy: high, edge: true };
    BOULDERS.push(b);
    const reach = size * 1.95;
    loose.add(b, x - reach, x + reach, z - reach, z + reach);
  }
  for (const [x, z, high] of TALLER) BOULDERS.find((b) => dist(b.x - x, b.z - z) < 0.1).sy = high;
}

/** Column-major matrix of a stretched rock: scale, turn, then lean. */
export function pose(b, y) {
  const ca = Math.cos(b.lean);
  const sa = Math.sin(b.lean);
  const c = Math.cos(b.tilt);
  const s = Math.sin(b.tilt);
  const k = 1 - c;
  const cy = Math.cos(b.yaw);
  const sy = Math.sin(b.yaw);
  const r = [[c + k * ca * ca, -s * sa, k * ca * sa], [s * sa, c, -s * ca], [k * ca * sa, s * ca, c + k * sa * sa]];
  const m = new Float64Array(16);
  for (let i = 0; i < 3; i++) {
    m[i] = (r[i][0] * cy - r[i][2] * sy) * b.r * b.sx;
    m[4 + i] = r[i][1] * b.r * b.sy;
    m[8 + i] = (r[i][0] * sy + r[i][2] * cy) * b.r * b.sz;
  }
  m[12] = b.x;
  m[13] = y;
  m[14] = b.z;
  m[15] = 1;
  return m;
}

/** The widest points of each boulder shape at four heights, one for each 30 degrees, from the mesh that rockGeometry.js draws. */
const FOOTPRINTS = [
  [[0.74, -0.13, -0.13], [0.5, -0.15, 0.58], [0.38, -0.12, 0.68], [-0.15, -0.11, 0.8], [-0.32, -0.13, 0.75], [-0.54, -0.14, 0.48], [-0.75, -0.16, -0.19], [-0.34, -0.14, -0.71], [0.02, 0.05, -0.78], [0.34, -0.11, -0.66], [0.71, -0.14, -0.25], [0.64, 0.01, -0.23], [0.44, 0.02, 0.47], [0.18, 0.01, 0.67], [-0.15, 0.02, 0.75], [-0.5, 0, 0.49], [-0.69, 0, -0.11], [-0.65, 0.01, -0.3], [-0.1, 0.05, -0.77], [0.08, 0.05, -0.76], [0.63, 0.01, -0.25], [0.53, 0.22, -0.19], [0.49, 0.16, 0.08], [0, 0.3, 0.6], [-0.15, 0.18, 0.69], [-0.64, 0.24, 0.24], [-0.65, 0.27, 0.17], [-0.61, 0.31, -0.1], [0, 0.15, -0.76], [0.09, 0.24, -0.72], [0.49, 0.15, -0.44], [0.44, 0.31, -0.23], [0.05, 0.35, 0.57], [-0.16, 0.43, 0.65], [-0.61, 0.31, 0.19], [-0.62, 0.31, -0.06], [-0.23, 0.31, -0.55], [0.06, 0.3, -0.68], [0.24, 0.31, -0.59], [0.29, 0.33, -0.54]], // 0
  [[0.79, -0.14, -0.09], [0.73, -0.16, 0.44], [0.13, -0.13, 0.86], [-0.28, -0.12, 0.71], [-0.8, -0.14, 0.21], [-0.63, -0.13, -0.36], [-0.24, -0.15, -0.81], [-0.01, -0.1, -0.83], [0.34, 0.06, -0.69], [0.74, -0.14, -0.2], [0.69, 0.02, -0.05], [0.4, 0.05, 0.56], [0.29, 0.01, 0.64], [-0.32, 0.02, 0.63], [-0.6, 0.02, 0.35], [-0.75, 0.02, -0.09], [-0.71, 0.01, -0.15], [-0.25, 0.01, -0.68], [0.1, 0.04, -0.79], [0.44, 0.09, -0.55], [0.53, 0.16, -0.18], [0.46, 0.16, 0.36], [0.36, 0.17, 0.49], [0.27, 0.15, 0.5], [-0.47, 0.16, 0.47], [-0.52, 0.17, 0.39], [-0.64, 0.16, -0.09], [-0.63, 0.15, -0.16], [0.07, 0.17, -0.69], [0.19, 0.17, -0.7], [0.31, 0.15, -0.65], [0.38, 0.16, -0.58], [0.38, 0.31, -0.11], [0.29, 0.33, 0.43], [0.25, 0.35, 0.46], [0.15, 0.36, 0.48], [-0.32, 0.41, 0.36], [-0.42, 0.31, -0.2], [0.02, 0.31, -0.4], [0.22, 0.33, -0.32], [0.37, 0.31, -0.16]], // 1
  [[0.77, 0.07, 0.04], [0.64, -0.1, 0.56], [0.32, -0.16, 0.82], [0.14, -0.15, 0.86], [-0.6, -0.14, 0.67], [-0.83, -0.11, -0.09], [-0.78, -0.13, -0.3], [-0.64, -0.12, -0.47], [0.43, -0.12, -0.6], [0.63, -0.16, -0.34], [0.7, 0.03, 0.4], [0.31, 0.01, 0.72], [0.04, 0.01, 0.79], [-0.21, 0.02, 0.78], [-0.7, 0.04, 0.38], [-0.81, 0.05, -0.03], [-0.45, 0.03, -0.5], [-0.14, 0.19, -0.57], [0.34, 0.2, -0.47], [0.67, 0.08, -0.2], [0.73, 0.18, 0.12], [0.64, 0.17, 0.47], [-0.07, 0.16, 0.68], [-0.5, 0.16, 0.5], [-0.56, 0.2, 0.42], [-0.72, 0.16, 0.06], [-0.72, 0.19, 0.04], [-0.3, 0.15, -0.53], [0.68, 0.15, -0.12], [0.61, 0.31, 0.19], [0.18, 0.31, 0.61], [-0.06, 0.31, 0.66], [-0.45, 0.34, 0.51], [-0.5, 0.33, 0.45], [-0.59, 0.31, 0.23], [-0.49, 0.3, -0.05], [-0.16, 0.46, -0.52], [-0.12, 0.39, -0.53], [0.31, 0.31, -0.39]], // 2
  [[0.62, -0.16, -0.23], [0.57, -0.12, 0.18], [0.08, -0.12, 0.82], [-0.44, -0.12, 0.66], [-0.47, -0.14, 0.62], [-0.71, -0.14, 0.13], [-0.58, -0.14, -0.64], [-0.46, -0.16, -0.75], [-0.19, -0.13, -0.83], [0.11, -0.15, -0.78], [0.49, -0.15, -0.51], [0.5, 0.23, 0.03], [0.49, 0.22, 0.18], [-0.03, 0.04, 0.71], [-0.07, 0.01, 0.72], [-0.44, 0.01, 0.57], [-0.57, 0.01, 0.2], [-0.51, 0.03, -0.4], [-0.08, 0.02, -0.66], [0.18, 0.12, -0.69], [0.23, 0.18, -0.67], [0.4, 0.03, -0.52], [0.3, 0.21, 0.37], [-0.11, 0.15, 0.59], [-0.37, 0.15, 0.51], [-0.51, 0.17, -0.24], [-0.49, 0.22, -0.28], [-0.21, 0.37, -0.54], [0.25, 0.16, -0.66], [0.45, 0.31, -0.01], [0.43, 0.31, 0.18], [0.36, 0.31, 0.29], [-0.09, 0.42, 0.33], [-0.37, 0.31, 0.3], [-0.4, 0.31, 0.23], [-0.29, 0.54, -0.42], [0.08, 0.32, -0.66], [0.33, 0.4, -0.41]], // 3
  [[0.71, -0.14, -0.18], [0.69, -0.15, 0.27], [0.33, -0.13, 0.8], [0.3, -0.14, 0.81], [-0.3, 0.04, 0.64], [-0.71, -0.15, 0.34], [-0.75, 0.15, 0.24], [-0.59, -0.12, -0.59], [-0.24, -0.14, -0.73], [0.45, -0.1, -0.65], [0.63, 0.22, -0.38], [0.66, 0.05, -0.18], [0.55, 0.15, 0.46], [0.38, 0.03, 0.68], [-0.01, 0.01, 0.76], [-0.74, 0.17, 0.25], [-0.65, 0.09, -0.45], [-0.43, 0.01, -0.67], [-0.2, 0.16, -0.7], [0.46, 0.02, -0.56], [0.66, 0.17, -0.23], [0.5, 0.16, 0.53], [-0.11, 0.15, 0.71], [-0.25, 0.19, 0.63], [-0.64, 0.17, -0.43], [-0.37, 0.16, -0.66], [0.43, 0.17, -0.55], [0.61, 0.31, -0.37], [0.59, 0.31, 0.21], [0.35, 0.31, 0.53], [-0.35, 0.32, 0.46], [-0.55, 0.3, 0.21], [-0.6, 0.35, -0.04], [-0.31, 0.31, -0.59], [-0.26, 0.3, -0.62], [0.03, 0.34, -0.64], [0.53, 0.3, -0.44]], // 4
  [[0.77, -0.16, 0.06], [0.73, -0.15, 0.35], [0.39, -0.1, 0.79], [-0.03, -0.15, 0.85], [-0.36, -0.09, 0.77], [-0.51, -0.13, 0.6], [-0.73, -0.11, -0.11], [-0.68, -0.14, -0.28], [-0.17, -0.13, -0.78], [0.06, -0.1, -0.85], [0.34, -0.11, -0.8], [0.63, -0.15, -0.5], [0.72, 0, -0.04], [0.47, 0, 0.58], [0.38, 0.36, 0.68], [-0.33, 0.01, 0.75], [-0.48, 0.03, 0.59], [-0.72, 0.03, 0.02], [-0.54, 0.26, -0.41], [-0.19, 0.27, -0.68], [0.01, 0, -0.74], [0.38, 0.17, -0.68], [0.66, 0.02, -0.31], [0.54, 0.37, 0.09], [-0.46, 0.18, 0.52], [-0.59, 0.15, 0.35], [-0.63, 0.16, 0.12], [-0.07, 0.21, -0.69], [0.45, 0.29, -0.61], [-0.18, 0.35, 0.61], [-0.5, 0.3, 0.37], [-0.59, 0.36, 0.05], [-0.51, 0.32, -0.37], [-0.2, 0.3, -0.66], [0.41, 0.32, -0.65], [0.47, 0.33, -0.55]], // 5
];
/** Convex outline of [x, z] points, as `section` gives it. */
function hull(points) {
  const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (list) => {
    const h = [];
    for (const q of list) {
      while (h.length > 1 && (h[h.length - 1][0] - h[h.length - 2][0]) * (q[1] - h[h.length - 2][1]) <= (h[h.length - 1][1] - h[h.length - 2][1]) * (q[0] - h[h.length - 2][0])) h.pop();
      h.push(q);
    }
    return h.slice(0, -1);
  };
  const ring = [...half(p), ...half(p.reverse())];
  const sides = ring.map(([ax, az], i) => {
    const [bx, bz] = ring[(i + 1) % ring.length];
    const l = dist(bx - ax, bz - az);
    return [(bz - az) / l, (ax - bx) / l, ((bz - az) * ax - (bx - ax) * az) / l];
  });
  return { ring, sides };
}
/**
 * Every megablock that stands on the ground, in the order of FEET: its widest places from the dust to 2 m
 * over it, x and z.
 * They come from the mesh that rockGeometry.js draws, which lies up to 1.3 m inside the planes of the block.
 */
const SLAB_OUTLINES = [
  [[-3.47, 15.18], [-3.5, 15.31], [-4.32, 16.87], [-4.95, 17.73], [-6.02, 18.52], [-6.94, 18.84], [-8.48, 19.17], [-9.68, 19.14], [-10.19, 18.93], [-10.57, 18.65], [-11.94, 17.07], [-11.79, 13.38], [-11.38, 12.46], [-10.61, 11.45], [-10.28, 11.23], [-10.04, 11.11], [-9.75, 11.09], [-6.82, 11.56], [-4.78, 12.54], [-3.67, 14.42], [-3.47, 15.05]],
  [[-3.61, 9.95], [-3.67, 10.55], [-4.8, 11.78], [-5.97, 12.64], [-6.86, 13.05], [-10.31, 11.77], [-10.38, 11.71], [-11, 9.55], [-11.17, 8.88], [-10.62, 5.72], [-10.3, 5.5], [-6.15, 4.92], [-5.71, 5.16], [-4.18, 6.18], [-4.15, 6.21], [-4.14, 6.25]],
  [[-3.94, 1.4], [-5.78, 5.84], [-5.84, 5.93], [-6.09, 6.15], [-6.13, 6.17], [-8.71, 6.37], [-9.42, 6.22], [-10.55, 5.76], [-11.21, 5.33], [-11.84, 2.06], [-11.72, 0.6], [-11.7, 0.55], [-10.21, -0.58], [-9.47, -0.67], [-6.37, -0.28], [-4.29, 0.71], [-4.06, 1.04]],
  [[-3.66, -3.38], [-3.89, -0.82], [-3.92, -0.77], [-4.25, -0.41], [-5.06, 0.31], [-6.73, 1.01], [-9.75, 0.56], [-10.32, 0.17], [-11.02, -0.78], [-11.59, -2.97], [-11.17, -4.81], [-10.24, -5.93], [-10.14, -6.02], [-6.31, -6.23], [-6.17, -6.21], [-5, -5.8], [-4.82, -5.65], [-3.98, -4.36]],
  [[-1.96, -10.33], [-2.75, -6.66], [-3.16, -5.95], [-3.59, -5.29], [-3.6, -5.29], [-4.98, -5.22], [-6.46, -5.98], [-7.74, -6.73], [-8, -7.03], [-8.77, -9.05], [-8.82, -9.39], [-8.81, -9.74], [-8.66, -10.1], [-8.19, -10.8], [-6.69, -12.14], [-3.59, -12.18], [-3.35, -12.14], [-2.75, -11.95], [-1.98, -10.48]],
  [[-8.92, 11.22], [-11.16, 14.4], [-12.93, 15.7], [-12.99, 15.71], [-15.31, 15.48], [-15.88, 15.01], [-17.21, 12.97], [-17.22, 12.91], [-17.21, 12.79], [-14.79, 7.32], [-13.86, 6.96], [-13.7, 6.96], [-11.64, 7.63], [-10.16, 8.59]],
  [[-9.83, 4.87], [-9.84, 5.44], [-11.26, 7], [-11.81, 7.38], [-13.54, 8.03], [-13.67, 8.04], [-15.47, 7.3], [-15.61, 7.21], [-15.92, 6.76], [-17.52, 3.24], [-17.12, 2.48], [-15.82, 0.98], [-15.53, 0.75], [-12.69, 0.25], [-12.67, 0.26], [-11.18, 1.16], [-10.87, 1.59]],
  [[-8.79, -4.36], [-9.95, -0.98], [-10.24, -0.62], [-11.35, 0.09], [-12.13, 0.31], [-13.25, 0.45], [-14.82, -0.45], [-15.99, -1.2], [-16.21, -2.63], [-15.45, -5.61], [-15.09, -6.59], [-13.56, -7.3], [-10.11, -6.28], [-8.88, -5.13], [-8.84, -5.05]],
  [[12.58, 14.93], [12.41, 17.05], [12.08, 17.87], [11.57, 18.58], [11.07, 18.95], [8.07, 20.31], [7.66, 20.33], [5.17, 19.29], [4.03, 16.96], [3.97, 14.53], [4.46, 12.21], [4.47, 12.2], [5.12, 11.84], [10.3, 11.71], [10.69, 11.79], [10.79, 11.83]],
  [[11.91, 8.95], [11.86, 9.61], [10.55, 12.81], [10.46, 12.85], [5.15, 13.64], [4.03, 12.7], [3.59, 11.98], [3.27, 11.3], [2.88, 8.1], [2.99, 7.45], [3.34, 6.7], [4.66, 5.27], [4.82, 5.15], [4.88, 5.14], [6.23, 5.1], [7.82, 5.37], [9.73, 5.94], [11.43, 8.06]],
  [[12.97, 2.08], [12.94, 2.2], [11.92, 5.27], [9.3, 7.25], [4.89, 6.09], [4.62, 5.99], [4.33, 5.75], [4.07, 5.41], [3.33, 3.65], [2.99, 2.13], [3.08, 1.38], [3.44, 0.71], [4.67, -1.07], [4.87, -1.27], [9.87, -1.67], [10.42, -1.65], [12.14, -0.7], [12.45, -0.51], [12.54, -0.22]],
  [[11.66, -1.77], [11.64, -1.61], [11.26, -0.82], [11.09, -0.6], [10.91, -0.47], [9.56, -0.03], [5.72, 0.04], [5.04, 0.03], [3.92, -0.91], [3.48, -1.39], [3.3, -5.29], [3.37, -5.71], [3.4, -5.8], [3.92, -6.53], [4.86, -7.37], [4.95, -7.43], [5.14, -7.47], [9.76, -7.07], [10.44, -6.73], [10.56, -6.67], [10.6, -6.62], [11.49, -4.68]],
  [[10.45, -6.79], [10.14, -5.88], [8.91, -5.64], [4.96, -6.05], [4.03, -7.18], [3.99, -8.46], [4.46, -10.34], [4.53, -10.45], [7.37, -11.98], [8.07, -11.99], [8.25, -11.95], [9.47, -11.39], [9.59, -11.31], [9.64, -11.23], [10.21, -10.07]],
  [[18.15, 11.35], [15.79, 15.96], [15.76, 16], [13.26, 16.41], [13.09, 16.4], [12.6, 16.13], [11.49, 15.28], [9.92, 13.05], [9.71, 12.63], [9.71, 12.61], [9.89, 11.41], [9.93, 11.29], [11.62, 9.18], [12.62, 8.72], [15.1, 8.06], [16.02, 8.22], [16.47, 8.43], [16.68, 8.58], [17.18, 9.14]],
  [[18.18, 4.04], [18.06, 5.4], [17.91, 5.8], [16.79, 7.35], [16.5, 7.62], [15.69, 7.94], [15.05, 7.98], [12.78, 7.67], [11.97, 7.4], [11.89, 7.32], [10.9, 5.23], [10.85, 5.02], [11.1, 4.05], [11.96, 1.54], [12, 1.48], [12.2, 1.29], [14.32, 0.87], [14.64, 0.87], [16.09, 1.36], [16.87, 1.9], [18.04, 3.13], [18.07, 3.2]],
  [[16.7, -4.47], [16.69, -3.81], [15.48, -1.61], [15.32, -1.39], [13.83, -0.38], [11.63, -0.47], [10.26, -1.75], [9.38, -6.05], [9.5, -6.28], [11.04, -7.4], [11.76, -7.78], [14.32, -7.25], [15.91, -6.73], [16.58, -5.35]],
  [[0.65, 21.84], [0.48, 23.93], [0.41, 23.99], [-7.07, 24], [-7.16, 23.89], [-7.53, 23.08], [-7.61, 22.01], [-7.6, 21.23], [-6.93, 19.98], [-6.65, 19.78], [-5.35, 19.23], [-4.53, 19.12], [-1.98, 19.52], [-1.75, 19.59], [0.29, 21.41], [0.64, 21.78]],
  [[6.93, 21.99], [6.92, 22.83], [6.58, 23.9], [6.52, 23.99], [5.5, 24], [-0.53, 23.98], [-0.69, 21.27], [-0.46, 20.82], [0.26, 20.28], [3.04, 19.42], [3.15, 19.41], [5.45, 19.65], [5.61, 19.7], [6.75, 21.18], [6.81, 21.31]],
  [[35.19, -31.18], [35.18, -31.11], [34.93, -30.57], [34.89, -30.53], [34.88, -30.51], [29.82, -28.15], [29.65, -28.2], [27.13, -30.67], [26.98, -30.86], [26.67, -33.99], [26.87, -35.2], [26.99, -35.45], [29.14, -37.43], [30.58, -37.35], [32.43, -36.64], [33.08, -36.19], [33.15, -36.11], [35.19, -31.21]],
  [[37.98, -24.73], [37.93, -23.73], [37.85, -23.55], [37.82, -23.51], [37.01, -22.81], [34.27, -21.47], [31.76, -22.6], [31.18, -23.14], [31.15, -23.18], [31.12, -23.22], [30.99, -25.84], [31.05, -25.97], [31.79, -26.56], [35.53, -28.32], [36.07, -28.41], [36.7, -27.74], [37.81, -25.47]],
  [[38.09, -18.08], [37.92, -17.14], [37.89, -17.07], [37.64, -16.77], [37.03, -16.2], [35.7, -15.86], [34.76, -16.08], [34.29, -16.39], [33.57, -17.19], [32.82, -18.74], [32.84, -18.96], [37.24, -21.74], [37.82, -20.27]],
  [[-4.56, -24.94], [-4.65, -24.36], [-4.92, -23.67], [-5.27, -23.27], [-5.33, -23.23], [-5.47, -23.17], [-7.27, -23.63], [-7.3, -23.67], [-7.97, -24.95], [-7.99, -25.51], [-7.95, -25.69], [-7.93, -25.73], [-7.85, -25.84], [-7.7, -25.97], [-7.64, -25.98], [-5.98, -25.94], [-4.96, -25.49], [-4.72, -25.3], [-4.65, -25.21], [-4.56, -24.98]],
  [[8.46, -24.43], [8.33, -23.85], [8.32, -23.81], [8.22, -23.66], [6.95, -23.04], [5.95, -22.94], [5.22, -24.65], [5.21, -24.69], [5.57, -25.45], [5.62, -25.5], [7.56, -26.35], [7.59, -26.34], [8.13, -25.89], [8.15, -25.85], [8.38, -25.34]],
  [[11.31, -26.62], [11.18, -25.58], [11.03, -25.17], [10.99, -25.12], [10.07, -24.7], [9.91, -24.68], [9.11, -25.06], [8.66, -25.42], [8.4, -25.72], [8.38, -25.79], [8.34, -26.64], [8.34, -26.7], [8.39, -26.84], [8.46, -26.91], [9.54, -27.7], [10.05, -27.62], [10.59, -27.38], [10.91, -27.12], [11.27, -26.71]],
  [[-3.71, -30.45], [-4.72, -29.14], [-4.92, -28.97], [-6.08, -28.53], [-7.4, -28.47], [-7.55, -28.5], [-7.94, -28.64], [-8.37, -28.97], [-8.49, -29.12], [-8.73, -29.61], [-8.73, -29.72], [-8.64, -31.12], [-8.18, -32.26], [-7.59, -33.11], [-7.18, -33.42], [-6.61, -33.42], [-6.6, -33.42], [-3.97, -32.34], [-3.94, -32.27]],
  [[9.45, -30.61], [9.44, -30.5], [8.59, -29.24], [6.69, -28.86], [4.92, -29.14], [4.41, -29.36], [3.87, -29.9], [3.37, -30.51], [3.4, -30.67], [3.86, -31.96], [4.58, -32.78], [6.96, -33.9], [7.13, -33.93], [7.61, -33.83], [7.95, -33.71], [8.39, -33.32], [9.32, -32.21], [9.37, -32.06]],
  [[20.51, 9.35], [20.48, 9.46], [20.24, 10.36], [18.92, 11.94], [18.51, 12.16], [18.46, 12.17], [17.19, 12.04], [16.93, 11.93], [16.92, 11.92], [16.29, 10.48], [16.11, 9.45], [16.25, 8.67], [16.76, 7.34], [16.95, 7.22], [17.05, 7.19], [19.3, 7.5], [19.77, 7.73], [20.41, 8.54]],
  [[20.16, 1.55], [20.03, 2.92], [19.54, 3.48], [19.48, 3.54], [19.43, 3.55], [18.4, 3.4], [17.9, 3.21], [17.87, 3.19], [16.77, 1.3], [16.74, 1.24], [16.62, 0.53], [16.63, 0.49], [17.32, -0.64], [17.5, -0.77], [18.69, -0.93], [19.36, -0.82], [19.46, -0.76], [19.58, -0.61], [19.85, 0.02]],
  [[19.06, -4.31], [19, -4.19], [18.05, -3.52], [16.25, -2.95], [16.05, -3.02], [15.37, -4.19], [15.27, -5.38], [15.35, -5.98], [15.41, -6.04], [15.63, -6.2], [16.83, -6.7], [16.97, -6.69], [17.64, -6.36], [18.42, -5.66], [18.95, -5.06], [18.98, -5.01]],
  [[14.22, -9.72], [14.09, -8.93], [14.07, -8.85], [13.5, -8.27], [12.86, -7.76], [11.6, -7.8], [10.51, -8.26], [9.99, -8.98], [9.98, -9.03], [10.06, -9.21], [10.95, -10.49], [11.09, -10.59], [12.96, -11.35], [13.55, -11.31], [13.91, -11.15], [13.97, -11.06]],
  [[-15.34, 6.5], [-15.45, 8.37], [-15.85, 8.82], [-16.22, 9.11], [-17.77, 9.8], [-17.89, 9.82], [-18.43, 9.18], [-18.79, 8.15], [-18.19, 5.12], [-17.92, 4.98], [-17.87, 4.98], [-15.83, 5.39], [-15.79, 5.41], [-15.38, 6.35]],
  [[-14.23, -4.21], [-14.25, -4.1], [-14.42, -3.76], [-14.44, -3.74], [-15.69, -2.69], [-16.37, -2.7], [-17.6, -3.59], [-18.13, -4.56], [-18.19, -5.19], [-18.15, -5.44], [-17.88, -6.01], [-16.75, -6.54], [-16.43, -6.59], [-15.82, -6.5], [-15.54, -6.42], [-14.35, -4.48]],
  [[15.48, -26.24], [15.48, -26.22], [15.25, -25.83], [14.98, -25.46], [14.69, -25.23], [14.56, -25.2], [14.1, -25.28], [12.55, -25.81], [12.22, -26.14], [12.2, -26.17], [12.18, -26.22], [12.12, -26.83], [12.22, -27.64], [12.55, -27.92], [12.68, -27.95], [13.87, -27.84], [14.83, -27.4], [15.17, -27.19], [15.18, -27.17]],
  [[20.4, -27.09], [20.37, -26.53], [20.36, -26.51], [20.33, -26.47], [19.87, -26.16], [18.82, -25.71], [18.36, -25.66], [18.08, -25.79], [17.7, -26.06], [17.07, -26.74], [16.93, -27.16], [16.91, -27.21], [17.08, -27.9], [17.45, -28.98], [17.48, -29.04], [17.51, -29.06], [17.62, -29.12], [19.04, -28.96], [19.59, -28.77], [19.82, -28.55], [20.04, -28.29], [20.39, -27.19]],
  [[24.51, -30.39], [24.41, -29.01], [23.61, -27.91], [23.56, -27.9], [23.33, -27.84], [22.98, -27.93], [22.56, -28.13], [21.38, -29.05], [21.25, -29.2], [21.05, -29.63], [21.45, -31.8], [22.34, -31.99], [22.35, -31.99], [23.36, -31.61], [24.42, -30.8], [24.48, -30.72], [24.49, -30.7]],
  [[16.48, -16.39], [16.46, -16.29], [16.45, -16.26], [15.83, -15.58], [15.75, -15.52], [14.18, -15.47], [14.14, -15.48], [13.53, -15.75], [13.01, -16.21], [12.96, -16.26], [12.95, -16.27], [12.99, -16.66], [13.4, -17.55], [13.54, -17.78], [14.69, -18.59], [15.05, -18.75], [15.1, -18.74], [16.02, -18.47], [16.18, -18.15]],
  [[22.24, -18.83], [22.23, -17.95], [22.09, -17.63], [21.74, -17.24], [21.72, -17.23], [21.24, -17.01], [20.31, -16.97], [19.88, -16.99], [19.82, -17.04], [19.24, -17.95], [19.18, -18.13], [19.07, -18.64], [19.07, -18.69], [19.32, -19.47], [19.47, -19.65], [19.8, -19.87], [20.2, -19.99], [20.31, -20], [20.66, -19.97], [21.89, -19.29], [22.2, -19.07]],
  [[28.26, -20.34], [27.76, -18.84], [27.58, -18.66], [27.57, -18.64], [26.31, -18.1], [26.25, -18.09], [25.73, -18.15], [25.69, -18.17], [24.65, -19.27], [24.51, -19.63], [24.5, -19.77], [24.52, -19.93], [24.75, -20.75], [24.77, -20.79], [26.54, -21.54], [26.72, -21.55], [27.48, -21.43], [27.59, -21.4], [27.83, -21.22], [27.98, -20.99]],
  [[60.34, -47.47], [59.1, -41.61], [58.26, -38.9], [48.29, -31.6], [47.84, -31.72], [40.37, -33.77], [40.29, -33.82], [40.09, -34.04], [39.72, -34.73], [39.48, -36.46], [39.58, -37.29], [40.62, -38.63], [52.85, -47.78], [56.06, -49.52], [57.27, -49.46], [60.26, -48.51]],
  [[60.66, -32.06], [60.35, -28.93], [59.94, -27.72], [59.51, -27.2], [54.08, -23.97], [49.42, -21.86], [45.65, -23.48], [43.11, -24.99], [42.96, -25.24], [42.3, -26.94], [42.47, -27.76], [43.38, -30.07], [45.66, -33.74], [56.8, -44.29], [57.81, -44.52], [59.23, -42.44], [59.45, -41.86]],
  [[-7.42, -40.39], [-8.56, -37.18], [-9.49, -35.8], [-12.27, -34.96], [-12.97, -34.82], [-13.8, -34.93], [-15.59, -35.74], [-16.49, -36.44], [-17.64, -37.89], [-17.66, -37.93], [-18.1, -40.82], [-18.06, -41.08], [-17.8, -41.92], [-15.66, -44.78], [-15.27, -45.01], [-15.07, -45.1], [-14.6, -45.11], [-13.01, -45.09], [-12.29, -44.74], [-7.76, -41.53], [-7.55, -41.15]],
  [[-4.96, -42.25], [-5.33, -41.56], [-5.41, -41.44], [-8.05, -40.4], [-8.79, -40.48], [-13.47, -43.19], [-14.32, -44.27], [-14.02, -46.52], [-13.67, -47.29], [-11.6, -48.69], [-8.72, -50.19], [-8.31, -50.02], [-6.41, -48.4], [-6.14, -47.95], [-5.38, -46.5]],
  [[15.52, -40.61], [15.41, -39.01], [14.09, -36.08], [13.68, -35.71], [8.66, -35.23], [7.78, -35.56], [7.46, -35.83], [7.19, -36.16], [6.1, -38.78], [6.1, -38.9], [6.3, -40.42], [6.56, -41.15], [7.33, -41.88], [7.73, -42.06], [9.19, -42.4], [15.28, -41.16], [15.49, -40.86]],
  [[18.21, -44.7], [18.14, -43.2], [17.44, -41.65], [17.02, -41.14], [15.61, -40.14], [15.53, -40.1], [14.61, -39.93], [12.9, -40.09], [10.36, -40.95], [9.57, -41.51], [9.33, -41.96], [8.94, -47.06], [9.11, -48.04], [9.23, -48.33], [9.39, -48.57], [10.52, -49.45], [12.12, -50.01], [12.75, -50.08], [14.38, -49.89], [15.71, -49.19], [17.33, -47.96], [17.88, -46.91]],
  [[12.4, -43.36], [11.1, -41.45], [9.58, -40.69], [6.56, -41.16], [5.83, -41.45], [5.71, -41.53], [4.9, -44.95], [5.5, -46.93], [6.59, -48.17], [6.87, -48.29], [9.05, -48.64], [10.55, -48.48], [10.88, -47.99], [12.26, -45.4]],
  [[-2.75, -34.07], [-2.8, -33.53], [-2.82, -33.45], [-3.78, -32.27], [-4.76, -31.4], [-4.85, -31.36], [-4.88, -31.35], [-6.58, -32.26], [-7.44, -34.12], [-7.52, -34.68], [-7.51, -34.69], [-6.06, -35.66], [-5.96, -35.69], [-5.58, -35.75], [-4.88, -35.69], [-2.97, -34.92], [-2.84, -34.8]],
  [[7.45, -33.79], [7.32, -33], [7.22, -32.82], [5, -31.83], [4.73, -31.88], [3.95, -32.44], [3, -34.62], [3.01, -34.67], [3.03, -34.69], [4.4, -35.78], [4.46, -35.8], [6.46, -36.06], [6.49, -36.05], [6.76, -35.94], [7.26, -35.18]],
];
/** The outlines of all that stops the visitor. */
const solids = new Cells();
/** Room between a rock and the middle of the visitor. */
const ELBOW = 0.26;
for (const ring of SLAB_OUTLINES) {
  const cut = hull(ring);
  solids.addRing(cut, cut.ring, ELBOW + 0.1);
}
/**
 * The feet of the Apollo reflector and gnomon, round their middle: x, z, then the points. The places are those of
 * HARDWARE in rockGeometry.js, which imports this file, so they must be kept the same by hand.
 */
const HARDWARE_FEET = [
  [4.75, -16.5, [[0.38, 0.3], [0.38, 0.32], [0.32, 0.38], [0.31, 0.39], [-0.45, 0.18], [-0.47, 0.16], [-0.47, 0.12], [0.08, -0.48], [0.11, -0.49], [0.14, -0.46]]],
  [3.5, -16.2, [[0.16, -0.18], [0.11, 0.22], [0.08, 0.23], [-0.24, -0.01], [-0.25, -0.05], [0.13, -0.21], [0.16, -0.2]]],
];
/** A rock lower than the knee does not stop the visitor, who steps over it: its height is 0.86 of `r * sy`. */
const KNEE = 0.54;
/** Every loose thing that stops the visitor: its middle, its outline `cut`, and `r`, the farthest place where it still stops one. */
export const COLLIDERS = [
  ...BOULDERS.filter((b) => b.r * b.sy >= KNEE && walkDistance(b.x, b.z) < 9).map((b) => {
    const m = pose(b, terrainHeight(b.x, b.z) + 0.13 * b.r * b.sy); // As rockGeometry.js seats it.
    const points = FOOTPRINTS[b.shape].map(([x, y, z]) => [0, 1, 2].map((i) => m[i] * x + m[4 + i] * y + m[8 + i] * z + m[12 + i]));
    // Only what stands out of the dust counts. The dust lies high on one side of a rock on a slope.
    return { x: b.x, z: b.z, cut: hull(points.filter(([x, y, z]) => y > terrainHeight(x, z)).map(([x, , z]) => [x, z])) };
  }),
  ...HARDWARE_FEET.map(([x, z, feet]) => ({ x, z, cut: hull(feet.map(([a, b]) => [x + a, z + b])) })),
].map((c) => ({ ...c, r: Math.max(...c.cut.ring.map((p) => dist(p[0] - c.x, p[1] - c.z))) + ELBOW }));
for (const c of COLLIDERS) solids.addRing(c.cut, c.cut.ring, ELBOW + 0.1);

/** Go from a place along a level way until `stop(x, z)`, by 0.1 m, `far` metres at most. */
function march(x, z, dx, dz, far, stop) {
  let d = 0;
  while (d < far && !stop(x + dx * d, z + dz * d)) d += 0.1;
  return [x + dx * d, z + dz * d];
}
/**
 * True at a brink: the ground falls 1.7 m within 1.6 m along a way or up to 40 degrees beside it. With
 * `gentle`, also where the next step is steeper than the 38 degrees that the visitor can climb back.
 */
const atBrink = (dx, dz, gentle = false) => (x, z) => {
  const y = terrainHeight(x, z);
  if (gentle && y - terrainHeight(x + 0.4 * dx, z + 0.4 * dz) > 0.29) return true;
  for (const side of [0, -0.643, 0.643]) {
    const along = side ? 0.766 : 1;
    const [a, b] = [along * dx - side * dz, along * dz + side * dx];
    for (let d = 0.8; d <= 1.6; d += 0.4) if (terrainHeight(x + a * d, z + b * d) < y - 1.7) return true;
  }
  return false;
};
/** True a step before the sheer edge of the gorge. */
const atLip = (dx, dz, fall = 0.32) => (x, z) => terrainHeight(x, z) - terrainHeight(x + dx * 0.7, z + dz * 0.7) >= fall;

/**
 * Where the visitor stops: x, z. Every part of this line lies on a brink, inside a megablock, or on a row of rocks, so no
 * place on open ground stops a visitor. The blocks and rocks themselves stop one before the line does.
 */
let limits = null;
export function walkLimits() {
  if (limits) return limits;
  // The left wall of the cleft, the foot of the bank and the west side.
  const ring = [[-5.4, 19.4], [-5.6, -10], [-7, -10.6], EDGE_ROCKS[16].slice(0, 2)];
  for (const i of [8, 7, 6, 5, 4, 3, 2, 1, 0]) ring.push(EDGE_ROCKS[i].slice(0, 2));
  ring.push([-15.4, -25.6], EDGE_ROCKS[22].slice(0, 2), [-12.6, -26.3]); // The boulders on the crest.
  // The rim, out to the brink of the hard cap.
  const edge = [];
  for (let x = -12.5; x <= 27; x += 0.5) {
    const [, z] = march(x, crestZ(x) - 1, 0, -1, 5, atBrink(0, -1));
    edge.push([x, Math.max(z, ...SHUT.filter(([from, to]) => x > from && x < to).map((s) => s[2]))]);
  }
  const was = edge.map((p) => p[1]);
  for (let i = 1; i < edge.length - 1; i++) edge[i][1] = Math.max(was[i], (was[i - 1] + 2 * was[i] + was[i + 1]) / 4);
  // Through the left block of the split rock to the shelf beyond, which ends on the rim and on the gorge.
  ring.push(...edge, [29, -32], [32, -36]);
  for (let t = -0.4; t <= 1; t += 0.1) ring.push(march(34.2 + 4.6 * t, -37.2 - 4 * t, -0.62, -0.785, 4, atBrink(-0.62, -0.785, true)));
  for (let a = -30; a <= 5; a += 5) {
    const [dx, dz] = [Math.sin(a * DEG), -Math.cos(a * DEG)];
    ring.push(march(38.6, -41, dx, dz, 4, atBrink(dx, dz, true)));
  }
  ring.push(EDGE_ROCKS[24].slice(0, 2));
  for (let z = -42.6; z < -40.6; z += 0.4) ring.push(march(38.6, z, 1, 0, 2, atLip(1, 0)));
  for (let z = -40.5; z < -34.4; z += 0.5) ring.push(march(37.2, z, 1, 0, 4, atLip(1, 0)));
  const [mx, mz] = splitAt(6);
  for (let a = 30; a <= 115; a += 7.5) {
    const [dx, dz] = [Math.sin(a * DEG), -Math.cos(a * DEG)];
    ring.push(march(mx + dx, mz + dz, dx, dz, 4, atLip(dx, dz)));
  }
  for (let z = -28.4; z < -27.7; z += 0.5) ring.push(march(39.9, z, 1, 0, 2, atLip(1, 0, 0.7)));
  // Back through the right block, along the rocks behind the side path, and up the right wall.
  ring.push([39.4, -26.6], EDGE_ROCKS[15].slice(0, 2), [36.6, -25], [32.4, -24.6]);
  for (const p of [EDGE_ROCKS[14], EDGE_ROCKS[23], [28.9, -20.9], [26.4, -19.8], EDGE_ROCKS[17], [23.6, -17.4], EDGE_ROCKS[13], EDGE_ROCKS[12], [19.4, -15.2], EDGE_ROCKS[11], EDGE_ROCKS[10], [14.2, -13.4], EDGE_ROCKS[9]]) ring.push(p.slice(0, 2));
  ring.push([12.6, -9.6], [8, -8.4], [5.4, -6.6], [5.4, 19.4], [2.8, 21.4], [-3.4, 21.4]);
  limits = ring;
  return limits;
}

function insideArea(ring, x, z) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, az] = ring[i];
    const [bx, bz] = ring[j];
    if (az > z !== bz > z && x < ((bx - ax) * (z - az)) / (bz - az) + ax) inside = !inside;
  }
  return inside;
}

function nearestOnArea(ring, x, z) {
  let best = 1e9;
  let at = [x, z];
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, az] = ring[j];
    const ex = ring[i][0] - ax;
    const ez = ring[i][1] - az;
    const t = clamp(((x - ax) * ex + (z - az) * ez) / (ex * ex + ez * ez || 1), 0, 1);
    const d = (x - ax - t * ex) ** 2 + (z - az - t * ez) ** 2;
    if (d < best) {
      best = d;
      at = [ax + t * ex, az + t * ez];
    }
  }
  return at;
}

/** Distance from the ground of `walkArea`. 0 on it. */
export function walkDistance(x, z, ring = walkArea()) {
  if (insideArea(ring, x, z)) return 0;
  const [ax, az] = nearestOnArea(ring, x, z);
  return dist(x - ax, z - az);
}

export function clampWalk(x, z) {
  const ring = walkLimits();
  let nx = x;
  let nz = z;
  for (let pass = 0; pass < 6; pass++) {
    if (!insideArea(ring, nx, nz)) [nx, nz] = nearestOnArea(ring, nx, nz);
    let hit = false;
    for (const cut of solids.at(nx, nz) ?? []) {
      let far = -1e9;
      let side = null;
      for (const s of cut.sides) {
        const v = s[0] * nx + s[1] * nz - s[2];
        if (v > far) [far, side] = [v, s];
      }
      if (far >= ELBOW - 1e-6) continue;
      nx += side[0] * (ELBOW - far);
      nz += side[1] * (ELBOW - far);
      hit = true;
    }
    if (!hit) break;
  }
  return { x: nx, z: nz };
}

/**
 * Chipped ejecta in front of the overlook: stones with their splinters on the left, on the right and on the crest.
 * The way down the middle stays clear. All are too small to stop a visitor or to bank dust.
 */
{
  const r = rng(2901);
  for (const [x, z, size, shape] of [
    [-1.0, -24.78, 0.2, 1], [1.12, -25.22, 0.25, 3], [-0.42, -25.72, 0.21, 5], [-1.42, -25.72, 0.28, 2], [1.85, -25.95, 0.24, 0],
  ]) BOULDERS.push(stretch({ x, z, r: size, shape }, r));
  for (const [x, z, size, shape] of [
    [-0.78, -24.62, 0.08, 4], [-1.18, -25.05, 0.11, 0], [-0.93, -24.42, 0.045, 2], [0.86, -25.02, 0.09, 1], [1.38, -24.98, 0.12, 5], [1.0, -24.86, 0.05, 0],
    [-0.16, -25.58, 0.08, 0], [-0.72, -25.55, 0.11, 3], [0.66, -23.98, 0.085, 5], [-0.5, -23.74, 0.06, 1], [0.52, -23.8, 0.04, 2],
  ]) COBBLES.push(stretch({ x, z, r: size, shape }, r));
}
dressed = true;

/** Rock underfoot or at hand, for the sound of a step. */
export const onRock = (x, z) => rockiness(x, z) > 0.5 || BOULDERS.some((b) => Math.hypot(b.x - x, b.z - z) < b.r);
