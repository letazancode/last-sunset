import {
  BufferAttribute, BufferGeometry, Color, DataTexture, Group, InstancedBufferAttribute, InstancedMesh, LinearFilter,
  LinearMipmapLinearFilter, Mesh, MeshBasicMaterial, MeshStandardMaterial, RGBAFormat, RepeatWrapping, Vector2,
} from 'three';
import { CLASTS, HARDWARE, SHAPES, SLAB_GROUPS } from './rockGeometry.js';
import { NEAR, hash, terrainHeight } from './terrainMath.js';
import { NEAR_DX, NEAR_DZ, drawnHeight } from './worldBake.js';

/** One set of rocks. The bake worker already seated each one in the ground. */
function rocks(baked, set, material) {
  const matrix = baked[`${set}Matrix`]; // Only the fine boulders are instanced. The rest is in world space.
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(baked[`${set}Position`], 3));
  g.setAttribute('normal', new BufferAttribute(baked[`${set}Normal`], 3));
  let mesh;
  if (matrix) {
    if (!matrix.length) return null;
    g.setAttribute('seat', new InstancedBufferAttribute(baked[`${set}Seat`], 2));
    mesh = new InstancedMesh(g, material, matrix.length / 16);
    mesh.instanceMatrix = new InstancedBufferAttribute(matrix, 16);
    mesh.computeBoundingSphere();
  } else {
    g.setAttribute('seat', new BufferAttribute(baked[`${set}Seat`], 2));
    mesh = new Mesh(g, material);
    g.computeBoundingSphere();
  }
  mesh.name = set;
  mesh.castShadow = mesh.receiveShadow = true;
  return mesh;
}

// --- Apollo surface hardware

/** The drawn ground, as the near mesh stores it. */
const corners = new Map(); // Each vertex of the hardware asks for its ground, and they all share a few corners.
function corner(i, j) {
  const key = j * NEAR.nx + i;
  if (!corners.has(key)) corners.set(key, Math.fround(terrainHeight(NEAR.minX + i * NEAR_DX, NEAR.minZ + j * NEAR_DZ)));
  return corners.get(key);
}
const ground = (x, z) => drawnHeight(corner, x, z);

const add = (p, q, k = 1) => [p[0] + q[0] * k, p[1] + q[1] * k, p[2] + q[2] * k];
const dot = (p, q) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
const cross = (p, q) => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
const unit = (p) => {
  const l = 1 / Math.sqrt(dot(p, p));
  return [p[0] * l, p[1] * l, p[2] * l];
};
const UP = [0, 1, 0];

/** Closed solids of one finish, joined to one mesh. A frame is [side, up, front], a right-handed set of unit vectors. */
class Part {
  constructor() {
    this.position = [];
    this.normal = [];
    this.uv = [];
    this.color = [];
    this.lift = []; // Metres above the ground, for the dust.
    this.sill = 0; // Metres from the ground to the lower edge where dust gathers again, on a box that stands clear of it.
  }

  /** Flat if `n` is left out. No solid here has a triangle without an area. */
  triangle(p, uv, tone, n) {
    const flat = n ?? new Array(3).fill(unit(cross(add(p[1], p[0], -1), add(p[2], p[0], -1))));
    for (let k = 0; k < 3; k++) {
      this.position.push(...p[k]);
      this.normal.push(...flat[k]);
      this.uv.push(...uv[k]);
      this.color.push(...tone);
      this.lift.push(p[k][1] - ground(p[k][0], p[k][2]) - this.sill);
    }
  }

  quad([a, b, c, d], [ua, ub, uc, ud], tone, n) {
    this.triangle([a, b, c], [ua, ub, uc], tone, n && [n[0], n[1], n[2]]);
    this.triangle([a, c, d], [ua, uc, ud], tone, n && [n[0], n[2], n[3]]);
  }

