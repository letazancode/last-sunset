/**
 * Procedural tileable surface textures. Pure math: runs in the bake worker.
 *
 * Every relief tile is packed as RGBA8:
 *   R, G  slope dh/dx and dh/dz over +-SLOPE_RANGE (the normal map)
 *   B     horizon toward the Sun: the tangent of the steepest nearby occluder over
 *         HORIZON_RANGE (the micro height, already solved for this Sun azimuth)
 *   A     tone times cavity occlusion, 0.5 = neutral
 *
 * The Sun stays within a degree of one azimuth for the whole eclipse, so one baked
 * horizon gives real grain and pit shadows with no ray march. For the same
 * reason tiles must never be rotated when they are drawn. They may be shifted, and they may be
 * mirrored across the Sun's azimuth: the mirror keeps every line toward the Sun, so the horizon holds.
 */
import { clamp, lerp, noise, rng, smooth } from './terrainMath.js';

export const TILE_SIZE = 1024;
export const SLOPE_RANGE = 1.27;
export const HORIZON_RANGE = 1.5;
/** The baked horizons look this way. The Sun and Earth hang 18 degrees right of -Z. */
export const SUN_AZIMUTH = (18 * Math.PI) / 180;
/** Sideways step toward +X for each step toward -Z. */
const SUN_SHEAR = Math.tan(SUN_AZIMUTH);
/** Metres covered by one tile. */
export const TILE = { fine: 1.37, mid: 11.3, rock: 1.9, macro: 63 };
/** One boot patch in metres and texels. The variants stand side by side in one texture. */
export const PRINT = { width: 0.27, length: 0.47, texW: 256, texH: 512, slope: 2, depth: 0.03, variants: 4 };

/** Add periodic gradient noise with `cells` cells per tile. */
function addNoise(out, n, cells, amp, seed) {
  const r = rng(seed);
  const gx = new Float32Array(cells * cells);
  const gz = new Float32Array(cells * cells);
  for (let i = 0; i < gx.length; i++) {
    const a = r() * Math.PI * 2;
    gx[i] = Math.cos(a) * 1.5;
    gz[i] = Math.sin(a) * 1.5;
  }
  const xi = new Int32Array(n);
  const xf = new Float32Array(n);
  const xu = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const f = ((i + 0.5) / n) * cells;
    xi[i] = Math.floor(f);
    const t = f - xi[i];
    xf[i] = t;
    xu[i] = t * t * t * (t * (t * 6 - 15) + 10);
  }
  // Blend the two lattice rows once per line. Then each texel needs only two dot products.
  const lx = new Float64Array(cells + 1);
  const lz = new Float64Array(cells + 1);
  for (let j = 0, k = 0; j < n; j++) {
    const r0 = xi[j] * cells;
    const r1 = ((xi[j] + 1) % cells) * cells;
    const dz = xf[j];
    const v = xu[j];
    for (let c = 0; c <= cells; c++) {
      const q = c === cells ? 0 : c;
      lx[c] = gx[r0 + q] * (1 - v) + gx[r1 + q] * v;
      lz[c] = gz[r0 + q] * dz * (1 - v) + gz[r1 + q] * (dz - 1) * v;
    }
    for (let i = 0; i < n; i++, k++) {
      const c = xi[i];
      const dx = xf[i];
      const a = lx[c] * dx + lz[c];
      out[k] += amp * (a + (lx[c + 1] * (dx - 1) + lz[c + 1] - a) * xu[i]);
    }
  }
}

/** Run fn(k, dx, dz) for each texel within `reach` texels of a point, wrapped. */
function stamp(n, cx, cz, reach, fn) {
  const x0 = Math.floor(cx - reach);
  const x1 = Math.ceil(cx + reach);
  const z1 = Math.ceil(cz + reach);
  if (x0 >= 0 && x1 < n && cz - reach >= 0 && z1 < n) {
    for (let z = Math.floor(cz - reach); z <= z1; z++) {
      for (let x = x0, k = z * n + x0; x <= x1; x++, k++) fn(k, x - cx, z - cz);
    }
    return;
  }
  for (let z = Math.floor(cz - reach); z <= z1; z++) {
    const row = (((z % n) + n) % n) * n;
    for (let x = x0; x <= x1; x++) fn(row + (((x % n) + n) % n), x - cx, z - cz);
  }
}

