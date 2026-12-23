/**
 * Heavy one-time work: meshes, horizon maps and textures as plain typed arrays.
 * Runs in worldWorker.js, or on the main thread if workers are not available.
 */
import {
  EYE, LIGHT_AZIMUTH, NEAR, OVERLOOK, WORLD_RADIUS, albedoShift, clamp, crestDistance, gorgeDepth, lerp, rockTop, rockiness, smooth, terrainHeight, walkDistance,
} from './terrainMath.js';
import { bakeBreccia, bakeFine, bakeMacro, bakeMid, bakePrint } from './regolithTextures.js';
import { CONTACT_MAP, SLAB_GROUPS, bakeRocks, bakeSlabs, joinContact } from './rockGeometry.js';

export { CONTACT_MAP };

export const NEAR_DX = (NEAR.maxX - NEAR.minX) / (NEAR.nx - 1);
export const NEAR_DZ = (NEAR.maxZ - NEAR.minZ) / (NEAR.nz - 1);
/** Far horizon maps: x and z bounds and texel counts. 8 m texels over the basin, 30 m over the world. */
export const CRATER_MAP = { minX: -4500, maxX: 3500, minZ: -9200, maxZ: 400, nx: 1000, nz: 1200 };
export const WIDE_MAP = { minX: -11500, maxX: 11500, minZ: -11500, maxZ: 11500, nx: 768, nz: 768 };

/**
 * Shadows run along the light, 18 degrees off the map rows. So each horizon map is solved on
 * slanted columns, where s = x + z * SHEAR stays the same all the way to the Sun.
 */
const SHEAR = Math.tan(LIGHT_AZIMUTH);
const ALONG = Math.cos(LIGHT_AZIMUTH); // Horizontal metres to the Sun are dz / ALONG.

const floatBits = new Float32Array(1);
const intBits = new Uint32Array(floatBits.buffer);
/** 32-bit to 16-bit float. Every value here is far below the 16-bit limit. */
function toHalf(v) {
  floatBits[0] = v;
  const b = intBits[0];
  const e = (b >>> 23) & 255;
  if (e < 103) return 0;
  const sign = (b >>> 16) & 0x8000;
  if (e < 113) return sign | ((((b & 0x7fffff) | 0x800000) >>> (126 - e)) + 1) >> 1;
  return sign | ((((e - 112) << 10) | ((b >>> 13) & 1023)) + ((b >>> 12) & 1));
}

/** Height span in metres above which a quad of the near grid can turn its diagonal. */
const STEEP_QUAD = 0.4;

/**
 * True if a quad of the near grid is split from a to d, false if it is split from b to c. The corners
 * are a (i, j), b (i + 1, j), c (i, j + 1) and d (i + 1, j + 1). On a steep quad the diagonal joins the
 * two corners nearest in height, so a cliff edge that runs aslant does not draw as saw teeth. The mesh
 * and `drawnHeight` both ask here, so they always agree.
 */
export function splitsAD(a, b, c, d) {
  return Math.max(a, b, c, d) - Math.min(a, b, c, d) > STEEP_QUAD && Math.abs(a - d) < Math.abs(b - c);
}

/**
 * Height on a drawn triangle of the near grid, or null outside it. `corner(i, j)` gives a
 * vertex height. Boots, prints and rocks all use this, so nothing sinks or floats.
 */
export function drawnHeight(corner, x, z) {
  const fx = (x - NEAR.minX) / NEAR_DX;
  const fz = (z - NEAR.minZ) / NEAR_DZ;
  if (!(fx >= 0 && fz >= 0 && fx < NEAR.nx - 1 && fz < NEAR.nz - 1)) return null;
  const i = Math.floor(fx);
  const j = Math.floor(fz);
  const u = fx - i;
  const v = fz - j;
  const a = corner(i, j);
  const b = corner(i + 1, j);
  const c = corner(i, j + 1);
  const d = corner(i + 1, j + 1);
  if (splitsAD(a, b, c, d)) return u <= v ? a + (d - c) * u + (c - a) * v : a + (b - a) * u + (d - b) * v;
  return u + v <= 1 ? a + (b - a) * u + (c - a) * v : d + (c - d) * (1 - u) + (b - d) * (1 - v);
}

/** The drawn ground before the near grid exists: each vertex is solved once, when asked. */
function lazyGround() {
  const h = new Float32Array(NEAR.nx * NEAR.nz).fill(NaN);
  const corner = (i, j) => {
    const k = j * NEAR.nx + i;
    if (h[k] !== h[k]) h[k] = terrainHeight(NEAR.minX + i * NEAR_DX, NEAR.minZ + j * NEAR_DZ);
    return h[k];
  };
  return (x, z) => drawnHeight(corner, x, z);
}

const pack = (v) => Math.round(clamp(v, 0, 1) * 255);

/** Bounce light share. The sunlit near slope and floor light the dark faces in the basin. */
function bounceShare(x, z, u) {
  const open = u < 0 ? 0.24 + 0.4 * smooth(8, 400, -u) : 0.24;
  return open * (1 - 0.8 * gorgeDepth(x, z));
}

