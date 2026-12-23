import {
  BOULDERS, CASCADE, COBBLES, LIGHT_AZIMUTH, NEAR, SIDE_PATH, SLABS, albedoShift, clamp, hash, noise, rng, slabTop, smooth, terrainHeight, walkDistance,
} from './terrainMath.js';

/**
 * Shapes of fractured impact breccia. Pure math: runs in the bake worker.
 *
 * A rock starts as a convex solid of inclined cleavage planes. It is split into small triangles, and
 * every point then moves into the solid along the nearest faces: pieces break out along joints, impacts
 * spall hollows and the edges chip away. No point moves out, so the planes bound the drawn rock. The
 * megablocks of the cleft, the split rock and the caprock come from their own planes in terrainMath.js,
 * already in place.
 *
 * This file also seats each rock on the drawn ground and bakes the contact shade
 * where it meets the dust, both from the drawn triangles.
 */

export const SHAPES = 6;
/** Shapes of the small clasts in the dust: angular chips, then two larger ones that show more chipping. */
export const CLASTS = 5;
const CHIPS = 3;
/** Sets of megablocks. Each is one mesh, so the camera and the shadow map can skip it. */
export const SLAB_GROUPS = [...new Set(SLABS.map((s) => s.group))];

/** Solid cut by planes [nx, ny, nz, offset]: a list of polygon faces. */
function cutSolid(planes, weld = 1e-4) {
  const inside = (x, y, z) => {
    for (const f of planes) if (f[0] * x + f[1] * y + f[2] * z > f[3] + 1e-6) return false;
    return true;
  };
  const corners = [];
  for (let i = 0; i < planes.length; i++) {
    const a = planes[i];
    for (let j = i + 1; j < planes.length; j++) {
      const b = planes[j];
      const ab = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
      for (let k = j + 1; k < planes.length; k++) {
        const c = planes[k];
        const det = dot(ab, c);
        if (Math.abs(det) < 1e-5) continue;
        const x = (a[3] * (b[1] * c[2] - b[2] * c[1]) + b[3] * (c[1] * a[2] - c[2] * a[1]) + c[3] * ab[0]) / det;
        const y = (a[3] * (b[2] * c[0] - b[0] * c[2]) + b[3] * (c[2] * a[0] - c[0] * a[2]) + c[3] * ab[1]) / det;
        const z = (a[3] * (b[0] * c[1] - b[1] * c[0]) + b[3] * (c[0] * a[1] - c[1] * a[0]) + c[3] * ab[2]) / det;
        if (inside(x, y, z) && !corners.some((q) => gap(q, [x, y, z]) < 1e-8)) corners.push([x, y, z]);
      }
    }
  }
  // Corners closer than `weld` are one corner: the first of them.
  const kept = [];
  const one = corners.map((p) => {
    const near = kept.find((q) => gap(q, p) < weld * weld);
    if (!near) kept.push(p);
    return near ?? p;
  });
  const faces = [];
  for (const [a, b, c, d] of planes) {
    const on = [...new Set(one.filter((_, i) => Math.abs(dot([a, b, c], corners[i]) - d) < 1e-4))];
    if (on.length < 3) continue;
    const mid = [0, 1, 2].map((n) => on.reduce((s, p) => s + p[n], 0) / on.length);
    const u = [0, 1, 2].map((n) => on[0][n] - mid[n]);
    const v = [b * u[2] - c * u[1], c * u[0] - a * u[2], a * u[1] - b * u[0]];
    const angle = (p) => {
      const q = [0, 1, 2].map((n) => p[n] - mid[n]);
      return Math.atan2(q[0] * v[0] + q[1] * v[1] + q[2] * v[2], q[0] * u[0] + q[1] * u[1] + q[2] * u[2]);
    };
    faces.push({ mid, normal: [a, b, c], ring: on.sort((p, q) => angle(p) - angle(q)) });
  }
  return faces;
}

const middle = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];

/**
 * Split long edges. An edge splits by its own length and place only, so faces stay joined.
 * `max(x, y, z, size)` is the longest edge allowed around a point. `size` is the square of the length at
 * hand, so the answer can be any smaller limit once that length is allowed.
 */