function addPits(h, n, r, count, rMin, rMax, power, ratio) {
  for (let i = 0; i < count; i++) {
    const rad = rMin + (rMax - rMin) * r() ** power;
    const age = r();
    const depth = 2 * rad * ratio * lerp(1, 0.4, age);
    const rim = depth * 0.24;
    stamp(n, r() * n, r() * n, rad * 2, (k, dx, dz) => {
      const q = Math.sqrt(dx * dx + dz * dz) / rad;
      if (q > 2) return;
      const old = -depth * Math.exp(-q * q * 2.1025) + rim * Math.exp(-(q - 1.08) * (q - 1.08) / 0.09);
      const fresh = q < 1 ? -depth + (depth + rim) * q * q : rim * (2 - q) ** 3;
      h[k] += lerp(fresh, old, 0.2 + 0.8 * age) * smooth(2, 1.6, q);
    });
  }
}

/**
 * Impact craters of all sizes. `steep` is the power of the size law: at 2 each octave of radius covers the
 * same share of the ground, and above 2 the small ones lead. Rims wander and are never true circles.
 * A fresh crater has a pale apron. Large craters keep clear of each other: shoulder to shoulder, their
 * shadows would join into a wave. Returns the craters, with `age` from 0 for a fresh one to 1.
 *
 * With a `field` the craters are of many ages, as on old ground: most are ghosts that dust has almost filled, a few are
 * crisp. They crowd where the field is high, leave bare ground where it is low, and may overlap. An even
 * spacing would draw polka dots.
 */
function addCraters(h, tone, n, r, count, rMin, rMax, ratio, steep = 2, field = null) {
  const spread = 1 - (rMin / rMax) ** steep;
  const room = field ? 0.7 : 1.5;
  const bad = (x, z, rad) => (field && field[Math.floor(z) * n + Math.floor(x)] < (r() - 0.5) * 0.9)
    || taken.some((c) => Math.hypot(gap(x, c.x), gap(z, c.z)) < room * (rad + c.rad));
  const taken = [];
  const gap = (a, b) => Math.abs(a - b - n * Math.round((a - b) / n));
  for (let i = 0; i < count; i++) {
    const rad = rMin * (1 - r() * spread) ** (-1 / steep);
    const age = field ? (r() < 0.2 ? 0.5 * r() : 1 - 0.6 * r() ** 1.4) : Math.sqrt(r());
    const depth = 2 * rad * ratio * lerp(1, field ? 0.04 : 0.12, age);
    const rim = depth * lerp(0.26, 0.12, age);
    const [a2, b2, a3, b3] = [r(), r(), r(), r()].map((v) => (v - 0.5) * 0.24);
    const pale = 0.24 * (1 - age) ** 2;
    let x = r() * n;
    let z = r() * n;
    for (let t = 0; t < 12 && bad(x, z, rad); t++) {
      x = r() * n;
      z = r() * n;
    }
    taken.push({ x, z, rad, age });
    stamp(n, x, z, rad * 2.4, (k, dx, dz) => {
      const d2 = dx * dx + dz * dz;
      if (d2 > 5.76 * rad * rad) return;
      const d = Math.sqrt(d2);
      const c = dx / (d + 1e-6);
      const s = dz / (d + 1e-6);
      const q = (d / rad) * (1 + a2 * (c * c - s * s) + b2 * 2 * c * s + a3 * c * (c * c - 3 * s * s) + b3 * s * (3 * c * c - s * s));
      if (q > 2) return;
      const old = -depth * Math.exp(-q * q * 2.1025) + rim * Math.exp(-(q - 1.08) * (q - 1.08) / 0.12);
      const fresh = q < 1 ? -depth + (depth + rim) * q * q : rim * (2 - q) ** 3;
      const edge = smooth(2, 1.5, q);
      h[k] += lerp(fresh, old, 0.2 + 0.8 * age) * edge;
      tone[k] += pale * edge;
    });
  }
  return taken;
}

/** Where craters crowd together (high) and where younger dust has covered them (low). */
function crowding(n, seed) {
  const field = new Float32Array(n * n);
  [[3, 1], [8, 0.8], [19, 0.5]].forEach(([c, a], i) => addNoise(field, n, c, a, seed + i));
  return field;
}