  /** A box. With `cells`, each side is a grid, and `crush` moves its points, so foil hangs in facets. */
  box(at, frame, size, tone = WHITE, cells = 1, crush = (p) => p) {
    for (let i = 0; i < 3; i++) {
      const [j, k] = [(i + 1) % 3, (i + 2) % 3];
      for (const way of [-1, 1]) {
        const point = (s, t) => {
          const e = [0, 0, 0];
          e[i] = way;
          e[j] = (2 * s) / cells - 1;
          e[k] = (2 * t) / cells - 1;
          const own = crush(e); // From the place on the box alone, so two sides agree on their common edge.
          return frame.reduce((p, axis, o) => add(p, axis, 0.5 * size[o] * own[o]), at);
        };
        const uv = (s, t) => [(s / cells) * size[j] * 4 + i * 0.37, (t / cells) * size[k] * 4 + way * 0.21];
        for (let s = 0; s < cells; s++) {
          for (let t = 0; t < cells; t++) {
            const ring = [[s, t], [s + 1, t], [s + 1, t + 1], [s, t + 1]];
            if (way < 0) ring.reverse();
            this.quad(ring.map((q) => point(...q)), ring.map((q) => uv(...q)), tone);
          }
        }
      }
    }
  }

  /** Points of a circle around `axis`. */
  static circle(at, axis, r, sides) {
    const a = unit(cross(axis, Math.abs(axis[1]) < 0.9 ? UP : [1, 0, 0]));
    const b = cross(axis, a);
    return Array.from({ length: sides }, (_, i) => {
      const t = (i / sides) * 2 * Math.PI;
      const out = add(a.map((e) => e * Math.cos(t)), b, Math.sin(t));
      return { p: add(at, out, r), n: out };
    });
  }

  /** A round bar from p to q, closed at both ends. */
  bar(p, q, r0, r1 = r0, sides = 10, tone = WHITE) {
    const axis = unit(add(q, p, -1));
    const long = Math.sqrt(dot(add(q, p, -1), add(q, p, -1)));
    const [low, high] = [Part.circle(p, axis, r0, sides), Part.circle(q, axis, r1, sides)];
    for (let i = 0; i < sides; i++) {
      const k = (i + 1) % sides;
      const [u, v] = [i / sides, (i + 1) / sides];
      this.quad([low[i].p, low[k].p, high[k].p, high[i].p], [[0, u], [0, v], [long * 4, v], [long * 4, u]], tone, [low[i].n, low[k].n, low[k].n, low[i].n]);
      this.triangle([p, low[k].p, low[i].p], [[0, 0], [0.1, v], [0.1, u]], tone);
      this.triangle([q, high[i].p, high[k].p], [[0, 0], [0.1, u], [0.1, v]], tone);
    }
  }

  /** A flat ring that stands `high` metres over `at`, along the axis. */
  ring(at, axis, inner, outer, high, sides = 12) {
    const [a, b, c, d] = [[at, outer], [add(at, axis, high), outer], [add(at, axis, high), inner], [at, inner]].map(([p, r]) => Part.circle(p, axis, r, sides));
    const uv = [[0, 0], [0.05, 0], [0.05, 0.05], [0, 0.05]];
    for (let i = 0; i < sides; i++) {
      const k = (i + 1) % sides;
      const inward = (n) => n.map((e) => -e);
      this.quad([a[i].p, a[k].p, b[k].p, b[i].p], uv, WHITE, [a[i].n, a[k].n, a[k].n, a[i].n]);
      this.quad([b[i].p, b[k].p, c[k].p, c[i].p], uv, WHITE);
      this.quad([c[i].p, c[k].p, d[k].p, d[i].p], uv, WHITE, [inward(a[i].n), inward(a[k].n), inward(a[k].n), inward(a[i].n)]);
      this.quad([d[i].p, d[k].p, a[k].p, a[i].p], uv, WHITE);
    }
  }