/** Rockiness, albedo shift, soft light and bounce share of the near ground, in bytes. `ring` is as in `hollowShade`. */
function groundAux(x, z, ring) {
  const u = crestDistance(x, z);
  return [
    pack(rockiness(x, z)), pack(albedoShift(x, z, u) * 0.5 + 0.5),
    pack(hollowShade(ring) * (1 - 0.6 * gorgeDepth(x, z))), pack(bounceShare(x, z, u)),
  ];
}

// --- Near ground: one regular grid

export function bakeNear() {
  const { nx, nz, minX, minZ } = NEAR;
  const wide = nx + 2;
  const h = new Float64Array(wide * (nz + 2)); // One extra row on each side, for normals.
  for (let j = 0; j < nz + 2; j++) {
    for (let i = 0; i < wide; i++) h[j * wide + i] = terrainHeight(minX + (i - 1) * NEAR_DX, minZ + (j - 1) * NEAR_DZ);
  }
  const heights = new Float32Array(nx * nz);
  const position = new Float32Array(nx * nz * 3);
  const normal = new Float32Array(nx * nz * 3);
  const aux = new Uint8Array(nx * nz * 4);
  for (let j = 0, k = 0; j < nz; j++) {
    const row = (j + 1) * wide + 1;
    const z = minZ + j * NEAR_DZ;
    for (let i = 0; i < nx; i++, k++) {
      const x = minX + i * NEAR_DX;
      const o = row + i;
      const y = h[o];
      heights[k] = y;
      position[k * 3] = x;
      position[k * 3 + 1] = y;
      position[k * 3 + 2] = z;
      const sx = (h[o + 1] - h[o - 1]) / (2 * NEAR_DX);
      const sz = (h[o + wide] - h[o - wide]) / (2 * NEAR_DZ);
      const l = 1 / Math.sqrt(sx * sx + 1 + sz * sz);
      normal[k * 3] = -sx * l;
      normal[k * 3 + 1] = l;
      normal[k * 3 + 2] = -sz * l;
      const left = Math.max(i - 3, -1) - i;
      const right = Math.min(i + 3, nx) - i;
      const up = Math.max(j - 3, -1) - j;
      const down = Math.min(j + 3, nz) - j;
      const ring = (h[o + left] + h[o + right] + h[o + up * wide] + h[o + down * wide]) / 4 - y;
      aux.set(groundAux(x, z, ring), k * 4);
    }
  }
  return { heights, position, normal, aux, map: nearMap(heights), ...bakeLip(heights, position, normal, aux) };
}

// --- Lip of the gorge: the steep cells of the near grid beside the visitor, drawn fourteen times finer

/** Where the lip can need it, the lowest top of a cell in view, and the least error that counts, in metres. `lean` is the
 * normal of ground at 25 degrees. */
const LIP = { minX: 36, maxX: 44, minZ: -37, maxZ: -26, top: -6.5, error: 0.01, lean: 0.906 };
const FINE = 14; // 1.8 cm. An even count, so each border has a middle.

/**
 * True for each cell of the near grid that the fine strip draws. `heights` stay the truth for boots and rocks,
 * so a cell with a corner on walkable ground always keeps its two coarse triangles.
 */
function lipCells(heights) {
  const { nx, nz, minX, minZ } = NEAR;
  const corner = (i, j) => heights[j * nx + i];
  const fine = new Uint8Array((nx - 1) * (nz - 1));
  for (let j = Math.round((LIP.minZ - minZ) / NEAR_DZ); j < (LIP.maxZ - minZ) / NEAR_DZ; j++) {
    for (let i = Math.round((LIP.minX - minX) / NEAR_DX); i < (LIP.maxX - minX) / NEAR_DX; i++) {
      const corners = [[i, j], [i + 1, j], [i, j + 1], [i + 1, j + 1]];
      if (Math.max(...corners.map(([a, b]) => corner(a, b))) <= LIP.top) continue;
      if (corners.some(([a, b]) => walkDistance(minX + a * NEAR_DX, minZ + b * NEAR_DZ) === 0)) continue;
      let error = 0;
      for (let k = 0; k < FINE * FINE && error <= LIP.error; k++) {
        const x = minX + (i + ((k % FINE) + 0.5) / FINE) * NEAR_DX;
        const z = minZ + (j + (Math.floor(k / FINE) + 0.5) / FINE) * NEAR_DZ;
        error = Math.abs(drawnHeight(corner, x, z) - terrainHeight(x, z));
      }
      // On a level cell with a corner on the rounded edge, the normal of that corner would draw a pale triangle.
      const lean = Math.min(...corners.map(([a, b]) => groundNormal(minX + a * NEAR_DX, minZ + b * NEAR_DZ, 0.0125)[1]));
      if (error > LIP.error || lean < LIP.lean) fine[j * (nx - 1) + i] = 1;
    }
  }
  return fine;
}

/** Exact unit normal of the ground, from heights `e` metres to each side. */
function groundNormal(x, z, e) {
  const sx = (terrainHeight(x + e, z) - terrainHeight(x - e, z)) / (2 * e);
  const sz = (terrainHeight(x, z + e) - terrainHeight(x, z - e)) / (2 * e);
  const l = 1 / Math.sqrt(sx * sx + 1 + sz * sz);
  return [-sx * l, l, -sz * l];
}