function refine(a, b, c, max, out) {
  const long = (p, q) => {
    const size = (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2;
    return size > max((p[0] + q[0]) / 2, (p[1] + q[1]) / 2, (p[2] + q[2]) / 2, size) ** 2;
  };
  const ab = long(a, b);
  const bc = long(b, c);
  const ca = long(c, a);
  const count = ab + bc + ca;
  if (count === 0) out.push(a, b, c);
  else if (count === 3) {
    const p = middle(a, b);
    const q = middle(b, c);
    const r = middle(c, a);
    refine(a, p, r, max, out);
    refine(p, b, q, max, out);
    refine(r, q, c, max, out);
    refine(p, q, r, max, out);
  } else if (ab) {
    const p = middle(a, b);
    refine(p, b, c, max, out);
    refine(a, p, c, max, out);
  } else if (bc) refine(b, c, a, max, out);
  else refine(c, a, b, max, out);
}

const noise3 = (p, s, seed) =>
  (noise(p[0] * s, p[1] * s, seed) + noise(p[1] * s + 5.2, p[2] * s, seed + 1) + noise(p[2] * s, p[0] * s + 3.1, seed + 2)) / 1.9;

/**
 * Scalloped fracture, 0 on the ridges to 1 in the hollows. Each hollow is `size` metres across and turns round
 * its own point in a jittered grid, so ridges run every way and meet at odd angles.
 */
function scallop(p, size, seed) {
  const [x, y, z] = [p[0] / size, p[1] / size, p[2] / size];
  const [i, j, k] = [Math.floor(x), Math.floor(y), Math.floor(z)];
  let best = 9;
  for (let c = 0; c < 27; c++) {
    const [u, v, w] = [i + (c % 3) - 1, j + (Math.floor(c / 3) % 3) - 1, k + Math.floor(c / 9) - 1];
    const q = u * 64 + w;
    const far = (u + hash(q, v, seed) - x) ** 2 + (v + hash(q, v, seed + 1) - y) ** 2 + (w + hash(q, v, seed + 2) - z) ** 2;
    if (far < best) best = far;
  }
  return Math.max(0, 1 - best / 0.9);
}

const dot = (a, p) => a[0] * p[0] + a[1] * p[1] + a[2] * p[2];

const unit = (v) => {
  const l = Math.sqrt(dot(v, v)) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};

/**
 * Unit vector along the first of `ways` that has a length. Every drawn normal goes through here, because the shader
 * turns a normal of length 0 into NaN, which is a black needle on screen and a black blot after a blur.
 */
function facing(...ways) {
  for (const v of ways) {
    const l = Math.sqrt(dot(v, v));
    if (l > 1e-8 && l < 1e30) return [v[0] / l, v[1] / l, v[2] / l];
  }
  return [0, 1, 0];
}

/**
 * How a point on a solid can move in. `edge` is its distance to the second nearest face: 0 on an edge. The
 * way inward leans from the nearest faces, blended over `soft` metres, toward `out`, which turns slowly
 * over the whole rock, so ways hardly cross at a corner. `share` is the part of a step that sinks the face,
 * and `room` is how far the way runs before it leaves the solid again.
 */
function wayIn(planes, p, out, soft) {
  let first = 1e9;
  let second = 1e9;
  for (const f of planes) {
    const gap = f[3] - dot(f, p);
    if (gap < first) [first, second] = [gap, first];
    else if (gap < second) second = gap;
  }
  const face = [0, 0, 0];
  for (const f of planes) {
    const far = (f[3] - dot(f, p) - first) / soft;
    if (far >= 1) continue;
    const w = (1 - far) ** 2;
    for (let i = 0; i < 3; i++) face[i] += f[i] * w;
  }
  const m = unit(face);
  const o = unit(out);
  const n = unit([m[0] + 0.4 * o[0], m[1] + 0.4 * o[1], m[2] + 0.4 * o[2]]);
  let room = 1e9;
  for (const f of planes) if (dot(f, n) < 0) room = Math.min(room, (f[3] - dot(f, p)) / -dot(f, n));
  return { edge: second, n, share: Math.max(dot(n, m), 0), room: Math.max(room, 0) };
}

/** Where the ray from the middle of a solid along `d` leaves it. */
const surface = (planes, d) => Math.min(...planes.map((f) => (dot(f, d) > 1e-3 ? f[3] / dot(f, d) : 1e9)));

/**
 * Weathering of a loose rock. Blocks broke out along two joints each, and impacts spalled round hollows.
 * `cuts` are the planes where its facets meet, so that triangles can follow them, and `move` takes a point
 * of the solid to its place. It depends on the position only, so shared edges move together.
 */
function weather(planes, seed, { notches = 4, deep = 0.17, spalls = 1, bite = 0.5, chip = 0.08, rough = 0.05 }) {
  const r = rng(seed);
  const spots = (count, low, high) => Array.from({ length: count }, (_, i) => {
    const a = seed + ((i + 0.7 * r()) / count) * 6.28;
    const d = unit([Math.cos(a), low + (high - low) * r(), Math.sin(a)]);
    return { d, at: surface(planes, d), a };
  });
  const hollows = spots(spalls, 0.3, 1.1).map(({ d, at }) => {
    const size = bite * (0.7 + 0.6 * r());
    return [...d.map((v) => v * (at + 0.76 * size)), size];
  });
  const cuts = [];
  const steps = spots(notches, 0.1, 1.2).map(({ d, at, a }) => {
    // A long gentle side and a short steep one, across a line that runs mostly level.
    const lean = 0.8 * (r() - 0.5);
    const t = unit([-0.7 * Math.cos(a) * d[1] - lean * Math.sin(a), 1, -0.7 * Math.sin(a) * d[1] + lean * Math.cos(a)]);
    const foot = d.map((v) => v * (at - deep * (0.6 + 0.8 * r())));
    const [f, g] = [[0.4 + 0.25 * r(), 1], [1.3, -1]].map(([k, side]) => {
      const n = unit(d.map((v, i) => v + side * k * t[i]));
      return [...n, dot(n, foot)];
    });
    const [u, v] = [dot(f, d), dot(g, d)];
    cuts.push(f, g, f.map((e, i) => e / u - g[i] / v));
    return [f, g];
  });
  const move = (p) => {
    const { edge, n, share, room } = wayIn(planes, p, [p[0], 0.75 * Math.max(p[1], 0) + 0.12, p[2]], 0.14);
    const n1 = noise3(p, 1.3, seed + 3);
    const n2 = noise3(p, 3.1, seed + 7);
    let pull = 0;
    for (const c of hollows) {
      // How far the way inward runs through the sphere.
      const q = [p[0] - c[0], p[1] - c[1], p[2] - c[2]];
      const along = dot(q, n);
      const rest = along * along - dot(q, q) + c[3] * c[3];
      if (rest > 0) pull = Math.max(pull, along + Math.sqrt(rest));
    }
    for (const [f, g] of steps) {
      const a = dot(f, p) - f[3];
      const b = dot(g, p) - g[3];
      if (a > 0 && b > 0) pull = Math.max(pull, Math.min(a / Math.max(dot(f, n), 0.4), b / Math.max(dot(g, n), 0.4)));
    }
    pull = Math.min(pull, 0.3) + chip * (1 - smooth(0, 0.12, edge)) * clamp(0.7 + n2, 0.2, 1.4) + rough * (1.1 + n1 + 1.1 * n2 + 0.6 * scallop(p, 0.45, seed + 11));
    pull = Math.min(Math.max(pull, 0) * share * smooth(-ROOT, -0.5, p[1]), 0.6 * room); // The base keeps its place.
    const root = 1 - 0.3 * clamp((-0.35 - p[1]) / (ROOT - 0.35), 0, 1); // Narrower down in the dust.
    return [(p[0] - n[0] * pull) * root, p[1] - n[1] * pull, (p[2] - n[2] * pull) * root];
  };
  return { cuts, move };
}

const SUN_X = Math.sin(LIGHT_AZIMUTH);
const SUN_Z = -Math.cos(LIGHT_AZIMUTH);
const DEEP = 1.1; // Metres. No face of a megablock steps back farther.

/**
 * Scars of a megablock, where pieces broke out along three joints that meet in one deep corner. Each scar is a
 * floor, a side and a back. The back climbs from the corner to the old face, so a scar fades out on its far
 * sides. No scar has two parallel walls, so none can read as a groove. None starts under `low` or at a `hidden` place.
 */
function scars(faces, r, { small, deep, low, hidden }) {
  const list = [];
  for (const { ring, normal: n } of faces) {
    if (n[1] < -0.5) continue;
    // Up along the face. A face that looks at the sky has no up, so its scars open every way.
    const steep = Math.sqrt(n[0] * n[0] + n[2] * n[2]);
    const up = steep > 0.05 ? unit([-n[0] * n[1], steep * steep, -n[2] * n[1]]) : [1, 0, 0];
    const across = [n[1] * up[2] - n[2] * up[1], n[2] * up[0] - n[0] * up[2], n[0] * up[1] - n[1] * up[0]];
    const parts = ring.slice(2).map((p, i) => [ring[0], ring[i + 1], p]).map((t) => {
      const c = cross(...t);
      return { t, area: Math.sqrt(dot(c, c)) / 2 };
    });
    const area = parts.reduce((sum, { area: a }) => sum + a, 0);
    // Large pieces first, then smaller ones in the walls that those left.
    for (const [from, to, share] of [[0.5, 1, 0.42], [0.28, 0.5, 0.17]]) {
      const mean = (0.5 * (from + to) * small) ** 2;
      for (let left = Math.min((share * area) / mean, 40) + r() - 0.5; left > 0; left--) {
        let pick = r() * area;
        const { t } = parts.find(({ area: a }) => (pick -= a) <= 0) ?? parts[0];
        const [u, v] = [Math.sqrt(r()), r()];
        const at = [0, 1, 2].map((i) => t[0][i] * (1 - u) + (t[1][i] * (1 - v) + t[2][i] * v) * u);
        const size = small * (from + (to - from) * r());
        const depth = Math.min(size * (0.2 + 0.2 * r()), 0.8) * deep * clamp(0.35 + steep, 0.4, 1); // Low steps on a crest, so no horn is left on it.
        // Most pieces fell out over a ledge, so a wall steps back as it climbs. A few left a broken roof.
        const wild = steep < 0.45 || r() < 0.2;
        const turn = (wild ? 2 * Math.PI : 1.5) * (r() - 0.5);
        const next = turn + (r() < 0.5 ? -1 : 1) * (1.15 + 0.9 * r());
        const way = (a, k) => up.map((e, i) => (e * Math.cos(a) + across[i] * Math.sin(a)) * k);
        const [one, two] = [way(turn, 1), way(next, 1)];
        const [ka, kb] = [0.7 + 0.6 * r(), 0.7 + 0.9 * r()].map((k) => (steep < 0.6 ? 1.6 * k : k)); // No wall is so steep that the triangles tear on it.
        const [ca, cb] = [0.65 + 0.45 * r(), 0.65 + 0.45 * r()];
        const foot = at.map((e, i) => e - n[i] * depth);
        const planes = [
          one.map((e, i) => e + ka * n[i]), two.map((e, i) => e + kb * n[i]), n.map((e, i) => e - (depth / size) * (ca * one[i] + cb * two[i])),
        ].map(unit).map((f) => [...f, dot(f, foot)]);
        if (at[1] > low && !hidden(at)) list.push({ planes, n, at, reach: 1.8 * size });
      }
    }
  }
  return list;
}

/** A point in a frame that leans every way. `noise3` stands still along each of its axes, and an upright axis cuts flutes in a wall. */
const turned = ([x, y, z]) => [0.7 * x + 0.55 * y - 0.45 * z, -0.1 * x + 0.71 * y + 0.7 * z, 0.71 * x - 0.44 * y + 0.55 * z];

/**
 * Depths of the relief of a megablock, in metres: the broken edges, the large and the small scallops, and three sizes of
 * grain. The left wall of the cleft stands in a raking Sun, two metres from the visitor. A deep edge breaks into
 * ribbons there, which hang to the dust like a curtain, so that wall breaks in broad pieces and keeps a straight foot.
 * The right wall is in the shade and can be rougher.
 */
const CRAG = { edge: 0.4, large: 0.2, small: 0.09, grain: [0.09, 0.06, 0.035] };
const BROAD = { edge: 0.16, large: 0.16, small: 0.06, grain: [0.09, 0.04, 0.018] };
const SHADED = { edge: 0.2, large: 0.2, small: 0.09, grain: [0.09, 0.05, 0.025] };

/**
 * Relief of a megablock: `scars`, then the shallow scallops of a fresh fracture, whose ridges are sharp and whose
 * hollows are round. `cuts` and `move` are as for `weather`. A cut of a scar holds only near it: [plane, middle, reach].
 */
function cleave(planes, faces, slab, seed, hidden) {
  const r = rng(seed);
  const small = Math.min(slab.a, slab.b, 3.2);
  const deep = clamp((slab.h - 0.6) / 1.8, 0.3, 1);
  const clean = slab.clean && [...slab.clean.slice(0, 3), slab.clean[3] - dot(slab.clean, [slab.x, slab.y, slab.z])];
  // The broken blocks of the lip settle, so the view into the gorge stays open, and break into smaller pieces.
  // Their walls are wider at the foot, so they stay inside their planes.
  const lip = slab.sunk && !clean;
  // The two blocks right under the shaded side of the lip are seen from above, against the Sun. Any step in them
  // is a lone white splinter there, so they have no scars and settle deeper.
  const ledge = slab.x > 38 && slab.z < -34 && slab.y > -5;
  // The caprock along the side path has its lit flank edge-on to the visitor. A deep edge or a scar in a lit face is a row
  // of pale splinters there, so only the shaded faces have scars.
  const beside = slab.group === 'rim' && slab.x > 10;
  const relief = ledge || slab.group === 'cleftLeft' ? BROAD : slab.group === 'cleftRight' || beside ? SHADED : CRAG;
  const sink = ledge ? 0.6 : lip ? 0.3 : 0;
  const flat = 1 / (small * small);
  const tall = 1 / (slab.h * slab.h);
  const low = Math.min(...planes.filter((f) => f[1] < -0.9).map((f) => f[3])) * -1;
  const broken = scars(ledge ? [] : beside ? faces.filter((f) => f.normal[0] * SUN_X + f.normal[2] * SUN_Z < 0) : faces, r, { small: lip ? 0.75 * small : small, deep: lip ? 1.2 * deep : beside ? 0.6 * deep : deep, low: slab.sunk ? -9 : 0.9 - 0.8 * slab.h, hidden })
    .filter(({ at }) => !BLADES.some(([x, y, z, r]) => gap(at, [x - slab.x, y - slab.y, z - slab.z]) < r * r));
  const cuts = broken.flatMap(({ planes: list, n, at, reach }) => {
    const own = list.map((f) => f.map((e) => e / Math.max(dot(f, n), 0.3)));
    const folds = [[1, 2], [2, 0]].map(([i, j]) => own[i].map((e, k) => e - own[j][k]));
    return [list[0], list[1], ...folds].map((f) => [...f, ...at, reach]);
  });
  const move = (p) => {
    const { edge, n, share, room } = wayIn(planes, p, [p[0] * flat, Math.max(p[1], 0) * tall, p[2] * flat], 1.2 * deep);
    const q = relief === CRAG ? p : turned(p);
    const n1 = noise3(q, 0.55, seed + 3);
    const n2 = noise3(q, 1.9, seed + 7);
    const free = smooth(low, low + 1, p[1]); // The base keeps its place.
    let step = 0;
    for (const { planes: list } of broken) {
      let out = 1e9;
      for (const f of list) {
        const far = dot(f, p) - f[3];
        out = far > 0 ? Math.min(out, far / Math.max(dot(f, n), 0.3)) : 0;
        if (out <= step) break;
      }
      if (out > step) step = out;
    }
    step += relief.large * deep * scallop(p, 1.5 * clamp(small / 2.4, 0.5, 1), seed + 23) + relief.small * deep * scallop(p, 0.62, seed + 29);
    let chip = relief.edge * (1 - smooth(0, 0.6, edge)) * clamp(0.5 + 1.2 * noise3(q, 0.8, seed + 15) + 0.4 * n2, 0.08, 1.2) * deep;
    // The fracture through the split rock is a fresh break: its two faces still fit each other.
    if (clean) {
      const fresh = smooth(0.1, 1.5, clean[3] - dot(clean, p));
      step *= 0.4 + 0.6 * fresh;
      chip *= 0.75 + 0.25 * fresh;
    }
    const [g1, g2, g3] = relief.grain;
    const wish = clamp(step + chip + g1 * (1 + n1) + g2 * (n2 + 0.7) + g3 * noise3(q, 4.3, seed + 19), 0, DEEP) * share * free;
    const pull = Math.min(wish, 0.6 * room);
    return [p[0] - n[0] * pull, p[1] - n[1] * pull - sink * free, p[2] - n[2] * pull];
  };
  return { cuts, move };
}

/** Places where scars cross and leave blades as thin as a hand, seen against their own shade: x, y, z and reach in metres. */
const BLADES = [[4.2, 2.4, -6.2, 1.1]]; // On the wall behind the Apollo reflector.

const BAND = 3; // Metres between the level cuts of a tall block.
const TALL = 16; // A block with a face longer than this is cut into bands.

/** Level planes through a tall block, so no fan of triangles runs down a whole cliff. `y` is the height of its middle. */
function bands(faces, y) {
  const span = (n) => faces.map(({ ring }) => ring.map((p) => p[n])).map((v) => Math.max(...v) - Math.min(...v));
  if (Math.max(...span(0), ...span(1), ...span(2)) <= TALL) return [];
  const heights = faces.flatMap(({ ring }) => ring.map((p) => p[1] + y));
  const levels = [];
  for (let k = Math.ceil(Math.min(...heights) / BAND); k * BAND < Math.max(...heights); k++) levels.push([0, 1, 0, k * BAND - y]);
  return levels;
}

/**
 * Cut every face along the same planes, so triangles can follow the lines where a rock breaks. Two faces that
 * share an edge get the same points on it, to the last bit: the lesser end of an edge always comes first.
 * A cut can hold only near a place: [plane, middle, reach]. Whether an edge is cut depends on the point of the cut
 * alone, so two pieces with a common edge always agree. A piece is cut in two only if both its edges are cut.
 */
function cutFaces(faces, cuts) {
  const less = (p, q) => p[0] < q[0] || (p[0] === q[0] && (p[1] < q[1] || (p[1] === q[1] && p[2] < q[2])));
  return faces.map((face) => {
    /** A piece of the face, and a ball round it, so a cut far away costs one test. */
    const piece = (ring) => {
      const mid = [0, 1, 2].map((n) => ring.reduce((sum, p) => sum + p[n], 0) / ring.length);
      return { ring, mid, size: Math.sqrt(Math.max(...ring.map((p) => gap(p, mid)))) };
    };
    let parts = [piece(face.ring)];
    for (const f of cuts) {
      const long = Math.sqrt(dot(f, f));
      const holds = (p) => f.length < 5 || (p[0] - f[4]) ** 2 + (p[1] - f[5]) ** 2 + (p[2] - f[6]) ** 2 < f[7] * f[7];
      parts = parts.flatMap((old) => {
        const { ring, mid, size } = old;
        if (Math.abs(dot(f, mid) - f[3]) > size * long + 1e-6) return old;
        if (f.length > 4 && gap(mid, f.slice(4, 7)) > (size + f[7]) ** 2) return old;
        let [least, most] = [0, 0];
        const far = ring.map((p) => {
          const v = dot(f, p) - f[3];
          if (Math.abs(v) < 1e-7) return 0;
          if (v < least) least = v;
          else if (v > most) most = v;
          return v;
        });
        if (least === 0 || most === 0) return old;
        const all = [];
        const side = [];
        let ends = 0;
        ring.forEach((p, i) => {
          const j = (i + 1) % ring.length;
          all.push(p);
          side.push(far[i]);
          if (far[i] === 0 && holds(p)) ends++;
          if (far[i] * far[j] >= 0) return;
          const [a, b, s, t] = less(p, ring[j]) ? [p, ring[j], far[i], far[j]] : [ring[j], p, far[j], far[i]];
          const q = a.map((v, k) => v + (b[k] - v) * (s / (s - t)));
          if (!holds(q)) return;
          ends++;
          all.push(q);
          side.push(0);
        });
        if (ends === 0) return old;
        return ends < 2 ? piece(all) : [piece(all.filter((_, i) => side[i] >= 0)), piece(all.filter((_, i) => side[i] <= 0))];
      });
    }
    return { ...face, parts };
  });
}

/**
 * Triangles of a solid: `points`, three `ids` for each triangle, and `from`, the face each one lies on.
 * `grain(x, y, z)` is the longest edge allowed around a point. Every point is stored and moved once, so
 * the solid stays closed.
 */
function meshSolid(faces, grain, move, open = 0.42) {
  const flat = [];
  const ids = [];
  const from = [];
  const at = new Map();
  faces.forEach((face, f) => {
    const list = [];
    for (const { mid, ring } of face.parts ?? [face]) {
      for (let i = 0; i < ring.length; i++) refine(mid, ring[i], ring[(i + 1) % ring.length], grain, list);
    }
    const own = list.map((p) => {
      // Shared points are equal to the last bit, and no two others give one sum.
      const key = p[0] + 1618.0339887 * p[1] + 2718281.8284 * p[2];
      let id = at.get(key);
      if (id === undefined) {
        id = flat.length;
        at.set(key, id);
        flat.push(p);
      }
      return id;
    });
    for (let i = 0; i < own.length; i += 3) {
      const [a, b, c] = own.slice(i, i + 3);
      if (a === b || b === c || c === a) continue;
      ids.push(a, b, c);
      from.push(f);
    }
  });
  const moved = flat.map(move);
  return { faces, points: moved, ...tidy(flat, moved, ids, from, faces, grain, open) };
}

/**
 * The same triangles without needles and folds. A needle has an edge far shorter than the others, and a
 * folded triangle turns away from its own face. Two points of each one become a single point, but only where
 * the solid stays closed, no fold is added and no edge grows far over `grain`. Failing that, a point moves to a place between its
 * neighbours, or straight in from where it was on `flat`.
 */
function tidy(flat, points, ids, from, faces, grain, open) {
  const around = points.map(() => []); // Triangles at each point. A triangle that is gone has ids[t] = -1.
  ids.forEach((k, i) => around[k].push(i - (i % 3)));
  const folded = (a, b, c, t) => {
    const n = cross(a, b, c);
    return dot(n, faces[from[t / 3]].normal) <= 0.05 * Math.sqrt(dot(n, n));
  };
  const corners = (t) => [points[ids[t]], points[ids[t + 1]], points[ids[t + 2]]];
  const poor = (t) => {
    const [a, b, c] = corners(t);
    const n = cross(a, b, c);
    return dot(n, n) < 0.006 * Math.max(gap(a, b), gap(b, c), gap(c, a)) ** 2 || folded(a, b, c, t);
  };
  const ring = (k) => {
    const all = [];
    for (const t of around[k]) for (let i = t; i < t + 3; i++) if (!all.includes(ids[i])) all.push(ids[i]);
    return all;
  };
  const wide = (a, b) => {
    const size = gap(a, b);
    return size > 2.5 * grain(...middle(a, b), size) ** 2;
  };
  const outside = (p) => faces.some(({ normal, ring: [q] }) => dot(normal, p) > dot(normal, q) + 1e-6);
  /** Move point `u` onto `v`. False if that would open the solid, add a fold or make a long edge. */
  const join = (u, v) => {
    const beside = ring(v);
    let shared = 0;
    for (const k of ring(u)) {
      if (k === u || k === v) continue;
      if (beside.includes(k)) shared++;
      else if (wide(flat[k], flat[v])) return false;
    }
    if (shared !== 2) return false;
    const stay = around[u].filter((t) => ids[t] !== v && ids[t + 1] !== v && ids[t + 2] !== v);
    let worse = 0;
    for (const t of stay) {
      const own = [0, 1, 2].map((i) => (ids[t + i] === u ? v : ids[t + i]));
      if (folded(...own.map((k) => flat[k]), t)) return false;
      if (folded(...own.map((k) => points[k]), t)) worse++;
    }
    if (worse && worse >= around[u].filter((t) => folded(...corners(t), t)).length) return false;
    for (const t of around[u]) {
      if (stay.includes(t)) {
        for (let i = 0; i < 3; i++) if (ids[t + i] === u) ids[t + i] = v;
        around[v].push(t);
      } else {
        for (let i = 0; i < 3; i++) if (ids[t + i] !== u) around[ids[t + i]] = around[ids[t + i]].filter((o) => o !== t);
        ids[t] = -1;
      }
    }
    around[u] = [];
    return true;
  };
  /**
   * Move point `k` to the middle of its neighbours, or straight in from face `f`. False if
   * that does not leave fewer folds, or, with `slack`, no more of them.
   */
  const settle = (k, f, slack) => {
    const count = () => around[k].filter((t) => folded(...corners(t), t)).length;
    const was = points[k];
    const before = count();
    const near = ring(k).filter((j) => j !== k);
    const depth = dot(f, was) - dot(f, flat[k]);
    for (const p of [[0, 1, 2].map((i) => near.reduce((s, j) => s + points[j][i], 0) / near.length), flat[k].map((v, i) => v + depth * f[i])]) {
      // Straight in from one face can lead out through another.
      if (outside(p)) continue;
      points[k] = p;
      if (count() < before + slack) return true;
    }
    points[k] = was;
    return false;
  };
  let todo = [];
  for (let t = 0; t < ids.length; t += 3) if (poor(t)) todo.push(t);
  for (let pass = 0; todo.length && pass < 160; pass++) {
    const next = new Set();
    for (const t of todo) {
      if (ids[t] < 0 || !poor(t)) continue;
      const own = [ids[t], ids[t + 1], ids[t + 2]];
      const edges = [[own[0], own[1]], [own[1], own[2]], [own[2], own[0]]].sort((e, f) => gap(points[e[0]], points[e[1]]) - gap(points[f[0]], points[f[1]]));
      let done = edges.find(([u, v]) => join(u, v) || join(v, u));
      if (!done && (pass < 14 || (pass > 48 && pass % 3))) done = own.filter((k) => settle(k, faces[from[t / 3]].normal, pass > 3 ? 1 : 0));
      if (!done) {
        // The last resort: this patch takes the shape of its flat faces, where nothing folds, but at its own mean
        // depth. All the way out at the faces it would stand as a horn over the rock around it. If that leaves a
        // step at its rim, each point goes to the mean depth of its own neighbours instead.
        done = [...new Set(own.flatMap(ring))];
        const sunk = (list) => [0, 1, 2].map((i) => list.reduce((sum, k) => sum + points[k][i] - flat[k][i], 0) / list.length);
        const whole = sunk(done);
        const goals = done.map((k) => {
          const deep = pass > 24 ? sunk(ring(k)) : whole;
          const to = flat[k].map((v, i) => v + deep[i]);
          return outside(to) ? flat[k] : to;
        });
        done.forEach((k, n) => { points[k] = points[k].map((v, i) => v + 0.3 * (goals[n][i] - v)); });
      }
      for (const k of [...own, ...done]) for (const o of around[k]) if (poor(o)) next.add(o);
    }
    todo = [...next];
  }
  // A fold is far worse than a needle, so `fill` never makes one to be rid of the other.
  fill(points, ids, around, faces, (t) => (folded(...corners(t), t) ? 100 : poor(t) ? 1 : 0), open);
  const kept = from.map((_, i) => i).filter((i) => ids[3 * i] >= 0);
  return { ids: kept.flatMap((i) => ids.slice(3 * i, 3 * i + 3)), from: kept.map((i) => from[i]) };
}

/**
 * Fill the crevices. Where two scars cross, their walls can close to a dark slot that reads as a hole, or as one
 * plate over another. The floor of each such fold rises toward its two banks until the bend between them has the
 * cosine `open`. No point leaves the solid, and none moves if that folds a triangle or makes a needle.
 */
function fill(points, ids, around, faces, fault, open) {
  const normal = (t) => cross(points[ids[t]], points[ids[t + 1]], points[ids[t + 2]]);
  const spoiled = (k) => around[k].reduce((sum, t) => sum + fault(t), 0);
  let todo = [];
  for (let t = 0; t < ids.length; t += 3) if (ids[t] >= 0) todo.push(t);
  for (let pass = 0; todo.length && pass < 24; pass++) {
    const next = new Set();
    for (const t of todo) {
      for (let k = 0; k < 3; k++) {
        const [u, v, w] = [ids[t + k], ids[t + ((k + 1) % 3)], ids[t + ((k + 2) % 3)]];
        if (pass === 0 && u > v) continue; // At first each edge comes twice.
        const o = around[u].find((e) => e !== t && (ids[e] === v || ids[e + 1] === v || ids[e + 2] === v));
        const far = ids[o] + ids[o + 1] + ids[o + 2] - u - v;
        const m = normal(t);
        const n = normal(o);
        if (dot(m, points[far]) <= dot(m, points[u]) || dot(m, n) >= open * Math.sqrt(dot(m, m) * dot(n, n))) continue;
        const rise = middle(points[w], points[far]).map((e, i) => 0.3 * (e - (points[u][i] + points[v][i]) / 2));
        for (const j of [u, v]) {
          const was = points[j];
          const before = spoiled(j);
          points[j] = was.map((e, i) => e + rise[i]);
          if (spoiled(j) > before || faces.some(({ normal: f, ring: [q] }) => dot(f, points[j]) > dot(f, q) + 1e-6)) points[j] = was;
          else for (const e of around[j]) next.add(e);
        }
      }
    }
    todo = [...next];
  }
}

/** Square of the distance between two points. */
const gap = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

/** Normal of a triangle, as long as twice its area. */
function cross(a, b, c) {
  const ux = b[0] - a[0];
  const uy = b[1] - a[1];
  const uz = b[2] - a[2];
  const vx = c[0] - a[0];
  const vy = c[1] - a[1];
  const vz = c[2] - a[2];
  return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
}

/**
 * Drawn triangles of a solid. Normals are smooth, but a bend sharper than `crease` (a cosine) is a hard
 * edge. `keep` can drop a triangle. A thin triangle turns with its neighbours, because its own normal says little,
 * but never away from its own side. Between two sharp bends no neighbour is within `crease` of it, so a corner
 * then takes the normal of the triangle.
 */
function drawSolid({ points, ids, from, faces }, crease, keep = null) {
  const position = [];
  const normal = [];
  const around = points.map(() => []);
  const flats = [];
  for (let t = 0; t < ids.length; t += 3) {
    const n = cross(points[ids[t]], points[ids[t + 1]], points[ids[t + 2]]);
    n.push(Math.sqrt(dot(n, n)) || 1);
    flats.push(n);
    for (let k = 0; k < 3; k++) around[ids[t + k]].push(n);
  }
  for (let t = 0; t < ids.length; t += 3) {
    const corners = [points[ids[t]], points[ids[t + 1]], points[ids[t + 2]]];
    if (keep && !keep(...corners)) continue;
    let own = flats[t / 3];
    if (own[3] < 0.3 * Math.max(...corners.map((p, k) => gap(p, corners[(k + 1) % 3])))) {
      own = [0, 0, 0];
      for (let k = 0; k < 3; k++) {
        for (const f of around[ids[t + k]]) {
          if (around[ids[t + ((k + 1) % 3)]].includes(f)) for (let i = 0; i < 3; i++) own[i] += f[i];
        }
      }
      if (dot(own, flats[t / 3]) <= 0) own = flats[t / 3];
      else own.push(Math.sqrt(dot(own, own)));
    }
    for (let k = 0; k < 3; k++) {
      const sum = [0, 0, 0];
      for (const f of around[ids[t + k]]) {
        if (dot(f, own) < crease * f[3] * own[3]) continue;
        for (let i = 0; i < 3; i++) sum[i] += f[i];
      }
      position.push(...corners[k]);
      const flat = flats[t / 3];
      normal.push(...facing(dot(sum, flat) > 0 ? sum : flat, own, faces[from[t / 3]].normal)); // Never away from the drawn side.
    }
  }
  return { position, normal };
}

/**
 * The six boulders, after Apollo 15 and 17 breccia. Each plane is [azimuth, elevation, distance]. No plane
 * faces straight up, so no rock has a level lid, and no side leans out, because that reads as hung in the air.
 */
const FORMS = [
  // A tilted wedge: one long cleavage face behind a broken scarp. Its notches cross, so `open` keeps them shallow. The
  // `seed` leaves no facet along the Sun on the rock beside the lip, where relief would break it into black specks.
  { planes: [[14, 36, 0.56], [38, 43, 0.62], [338, 41, 0.62], [203, 57, 0.8], [178, 38, 0.76], [232, 42, 0.78], [186, 12, 0.76], [150, 17, 0.84], [221, 9, 0.82], [262, 22, 0.8], [112, 26, 0.78], [96, 6, 0.86], [58, 12, 0.92], [20, 7, 0.96], [342, 13, 0.94], [300, 8, 0.86], [282, 45, 0.76]],
    wear: { notches: 4, spalls: 0 }, open: 0.85, seed: 18807 },
  // A ridged pyramid.
  { planes: [[24, 47, 0.62], [74, 38, 0.68], [128, 52, 0.7], [171, 41, 0.62], [214, 46, 0.66], [262, 36, 0.7], [312, 49, 0.66], [352, 33, 0.72], [40, 11, 0.86], [92, 16, 0.84], [139, 6, 0.88], [188, 14, 0.8], [236, 8, 0.88], [284, 12, 0.86], [331, 7, 0.84], [108, 61, 0.78]],
    wear: { notches: 4, spalls: 1, deep: 0.13, bite: 0.44 }, open: 0.85, seed: 881 },
  // A dome that lost one flank to spalls.
  { planes: [[8, 58, 0.82], [131, 62, 0.84], [246, 55, 0.78], [40, 38, 0.8], [88, 44, 0.76], [160, 37, 0.84], [205, 42, 0.8], [287, 34, 0.66], [322, 40, 0.72], [18, 14, 0.84], [66, 8, 0.86], [112, 18, 0.88], [158, 10, 0.86], [196, 6, 0.9], [238, 16, 0.82], [276, 11, 0.7], [318, 15, 0.8], [348, 7, 0.86]],
    wear: { notches: 3, spalls: 3, bite: 0.56 } },
  // A long slab whose beds step down to one end.
  { planes: [[78, 60, 0.62], [97, 49, 0.72], [112, 33, 0.84], [259, 56, 0.8], [282, 40, 0.86], [171, 42, 0.66], [8, 46, 0.64], [190, 15, 0.68], [152, 9, 0.74], [214, 20, 0.8], [350, 12, 0.68], [22, 17, 0.74], [322, 9, 0.8], [58, 13, 0.94], [96, 7, 0.98], [128, 12, 0.92], [250, 10, 0.94], [287, 6, 0.98]],
    wear: { notches: 5, spalls: 0, deep: 0.2 } },
  // A many-sided block of talus.
  { planes: [[62, 53, 0.72], [148, 47, 0.68], [230, 58, 0.78], [310, 44, 0.7], [20, 34, 0.76], [102, 31, 0.8], [186, 29, 0.8], [268, 30, 0.76], [348, 57, 0.8], [44, 9, 0.84], [84, 13, 0.88], [126, 7, 0.82], [165, 12, 0.88], [207, 6, 0.86], [248, 14, 0.88], [290, 8, 0.84], [329, 12, 0.86], [4, 7, 0.82]],
    wear: { notches: 4, spalls: 2, deep: 0.13, bite: 0.46 }, open: 0.85, seed: 1013 },
  // A craggy lump of ejecta, much pitted.
  { planes: [[52, 56, 0.76], [118, 41, 0.78], [176, 54, 0.7], [243, 45, 0.8], [301, 59, 0.82], [356, 37, 0.7], [28, 24, 0.84], [84, 19, 0.82], [146, 21, 0.86], [205, 18, 0.8], [270, 23, 0.86], [328, 16, 0.8], [58, 5, 0.9], [115, 8, 0.88], [172, 4, 0.86], [232, 7, 0.88], [292, 6, 0.9], [350, 8, 0.86]],
    wear: { notches: 6, spalls: 2, bite: 0.42, rough: 0.045 } },
];

/**
 * Breccia that broke off the head of the buttress in the gorge and leans on its two sheer sides. The ground there is a
 * height field, so alone it draws a flat prism with a level lid. x, z and r are metres, then stretch, turn and shape.
 */
const TOWER = [
  [60.6, -88.6, 3.3, 1.0, 2.9, 0.9, 0.4, 4, 0.1], [63.6, -89.6, 3.0, 1.1, 2.3, 0.9, 1.3, 1, -0.1], [66.2, -91.9, 3.5, 0.9, 2.9, 1.0, 2.2, 5, 0.1],
  [69.0, -94.6, 3.1, 1.0, 2.4, 1.1, 3.4, 4, 0], [70.6, -98.4, 3.6, 1.1, 2.8, 0.9, 5.1, 2, 0.1], [57.4, -87.4, 2.9, 1.1, 2.2, 1.0, 2.6, 0, 0],
  [65.0, -95.4, 1.7, 1.2, 0.9, 1.0, 0.9, 2, 0.3], [61.4, -92.2, 1.35, 1.0, 0.9, 1.2, 2.9, 0, 0.3], [67.4, -99.2, 2.1, 1.1, 1.0, 1.0, 1.9, 3, 0.3],
  [70.6, -92.4, 3.1, 1.0, 1.9, 1.1, 0.9, 0, 0], [67.6, -89.2, 2.7, 1.1, 1.8, 1.0, 4.2, 2, 0],
].map(([x, z, r, sx, sy, sz, yaw, shape, depth]) => ({ x, z, r, sx, sy, sz, yaw, shape, depth, tilt: 0.09, lean: yaw * 2.3 }));

/** The root of a rock goes this far under its middle, in radii, so no tilt or slope lays the base bare. */
const ROOT = 1.15;

/** Planes of one boulder and its base. Radius about 1. */
function rockPlanes({ planes }) {
  const turn = Math.PI / 180;
  return [[0, -1, 0, ROOT], ...planes.map(([a, e, d]) => [Math.cos(a * turn) * Math.cos(e * turn), Math.sin(e * turn), Math.sin(a * turn) * Math.cos(e * turn), d])];
}

/**
 * The blocks as they stand today, each around its own middle: planes in `local`, and `faces`. Where two faces
 * meet at more than 50 degrees, a slab of uneven width is gone from the edge, so no block has a box corner.
 */
function slabFaces() {
  return SLABS.map((slab, i) => {
    const local = slab.planes.map((f) => [f[0], f[1], f[2], f[3] - dot(f, [slab.x, slab.y, slab.z])]);
    const r = rng(6400 + i);
    const size = clamp(0.3 * Math.min(slab.a, slab.b, 1.2 * slab.h), 0.1, 0.75);
    const faces = cutSolid(local);
    const bevels = [];
    faces.forEach((f, k) => faces.slice(0, k).forEach((g) => {
      if (Math.min(f.normal[1], g.normal[1]) < -0.5 || dot(f.normal, g.normal) > 0.64) return;
      const edge = f.ring.filter((p) => g.ring.includes(p));
      if (edge.length < 2) return;
      const mid = middle(...edge);
      const along = unit(edge[0].map((v, n) => v - edge[1][n]));
      const k0 = 0.3 + 0.4 * r();
      const turn = (r() - 0.5) * Math.min(0.5, (1.2 * size) / Math.sqrt(gap(...edge))); // A long edge loses its whole length.
      const n = unit([0, 1, 2].map((t) => k0 * f.normal[t] + (1 - k0) * g.normal[t] + turn * along[t]));
      bevels.push([...n, dot(n, mid) - size * (0.35 + 0.65 * r())]);
    }));
    const planes = [...local, ...bevels];
    return { slab, local: planes, faces: cutSolid(planes, 0.03) };
  });
}

/** Longest edge of a triangle around a point of a megablock, in metres. Small where a person can stand close. */
function slabGrain({ group, x, y, z }) {
  if (group === 'rim') return () => (x > 10 ? 0.24 : 0.28);
  if (group === 'spur') {
    // The split rock and the lip stand at hand. The spurs below the overlook are 15 m away and more.
    const near = x > 24 ? 0.26 : 0.42;
    return (px, py) => (py + y < -4.5 ? clamp(near + 0.07 - 0.1 * (py + y + 4.5), 0.5, 4) : py + y > 2.6 ? 1.5 * near : near);
  }
  // The outer walls of the cleft face the plateau and the side path, so their fractures need triangles
  // much shorter than one joint block. What stands behind the closed end is never seen.
  return (px, py, pz) => {
    if (pz + z > 19.6) return 1;
    if (Math.abs(px + x + 0.6) < 4.4 && pz + z > -13) return py + y < 3.4 ? 0.24 : 0.34;
    return px + x > -13 ? 0.5 : 0.8;
  };
}

/**
 * One mesh for a group of megablocks. What lies well under the dust is left out. `contact` holds
 * the contact layer of each block that stands out of the ground, from the same triangles.
 */
function meshSlabs(group, ground) {
  const position = [];
  const normal = [];
  const contact = [];
  const blocks = slabFaces();
  blocks.forEach(({ slab, local, faces }, i) => {
    if (slab.group !== group) return;
    const { x, y, z } = slab;
    // The neighbours, less all that can break off them. A plane that leaves no room between two blocks drops the pair.
    const own = [...new Set(faces.flatMap(({ ring }) => ring))];
    const rest = blocks.filter(({ slab: o }) => o !== slab && (o.x - x) ** 2 + (o.z - z) ** 2 < 144)
      .map(({ slab: o, local: f }) => f.map((e) => [e[0], e[1], e[2], e[3] + dot(e, [o.x - x, o.y - y, o.z - z]) - DEEP]))
      .filter((o) => !o.some((f) => own.every((p) => dot(f, p) > f[3])));
    // Nothing can see what lies under the dust, or inside a neighbour. The triangles grow with the depth in
    // there, slowly, because a sudden change would never let `refine` end.
    const dust = (p) => (ground(p[0] + x, p[2] + z) ?? -1e9) - 0.35 - p[1] - y;
    const within = (o, p, least) => {
      let deep = 1e9;
      for (const f of o) {
        deep = Math.min(deep, f[3] - dot(f, p));
        if (deep <= least) return least;
      }
      return deep;
    };
    const keep = (...corners) => !corners.every((p) => dust(p) > 0) && !rest.some((o) => corners.every((p) => within(o, p, 0) > 0));
    const near = slabGrain(slab);
    const grain = (px, py, pz, size) => {
      const least = near(px, py, pz);
      if (size <= least * least) return least;
      const p = [px, py, pz];
      let deep = Math.max(dust(p), 0.15);
      for (const o of rest) deep = within(o, p, deep);
      return least * (1 + 1.4 * Math.min(deep - 0.15, 3));
    };
    const { cuts, move } = cleave(local, faces, slab, 9000 + i * 31, (p) => dust(p) > 0.4 || rest.some((o) => within(o, p, 0) > 0));
    const solid = meshSolid(cutFaces(faces, [...bands(faces, y), ...cuts]), grain, move);
    const g = drawSolid(solid, 0.9, keep);
    for (let k = 0; k < g.position.length; k += 3) {
      position.push(g.position[k] + x, g.position[k + 1] + y, g.position[k + 2] + z);
    }
    for (const v of g.normal) normal.push(v);
    // The footprint needs the whole solid, so no triangle is left out.
    const layer = slabContact(solid.ids.map((k) => solid.points[k]), slab, ground);
    if (layer) contact.push({ slab: i, ...layer });
  });
  return { position, normal, contact };
}

/**
 * Planes with every sharp corner of their solid cut off, each at its own angle, but never facing down, because
 * an underside sinks the whole rock. Corners nearer than `weld`
 * to each other become one, so no face is a sliver.
 */
function blunt(planes, seed) {
  const r = rng(seed);
  const tips = [...new Set(cutSolid(planes).flatMap(({ ring }) => ring))].filter((p) => p[1] > -0.3);
  return [...planes, ...tips.map((p) => {
    const [x, y, z] = p.map((v) => v + 0.5 * (r() - 0.5));
    const n = unit([x, Math.max(y, 0.05), z]);
    return [...n, dot(n, p) - 0.03 - 0.07 * r()];
  })];
}

const CLIFFS = [4, 1, 2];

/** Six boulder shapes, each as a solid and its mesh: fine for rocks at hand, coarser for rocks out of reach, and as stones. */
function shapes(put) {
  return FORMS.map((form, s) => {
    const planes = rockPlanes(form);
    const cut = blunt(planes, 700 + s * 13);
    const make = (solid, grain, crease, lines = false, wear = form.wear, open = form.open ?? 0.6) => {
      const { cuts, move } = weather(solid, form.seed ?? 800 + s * 40, wear);
      const body = meshSolid(cutFaces(cutSolid(solid, 0.045), lines ? cuts : []), (x, y) => grain * (1 + 2 * Math.max(0, -0.45 - y)), move, open);
      return { solid: body, mesh: drawSolid(body, crease) };
    };
    const fine = make(cut, 0.15, 0.87, true);
    put(`boulder${s}`, fine.mesh);
    // A block on the far wall is metres wide and stands alone in full sunlight, so its few long facets read as a box.
    // It breaks along more and deeper joints than a rock at hand. Three shapes are enough: each lies its own way.
    const cliff = CLIFFS.includes(s) && make(cut, 0.25, 0.87, true, { ...form.wear, notches: 8, deep: 0.27, spalls: 2, bite: 0.6, chip: 0.08, rough: 0.05 }, 0.6);
    return { fine, cliff, outer: make(cut, 0.36, 0.87), stone: make(planes, 0.9, 0.9) };
  });
}

/** A stretched rock can turn a smooth normal away from the drawn side of its triangle, which starts at `o`. Such a corner takes the normal of the triangle. */
function upright(position, normal, o) {
  const [a, b, c] = [0, 3, 6].map((k) => [position[o + k], position[o + k + 1], position[o + k + 2]]);
  const flat = cross(a, b, c);
  for (let k = o; k < o + 9; k += 3) {
    if (normal[k] * flat[0] + normal[k + 1] * flat[1] + normal[k + 2] * flat[2] <= 0) normal.set(facing(flat), k);
  }
}

/**
 * The shade of the gorge. No shadow map reaches it, and the shader lights each facet there that turns to the Sun, however
 * deep the rock stands in the shade of a wall. On a dark block that draws white hairlines. So the normals of
 * a rock that stands there turn just out of the Sun. A whole rock is in the shade or not, so none keeps one lone lit edge.
 */
const SUN_RISE = Math.tan((11.6 * Math.PI) / 180);
const SUN = unit([SUN_X, SUN_RISE, SUN_Z]);
const DARK = 1.94; // Angle from the Sun at which the relief of the shader catches no light either: 111 degrees.
function dusk(position, normal, o) {
  const flat = unit(cross(...[0, 3, 6].map((k) => [position[o + k], position[o + k + 1], position[o + k + 2]])));
  const turned = (n, d, angle) => {
    const side = facing(n.map((e, i) => e - d * SUN[i]), [-SUN_Z, 0, SUN_X]);
    return side.map((e, i) => e * Math.sin(angle) + SUN[i] * Math.cos(angle));
  };
  for (let k = o; k < o + 9; k += 3) {
    let n = [normal[k], normal[k + 1], normal[k + 2]];
    const d = dot(n, SUN);
    if (d <= Math.cos(DARK)) continue;
    n = turned(n, d, DARK);
    // Never past the drawn side of the facet. A facet that looks right at the Sun keeps a normal along its own plane.
    if (dot(n, flat) < 0.06) {
      const c = clamp(dot(flat, SUN), -1, 1);
      n = turned(flat, c, Math.max(Math.acos(c), Math.min(DARK, Math.acos(c) + 1.5)));
    }
    normal.set(n, k);
  }
}

/** Many placed rocks as one mesh in world space. */
function merge(out, name, rocks) {
  const total = rocks.reduce((n, { mesh }) => n + mesh.position.length, 0);
  const position = new Float32Array(total);
  const normal = new Float32Array(total);
  const seats = new Float32Array((total / 3) * 2);
  let o = 0;
  for (const { m, seat: own, mesh, dark } of rocks) {
    // Normals turn with the inverse scale.
    const k = [0, 4, 8].map((c) => 1 / (m[c] ** 2 + m[c + 1] ** 2 + m[c + 2] ** 2));
    for (let i = 0; i < mesh.position.length; i += 3, o += 3) {
      const x = mesh.position[i];
      const y = mesh.position[i + 1];
      const z = mesh.position[i + 2];
      const a = mesh.normal[i] * k[0];
      const b = mesh.normal[i + 1] * k[1];
      const c = mesh.normal[i + 2] * k[2];
      let long = 0;
      for (let t = 0; t < 3; t++) {
        position[o + t] = m[t] * x + m[4 + t] * y + m[8 + t] * z + m[12 + t];
        const n = m[t] * a + m[4 + t] * b + m[8 + t] * c;
        normal[o + t] = n;
        long += n * n;
      }
      // The same guard as in `facing`, without a list for each of 300,000 normals.
      const scale = long > 1e-16 && long < 1e60 ? 1 / Math.sqrt(long) : 0;
      for (let t = 0; t < 3; t++) normal[o + t] = scale ? normal[o + t] * scale : t % 2;
      seats.set(own, (o / 3) * 2);
      if (i % 9 !== 6) continue;
      upright(position, normal, o - 6);
      if (dark) dusk(position, normal, o - 6);
    }
  }
  out[`${name}Position`] = position;
  out[`${name}Normal`] = normal;
  out[`${name}Seat`] = seats;
}

// --- Seating

/** Column-major matrix of a stretched rock: scale, turn, then lean. */
function pose(b, y) {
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

/** Lowest ground under a rock, so no side of it hangs over a slope. */
function lowestGround(ground, x, z, r) {
  let y = ground(x, z);
  for (let i = 0; i < 8; i++) y = Math.min(y, ground(x + r * Math.cos(i * 0.785), z + r * Math.sin(i * 0.785)));
  return y;
}

/** A solid in place: its points, each with its height over the ground. `m` can still move down. */
function place({ points }, m, ground) {
  return points.map((p) => {
    const [x, y, z] = [0, 1, 2].map((i) => m[i] * p[0] + m[4 + i] * p[1] + m[8 + i] * p[2] + m[12 + i]);
    return [x, z, y - ground(x, z)];
  });
}

/**
 * Seat one rock in the dust. `depth` is the height of its middle over the ground, in radii. Then push it
 * down until no point of an underside shows, because a visible underside reads as floating. Returns the
 * matrix and the points in place, or null if the slope then hides the rock.
 */
function seat(b, solid, depth, ground) {
  const y = (b.r > 0.36 ? ground(b.x, b.z) : lowestGround(ground, b.x, b.z, b.r)) + b.r * b.sy * depth;
  const m = pose(b, y);
  const at = place(solid, m, ground);
  // Normals turn with the inverse scale. Sides end in the base, and the base is checked.
  const k = [0, 4, 8].map((c) => 1 / (m[c] ** 2 + m[c + 1] ** 2 + m[c + 2] ** 2));
  const under = solid.faces.map(({ normal }) => {
    const n = [0, 1, 2].map((i) => m[i] * k[0] * normal[0] + m[4 + i] * k[1] * normal[1] + m[8 + i] * k[2] * normal[2]);
    return n[1] < -0.3 * Math.sqrt(dot(n, n));
  });
  let bare = 0;
  let top = -1e9;
  solid.ids.forEach((id, i) => {
    if (under[solid.from[Math.floor(i / 3)]]) bare = Math.max(bare, at[id][2] + 0.05 * b.r);
  });
  m[13] -= bare;
  for (const p of at) {
    p[2] -= bare;
    top = Math.max(top, p[2]);
  }
  return top > 0.12 * b.r ? { m, at } : null;
}

// --- Clasts in the dust

/**
 * The Apollo reflector and gnomon: x and z of each middle, metres. They stand on the flat shelf right of the way out of
 * the cleft, three metres from the route, where no view of Earth, the massif or the gorge holds them. lunarBoulders.js
 * builds them. The dust is swept clear for them here.
 */
export const HARDWARE = [
  { kind: 'reflector', x: 4.75, z: -16.5, reach: 0.62 },
  { kind: 'gnomon', x: 3.5, z: -16.2, reach: 0.34 },
];

/** Where the clasts lie: x from and to, z from and to, how many tries. The dust near the visitor gets the most. */
const FIELDS = [
  [-3.2, 1.8, -13, 16, 900], // The floor of the cleft.
  [-11, 9, -19, -10.5, 2300], // The sill and the way out.
  [-10, 9, -27.5, -18, 3100], // The apron of the overlook.
  [-2.8, 2.8, -26.5, -23, 700], // The foot of a tall phone picture.
  [-17, -3, -22, -13, 1700], // The large boulders left of the way.
  [8, 31, -28, -14, 2600], // The side path.
  [33, 41, -36, -25, 700], // The lip of the gorge.
];
const LEAST = 0.016; // Radius in metres.
const LARGE = 0.034; // From here on a clast shows more chipping.
const LANE = 0.85; // Half width of the ground under the boots. Only the small ones lie there.

const WAY = [[0, -22], [-0.1, -17.4], ...SIDE_PATH]; // From the overlook, back to the way out of the cleft and on to the side path.

/** Distance to the line on which a visitor walks out of the cleft and along the side path. */
function laneDistance(x, z) {
  let best = z > -22 ? Math.abs(x + 0.75) : 9;
  for (let i = 1; i < WAY.length; i++) {
    const [ax, az] = WAY[i - 1];
    const [ex, ez] = [WAY[i][0] - ax, WAY[i][1] - az];
    const t = clamp(((x - ax) * ex + (z - az) * ez) / (ex * ex + ez * ez), 0, 1);
    best = Math.min(best, Math.sqrt((x - ax - t * ex) ** 2 + (z - az - t * ez) ** 2));
  }
  return best;
}

/**
 * Angular clasts, 3 to 11 cm across, in the dust near the visitor. They lie in loose clusters, as ejecta does, thicker
 * at the foot of a boulder, and none lies in a rock, on a steep bank or where the drop begins. All are flat enough to step on.
 */
function scatter(ground) {
  const r = rng(7117);
  const list = [];
  const steep = (x, z, y) => {
    const [a, b] = [ground(x + 0.25, z), ground(x, z + 0.25)];
    return a === null || b === null || (a - y) ** 2 + (b - y) ** 2 > 0.02;
  };
  for (const [x0, x1, z0, z1, tries] of FIELDS) {
    const rocks = [...BOULDERS, ...COBBLES].filter((b) => b.x > x0 - 2 && b.x < x1 + 2 && b.z > z0 - 2 && b.z < z1 + 2);
    const large = rocks.filter((b) => b.r > 0.36);
    const slabs = SLABS.filter((s) => s.x > x0 - s.a - s.b && s.x < x1 + s.a + s.b && s.z > z0 - s.a - s.b && s.z < z1 + s.a + s.b);
    for (let i = 0; i < tries; i++) {
      let x = x0 + (x1 - x0) * r();
      let z = z0 + (z1 - z0) * r();
      const size = LEAST + 0.033 * r() ** 3;
      const own = [r(), r(), r(), r(), r(), r(), r()]; // Always as many draws, so a refused clast moves no other.
      const boulder = large.length && own[0] < 0.22 ? large[Math.floor(own[1] * large.length)] : null;
      if (boulder) {
        const out = boulder.r * (1 + 0.9 * own[2] ** 1.6);
        x = boulder.x + Math.cos(own[3] * 6.283) * out;
        z = boulder.z + Math.sin(own[3] * 6.283) * out;
      } else if (own[1] > 0.3 + 1.5 * noise(x / 2.3, z / 2.3, 83) + 0.9 * noise(x / 0.7, z / 0.7, 84)) continue;
      const lane = laneDistance(x, z);
      if (size > 0.026 && lane < LANE) continue;
      const reach = z > -13 ? 0.9 : x > 33 ? 0 : 4;
      if (lane > reach && walkDistance(x, z) > reach) continue; // The lane lies in the walk area, so near it all is well.
      if (HARDWARE.some((h) => (h.x - x) ** 2 + (h.z - z) ** 2 < h.reach ** 2)) continue;
      if (rocks.some((b) => (b.x - x) ** 2 + (b.z - z) ** 2 < (0.94 * b.r + size) ** 2)) continue;
      const y = ground(x, z);
      if (y === null || steep(x, z, y) || slabs.some((s) => slabTop(s, x, z) > y - 0.05)) continue;
      const big = size > LARGE;
      list.push({
        x, z, r: size, shape: big ? CHIPS + Math.floor(own[4] * (CLASTS - CHIPS)) : Math.floor(own[4] * CHIPS),
        yaw: own[5] * 6.283, tilt: 0.5 * (own[6] - 0.5), lean: own[4] * 40, sx: 0.85 + 0.45 * own[2], sy: 0.62 + 0.4 * own[3], sz: 0.8 + 0.4 * own[6],
      });
    }
  }
  return list;
}

/** Solids of the clasts: chips with ten faces, then chipped stones with the planes of a boulder. */
function clastForms() {
  const r = rng(303);
  const chips = Array.from({ length: CHIPS }, (_, s) => {
    const sides = Array.from({ length: 6 }, (_, i) => [(i + 0.75 * r()) * 60, 6 + 20 * r(), 0.7 + 0.24 * r()]);
    const tops = Array.from({ length: 3 }, (_, i) => [(i + 0.7 * r()) * 120, 44 + 22 * r(), 0.5 + 0.2 * r()]);
    const planes = rockPlanes({ planes: [...sides, ...tops] });
    const { move } = weather(planes, 1400 + 17 * s, { notches: 0, spalls: 0, chip: 0.05, rough: 0.05 });
    return meshSolid(cutSolid(planes, 0.045), () => 9, move);
  });
  const stones = Array.from({ length: CLASTS - CHIPS }, (_, s) => {
    const planes = rockPlanes(FORMS[s ? 5 : 1]);
    const { move } = weather(planes, 1500 + 17 * s, { notches: 2, spalls: 1, deep: 0.2 });
    return meshSolid(cutSolid(planes, 0.045), () => 0.9, move);
  });
  return [...chips, ...stones].map((solid) => ({ solid, mesh: drawSolid(solid, 0.93) }));
}

/** Seat the clasts. Each shape is one instanced draw. A clast is smaller than a texel or two of the contact map, so it leaves one soft spot there. */
function bakeClasts(out, map, ground) {
  const forms = clastForms();
  const sets = forms.map(() => ({ matrix: [], seat: [] }));
  for (const b of scatter(ground)) {
    const s = seat(b, forms[b.shape].solid, 0.34, ground);
    if (!s) continue;
    sets[b.shape].matrix.push(...s.m);
    sets[b.shape].seat.push(b.r, albedoShift(b.x, b.z));
    softSpot(map, b.x, b.z, b.r + 0.07, 0.62);
  }
  forms.forEach(({ mesh }, s) => {
    store(out)(`clast${s}`, mesh);
    out[`clast${s}Matrix`] = new Float32Array(sets[s].matrix);
    out[`clast${s}Seat`] = new Float32Array(sets[s].seat);
  });
  for (const { x, z, reach } of HARDWARE) softSpot(map, x, z, reach, 0.7);
}

// --- Contact shade

/** Bounds and texel counts of the contact map: 1/16 m, over every rock. */
export const CONTACT_MAP = {
  minX: NEAR.minX, maxX: NEAR.maxX, minZ: NEAR.minZ, maxZ: NEAR.maxZ,
  nx: (NEAR.maxX - NEAR.minX) * 16, nz: (NEAR.maxZ - NEAR.minZ) * 16,
};

/** Convex outline of [x, z] points, counterclockwise. */
function outline(points) {
  const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (list) => {
    const h = [];
    for (const q of list) {
      while (h.length > 1) {
        const [a, b] = [h[h.length - 2], h[h.length - 1]];
        if ((b[0] - a[0]) * (q[1] - a[1]) - (b[1] - a[1]) * (q[0] - a[0]) > 0) break;
        h.pop();
      }
      h.push(q);
    }
    h.pop();
    return h;
  };
  return [...half(p), ...half(p.reverse())];
}

/** Distance from a point to an outline. 0 inside. */
function outside(ring, x, z) {
  let best = 1e9;
  let inside = true;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[i + 1 === ring.length ? 0 : i + 1];
    const ex = b[0] - a[0];
    const ez = b[1] - a[1];
    const px = x - a[0];
    const pz = z - a[1];
    if (ex * pz - ez * px < 0) inside = false;
    const t = clamp((px * ex + pz * ez) / (ex * ex + ez * ez || 1), 0, 1);
    best = Math.min(best, (px - t * ex) ** 2 + (pz - t * ez) ** 2);
  }
  return inside ? 0 : Math.sqrt(best);
}

/**
 * Darken the ground where a rock blocks the sky: from `dark` at the seam to 1 at `reach` metres.
 * The seam is the true cut of the solid by the ground, and leaning sides carry the shade outward.
 */
function shadeContact(map, { ids }, at, size, reach, dark) {
  const seam = [];
  const eaves = at.filter((p) => p[2] > 0 && p[2] < 0.7 * size);
  for (let i = 0; i < ids.length; i++) {
    const a = at[ids[i]];
    const b = at[ids[i % 3 === 2 ? i - 2 : i + 1]];
    if (a[2] > 0 === b[2] > 0) continue;
    const t = a[2] / (a[2] - b[2]);
    seam.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
  }
  if (seam.length < 3) return;
  const foot = outline(seam);
  const brow = outline([...seam, ...eaves]);
  const { minX, minZ, maxX, nx, nz } = CONTACT_MAP;
  const texel = (maxX - minX) / nx;
  const xs = brow.map((p) => p[0]);
  const zs = brow.map((p) => p[1]);
  const cell = (v, min, n) => clamp(Math.floor((v - min) / texel), 0, n - 1);
  const i1 = cell(Math.max(...xs) + reach, minX, nx);
  const j1 = cell(Math.max(...zs) + reach, minZ, nz);
  for (let j = cell(Math.min(...zs) - reach, minZ, nz); j <= j1; j++) {
    for (let i = cell(Math.min(...xs) - reach, minX, nx); i <= i1; i++) {
      const x = minX + (i + 0.5) * texel;
      const z = minZ + (j + 0.5) * texel;
      const d = 0.5 * (outside(foot, x, z) + outside(brow, x, z));
      if (d >= reach) continue;
      const k = 1 - d / reach;
      map[j * nx + i] = Math.round(map[j * nx + i] * (1 - (1 - dark) * k * k));
    }
  }
}

const TEXEL = (CONTACT_MAP.maxX - CONTACT_MAP.minX) / CONTACT_MAP.nx;

/** A round shade under a small thing: `dark` in the middle, 1 at `reach` metres. */
function softSpot(map, x, z, reach, dark) {
  const { minX, minZ, nx, nz } = CONTACT_MAP;
  const cells = Math.ceil(reach / TEXEL);
  const [ci, cj] = [Math.floor((x - minX) / TEXEL), Math.floor((z - minZ) / TEXEL)];
  for (let j = Math.max(0, cj - cells); j <= Math.min(nz - 1, cj + cells); j++) {
    for (let i = Math.max(0, ci - cells); i <= Math.min(nx - 1, ci + cells); i++) {
      const d = Math.sqrt((minX + (i + 0.5) * TEXEL - x) ** 2 + (minZ + (j + 0.5) * TEXEL - z) ** 2) / reach;
      if (d < 1) map[j * nx + i] = Math.round(map[j * nx + i] * (1 - (1 - dark) * (1 - d) ** 2));
    }
  }
}

const SLAB_SHADE = 0.28; // Light left at the foot of a megablock.

/**
 * Where a megablock stands on the drawn ground. For each texel middle: the surfaces of the closed
 * solid above the ground, up-facing minus down-facing. Not 0 means rock. `top` is the most rock
 * above ground at any texel middle.
 */
function footprint(closed, slab, ground) {
  const { minX, maxX, minZ, maxZ } = CONTACT_MAP;
  const col = (p) => (p[0] + slab.x - minX) / TEXEL - 0.5;
  const row = (p) => (p[2] + slab.z - minZ) / TEXEL - 0.5;
  const least = [1e9, 0, 1e9];
  const most = [-1e9, 0, -1e9];
  for (const p of closed) {
    for (let k = 0; k < 3; k += 2) {
      if (p[k] < least[k]) least[k] = p[k];
      if (p[k] > most[k]) most[k] = p[k];
    }
  }
  const i0 = Math.floor(col(least));
  const j0 = Math.floor(row(least));
  const w = Math.ceil(col(most)) + 1 - i0;
  const h = Math.ceil(row(most)) + 1 - j0;
  const count = new Int16Array(w * h);
  const floor = new Float32Array(w * h).fill(NaN);
  let top = 0;
  // The lower end always comes first, so two triangles agree on the edge they share.
  const under = (p, q) => p[1] < q[1] || (p[1] === q[1] && p[2] < q[2]);
  const cross = (a, b, j) => a[2] + (b[2] - a[2]) * ((j - a[1]) / (b[1] - a[1]));
  const tri = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]; // Height, row, column.
  for (let t = 0; t < closed.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const p = closed[t + k];
      tri[k][0] = p[1] + slab.y;
      tri[k][1] = row(p) - j0;
      tri[k][2] = col(p) - i0;
    }
    const [a, b, c] = tri;
    const area = (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]);
    if (area === 0) continue;
    const perCol = ((b[1] - a[1]) * (c[0] - a[0]) - (c[1] - a[1]) * (b[0] - a[0])) / area;
    const perRow = ((c[2] - a[2]) * (b[0] - a[0]) - (b[2] - a[2]) * (c[0] - a[0])) / area;
    let [low, mid, high] = under(b, a) ? [b, a, c] : [a, b, c];
    if (under(high, mid)) [mid, high] = [high, mid];
    if (under(mid, low)) [low, mid] = [mid, low];
    for (let j = Math.ceil(low[1]); j < high[1]; j++) {
      const e = cross(low, high, j);
      const f = j < mid[1] ? cross(low, mid, j) : cross(mid, high, j);
      const end = Math.max(e, f);
      for (let i = Math.ceil(Math.min(e, f)); i < end; i++) {
        const o = j * w + i;
        if (floor[o] !== floor[o]) {
          const x = minX + (i + i0 + 0.5) * TEXEL;
          const z = minZ + (j + j0 + 0.5) * TEXEL;
          floor[o] = ground(clamp(x, minX, maxX - 1e-3), clamp(z, minZ, maxZ - 1e-3));
        }
        const y = a[0] + perCol * (i - a[2]) + perRow * (j - a[1]);
        if (y <= floor[o] + 0.01) continue;
        count[o] += area > 0 ? 1 : -1;
        top = Math.max(top, y - floor[o]);
      }
    }
  }
  return { i0, j0, w, h, count, top };
}