  /** A corner cube of glass: three square facets that meet in a deep corner, closed at the back. */
  prism(at, axis, r) {
    const rim = Part.circle(at, axis, r, 12);
    const deep = add(at, axis, -0.7 * r);
    // The rim of a facet rises to the middle of its side, so each four triangles lie in one plane.
    const edge = rim.map(({ p, n }, i) => {
      const off = (((i % 4) - 2) * Math.PI) / 6;
      return add(p, axis, i % 4 ? 0.7 * r * (Math.cos(off) / 0.5 - 1) * 0.35 : 0);
    });
    const back = add(at, axis, -1.1 * r);
    for (let i = 0; i < 12; i++) {
      const k = (i + 1) % 12;
      // A facet keeps its lean, but its shade bends toward the axis, so each cube catches the Sun at one point.
      const flat = unit(cross(add(edge[i], deep, -1), add(edge[k], deep, -1)));
      const bend = (inward) => unit(add(add(axis, inward, -0.7), flat, 0.35));
      this.triangle([deep, edge[i], edge[k]], [[0, 0], [1, 0], [0, 1]], WHITE, [bend([0, 0, 0]), bend(rim[i].n), bend(rim[k].n)]);
      this.triangle([back, edge[k], edge[i]], [[0, 0], [1, 0], [0, 1]], WHITE);
    }
  }

  mesh(name, material) {
    const g = new BufferGeometry();
    for (const [key, size] of [['position', 3], ['normal', 3], ['uv', 2], ['color', 3], ['lift', 1]]) {
      if (key !== 'color' || material.vertexColors) g.setAttribute(key, new BufferAttribute(new Float32Array(this[key]), size));
    }
    const mesh = new Mesh(g, material);
    mesh.name = name;
    mesh.castShadow = mesh.receiveShadow = true;
    // The terrain frees the geometry of all it holds. The finish and its textures go with it.
    g.addEventListener('dispose', () => {
      material.normalMap?.dispose();
      material.roughnessMap?.dispose();
      material.dispose();
    });
    return mesh;
  }
}

const WHITE = [1, 1, 1];
const grey = (v) => [v, v, v];

/** Tiles of a normal map and a roughness map, from a slope and a roughness for each texel. */
function finish(size, texel) {
  const bump = new Uint8Array(size * size * 4).fill(255);
  const rough = new Uint8Array(size * size * 4).fill(255);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const [sx, sy, matte] = texel(i, j);
      const o = 4 * (j * size + i);
      unit([sx, sy, 1]).forEach((e, k) => (bump[o + k] = Math.round(127.5 + 127.5 * e)));
      rough[o + 1] = Math.round(255 * matte);
    }
  }
  const [normalMap, roughnessMap] = [bump, rough].map((data) => {
    const t = new DataTexture(data, size, size, RGBAFormat);
    t.wrapS = t.wrapT = RepeatWrapping;
    t.magFilter = LinearFilter;
    t.minFilter = LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = 4;
    t.needsUpdate = true;
    return t;
  });
  return { normalMap, roughnessMap };
}

/** Crumpled Kapton: flat facets in two sizes, each with its own lean, and a sharp crease between them. */
function crinkle(size = 128) {
  const facet = (i, j, cells, seed) => {
    const [x, y] = [(i / size) * cells, (j / size) * cells];
    let best = 9;
    let own = [0, 0];
    let bow = [0, 0];
    for (let v = Math.floor(y) - 1; v <= Math.floor(y) + 1; v++) {
      for (let u = Math.floor(x) - 1; u <= Math.floor(x) + 1; u++) {
        const [a, b] = [(u + cells) % cells, (v + cells) % cells];
        const d = (u + hash(a, b, seed) - x) ** 2 + (v + hash(a, b, seed + 1) - y) ** 2;
        if (d > best) continue;
        best = d;
        own = [hash(a, b, seed + 2) - 0.5, hash(a, b, seed + 3) - 0.5];
        bow = [x - u - hash(a, b, seed), y - v - hash(a, b, seed + 1)];
      }
    }
    return own.map((e, k) => e + 0.7 * bow[k]); // Each facet is a little hollow, so its shine has a gradient.
  };
  return finish(size, (i, j) => {
    const [large, small] = [facet(i, j, 7, 51), facet(i, j, 19, 61)];
    return [0.8 * large[0] + 0.3 * small[0], 0.8 * large[1] + 0.3 * small[1], 0.8 + 0.3 * small[0]];
  });
}