/**
 * Draw the chosen `cells` of a grid as `parts` x `parts` smaller ones. `parts` is even. Two fine cells share the
 * vertices on their border. A border with a coarse cell stays one straight edge between the two old vertices, and
 * a fan joins it to the first fine row inside. So no vertex ever hangs on an edge, and no gap can open.
 * `make(i, j)` gives a new vertex as [position, normal, aux], where i and j can be fractions. `old` holds the grid,
 * `nx` vertices wide. `turned` is true for a grid whose cells run clockwise from above.
 */
function refine({ cells, nx, parts, old, make, turned = false }) {
  const isFine = (i, j) => i >= 0 && i < nx - 1 && cells[j * (nx - 1) + i] === 1;
  const wide = (nx - 1) * parts + 1;
  const seen = new Map();
  const p = [];
  const n = [];
  const a = [];
  const index = [];
  const face = turned ? (u, v, w) => index.push(u, w, v) : (u, v, w) => index.push(u, v, w);
  /** Vertex at a place of the fine grid. A corner that a coarse cell also uses is an exact copy of the old vertex. */
  const vertex = (fi, fj) => {
    const key = fj * wide + fi;
    let v = seen.get(key);
    if (v !== undefined) return v;
    v = p.length / 3;
    seen.set(key, v);
    const i = fi / parts;
    const j = fj / parts;
    if (fi % parts === 0 && fj % parts === 0 && !(isFine(i - 1, j - 1) && isFine(i, j - 1) && isFine(i - 1, j) && isFine(i, j))) {
      const k = j * nx + i;
      p.push(...old.position.subarray(k * 3, k * 3 + 3));
      n.push(...old.normal.subarray(k * 3, k * 3 + 3));
      a.push(...old.aux.subarray(k * 4, k * 4 + 4));
    } else {
      const [position, normal, aux] = make(i, j);
      p.push(...position);
      n.push(...normal);
      a.push(...aux);
    }
    return v;
  };
  /** Two triangles for a small quad, split along the edge that is nearest to level. */
  const quad = (va, vb, vc, vd) => {
    const y = (v) => p[v * 3 + 1];
    if (Math.abs(y(va) - y(vd)) < Math.abs(y(vb) - y(vc))) {
      face(va, vc, vd);
      face(va, vd, vb);
    } else {
      face(va, vc, vb);
      face(vb, vc, vd);
    }
  };
  const last = parts - 1;
  for (let c = 0; c < cells.length; c++) {
    if (!cells[c]) continue;
    const i = c % (nx - 1);
    const j = (c - i) / (nx - 1);
    const at = (u, v) => vertex(i * parts + u, j * parts + v);
    for (let v = 1; v < last; v++) {
      for (let u = 1; u < last; u++) quad(at(u, v), at(u + 1, v), at(u, v + 1), at(u + 1, v + 1));
    }
    // The four sides: `rim(k)` runs along the side and `inner(k)` one row inside.
    const sides = [
      [isFine(i, j + 1), (k) => at(k, parts), (k) => at(k, last)],
      [isFine(i + 1, j), (k) => at(parts, parts - k), (k) => at(last, parts - k)],
      [isFine(i, j - 1), (k) => at(parts - k, 0), (k) => at(parts - k, 1)],
      [isFine(i - 1, j), (k) => at(0, k), (k) => at(1, k)],
    ];
    for (const [joined, rim, inner] of sides) {
      if (joined) {
        face(rim(0), rim(1), inner(1));
        for (let k = 1; k < last; k++) {
          face(rim(k), rim(k + 1), inner(k));
          face(rim(k + 1), inner(k + 1), inner(k));
        }
        face(rim(last), rim(parts), inner(last));
      } else {
        const half = parts / 2;
        for (let k = 1; k < half; k++) face(rim(0), inner(k + 1), inner(k));
        face(rim(0), rim(parts), inner(half));
        for (let k = half; k < last; k++) face(rim(parts), inner(k + 1), inner(k));
      }
    }
  }
  return { position: new Float32Array(p), normal: new Float32Array(n), aux: new Uint8Array(a), index: new Uint32Array(index) };
}

/** The fine strip along the lip of the gorge, on the exact ground. */
function bakeLip(heights, position, normal, aux) {
  const { nx, minX, minZ } = NEAR;
  const cells = lipCells(heights);
  const e = 0.024; // Wider than a fine cell, so a crease that runs aslant does not draw teeth.
  // A normal of the coarse grid reaches 25 cm to each side, so at the lip it leaned over the edge and drew
  // pale triangles on level ground. The corners of the strip take the exact one, in both meshes.
  cells.forEach((fine, c) => {
    if (!fine) return;
    const i = c % (nx - 1);
    const k = c + (c - i) / (nx - 1);
    for (const v of [k, k + 1, k + nx, k + nx + 1]) normal.set(groundNormal(position[v * 3], position[v * 3 + 2], e), v * 3);
  });
  const strip = refine({
    cells, nx, parts: FINE, old: { position, normal, aux },
    make: (i, j) => {
      const x = minX + i * NEAR_DX;
      const z = minZ + j * NEAR_DZ;
      const y = terrainHeight(x, z);
      const r = 3 * NEAR_DX;
      const ring = (terrainHeight(x - r, z) + terrainHeight(x + r, z) + terrainHeight(x, z - r) + terrainHeight(x, z + r)) / 4 - y;
      return [[x, y, z], groundNormal(x, z, e), groundAux(x, z, ring)];
    },
  });
  return { lipCells: cells, lipPosition: strip.position, lipNormal: strip.normal, lipAux: strip.aux, lipIndex: strip.index };
}