/**
 * Contact layer of one megablock: a box of texels with the squared distance to its footprint, in
 * texels. `reach` is where the shade ends, in metres. A block that hardly shows shades hardly any
 * ground. Null if the ground hides the block.
 */
function slabContact(closed, slab, ground) {
  const foot = footprint(closed, slab, ground);
  const reach = Math.min(slab.h > 2 ? 1.1 : 0.6, 0.5 * foot.top);
  let [i0, i1, j0, j1] = [1e9, -1, 1e9, -1];
  for (let j = 0; j < foot.h; j++) {
    for (let i = 0; i < foot.w; i++) {
      if (!foot.count[j * foot.w + i]) continue;
      if (i < i0) i0 = i;
      if (i > i1) i1 = i;
      if (j < j0) j0 = j;
      j1 = j;
    }
  }
  if (i1 < 0) return null;
  const far = Math.ceil(reach / TEXEL + 0.5); // No shade from here on.
  const w = i1 - i0 + 1 + 2 * far;
  const h = j1 - j0 + 1 + 2 * far;
  // First along each column, then the best of the columns at hand.
  const rise = new Uint16Array(w * h).fill(far);
  for (let j = j0; j <= j1; j++) {
    for (let i = i0; i <= i1; i++) if (foot.count[j * foot.w + i]) rise[(j - j0 + far) * w + i - i0 + far] = 0;
  }
  for (let o = w; o < w * h; o++) rise[o] = Math.min(rise[o], rise[o - w] + 1);
  for (let o = w * (h - 1) - 1; o >= 0; o--) rise[o] = Math.min(rise[o], rise[o + w] + 1);
  const near = new Uint16Array(w * h);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const o = j * w + i;
      let best = rise[o] ** 2;
      for (let k = 1; k * k < best; k++) {
        if (i >= k) best = Math.min(best, k * k + rise[o - k] ** 2);
        if (i + k < w) best = Math.min(best, k * k + rise[o + k] ** 2);
      }
      near[o] = best;
    }
  }
  return { i0: foot.i0 + i0 - far, j0: foot.j0 + j0 - far, w, h, reach, near };
}