/** Crumbs that fresh craters threw out. They lie thickest on the rim, thin out over two radii and favour a few rays. */
function addEjecta(h, tone, n, r, craters, rMin, rMax, tall, shade) {
  for (const c of craters) {
    if (c.age > 0.5) continue;
    const many = Math.min(60, Math.round((1 - 1.6 * c.age) * (4 + (0.9 * c.rad) / rMin)));
    const ray = r() * Math.PI * 2;
    const rays = 3 + Math.floor(r() * 4);
    for (let i = 0; i < many; i++) {
      const out = r();
      const a = ray + (Math.floor(r() * rays) / rays) * Math.PI * 2 + (r() - 0.5) * lerp(2.6, 0.5, out);
      const d = c.rad * (0.94 + 1.5 * out * out);
      const rad = rMin + (rMax - rMin) * r() ** 2.4 * (1 - 0.6 * out);
      addShard(h, tone, n, r, rad, tall, shade, () => [c.x + Math.cos(a) * d, c.z + Math.sin(a) * d]);
    }
  }
}

/** One angular fragment: a cut pyramid with 5 to 6 random sides. `place` gives its middle, after the shape is drawn. */
function addShard(h, tone, n, r, rad, tall, shade, place) {
  const sides = 5 + Math.floor(r() * 2);
  const spin = r() * Math.PI * 2;
  const nx = [];
  const nz = [];
  for (let s = 0; s < sides; s++) {
    const a = spin + ((s + (r() - 0.5) * 0.7) / sides) * Math.PI * 2;
    const w = 1 / (rad * (0.7 + 0.45 * r()));
    nx.push(Math.cos(a) * w);
    nz.push(Math.sin(a) * w);
  }
  const tiltX = (r() - 0.5) * 0.5;
  const tiltZ = (r() - 0.5) * 0.5;
  const high = rad * tall * (0.55 + 0.6 * r());
  const light = shade * (r() - 0.42);
  const [cx, cz] = place();
  // 1.8 radii holds the longest corner, so no shard ends in a cut edge.
  stamp(n, cx, cz, rad * 1.8, (k, dx, dz) => {
    let q = 0;
    for (let s = 0; s < sides; s++) q = Math.max(q, dx * nx[s] + dz * nz[s]);
    if (q >= 1) return;
    const cap = Math.min(1, (1 - q) * 2.4) * high + (tiltX * dx + tiltZ * dz) * (1 - q);
    h[k] += Math.max(0, cap);
    tone[k] += light * smooth(1, 0.75, q);
  });
}

/** Angular fragments all over the tile. */
function addShards(h, tone, n, r, count, rMin, rMax, power, tall, shade) {
  const place = () => [r() * n, r() * n];
  for (let i = 0; i < count; i++) addShard(h, tone, n, r, rMin + (rMax - rMin) * r() ** power, tall, shade, place);
}

/** Fragments that lie together, as where a clod or a soft stone broke up: dense in the middle, with strays around it. */
function addClusters(h, tone, n, r, count, reach, rMin, rMax, tall, shade) {
  for (let i = 0; i < count; i++) {
    const cx = r() * n;
    const cz = r() * n;
    const wide = reach * (0.4 + 0.6 * r());
    const many = Math.round(8 + 22 * r());
    for (let j = 0; j < many; j++) {
      const out = r();
      const a = r() * Math.PI * 2;
      // The largest pieces stay nearest to the middle.
      const rad = rMin + (rMax - rMin) * r() ** 2.6 * (1 - 0.7 * out);
      addShard(h, tone, n, r, rad, tall, shade, () => [cx + Math.cos(a) * out * out * wide, cz + Math.sin(a) * out * out * wide]);
    }
  }
}

/** Glass beads and welded droplets that impacts throw out: small domes, most of them dark, a few pale. */
function addBeads(h, tone, n, r, count, rMin, rMax) {
  for (let i = 0; i < count; i++) {
    const rad = rMin + (rMax - rMin) * r() ** 2.2;
    const light = r() < 0.72 ? -0.34 * (0.5 + 0.5 * r()) : 0.3 * r();
    const pair = r() < 0.3 ? 1.1 : 0; // Some droplets welded in twos.
    const a = r() * Math.PI;
    const x = r() * n;
    const z = r() * n;
    for (let j = 0; j <= (pair ? 1 : 0); j++) {
      stamp(n, x + j * pair * rad * Math.cos(a), z + j * pair * rad * Math.sin(a), rad + 1, (k, dx, dz) => {
        const q = (dx * dx + dz * dz) / (rad * rad);
        if (q >= 1) return;
        h[k] += 0.85 * rad * Math.sqrt(1 - q);
        tone[k] += light * smooth(1, 0.6, q);
      });
    }
  }
}