/** Soft light left in a hollow. `ring` is the mean ground 0.75 m away, minus the ground here. */
export const hollowShade = (ring) => 0.85 - ring * 1.3;

/** Upper hull of one column, walked from the Sun side. `look` gives the steepest tangent to it. */
class Hull {
  constructor(max) {
    this.z = new Float64Array(max);
    this.h = new Float64Array(max);
    this.top = -1;
  }

  add(z, h) {
    const { z: zs, h: hs } = this;
    let t = this.top;
    while (t > 0 && (hs[t - 1] - h) * (z - zs[t]) >= (hs[t] - h) * (z - zs[t - 1])) t--;
    zs[++t] = z;
    hs[t] = h;
    this.top = t;
  }

  look(z, h) {
    let best = -9;
    for (let i = this.top; i >= 0; i--) {
      const t = (this.h[i] - h) / (z - this.z[i]);
      if (t < best) break;
      best = t;
    }
    return best * ALONG;
  }
}

/** Steps from far away up to z1, finer when closer. */
function farRows(z1) {
  const rows = [];
  for (let d = 2; z1 - d > -WORLD_RADIUS; d *= 1.04) rows.push(z1 - d);
  return rows.reverse();
}

/**
 * Near map, half floats. R: horizon toward the Sun of ground and rocks. G: the same for ground only
 * (inside the shadow-map box the rocks cast real shadows). B: height of the ground.
 */
function nearMap(heights) {
  const { nx, nz, minX, maxX, minZ } = NEAR;
  const rows = farRows(minZ);
  const s0 = minX + minZ * SHEAR;
  const columns = nx + Math.ceil(((nz - 1) * NEAR_DZ * SHEAR) / NEAR_DX) + 1;
  // The land beyond the grid is smooth at this scale, so every fourth column is solved.
  const STEP = 4;
  const wideCols = Math.ceil((columns - 1) / STEP) + 1;
  const far = new Float64Array(rows.length * wideCols);
  rows.forEach((z, r) => {
    for (let c = 0; c < wideCols; c++) far[r * wideCols + c] = terrainHeight(s0 + c * STEP * NEAR_DX - z * SHEAR, z);
  });
  const slant = new Float32Array(columns * nz * 2);
  const ground = new Hull(rows.length + nz);
  const rocks = new Hull(rows.length + nz);
  for (let i = 0; i < columns; i++) {
    const s = s0 + i * NEAR_DX;
    ground.top = rocks.top = -1;
    const c = Math.min(wideCols - 2, Math.floor(i / STEP));
    for (let r = 0; r < rows.length; r++) {
      const o = r * wideCols + c;
      const h = lerp(far[o], far[o + 1], i / STEP - c);
      ground.add(rows[r], h);
      rocks.add(rows[r], h);
    }
    for (let j = 0; j < nz; j++) {
      const z = minZ + j * NEAR_DZ;
      const x = s - z * SHEAR;
      if (x < minX - NEAR_DX) break;
      const f = (x - minX) / NEAR_DX;
      let h;
      if (f > nx - 1) {
        if (j % 4) continue; // Right of the grid: only a caster.
        h = terrainHeight(x, z);
      } else {
        const k = clamp(Math.floor(f), 0, nx - 2);
        h = lerp(heights[j * nx + k], heights[j * nx + k + 1], clamp(f - k, 0, 1));
        const o = (j * columns + i) * 2;
        slant[o] = rocks.look(z, h);
        slant[o + 1] = ground.look(z, h);
      }
      ground.add(z, h);
      rocks.add(z, h + (x < maxX ? rockTop(x, z, h) : 0));
    }
  }
  const level = new Float32Array(nx * nz * 2);
  for (let j = 0; j < nz; j++) {
    const shift = (j * NEAR_DZ * SHEAR) / NEAR_DX;
    const k = Math.floor(shift);
    const t = shift - k;
    for (let i = 0; i < nx; i++) {
      const o = (j * nx + i) * 2;
      const a = (j * columns + i + k) * 2;
      // The slanted column past the right edge is not solved, so the last texel uses its own.
      const w = i === nx - 1 ? 0 : t;
      level[o] = lerp(slant[a], slant[a + 2], w);
      level[o + 1] = lerp(slant[a + 1], slant[a + 3], w);
    }
  }
  // On a cliff one texel spans more height than width, and its own steps would draw as contour
  // lines. The horizon is averaged over 1.25 m there.
  const out = new Uint16Array(nx * nz * 4);
  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      let rock = level[k * 2];
      let bare = level[k * 2 + 1];
      const rise = i > 1 && j > 1 && i < nx - 2 && j < nz - 2
        ? Math.abs(heights[k + 1] - heights[k - 1]) + Math.abs(heights[k + nx] - heights[k - nx]) : 0;
      if (rise > 0.4) {
        rock = bare = 0;
        for (let b = -2; b <= 2; b++) {
          for (let a = -2; a <= 2; a++) {
            rock += level[(k + b * nx + a) * 2] / 25;
            bare += level[(k + b * nx + a) * 2 + 1] / 25;
          }
        }
      }
      out[k * 4] = toHalf(rock);
      out[k * 4 + 1] = toHalf(bare);
      out[k * 4 + 2] = toHalf(heights[k]);
    }
  }
  return out;
}