/** Aluminium brushed along u: the slope changes across the lines only, so a glint spreads across them. */
const brushed = (size = 64) => finish(size, (i, j) => [0, 0.34 * (hash(0, j, 71) - 0.5) + 0.05 * (hash(i, j, 72) - 0.5), 0.78 + 0.22 * hash(i >> 4, j, 73)]);

/** The place of a point: metres in the world, and its height above the ground. */
const SITE_VERTEX = /* glsl */ `
#include <common>
attribute float lift;
varying vec4 vSite;`;

const SITE_FRAGMENT = /* glsl */ `
#include <common>
varying vec4 vSite;
uniform vec2 uWear; // How much dust the finish holds, and how much its tone varies.

float siteHash( vec3 p ) {
  vec3 q = fract( p * 0.1031 );
  q += dot( q, q.zyx + 31.32 );
  return fract( ( q.x + q.y ) * q.z );
}

float siteNoise( vec3 p ) {
  vec3 i = floor( p );
  vec3 f = p - i;
  f *= f * ( 3.0 - 2.0 * f );
  vec2 o = vec2( 0.0, 1.0 );
  vec4 low = vec4( siteHash( i ), siteHash( i + o.yxx ), siteHash( i + o.xyx ), siteHash( i + o.yyx ) );
  vec4 high = vec4( siteHash( i + o.xxy ), siteHash( i + o.yxy ), siteHash( i + o.xyy ), siteHash( i + o.yyy ) );
  vec4 a = mix( low, high, f.z );
  vec2 b = mix( a.xy, a.zw, f.y );
  return mix( b.x, b.y, f.x );
}

// Light that the bloom can take, or none. NaN fails both tests.
vec3 siteLight( vec3 c ) {
  float sum = c.r + c.g + c.b;
  return sum >= 0.0 && sum < 6.0e4 ? c : vec3( 0.0 );
}`;

/** Dust of the landing: thick on the feet, thin above, up to 22 cm. It lies on what faces up, and it takes the shine away. */
const DUST = /* glsl */ `
#include <metalnessmap_fragment>
float grainFade = smoothstep( 0.3, 1.0, 160.0 * length( fwidth( vSite.xyz ) ) );
float patches = siteNoise( vSite.xyz * 36.0 );
float grains = mix( siteNoise( vSite.xyz * 160.0 ), 0.5, grainFade );
float lying = smoothstep( - 0.3, 0.8, inverseTransformDirection( normalize( vNormal ), viewMatrix ).y );
float dusty = 1.0 - smoothstep( 0.05, 0.22, vSite.w + 0.16 * ( patches - 0.5 ) + 0.06 * ( grains - 0.5 ) );
dusty = uWear.x * saturate( dusty * mix( 0.72, 1.0, lying ) + 0.3 * lying * patches );
float worn = uWear.y * ( 0.55 * ( patches - 0.5 ) + 0.3 * ( grains - 0.5 ) - 0.4 * smoothstep( 0.66, 0.8, siteNoise( vSite.xyz * vec3( 21.0, 95.0, 21.0 ) ) ) );
diffuseColor.rgb = mix( diffuseColor.rgb * ( 1.0 + worn ), vec3( 0.0423, 0.0395, 0.0369 ) * ( 0.35 + 0.5 * grains ), dusty );
metalnessFactor *= 1.0 - dusty;
roughnessFactor = mix( saturate( roughnessFactor * ( 1.0 - 0.35 * worn ) ), 0.95, dusty );`;