/** Box mean over a square, wrapped. Both passes walk whole rows, which memory likes. */
function blur(src, n, radius) {
  const wide = 1 / (2 * radius + 1);
  const across = new Float32Array(src.length);
  const line = new Float64Array(n + 2 * radius + 1);
  for (let z = 0; z < n; z++) {
    const o = z * n;
    for (let i = 0; i < line.length; i++) line[i] = src[o + ((i - radius + n) % n)];
    let sum = 0;
    for (let i = 0; i <= 2 * radius; i++) sum += line[i];
    for (let i = 0; i < n; i++) {
      across[o + i] = sum * wide;
      sum += line[i + 2 * radius + 1] - line[i];
    }
  }
  const out = new Float32Array(src.length);
  const sums = new Float64Array(n);
  for (let z = -radius; z <= radius; z++) {
    const o = ((z + n) % n) * n;
    for (let i = 0; i < n; i++) sums[i] += across[o + i];
  }
  for (let z = 0; z < n; z++) {
    const o = z * n;
    const add = ((z + radius + 1) % n) * n;
    const drop = ((z - radius + n) % n) * n;
    for (let i = 0; i < n; i++) {
      out[o + i] = sums[i] * wide;
      sums[i] += across[add + i] - across[drop + i];
    }
  }
  return out;
}

/**
 * Tangent of the horizon toward the Sun for every texel of a periodic field. Each scan line leans
 * with the Sun's azimuth. All lines lean alike, so together they visit every texel once.
 */
function tileHorizon(h, n) {
  const out = new Float32Array(h.length);
  const sz = new Int32Array(2 * n);
  const sh = new Float32Array(2 * n);
  const perRow = 1 / Math.hypot(1, SUN_SHEAR);
  const shift = Int32Array.from({ length: 2 * n }, (_, j) => Math.round(j * SUN_SHEAR) % n);
  for (let x = 0; x < n; x++) {
    let top = -1;
    for (let j = 0; j < 2 * n; j++) {
      const k = (j % n) * n + ((x - shift[j] + n) % n);
      const y = h[k];
      while (top > 0 && (sh[top - 1] - y) * (j - sz[top]) >= (sh[top] - y) * (j - sz[top - 1])) top--;
      if (j >= n) out[k] = top >= 0 ? ((sh[top] - y) / (j - sz[top])) * perRow : 0;
      top++;
      sz[top] = j;
      sh[top] = y;
    }
  }
  return out;
}

/** Share of the soft powder swells that throws shadows. They slope as much as a low Sun, so at full height they would speckle the dust black. */
const POWDER_CAST = 0.12;

/** Lay pits and stones on the powder in `h`. Returns the relief that throws micro shadows. */
function layGrit(h, grit) {
  const caster = new Float32Array(h.length);
  for (let k = 0; k < h.length; k++) {
    caster[k] = h[k] * POWDER_CAST + grit[k];
    h[k] += grit[k];
  }
  return caster;
}

const byte = (v, dither) => clamp(Math.floor(v * 255 + dither), 0, 255);

/**
 * Heights are in texels here, so slopes need no scale. `caster` is the relief that throws micro
 * shadows. Without it, B holds occlusion.
 */
function pack(h, tone, n, seed, cavity, caster = null) {
  const r = rng(seed);
  const soft = blur(h, n, 4);
  const wide = blur(h, n, 22);
  const horizon = caster ? tileHorizon(caster, n) : null;
  const data = new Uint8Array(n * n * 4);
  for (let z = 0, k = 0; z < n; z++) {
    const up = ((z + n - 1) % n) * n;
    const down = ((z + 1) % n) * n;
    for (let x = 0; x < n; x++, k++) {
      const sx = (h[x + 1 === n ? k + 1 - n : k + 1] - h[x ? k - 1 : k + n - 1]) / 2;
      const sz = (h[down + x] - h[up + x]) / 2;
      const occlusion = clamp((soft[k] - h[k]) * 0.16 + (wide[k] - h[k]) * 0.045, -0.35, 1) * cavity;
      const o = k * 4;
      // Dither: 8 bits would band in raking light.
      data[o] = byte(sx / SLOPE_RANGE / 2 + 0.5, r());
      data[o + 1] = byte(sz / SLOPE_RANGE / 2 + 0.5, r());
      data[o + 2] = byte(horizon ? Math.max(0, horizon[k]) / HORIZON_RANGE : 0.5 - occlusion * 0.5, r());
      data[o + 3] = byte(0.5 * (1 + tone[k]) * (1 - (horizon ? occlusion : 0)), r());
    }
  }
  return data;
}