// --- Horizon maps for the basin and the whole world

const slantOf = ({ minX, maxX, minZ, maxZ, nx, nz }) => {
  const dx = (maxX - minX) / nx;
  const dz = (maxZ - minZ) / nz;
  const s0 = minX + 0.5 * dx + (minZ + 0.5 * dz) * SHEAR;
  return { dx, dz, s0, columns: nx + Math.ceil(((nz - 1) * dz * SHEAR) / dx) + 2 };
};

/** Columns do not depend on each other, so each part bakes its own strip of them. */
function farHorizon(map, part, parts) {
  const { minX, maxX, minZ, nz } = map;
  const { dx, dz, s0, columns } = slantOf(map);
  const i0 = Math.round((columns * part) / parts);
  const width = Math.round((columns * (part + 1)) / parts) - i0;
  const strip = new Float32Array(width * nz);
  const seeds = [];
  for (let z = minZ - 10, d = 24; z > -WORLD_RADIUS; z -= d) seeds.push(z);
  seeds.reverse();
  const skip = Math.max(1, Math.round(24 / dz));
  const hull = new Hull(nz + seeds.length);
  for (let i = 0; i < width; i++) {
    const s = s0 + (i0 + i) * dx;
    hull.top = -1;
    for (const z of seeds) {
      const x = s - z * SHEAR;
      if (Math.abs(x) < WORLD_RADIUS) hull.add(z, terrainHeight(x, z));
    }
    for (let j = 0; j < nz; j++) {
      const z = minZ + (j + 0.5) * dz;
      const x = s - z * SHEAR;
      if (x < minX - dx) break;
      if (x > maxX + dx && (j % skip || x > WORLD_RADIUS)) continue; // Right of the map: only a caster.
      const h = terrainHeight(x, z);
      strip[j * width + i] = hull.top >= 0 ? hull.look(z, h) : -1;
      hull.add(z, h);
    }
  }
  return { strip, i0, width };
}

/** Put the strips side by side and turn the slanted columns back into map columns. */
function joinStrips(map, strips) {
  const { nx, nz, minX, minZ } = map;
  const { dx, dz, columns } = slantOf(map);
  const level = new Float32Array(nx * nz);
  const row = new Float32Array(columns);
  for (let j = 0; j < nz; j++) {
    for (const { strip, i0, width } of strips) row.set(strip.subarray(j * width, (j + 1) * width), i0);
    const shift = (j * dz * SHEAR) / dx;
    const k = Math.floor(shift);
    const t = shift - k;
    for (let i = 0; i < nx; i++) level[j * nx + i] = row[i + k] + (row[i + k + 1] - row[i + k]) * t;
  }
  const out = new Uint16Array(nx * nz).map((_, k) => toHalf(level[k]));
  // A cliff of the gorge is steeper than these texels can follow, and each one would draw a tooth
  // on the shadow edge. The horizon is a mean of nine texels there.
  for (let j = Math.max(1, Math.floor((-240 - minZ) / dz)); j < Math.min(nz - 1, (30 - minZ) / dz); j++) {
    for (let i = Math.floor((40 - minX) / dx); i < (300 - minX) / dx; i++) {
      if (gorgeDepth(minX + (i + 0.5) * dx, minZ + (j + 0.5) * dz) < 0.02) continue;
      let sum = 0;
      for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) sum += level[(j + b) * nx + i + a];
      out[j * nx + i] = toHalf(sum / 9);
    }
  }
  return out;
}

// --- Far ground: rings that start on the exact edge vertices of the near grid

/** Edge vertices of the near grid, clockwise from the middle of the back edge. */
function perimeter() {
  const { nx, nz } = NEAR;
  const mid = (nx - 1) / 2;
  const list = [];
  for (let i = mid; i > 0; i--) list.push([i, nz - 1]);
  for (let j = nz - 1; j > 0; j--) list.push([0, j]);
  for (let i = 0; i < nx - 1; i++) list.push([i, 0]);
  for (let j = 0; j < nz - 1; j++) list.push([nx - 1, j]);
  for (let i = nx - 1; i > mid; i--) list.push([i, nz - 1]);
  return list;
}