/**
 * The contact map of all rocks: the loose rocks, then each megablock in the order of SLABS. Every
 * step rounds to a byte, so the order is fixed and does not depend on which worker ended first.
 */
export function joinContact(baked) {
  const map = baked.looseContact.slice();
  const { nx, nz } = CONTACT_MAP;
  const layers = SLAB_GROUPS.flatMap((group) => baked[`${group}Contact`].map((near, k) => ({ near, ...baked[`${group}ContactBox`][k] })));
  for (const { near, i0, j0, w, h, reach } of layers.sort((a, b) => a.slab - b.slab)) {
    const light = Array.from({ length: Math.ceil(reach / TEXEL + 0.5) ** 2 + 1 }, (_, d) => {
      const k = Math.max(0, 1 - (Math.max(0, Math.sqrt(d) - 0.5) * TEXEL) / reach);
      return 1 - (1 - SLAB_SHADE) * k * k;
    });
    for (let j = Math.max(0, -j0); j < Math.min(h, nz - j0); j++) {
      for (let i = Math.max(0, -i0); i < Math.min(w, nx - i0); i++) {
        const o = (j + j0) * nx + i + i0;
        map[o] = Math.round(map[o] * light[near[j * w + i]]);
      }
    }
  }
  return map;
}

/** Collects baked meshes by name. */
const store = (out) => (name, { position, normal }) => {
  out[`${name}Position`] = new Float32Array(position);
  out[`${name}Normal`] = new Float32Array(normal);
};