/** Powder, grains and pits of a few millimetres. 1.3 mm per texel. */
export function bakeFine() {
  const n = TILE_SIZE;
  const mm = n / (TILE.fine * 1000); // texels per millimetre
  const h = new Float32Array(n * n);
  const grit = new Float32Array(n * n);
  const tone = new Float32Array(n * n);
  const r = rng(101);
  [[5, 9], [11, 6.5], [23, 4.4], [47, 2.7], [97, 1.5], [197, 0.85], [331, 0.5]].forEach(([c, a], i) => addNoise(h, n, c, a * mm, 110 + i));
  addCraters(grit, tone, n, r, 420, 3.2 * mm, 52 * mm, 0.17, 1.75, crowding(n, 150));
  addShards(grit, tone, n, r, 900, 1.6 * mm, 4 * mm, 1.5, 0.75, 0.25);
  addShards(grit, tone, n, r, 170, 4 * mm, 13 * mm, 2.4, 0.8, 0.3);
  // The small debris has its own dice, so the ground above keeps its layout.
  const d = rng(140);
  addEjecta(grit, tone, n, d, addCraters(grit, tone, n, d, 70, 4.5 * mm, 22 * mm, 0.2), 1.5 * mm, 3.4 * mm, 0.85, 0.3);
  addClusters(grit, tone, n, d, 34, 62 * mm, 1.5 * mm, 7.5 * mm, 0.85, 0.34);
  addBeads(grit, tone, n, d, 520, 1.5 * mm, 3.3 * mm);
  addNoise(tone, n, 9, 0.07, 120);
  addNoise(tone, n, 61, 0.08, 121);
  addNoise(tone, n, 257, 0.1, 122);
  return pack(h, tone, n, 130, 0.9, layGrit(h, grit));
}

/**
 * Gravel, craters of every size and low hummocks. 11 mm per texel. The far copies in the shader show
 * this tile 61 m and 317 m wide, under a low Sun. Even swells all over it would join there into wave
 * trains, like wind ripples on sand. So the powder is nearly level and the craters carry the relief.
 */
export function bakeMid() {
  const n = TILE_SIZE;
  const cm = n / (TILE.mid * 100);
  const h = new Float32Array(n * n);
  const grit = new Float32Array(n * n);
  const tone = new Float32Array(n * n).fill(-0.032); // Level powder has little occlusion. This holds the mean tone at neutral.
  const r = rng(201);
  [[4, 2], [9, 1.2], [19, 0.75], [41, 0.55], [83, 0.42], [171, 0.35]].forEach(([c, a], i) => addNoise(h, n, c, a * cm, 210 + i));
  addCraters(grit, tone, n, r, 12, 34 * cm, 150 * cm, 0.19);
  const small = addCraters(grit, tone, n, r, 1600, 2.6 * cm, 40 * cm, 0.17, 2.5, crowding(n, 290));
  addShards(grit, tone, n, r, 1500, 1.5 * cm, 3.6 * cm, 1.6, 0.75, 0.28);
  // Larger stones are real meshes. Painted ones would lie there as flat slabs.
  addShards(grit, tone, n, r, 190, 3.4 * cm, 5.5 * cm, 2.6, 0.75, 0.32);
  const d = rng(240); // Its own dice, so the craters keep their places.
  addEjecta(grit, tone, n, d, small, 1.5 * cm, 3 * cm, 0.75, 0.28);
  addClusters(grit, tone, n, d, 26, 46 * cm, 1.5 * cm, 4 * cm, 0.75, 0.3);
  addNoise(tone, n, 5, 0.08, 220);
  addNoise(tone, n, 29, 0.09, 221);
  addNoise(tone, n, 143, 0.08, 222);
  return pack(h, tone, n, 230, 0.85, layGrit(h, grit));
}

/** Straight fracture steps: the rock is a little lower on one side of each line. */
function addCleavage(h, tone, n, r, count, mm) {
  for (let i = 0; i < count; i++) {
    const cx = r() * n;
    const cz = r() * n;
    const a = r() * Math.PI;
    const nx = Math.cos(a);
    const nz = Math.sin(a);
    const half = (60 + 190 * r()) * mm;
    const drop = (3 + 7 * r()) * mm;
    const wide = (18 + 60 * r()) * mm;
    const jag = r() * 100;
    stamp(n, cx, cz, half, (k, dx, dz) => {
      const along = (-dx * nz + dz * nx) / half;
      if (Math.abs(along) >= 1) return;
      const side = dx * nx + dz * nz + 5 * mm * noise(along * 7 + jag, 0.5) + 2 * mm * noise(along * 29 + jag, 2.5);
      if (side < 0 || side > wide) return;
      const fade = (1 - along * along) * (1 - side / wide);
      h[k] -= drop * smooth(0, 2.5, side) * fade;
      tone[k] -= 0.3 * smooth(4, 0, side) * fade;
    });
  }
}