/**
 * Light that the Moon sends back. The scene has no map of its surroundings, so a metal would be black away from the Sun.
 * The mirror of a surface sees black sky above and lit dust below, and the dust also lights each side that faces it. There
 * is no air, so nothing else lights a side in the shade. A glint rolls off below its limit and keeps its hue. In the copper
 * light the eye is wide open, so the paint and the metal come down to the level of the rock around them.
 */
const MOONSHINE = /* glsl */ `
#include <lights_fragment_end>
{
  vec3 up = inverseTransformDirection( normal, viewMatrix );
  vec3 seen = inverseTransformDirection( reflect( - geometryViewDir, normal ), viewMatrix );
  float under = smoothstep( 0.4, - 0.55, seen.y );
  float copper = 0.0;
  vec3 around = ambientLightColor * RECIPROCAL_PI;
  #if NUM_HEMI_LIGHTS > 0
    around += mix( hemisphereLights[ 0 ].groundColor, hemisphereLights[ 0 ].skyColor, 0.5 + 0.5 * seen.y ) * RECIPROCAL_PI;
  #endif
  #if NUM_DIR_LIGHTS > 0
    vec3 sun = directionalLights[ 0 ].color;
    #if NUM_HEMI_LIGHTS > 0
      copper = smoothstep( 0.0, 1.0, sqrt( max( hemisphereLights[ 0 ].skyColor.r, 0.0 ) / max( 0.08 * sun.r, 1.0e-7 ) ) ); // No soft light in the Sun.
    #endif
    around += sun * under * mix( 0.0058, 0.0036, smoothstep( 0.0, - 1.0, seen.y ) );
    reflectedLight.indirectDiffuse += sun * ( 0.004 + 0.012 * max( 0.0, - up.y ) ) * BRDF_Lambert( material.diffuseContribution );
    float limit = mix( 0.55, 0.3, material.roughness ) * mix( 1.0, 0.045, copper ) * max( sun.r, max( sun.g, sun.b ) );
    vec3 glint = siteLight( reflectedLight.directSpecular );
    reflectedLight.directSpecular = glint * ( limit / max( limit + max( glint.r, max( glint.g, glint.b ) ), 1.0e-7 ) );
  #endif
  float rim = pow( 1.0 - saturate( dot( normal, geometryViewDir ) ), 5.0 );
  reflectedLight.indirectSpecular += around * mix( material.specularColorBlended, vec3( 1.0 ), rim * ( 1.0 - 0.8 * material.roughness ) );
  reflectedLight.directDiffuse = siteLight( reflectedLight.directDiffuse ) * mix( 1.0, mix( 0.34, 0.8, dusty ), copper );
  reflectedLight.indirectDiffuse = siteLight( reflectedLight.indirectDiffuse );
  reflectedLight.indirectSpecular = siteLight( reflectedLight.indirectSpecular );
}`;

function hardwareMaterial({ wear, ...settings }) {
  const material = new MeshStandardMaterial(settings);
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uWear = { value: new Vector2(...wear) };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', SITE_VERTEX)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSite = vec4( position, lift );');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', SITE_FRAGMENT)
      .replace('#include <metalnessmap_fragment>', DUST)
      .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\nnormal = normalize( mix( normal, nonPerturbedNormal, dusty ) );')
      .replace('#include <lights_fragment_end>', MOONSHINE);
  };
  material.customProgramCacheKey = () => 'apollo-hardware';
  return material;
}

/** Earth hangs here, and the reflector faces it. The Sun of the scene comes from the same side. */
const EARTH = [18 * (Math.PI / 180), 10.5 * (Math.PI / 180)];
const SINK = 0.015; // Metres of a foot in the dust.
/**
 * Metres. A texel of the shadow map is 1.7 cm wide here and its filter is 2.5 cm, so a thin bar leaves only a grey smear.
 * An unseen bar of this radius casts the shadow of each thin one, and its edge falls where the filter is at a half.
 */
const SHADE = 0.021;