/** Middle of the far rings. */
const HUB = { x: (NEAR.minX + NEAR.maxX) / 2, z: (NEAR.minZ + NEAR.maxZ) / 2 };
export const FAR_SECTORS = 12;
const FAR_PARTS = 6;
const REACH = 13; // Extra columns on each side of a part, for normals and hollows.

/** Distance of each ring from the near grid. */
function farSteps() {
  const steps = [0];
  const end = WORLD_RADIUS - 60;
  for (let r = 0; r < end;) {
    let step = Math.min(0.3 + 0.024 * r, 9); // The basin floor, its rille and its craters.
    if (r > 1500) step = 9 + 0.0055 * (r - 1500);
    if (r > 3000) step = Math.min(step, 24); // The broken south spur of the massif.
    if (r > 6200) step = 38; // Its crown, and the far rim.
    if (r > 10700) step = 70;
    r += step;
    steps.push(Math.min(r, end));
  }
  return steps;
}

/**
 * One part of the far rings: some whole sectors, with their own vertices. Neighbours repeat the
 * columns on the border exactly, so there is no gap.
 */
export function bakeFar(part, parts) {
  const edge = perimeter();
  const K = edge.length;
  const steps = farSteps();
  const M = steps.length;

  // Columns drift from the rectangle edge to an even fan that is dense over the basin.
  const density = (a) => lerp(0.24, 1, smooth(-1.75, -1.05, a) * smooth(1.5, 0.85, a));
  const cdf = new Float64Array(4097);
  for (let i = 0; i < 4096; i++) cdf[i + 1] = cdf[i] + density(((i + 0.5) / 4096) * 2 * Math.PI - Math.PI);
  const fan = new Float64Array(K);
  for (let k = 0, i = 0; k < K; k++) {
    const want = (k / K) * cdf[4096];
    while (cdf[i + 1] <= want) i++;
    fan[k] = ((i + (want - cdf[i]) / (cdf[i + 1] - cdf[i])) / 4096) * 2 * Math.PI - Math.PI;
  }
  const start = edge.map(([i, j]) => {
    const x = NEAR.minX + i * NEAR_DX;
    const z = NEAR.minZ + j * NEAR_DZ;
    return { x, z, a: Math.atan2(x - HUB.x, -(z - HUB.z)), r: Math.hypot(x - HUB.x, z - HUB.z) };
  });
  start[0].a = -Math.PI;

  const sector = K / FAR_SECTORS;
  const k0 = (part * FAR_SECTORS * sector) / parts;
  const k1 = ((part + 1) * FAR_SECTORS * sector) / parts;
  const W = k1 - k0 + 1; // Columns that are kept, with both borders.
  const wide = W + 2 * REACH;
  const px = new Float64Array(wide * M);
  const py = new Float64Array(wide * M);
  const pz = new Float64Array(wide * M);
  for (let m = 0; m < M; m++) {
    const s = steps[m];
    const kr = smooth(0, 250, s);
    const ka = smooth(0, 380, s);
    for (let i = 0; i < wide; i++) {
      const k = (((k0 + i - REACH) % K) + K) % K;
      const e = start[k];
      const r = e.r + s + (60 - e.r) * kr;
      const a = lerp(e.a, fan[k], ka);
      const o = m * wide + i;
      px[o] = m ? HUB.x + Math.sin(a) * r : e.x;
      pz[o] = m ? HUB.z - Math.cos(a) * r : e.z;
      py[o] = terrainHeight(px[o], pz[o]);
    }
  }

  // Hollows get less light from the sky than crests do. Two reaches: gullies, then benches.
  const hollow = (o, dk, dm) => {
    let sum = 0;
    let reach = 0;
    for (const p of [o + dk, o - dk, o + dm * wide, o - dm * wide]) {
      sum += py[p];
      reach += Math.sqrt((px[p] - px[o]) ** 2 + (pz[p] - pz[o]) ** 2);
    }
    return (sum - 4 * py[o]) / Math.max(reach, 0.5);
  };

  const position = new Float32Array(W * M * 3);
  const normal = new Float32Array(W * M * 3);
  const aux = new Uint8Array(W * M * 4);
  for (let m = 0; m < M; m++) {
    const near = Math.min(3, m, M - 1 - m);
    const broad = Math.min(11, m, M - 1 - m);
    const far = smooth(60, 260, steps[m]);
    for (let i = 0; i < W; i++) {
      const o = m * wide + i + REACH;
      const v = m * W + i;
      const x = px[o];
      const z = pz[o];
      position[v * 3] = x;
      position[v * 3 + 1] = py[o];
      position[v * 3 + 2] = z;
      if (!m) continue; // Ring 0 is a copy of the near edge (LunarWorld fills it in).
      const e = o + 1;
      const w = o - 1;
      const f = m < M - 1 ? o + wide : o;
      const n = o - wide;
      const ax = px[e] - px[w];
      const ay = py[e] - py[w];
      const az = pz[e] - pz[w];
      const bx = px[f] - px[n];
      const by = py[f] - py[n];
      const bz = pz[f] - pz[n];
      const nx = ay * bz - az * by;
      const ny = az * bx - ax * bz;
      const nz = ax * by - ay * bx;
      const l = (ny < 0 ? -1 : 1) / (Math.sqrt(nx * nx + ny * ny + nz * nz) || 1);
      normal[v * 3] = nx * l;
      normal[v * 3 + 1] = ny * l;
      normal[v * 3 + 2] = nz * l;

      const u = crestDistance(x, z);
      let tone = albedoShift(x, z, u);
      if (u < 0) {
        // Highland rock is paler than mare. Steep fresh faces are the palest.
        const high = smooth(-430, -250, py[o]) * smooth(300, 900, -u);
        tone += high * (0.42 + 0.35 * smooth(0.9, 0.82, ny * l) - 0.25 * smooth(0.9, 0.97, ny * l));
      }
      const gorge = gorgeDepth(x, z);
      let shade = 0.85 - lerp(1.2, 1.3, far) * hollow(o, 4, near);
      if (far > 0) shade -= 0.6 * far * hollow(o, 13, broad);
      aux[v * 4] = steps[m] < 420 ? pack(rockiness(x, z)) : 0;
      aux[v * 4 + 1] = pack(tone * 0.5 + 0.5);
      aux[v * 4 + 2] = pack(clamp(shade, 0.16, 1) * (1 - 0.6 * gorge));
      aux[v * 4 + 3] = pack(bounceShare(x, z, u));
    }
  }

  // Ring 0: which near vertex each column starts on.
  const edgeIndex = new Uint32Array(W);
  for (let i = 0; i < W; i++) {
    const [a, b] = edge[(k0 + i) % K];
    edgeIndex[i] = b * NEAR.nx + a;
  }

  const brow = bakeBrow(steps, W, { position, normal, aux });
  const crown = bakeCrown(steps, W, { position, normal, aux });

  // Two index sets for each sector, near and far, for view culling.
  const split = steps.findIndex((r) => r > 2400);
  const index = [];
  for (let s = 0; s < (k1 - k0) / sector; s++) {
    for (const [from, to] of [[0, split], [split, M - 1]]) {
      const list = new Uint32Array(sector * (to - from) * 6);
      let o = 0;
      for (let m = from; m < to; m++) {
        for (let k = s * sector; k < (s + 1) * sector; k++) {
          if (brow?.cells[m * (W - 1) + k] || crown?.cells[m * (W - 1) + k]) continue; // A fine patch draws this cell.
          const a = m * W + k;
          const b = a + 1;
          const c = a + W;
          const d = c + 1;
          // The rings run outward, so here a triangle is counterclockwise the other way round.
          if (splitsAD(position[a * 3 + 1], position[b * 3 + 1], position[c * 3 + 1], position[d * 3 + 1])) {
            list[o++] = a; list[o++] = d; list[o++] = c;
            list[o++] = a; list[o++] = b; list[o++] = d;
          } else {
            list[o++] = a; list[o++] = b; list[o++] = c;
            list[o++] = b; list[o++] = d; list[o++] = c;
          }
        }
      }
      index.push(o < list.length ? list.slice(0, o) : list);
    }
  }
  return {
    position, normal, aux, edgeIndex, index,
    ...(brow && { browPosition: brow.position, browNormal: brow.normal, browAux: brow.aux, browIndex: brow.index }),
    ...(crown && { crownPosition: crown.position, crownNormal: crown.normal, crownAux: crown.aux, crownIndex: crown.index }),
  };
}