/**
 * Beds of melt and rubble: each is a slow ramp that ends in a sharp ledge. `beds` and `lean` are
 * whole cycles over the tile, and `beds` is a multiple of `lean`. The bed kinds repeat every
 * `lean` beds, so a bed that leaves one side of the tile comes back in on the other.
 */
function addStrata(h, tone, n, beds, lean, drop, seed) {
  const warp = new Float32Array(n * n);
  addNoise(warp, n, 3, 0.55, seed);
  addNoise(warp, n, 13, 0.14, seed + 1);
  addNoise(warp, n, 59, 0.06, seed + 2);
  addNoise(warp, n, 151, 0.05, seed + 3);
  const hold = new Float32Array(n * n); // Where a ledge stands and where it has worn away.
  addNoise(hold, n, 5, 1, seed + 4);
  addNoise(hold, n, 17, 0.7, seed + 5);
  const r = rng(seed + 6);
  const shade = Array.from({ length: lean }, () => r() - 0.5);
  const thick = Array.from({ length: lean }, () => 0.45 + 0.9 * r());
  for (let z = 0, k = 0; z < n; z++) {
    for (let x = 0; x < n; x++, k++) {
      const even = ((z + 0.5) / n) * beds + ((x + 0.5) / n) * lean + warp[k];
      const f = even + 0.38 * Math.sin((even / lean) * Math.PI * 2); // Thick beds and thin beds.
      const bed = Math.floor(f);
      const u = f - bed;
      const i = ((bed % lean) + lean) % lean;
      const stands = smooth(-0.35, 0.45, hold[k]);
      // The ledge is the short last part of each bed. The next ramp starts at its foot.
      h[k] += drop * thick[i] * stands * (u < 0.94 ? (u / 0.94) ** 2 : (1 - u) / 0.06);
      tone[k] += 0.34 * shade[i] * smooth(0, 0.06, u) * smooth(1, 0.94, u) - 0.25 * stands * smooth(0.93, 0.98, u);
    }
  }
}

/**
 * Hairline cracks along two joint directions. They wander, step aside and fork. Crossing cracks
 * never add up to a pit.
 */
function addFissures(h, tone, n, r, count, mm) {
  const groove = new Float32Array(n * n);
  const walk = (x, z, heading, steps, wide, depth, forks) => {
    let a = heading;
    for (let i = 0; i < steps; i++) {
      // The grain turns the crack at every step, and the joint pulls it back.
      a += (r() - 0.5) * 1.1 + (heading - a) * 0.12;
      if (r() < 0.02) a = heading + (r() < 0.5 ? -1 : 1) * 1.1;
      x += Math.cos(a);
      z += Math.sin(a);
      const taper = Math.min(1, (1 - i / steps) * 2, (i + 1) / 20) * (0.55 + 0.45 * Math.sin(i * 0.043 + heading * 9));
      const half = Math.max(0.8, wide * taper);
      stamp(n, x, z, half + 1, (k, dx, dz) => {
        const v = depth * taper * (1 - Math.sqrt(dx * dx + dz * dz) / (half + 0.6));
        if (v > groove[k]) groove[k] = v;
      });
      if (forks > 0 && r() < 0.006) walk(x, z, heading + (r() < 0.5 ? -1 : 1) * (0.45 + 0.4 * r()), Math.floor(steps * 0.4), wide * 0.7, depth * 0.7, forks - 1);
    }
  };
  for (let i = 0; i < count; i++) {
    const joint = (r() < 0.62 ? 1.25 : 2.5) + (r() - 0.5) * 0.5;
    walk(r() * n, r() * n, joint, Math.floor((110 + 700 * r() ** 3) * mm), (0.9 + 2 * r() ** 3) * mm, (2 + 4 * r()) * mm, 2);
  }
  for (let k = 0; k < groove.length; k++) {
    h[k] -= groove[k];
    tone[k] -= 0.5 * Math.min(1, groove[k] / (4 * mm));
  }
}

/**
 * Gas bubbles in the melt, cut open: round or drawn-out pits with a sharp lip and a dark floor. They crowd together
 * where the melt was thick and stay out of the clasts between.
 */