/** A round pad on a ball joint: it lies along the ground, 1.5 cm deep. Returns the joint. */
function pad(part, x, z, r, thick) {
  const y = ground(x, z);
  const n = unit([ground(x - r, z) - ground(x + r, z), 2 * r, ground(x, z - r) - ground(x, z + r)]);
  const foot = add([x, y, z], n, -SINK);
  const top = add(foot, n, thick);
  part.bar(foot, top, r, 0.86 * r, 16);
  part.bar(add(top, n, -0.002), add(top, n, 0.6 * thick), 0.34 * r, 0.26 * r, 10);
  return add(top, n, 0.5 * thick);
}

/**
 * Laser ranging retroreflector on a tripod, after those of Apollo 11 and 14. Its corner cubes send light straight back to
 * Earth. It has 64 of them, where the real ones have 100.
 */
function reflector({ foil, metal, matte, glass, shade }, { x, z }) {
  const [turn, high] = EARTH;
  const ahead = [Math.sin(turn), 0, -Math.cos(turn)];
  const side = cross(UP, ahead);
  const face = add(ahead.map((e) => e * Math.cos(high)), UP, Math.sin(high));
  const rise = cross(face, side);
  const tray = [side, rise, face];
  const stand = [side, UP, ahead];
  const base = [x, ground(x, z), z];
  const place = (s, u, f, frame = stand, from = base) => frame.reduce((p, axis, i) => add(p, axis, [s, u, f][i]), from);

  // The array: a tray with a raised lip, and a prism deep in each ring.
  const middle = place(0, 0.75, 0.06);
  const on = (s, u, f) => place(s, u, f, tray, middle);
  metal.box(middle, tray, [0.6, 0.6, 0.03]);
  for (const way of [-1, 1]) {
    metal.box(on(0.305 * way, 0, 0.012), tray, [0.018, 0.628, 0.06]);
    metal.box(on(0, 0.305 * way, 0.012), tray, [0.592, 0.018, 0.058]);
  }
  for (let i = 0; i < 8; i++) {
    for (let j = 0; j < 8; j++) {
      const [s, u] = [(i - 3.5) * 0.071, (j - 3.5) * 0.071];
      metal.ring(on(s, u, 0.014), face, 0.024, 0.031, 0.016);
      glass.prism(on(s, u, 0.026), face, 0.0238);
    }
  }

  // The foil blanket on its back, loose and crumpled.
  const sag = (e) => {
    const [a, b, c] = e.map((v) => Math.round(v * 60));
    const k = (seed) => hash(a * 131 + c, b, seed) - 0.5;
    const round = 1 - 0.07 * (Math.abs(e[0] * e[1]) + Math.abs(e[1] * e[2]) + Math.abs(e[2] * e[0])); // A blanket has no sharp corner.
    return [e[0] * round + 0.05 * k(81), e[1] * round + 0.05 * k(82), e[2] * round + 0.3 * k(83)];
  };
  foil.box(on(0, 0, -0.07), tray, [0.56, 0.56, 0.1], WHITE, 14, sag);

  // The radiator housing under it: a dark core, white panels with open seams, and louvres on the side of the visitor.
  const box = [0.36, 0.2, 0.24];
  const hold = place(0, 0.4, -0.12);
  matte.sill = 0.27; // The boots of the crew threw dust on its lower edge.
  const at = (s, u, f) => place(s, u, f, stand, hold);
  matte.box(hold, stand, box, grey(0.02));
  const panel = 0.206;
  for (const s of [-1, 1]) {
    matte.box(at(s * 0.0905, box[1] / 2 + 0.003, 0), stand, [0.176, 0.008, 0.236], grey(panel));
    matte.box(at(s * (box[0] / 2 + 0.003), 0, 0.0605), stand, [0.008, 0.194, 0.116], grey(panel));
    matte.box(at(s * (box[0] / 2 + 0.003), 0, -0.0605), stand, [0.008, 0.194, 0.116], grey(0.94 * panel));
  }
  matte.box(at(0.0905, 0, -box[2] / 2 - 0.003), stand, [0.176, 0.194, 0.008], grey(panel));
  for (let i = 0; i < 6; i++) {
    const lean = unit(add(UP, ahead, 0.75));
    matte.box(at(-0.0905, (i - 2.5) * 0.032, -box[2] / 2 - 0.006), [side, lean, cross(side, lean)], [0.17, 0.03, 0.004], grey(panel));
  }
  for (const s of [-1, 1]) for (const u of [-1, 1]) metal.bar(at(0.0905 + s * 0.076, u * 0.085, -box[2] / 2 - 0.004), at(0.0905 + s * 0.076, u * 0.085, -box[2] / 2 - 0.01), 0.005, 0.004, 8);

  matte.sill = 0;

  // The yoke that carries the tray, with its two hinge knobs.
  for (const s of [-1, 1]) {
    metal.bar(at(s * 0.14, 0.09, 0.1), on(s * 0.2, -0.24, -0.02), 0.014);
    metal.bar(at(s * 0.17, 0.1, -0.08), on(s * 0.27, 0.12, -0.018), 0.01);
    metal.bar(on(s * 0.312, 0, 0), on(s * 0.336, 0, 0), 0.02, 0.018, 12);
  }

  // Three telescopic legs. Each foot finds its own ground.
  const hub = at(0, -0.115, 0);
  metal.bar(at(0, -0.09, 0), at(0, -0.15, 0), 0.07, 0.055, 16);
  for (const angle of [0.1, 2.2, -2.0]) {
    const out = add(ahead.map((e) => e * Math.cos(angle)), side, Math.sin(angle));
    const hip = add(hub, out, 0.055);
    const joint = pad(metal, base[0] + out[0] * 0.45, base[2] + out[2] * 0.45, 0.055, 0.028);
    const along = (t) => add(hip, add(joint, hip, -1), t);
    metal.bar(hip, along(0.56), 0.019);
    metal.bar(along(0.52), joint, 0.0145);
    shade.bar(along(0.52), joint, SHADE);
    metal.bar(along(0.53), along(0.59), 0.024, 0.024, 12);
    metal.bar(at(out[0] * 0.02, -0.148, 0), along(0.3), 0.008, 0.008, 8);
  }

  // The boom: a sight for the azimuth, with a grey-scale target on top.
  const root = at(-0.17, 0.06, -0.1);
  const tip = place(-0.4, 1.02, -0.24);
  metal.bar(root, tip, 0.012, 0.0095);
  shade.bar(root, tip, SHADE);
  metal.bar(add(tip, UP, -0.012), add(tip, UP, 0.006), 0.035, 0.035, 16);
  metal.bar(add(tip, UP, 0.004), add(tip, UP, 0.1), 0.004, 0.003, 8);
  [0.012, 0.045, 0.11, 0.2].forEach((v, i) => matte.box(add(add(tip, side, (i - 1.5) * 0.017), UP, 0.055), stand, [0.017, 0.05, 0.004], grey(v)));
}