/** The brows of the benches in the gorge, as the visitor on the lip sees them against the lit wall. In metres. */
const BROW = { minX: 76, maxX: 95, minZ: -89, maxZ: -70, minY: -56, error: 0.12, parts: 6 };

/** Finer cells for the far ground on those brows, where one coarse cell drew one tooth. Undefined if this part has none. */
function bakeBrow(steps, W, old) {
  const { position: p } = old;
  const cells = new Uint8Array((W - 1) * (steps.length - 1));
  let any = false;
  for (let m = 1; steps[m + 1] < 60; m++) {
    for (let k = 0; k < W - 1; k++) {
      const a = m * W + k;
      const x = p[a * 3];
      const z = p[a * 3 + 2];
      if (x < BROW.minX || x > BROW.maxX || z < BROW.minZ || z > BROW.maxZ || p[a * 3 + 1] < BROW.minY) continue;
      // The coarse cell against the ground in its middle, on both ways to split it.
      const mid = (c) => (p[a * 3 + c] + p[(a + 1) * 3 + c] + p[(a + W) * 3 + c] + p[(a + W + 1) * 3 + c]) / 4;
      const y = terrainHeight(mid(0), mid(2));
      const one = (p[a * 3 + 1] + p[(a + W + 1) * 3 + 1]) / 2;
      const two = (p[(a + 1) * 3 + 1] + p[(a + W) * 3 + 1]) / 2;
      if (Math.max(Math.abs(one - y), Math.abs(two - y)) > BROW.error) any = cells[m * (W - 1) + k] = 1;
    }
  }
  return any ? refineFar(cells, BROW.parts, 0.08, W, old) : undefined;
}