function addVesicles(h, tone, n, r, count, rMin, rMax, seed) {
  const melt = new Float32Array(n * n);
  addNoise(melt, n, 4, 1, seed);
  addNoise(melt, n, 11, 0.7, seed + 1);
  for (let i = 0; i < count; i++) {
    const x = r() * n;
    const z = r() * n;
    const rad = rMin + (rMax - rMin) * r() ** 3;
    const long = 1 + 0.9 * r() ** 2;
    const a = r() * Math.PI;
    const depth = rad * (0.5 + 0.5 * r());
    if (melt[Math.floor(z) * n + Math.floor(x)] < 0.12) continue;
    const c = Math.cos(a);
    const s = Math.sin(a);
    stamp(n, x, z, rad * long + 1, (k, dx, dz) => {
      const u = (dx * c + dz * s) / long;
      const v = dz * c - dx * s;
      const q = (u * u + v * v) / (rad * rad);
      if (q >= 1) return;
      h[k] -= depth * (1 - q * q);
      tone[k] -= 0.34 * (1 - q * q);
    });
  }
}

/**
 * Impact breccia: beds of pale angular clasts in dark melt, fracture steps, hairline cracks, mineral
 * grains and vesicles. B is occlusion here.
 */
export function bakeBreccia() {
  const n = TILE_SIZE;
  const mm = n / (TILE.rock * 1000);
  const h = new Float32Array(n * n);
  const tone = new Float32Array(n * n);
  const r = rng(301);
  [[7, 15], [17, 7], [37, 3.8], [79, 2.1], [167, 1.1], [331, 0.6]].forEach(([c, a], i) => addNoise(h, n, c, a * mm, 310 + i));
  // V runs up the rock on both side planes, so beds that cross V lie nearly level.
  addStrata(h, tone, n, 9, 3, 17 * mm, 350);
  addCleavage(h, tone, n, r, 34, mm);
  addShards(h, tone, n, r, 1500, 5 * mm, 22 * mm, 2, 0.26, 0.75);
  addShards(h, tone, n, r, 130, 22 * mm, 85 * mm, 2.2, 0.17, 0.7);
  addFissures(h, tone, n, r, 40, mm);
  addPits(h, n, r, 900, 2.2 * mm, 9 * mm, 2, 0.22);
  const d = rng(360);
  addShards(h, tone, n, d, 5200, 2.4 * mm, 6 * mm, 1.8, 0.24, 1.15); // Pale feldspar and dark pyroxene grains.
  addVesicles(h, tone, n, d, 1500, 2.2 * mm, 12 * mm, 370);
  addNoise(tone, n, 5, 0.22, 330);
  addNoise(tone, n, 41, 0.16, 331);
  addNoise(tone, n, 211, 0.14, 332);
  return pack(h, tone, n, 340, 1.1);
}

/** Four unrelated soft noises for tone, tile choice and patches. */
export function bakeMacro() {
  const n = 512;
  const data = new Uint8Array(n * n * 4);
  const sets = [[3, 7, 17, 41, 97], [2, 5, 11, 23], [5, 13, 29, 71, 151], [4, 9, 21, 53, 127]];
  sets.forEach((cells, c) => {
    const f = new Float32Array(n * n);
    cells.forEach((v, i) => addNoise(f, n, v, 0.62 ** i, 400 + c * 20 + i));
    const r = rng(450 + c);
    for (let k = 0; k < f.length; k++) data[k * 4 + c] = byte(0.5 + f[k] * 0.42, r());
  });
  return data;
}

/**
 * How each variant met the dust. `heel` and `toe` scale the depth, `crumble` breaks the outline,
 * `rim` is the pushed-up dust (how far it runs out, height, and how far it leans to one side), `silt` is loose
 * dust that fell back between the ribs, and `wear` hides part of the ribs.
 */
const STEPS = [
  { heel: 1.05, toe: 0.95, crumble: 1.0, rim: [0.0095, 0.9, 0.3], silt: 0.25, wear: -0.75 },
  { heel: 0.72, toe: 1.12, crumble: 1.7, rim: [0.0135, 1.25, -0.5], silt: 0.6, wear: -0.4 },
  { heel: 1.15, toe: 0.74, crumble: 1.35, rim: [0.0115, 0.7, 0.55], silt: 0.45, wear: -0.55 },
  { heel: 0.88, toe: 0.9, crumble: 2.1, rim: [0.0155, 1.05, -0.2], silt: 0.85, wear: -0.25 },
];

/**
 * Ribbed lunar overshoe prints. u runs left to right, v runs heel to toe.
 * R, G slope along u and v, B height, A coverage.
 */