/** The gnomon: a staff that hangs upright on a small tripod, with a grey scale on it and a color chart on one leg. */
function gnomon({ metal, matte, shade }, { x, z }) {
  const base = [x, ground(x, z), z];
  const up = (y) => add(base, UP, y);
  const hub = 0.26;
  metal.bar(up(hub - 0.014), up(hub + 0.014), 0.03, 0.026, 16);
  metal.bar(up(hub + 0.013), up(hub + 0.036), 0.018, 0.0155, 12); // The collar that holds the staff.
  metal.bar(up(0.13), up(0.62), 0.0085, 0.0085, 10);
  shade.bar(up(0.13), up(0.62), SHADE);
  for (let i = 0; i < 9; i++) matte.bar(up(0.3 + i * 0.034), up(0.334 + i * 0.034), 0.0135, 0.0135, 12, grey(i % 2 ? 0.014 : 0.03 + 0.021 * i));
  metal.bar(up(0.085), up(0.14), 0.021, 0.016, 12); // The weight that keeps the staff upright.
  [2.75, 0.65, -1.45].forEach((angle, leg) => {
    const out = [Math.sin(angle), 0, -Math.cos(angle)];
    const joint = pad(metal, x + out[0] * 0.234, z + out[2] * 0.234, 0.034, 0.024);
    const hip = add(up(hub), out, 0.014);
    const way = add(joint, hip, -1);
    metal.bar(hip, joint, 0.0105, 0.0085, 10);
    shade.bar(hip, joint, SHADE);
    if (leg) return;
    // The chart lies on the leg that points to the visitor.
    const down = unit(way);
    const across = unit(cross(down, UP));
    const lift = cross(across, down);
    const sheet = add(add(hip, way, 0.5), lift, 0.0135);
    const frame = [across, lift.map((e) => -e), down].map((e, i) => (i === 1 ? lift : e));
    const right = dot(cross(frame[0], frame[1]), frame[2]) > 0 ? frame : [across.map((e) => -e), lift, down];
    matte.box(sheet, right, [0.064, 0.005, 0.15], grey(0.17));
    [[0.17, 0.028, 0.018], [0.03, 0.09, 0.034], [0.022, 0.042, 0.13], [0.012, 0.012, 0.012], [0.05, 0.05, 0.05], [0.11, 0.11, 0.11]].forEach((tone, i) => {
      matte.box(add(add(add(sheet, right[0], i % 2 ? 0.0145 : -0.0145), down, (Math.floor(i / 2) - 1) * 0.046), lift, 0.003), right, [0.025, 0.003, 0.04], tone);
    });
  });
}