/** The mesh of one megablock group, in place and rooted three metres under the ground, and its contact layers. */
export function bakeSlabs(group, ground) {
  const out = {};
  const mesh = meshSlabs(group, ground);
  store(out)(group, mesh);
  out[`${group}Contact`] = mesh.contact.map(({ near }) => near);
  out[`${group}ContactBox`] = mesh.contact.map(({ near, ...box }) => box);
  const { x, z } = SLABS.find((slab) => slab.group === group);
  const own = [1.6, albedoShift(x, z)];
  out[`${group}Seat`] = new Float32Array((out[`${group}Position`].length / 3) * 2).map((_, i) => own[i % 2]);
  return out;
}

/** Loose rocks, seated in the ground, and their contact map, without the megablocks. `Seat` holds [size, tone]. */
export function bakeRocks(ground) {
  const out = {};
  const forms = shapes(store(out));
  const map = new Uint8Array(CONTACT_MAP.nx * CONTACT_MAP.nz).fill(255);
  const seated = (rocks, { solid, mesh }, depth, dark) => rocks.flatMap((b) => {
    const s = seat(b, solid, depth(b), ground);
    if (!s) return [];
    shadeContact(map, solid, s.at, b.r, Math.max(0.07, 0.45 * b.r), dark);
    return { m: s.m, seat: [b.r, albedoShift(b.x, b.z)], mesh };
  });
  // The ground already holds the dust skirt of a large rock, so the rock sits low in it.
  const low = (b) => (b.r > 0.36 ? 0.13 : 0.36);
  const close = (b) => walkDistance(b.x, b.z) < 2.4 + 2.2 * b.r;
  const outer = [];
  const stones = [];
  forms.forEach((form, s) => {
    const of = (list) => list.filter((b) => b.shape === s);
    // Boulders at hand share one fine mesh for each shape. The rest is merged, so it costs two draws.
    const fine = seated(of(BOULDERS).filter(close), form.fine, low, 0.28);
    out[`boulder${s}Matrix`] = new Float32Array(fine.flatMap((k) => [...k.m]));
    out[`boulder${s}Seat`] = new Float32Array(fine.flatMap((k) => k.seat));
    outer.push(...seated(of(BOULDERS).filter((b) => !close(b)), form.outer, low, 0.28));
    stones.push(...seated(of(COBBLES), form.stone, () => 0.3, 0.4));
  });
  // Past the near field the drawn ground is a coarser mesh. It stays within 0.3 m of the true
  // ground on the talus, so these rocks sit that much deeper. The contact map does not reach them.
  const coarse = (x, z) => ground(x, z) ?? terrainHeight(x, z) - 0.3;
  // A large block has a point each hand's breadth, so it asks for the ground between corners half a metre apart.
  const corners = new Map();
  const corner = (i, j) => {
    const key = i * 65536 + j;
    if (!corners.has(key)) corners.set(key, coarse(i / 2, j / 2));
    return corners.get(key);
  };
  const rough = (x, z) => {
    const [i, j] = [Math.floor(x * 2), Math.floor(z * 2)];
    const [u, v] = [x * 2 - i, z * 2 - j];
    return (corner(i, j) * (1 - u) + corner(i + 1, j) * u) * (1 - v) + (corner(i, j + 1) * (1 - u) + corner(i + 1, j + 1) * u) * v;
  };
  // Up to this height the ground toward the Sun shades a place: the least of the four corners of its cell, two metres wide.
  const shades = new Map();
  const shade = (i, j) => {
    const key = i * 65536 + j;
    if (!shades.has(key)) {
      let y = -1e9;
      for (let d = 2; d < 700; d *= 1.09) y = Math.max(y, terrainHeight(2 * i + SUN_X * d, 2 * j + SUN_Z * d) - SUN_RISE * d);
      shades.set(key, y);
    }
    return shades.get(key);
  };
  const under = (x, z) => {
    const [i, j] = [Math.floor(x / 2), Math.floor(z / 2)];
    return Math.min(shade(i, j), shade(i + 1, j), shade(i, j + 1), shade(i + 1, j + 1));
  };
  // The blocks on the buttress also shade each other, and the visitor sees only their dark side.
  for (const b of [...CASCADE, ...TOWER]) {
    const large = b.r > 1.5;
    const { solid, mesh } = large ? forms[CLIFFS[b.shape % CLIFFS.length]].cliff : forms[b.shape][b.r > 0.95 ? 'outer' : 'stone'];
    const s = seat(b, solid, b.depth ?? 0.55, large ? rough : coarse);
    if (s) outer.push({ m: s.m, seat: [b.r, albedoShift(b.x, b.z)], mesh, dark: TOWER.includes(b) || under(b.x, b.z) > s.m[13] });
  }
  bakeClasts(out, map, ground);
  merge(out, 'outer', outer);
  merge(out, 'stones', stones);
  out.looseContact = map;
  return out;
}