export function bakePrint() {
  const { width, length, texW: w, texH: l, slope, depth, variants } = PRINT;
  const scale = width / w; // metres per texel, square texels within 2 percent
  const wide = w * variants;
  const data = new Uint8Array(wide * l * 4);
  const dice = rng(520);
  STEPS.forEach((step, variant) => {
    const h = new Float32Array(w * l);
    const cover = new Float32Array(w * l);
    const rough = new Float32Array(512 * 512);
    const grit = new Float32Array(512 * 512);
    // Lumps down to 9 mm only. Moon dust holds together, so a finer edge would be a row of teeth, and each
    // tooth would throw its own black speck on the sunlit collar. The ground tiles add the grain.
    [[9, 1], [23, 0.6], [61, 0.4]].forEach(([c, a], i) => addNoise(rough, 512, c, a, 500 + variant * 20 + i));
    [[37, 0.8], [89, 0.5]].forEach(([c, a], i) => addNoise(grit, 512, c, a, 510 + variant * 20 + i));
    const [rimWide, rimHigh, rimLean] = step.rim;
    for (let j = 0; j < l; j++) {
      for (let i = 0; i < w; i++) {
        const n = rough[j * 512 + i];
        const g = grit[j * 512 + i];
        const x = ((i + 0.5) / w - 0.5) * width + 0.002 * n;
        const y = ((j + 0.5) / l - 0.5) * length + 0.002 * n;
        // Outline: round heel, narrow waist, broad ball.
        const t = clamp((y + 0.168) / 0.336, 0, 1);
        const half = 0.047 + 0.021 * smooth(0.3, 0.72, t) - 0.004 * Math.exp(-(((t - 0.36) / 0.12) ** 2));
        const cy = clamp(y, -0.168 + half * 0.95, 0.168 - half);
        const bow = 0.005 * Math.sin(t * Math.PI);
        const sole = Math.hypot(x - bow, y - cy) - half; // below 0 inside
        const d = sole + step.crumble * (0.0019 * n + 0.0008 * g);
        const press = lerp(step.heel, step.toe, smooth(0.2, 0.75, t));
        // Dust walls slump, so the side is a slope and never a cut edge.
        const inside = smooth(0.0075, -0.0065, d);
        // Straight bars across the sole with a plain border.
        const worn = smooth(step.wear - 0.35, step.wear + 0.85, rough[((j + 170) % 512) * 512 + i + 90]);
        const bar = smooth(-0.6, 0.6, Math.sin(((y + 0.0012 * n) / 0.0275) * Math.PI * 2)) * worn;
        const tread = inside * smooth(-0.004, -0.0095, sole) * bar * smooth(0.45, 0.9, press);
        const silt = step.silt * smooth(-0.35, 0.75, rough[((j + 60) % 512) * 512 + i + 200]) * inside * (1 - bar);
        const lean = 1 + rimLean * clamp((x - bow) / half, -1, 1);
        // The collar swells out of the wall and settles outward at less than the angle of repose. Its lumps are
        // wide and low, so its sunlit side stays one clean slope.
        const collar = smooth(-0.001, 0.0115, d) * Math.exp(-((Math.max(0, d - 0.0095) / (1.25 * rimWide)) ** 2));
        const rim = collar * Math.max(0.25, 0.72 + 0.5 * n + 0.28 * g) * lean * rimHigh;
        const k = j * w + i;
        h[k] = -0.0165 * press * inside + 0.0058 * tread + 0.0048 * silt + 0.0046 * rim + 0.0008 * n + 0.0004 * g;
        cover[k] = smooth(0.052, 0.016, sole + 0.011 * n + 0.007 * g);
      }
    }
    for (let j = 0; j < l; j++) {
      for (let i = 0; i < w; i++) {
        const k = j * w + i;
        const o = (j * wide + variant * w + i) * 4;
        const sx = (h[j * w + Math.min(w - 1, i + 1)] - h[j * w + Math.max(0, i - 1)]) / (2 * scale);
        const sy = (h[Math.min(l - 1, j + 1) * w + i] - h[Math.max(0, j - 1) * w + i]) / ((2 * length) / l);
        // Four clear texels on each side, so mip levels never mix two variants.
        const edge = i < 4 || j < 4 || i > w - 5 || j > l - 5 ? 0 : 1;
        data[o] = byte(sx / slope / 2 + 0.5, dice());
        data[o + 1] = byte(sy / slope / 2 + 0.5, dice());
        data[o + 2] = byte(h[k] / depth + 0.65, dice());
        data[o + 3] = byte(cover[k] * edge, 0.5);
      }
    }
  });
  return data;
}