/** The hardware that the crew left beside the overlook: four finishes, one draw each, and the bars that only cast a shadow. */
function createHardware() {
  const group = new Group();
  group.name = 'apollo-hardware';
  const parts = { foil: new Part(), metal: new Part(), matte: new Part(), glass: new Part(), shade: new Part() };
  const build = { reflector, gnomon };
  for (const item of HARDWARE) build[item.kind](parts, item);
  // The dust of this Moon returns a quarter of what a plain matte surface does, and the exposure fits it. So the paint and
  // the metal have a quarter to a third of their true albedo too, or they would burn out in the Sun.
  const finishes = {
    foil: { color: new Color(0.5, 0.27, 0.07), metalness: 1, roughness: 0.4, normalScale: new Vector2(0.9, 0.9), wear: [0.5, 0.3], ...crinkle() },
    metal: { color: new Color(0.21, 0.214, 0.222), metalness: 1, roughness: 0.38, wear: [1, 0.5], ...brushed() },
    matte: { vertexColors: true, metalness: 0, roughness: 0.88, wear: [0.9, 0.6] },
    glass: { color: new Color(0.006, 0.009, 0.014), metalness: 0, roughness: 0.22, wear: [0.12, 0] },
  };
  for (const [name, settings] of Object.entries(finishes)) group.add(parts[name].mesh(`apollo-${name}`, hardwareMaterial(settings)));
  group.add(parts.shade.mesh('apollo-shade', new MeshBasicMaterial({ colorWrite: false, depthWrite: false })));
  return group;
}

/**
 * All rocks: the megablocks, six shapes of boulder, the boulders out of reach, the loose stones and the clasts in the dust,
 * and the hardware that stands among them.
 */
export function createRocks(material, baked) {
  const group = new Group();
  group.name = 'impact-breccia';
  const sets = [...SLAB_GROUPS, 'outer', 'stones'];
  for (let s = 0; s < SHAPES; s++) sets.push(`boulder${s}`);
  for (let s = 0; s < CLASTS; s++) sets.push(`clast${s}`);
  for (const set of sets) {
    const mesh = rocks(baked, set, material);
    if (mesh) group.add(mesh);
  }
  group.add(createHardware());
  return group;
}