/** Draw some cells of a far part finer, on the exact ground. `e` is the reach of a normal to each side, in metres. */
function refineFar(cells, parts, e, W, old) {
  const { position: p, aux } = old;
  const make = (i, j) => {
    const k = Math.min(Math.floor(i), W - 2);
    const m = Math.floor(j);
    const a = m * W + k;
    const u = i - k;
    const v = j - m;
    const mix = (list, size, c) => lerp(lerp(list[a * size + c], list[(a + 1) * size + c], u), lerp(list[(a + W) * size + c], list[(a + W + 1) * size + c], u), v);
    const x = mix(p, 3, 0);
    const z = mix(p, 3, 2);
    return [[x, terrainHeight(x, z), z], groundNormal(x, z, e), [0, 1, 2, 3].map((c) => Math.round(mix(aux, 4, c)))];
  };
  return { cells, ...refine({ cells, nx: W, parts, old, make, turned: true }) };
}

/**
 * The face of the Hero Massif, and the wall of the far rim right of it, as the overlook sees them: azimuth in degrees, distance
 * and lowest height in metres. One far cell is seven pixels wide there on a 3840 x 2160 screen, so the chutes and beds
 * need smaller ones. `wall` is the azimuth where the massif ends, and nothing nearer than `wallNear` counts past it.
 */
const CROWN = { from: -21, to: 26, near: 3000, far: 10600, minY: -430, wall: 4, wallNear: 6500, parts: 2, reach: 7 };

/** Finer cells on both, where they face the overlook. Undefined if this part has none. */
function bakeCrown(steps, W, old) {
  const { position: p, normal: n } = old;
  const eye = { x: OVERLOOK.x, y: EYE, z: OVERLOOK.z };
  const cells = new Uint8Array((W - 1) * (steps.length - 1));
  let any = false;
  for (let m = 1; m < steps.length - 2; m++) {
    if (steps[m] < CROWN.near - 200 || steps[m] > CROWN.far) continue;
    for (let k = 0; k < W - 1; k++) {
      let shown = false;
      let inside = true;
      for (const v of [m * W + k, m * W + k + 1, (m + 1) * W + k, (m + 1) * W + k + 1]) {
        const dx = eye.x - p[v * 3];
        const dy = eye.y - p[v * 3 + 1];
        const dz = eye.z - p[v * 3 + 2];
        const away = Math.sqrt(dx * dx + dz * dz);
        const azimuth = Math.atan2(-dx, dz) * 180 / Math.PI;
        inside &&= p[v * 3 + 1] > CROWN.minY && away > (azimuth > CROWN.wall ? CROWN.wallNear : CROWN.near) && azimuth > CROWN.from && azimuth < CROWN.to;
        // One corner that faces the eye is enough, so the skyline is always fine.
        shown ||= n[v * 3] * dx + n[v * 3 + 1] * dy + n[v * 3 + 2] * dz > -0.03 * away;
      }
      if (inside && shown) any = cells[m * (W - 1) + k] = 1;
    }
  }
  return any ? refineFar(cells, CROWN.parts, CROWN.reach, W, old) : undefined;
}

const texture = (fn) => () => ({ data: fn() });

/** Independent jobs. The page runs them on workers in any order. */
export const TASKS = {
  near: bakeNear,
  rocks: () => bakeRocks(lazyGround()),
  fine: texture(bakeFine),
  mid: texture(bakeMid),
  breccia: texture(bakeBreccia),
  macro: texture(bakeMacro),
  print: texture(bakePrint),
};
/** Split jobs, by the start of their names. */
const PARTS = { far: FAR_PARTS, craterHorizon: 10, wideHorizon: 5 };
for (let i = 0; i < PARTS.far; i++) TASKS[`far${i}`] = () => bakeFar(i, PARTS.far);
for (let i = 0; i < PARTS.craterHorizon; i++) TASKS[`craterHorizon${i}`] = () => farHorizon(CRATER_MAP, i, PARTS.craterHorizon);
for (let i = 0; i < PARTS.wideHorizon; i++) TASKS[`wideHorizon${i}`] = () => farHorizon(WIDE_MAP, i, PARTS.wideHorizon);

for (const group of SLAB_GROUPS) TASKS[group] = () => bakeSlabs(group, lazyGround());

/** Every rock mesh in one table, and `contact`, the contact map of all rocks. */
export const joinRocks = (results) => {
  const baked = Object.assign({}, results.rocks, ...SLAB_GROUPS.map((group) => results[group]));
  baked.contact = joinContact(baked);
  return baked;
};

/** All parts of a split job, in order. */
export const partsOf = (results, name) => Array.from({ length: PARTS[name] }, (_, i) => results[`${name}${i}`]);

/** Turn the strips of each horizon map into one map. */
export const joinHorizons = (results) => ({
  crater: joinStrips(CRATER_MAP, partsOf(results, 'craterHorizon')),
  wide: joinStrips(WIDE_MAP, partsOf(results, 'wideHorizon')),
});

/** Buffers to hand over without a copy. */
export function transferables(result) {
  const list = [];
  for (const v of Object.values(result)) {
    if (ArrayBuffer.isView(v)) list.push(v.buffer);
    else if (Array.isArray(v)) for (const w of v) if (ArrayBuffer.isView(w)) list.push(w.buffer);
  }
  return list;
}
