import {
  BufferAttribute, BufferGeometry, DataTexture, Group, HalfFloatType, LinearFilter, LinearMipmapLinearFilter,
  Mesh, RGBAFormat, RedFormat, RepeatWrapping, Sphere, Vector3,
} from 'three';
import { Bootprints } from './bootprints.js';
import { createRocks } from './lunarBoulders.js';
import { createGroundMaterial, createPrintMaterial, createRockMaterial, createSharedUniforms, updateSharedUniforms } from './lunarShading.js';
import { PRINT, TILE_SIZE } from './regolithTextures.js';
import { NEAR, SPAWN, clampWalk, onRock, terrainHeight } from './terrainMath.js';
import { CONTACT_MAP, CRATER_MAP, TASKS, WIDE_MAP, drawnHeight, joinHorizons, joinRocks, partsOf, splitsAD } from './worldBake.js';

const BOOT_OFFSET = 0.14; // metres from the line of travel
const HALF_STANCE = 0.12; // the controller already moved the foot this far

/** Run all bake tasks on a few workers. The main thread takes over if a worker cannot start. */
async function bakeAll() {
  // Longest first, so no lane ends on a long job. Any task not named here still runs, last.
  const first = ['near', 'far2', 'far3', 'rocks', 'craterHorizon3', 'craterHorizon2', 'far1', 'craterHorizon4', 'mid', 'far0', 'craterHorizon1', 'cleftRight', 'spur', 'cleftLeft', 'far4', 'breccia', 'craterHorizon5', 'craterHorizon6', 'rim', 'far5', 'fine', 'wideHorizon1'];
  const queue = [...first, ...Object.keys(TASKS).filter((name) => !first.includes(name))];
  const results = {};
  const lane = async () => {
    let worker;
    try {
      worker = new Worker(new URL('./worldWorker.js', import.meta.url), { type: 'module' });
    } catch {
      return;
    }
    try {
      while (queue.length) {
        const name = queue.shift();
        try {
          results[name] = await new Promise((resolve, reject) => {
            worker.onmessage = (e) => resolve(e.data.result);
            worker.onerror = (e) => reject(new Error(e.message || 'worker failed'));
            worker.postMessage(name);
          });
        } catch (error) {
          console.warn('[last-sunset] Bake worker failed. The main thread does the rest.', error);
          return;
        }
      }
    } finally {
      worker.terminate();
    }
  };
  const lanes = Math.min(8, Math.max(1, (navigator.hardwareConcurrency || 4) - 1));
  if (typeof Worker === 'function') await Promise.all(Array.from({ length: lanes }, lane));
  for (const name of Object.keys(TASKS)) {
    if (results[name]) continue;
    results[name] = TASKS[name]();
    await new Promise((resolve) => setTimeout(resolve)); // Let the page draw.
  }
  return results;
}

export class LunarWorld {
  constructor({ scene, renderer, state }) {
    this.spawn = { ...SPAWN };
    this.renderer = renderer;
    this.scene = scene;
    this.state = state;
    this.group = new Group();
    this.group.name = 'lunar-world';
    this.heights = null;
    this.textures = [];
    this.uniforms = createSharedUniforms();
    updateSharedUniforms(this.uniforms, state);
    scene.add(this.group);
  }

  async init() {
    const baked = await bakeAll();
    const u = this.uniforms;
    u.tFine.value = this._tile(baked.fine.data, TILE_SIZE, TILE_SIZE);
    u.tMid.value = this._tile(baked.mid.data, TILE_SIZE, TILE_SIZE);
    u.tRock.value = this._tile(baked.breccia.data, TILE_SIZE, TILE_SIZE);
    u.tMacro.value = this._tile(baked.macro.data, 512, 512);
    const print = this._tile(baked.print.data, PRINT.texW * PRINT.variants, PRINT.texH, false);
    const horizons = joinHorizons(baked);
    const rocks = joinRocks(baked);
    u.tHorNear.value = this._map(baked.near.map, NEAR, RGBAFormat);
    u.tHorCrater.value = this._map(horizons.crater, CRATER_MAP, RedFormat);
    u.tHorWide.value = this._map(horizons.wide, WIDE_MAP, RedFormat);
    u.tContact.value = this._tile(rocks.contact, CONTACT_MAP.nx, CONTACT_MAP.nz, false, RedFormat);

    this.heights = baked.near.heights;
    this.materials = [createGroundMaterial(u), createRockMaterial(u), createPrintMaterial(u, print)];
    const [ground, rock, prints] = this.materials;
    this._buildNear(baked.near, ground);
    partsOf(baked, 'far').forEach((part, i) => this._buildFar(part, i, baked.near, ground));
    this.group.add(createRocks(rock, rocks));
    this.bootprints = new Bootprints(prints, (x, z) => this.getHeightAt(x, z), (x, z) => this.getSurfaceAt(x, z));
    this.group.add(this.bootprints.mesh);
    // Nothing here moves.
    this.group.traverse((o) => {
      o.updateMatrix();
      o.matrixAutoUpdate = false;
    });
  }

  // --- Build

  _tile(data, w, h, repeat = true, format = RGBAFormat) {
    const t = new DataTexture(data, w, h, format);
    if (repeat) t.wrapS = t.wrapT = RepeatWrapping;
    t.magFilter = LinearFilter;
    t.minFilter = LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    return this._keep(t);
  }

  _map(halves, { nx, nz }, format) {
    const t = new DataTexture(halves, nx, nz, format, HalfFloatType);
    t.magFilter = t.minFilter = LinearFilter;
    return this._keep(t);
  }

  _keep(texture) {
    texture.needsUpdate = true;
    this.textures.push(texture);
    this.renderer.initTexture(texture);
    return texture;
  }

  /** One mesh for a part of a shared vertex set. Parts let the camera skip what it cannot see. */
  _part(attributes, index, material, name) {
    const g = new BufferGeometry();
    for (const [key, a] of Object.entries(attributes)) g.setAttribute(key, a);
    g.setIndex(new BufferAttribute(index, 1));
    const p = attributes.position.array;
    const min = new Vector3(1e9, 1e9, 1e9);
    const max = new Vector3(-1e9, -1e9, -1e9);
    const v = new Vector3();
    for (let i = 0; i < index.length; i += 3) {
      v.fromArray(p, index[i] * 3);
      min.min(v);
      max.max(v);
    }
    // One vertex of three was read, so add one cell of margin.
    g.boundingSphere = new Sphere(min.clone().add(max).multiplyScalar(0.5), min.distanceTo(max) / 2 + 40);
    const mesh = new Mesh(g, material);
    mesh.name = name;
    mesh.receiveShadow = true;
    // Terrain shades itself from the horizon maps, with no shadow-map stair steps.
    mesh.castShadow = false;
    this.group.add(mesh);
  }

  _surface(position, normal, aux) {
    return { position: new BufferAttribute(position, 3), normal: new BufferAttribute(normal, 3), aux: new BufferAttribute(aux, 4, true) };
  }

  _buildNear({ heights, position, normal, aux, lipCells, lipPosition, lipNormal, lipAux, lipIndex }, material) {
    const attributes = this._surface(position, normal, aux);
    const { nx, nz } = NEAR;
    const TX = 3;
    const TZ = 3;
    for (let tz = 0; tz < TZ; tz++) {
      for (let tx = 0; tx < TX; tx++) {
        const i0 = Math.round((tx / TX) * (nx - 1));
        const i1 = Math.round(((tx + 1) / TX) * (nx - 1));
        const j0 = Math.round((tz / TZ) * (nz - 1));
        const j1 = Math.round(((tz + 1) / TZ) * (nz - 1));
        const list = new Uint32Array((i1 - i0) * (j1 - j0) * 6);
        let o = 0;
        for (let j = j0; j < j1; j++) {
          for (let i = i0; i < i1; i++) {
            if (lipCells[j * (nx - 1) + i]) continue; // The fine strip draws this cell.
            const a = j * nx + i;
            const b = a + 1;
            const c = a + nx;
            const d = c + 1;
            // Every triangle runs counterclockwise from above.
            if (splitsAD(heights[a], heights[b], heights[c], heights[d])) {
              list[o++] = a; list[o++] = c; list[o++] = d;
              list[o++] = a; list[o++] = d; list[o++] = b;
            } else {
              list[o++] = a; list[o++] = c; list[o++] = b;
              list[o++] = b; list[o++] = c; list[o++] = d;
            }
          }
        }
        this._part(attributes, list.slice(0, o), material, `near-${tx}-${tz}`);
      }
    }
    // The lip of the gorge, in 2.5 cm cells. It fills the cells left out above and shares their border vertices.
    this._part(this._surface(lipPosition, lipNormal, lipAux), lipIndex, material, 'near-lip');
  }

  _buildFar(far, part, near, material) {
    // The first ring is the edge of the near grid: copy it, so both meshes agree exactly.
    far.edgeIndex.forEach((from, to) => {
      for (let c = 0; c < 3; c++) {
        far.position[to * 3 + c] = near.position[from * 3 + c];
        far.normal[to * 3 + c] = near.normal[from * 3 + c];
      }
      for (let c = 0; c < 4; c++) far.aux[to * 4 + c] = near.aux[from * 4 + c];
    });
    const attributes = this._surface(far.position, far.normal, far.aux);
    far.index.forEach((index, i) => this._part(attributes, index, material, `far-${part}-${i}`));
    // The brows of the benches in the gorge and the far mountain faces, in finer cells.
    if (far.browIndex) this._part(this._surface(far.browPosition, far.browNormal, far.browAux), far.browIndex, material, `far-${part}-brow`);
    if (far.crownIndex) this._part(this._surface(far.crownPosition, far.crownNormal, far.crownAux), far.crownIndex, material, `far-${part}-crown`);
  }

  // --- Contract

  /** Exactly the drawn triangle, so boots never sink or float. */
  getHeightAt(x, z) {
    const h = this.heights;
    const y = h && drawnHeight((i, j) => h[j * NEAR.nx + i], x, z);
    return y ?? terrainHeight(x, z);
  }

  getNormalAt(x, z, target = new Vector3()) {
    const e = 0.16;
    return target.set(
      this.getHeightAt(x - e, z) - this.getHeightAt(x + e, z),
      2 * e,
      this.getHeightAt(x, z - e) - this.getHeightAt(x, z + e),
    ).normalize();
  }

  clampPosition(x, z) {
    return clampWalk(x, z);
  }

  getSurfaceAt(x, z) {
    return onRock(x, z) ? 'rock' : 'regolith';
  }

  onFootstep(pos, dir, foot) {
    const side = foot === 'left' ? -1 : 1;
    const out = side * (BOOT_OFFSET - HALF_STANCE);
    // Right of the direction of travel is ( -dir.z, dir.x ).
    this.bootprints?.add(pos.x - dir.z * out, pos.z + dir.x * out, dir.x, dir.z, side);
  }

  update(dt, elapsed, state) {
    updateSharedUniforms(this.uniforms, state);
  }

  reset() {
    this.bootprints?.clear();
  }

  dispose() {
    this.scene.remove(this.group);
    this.group.traverse((o) => {
      o.geometry?.dispose();
      if (o.isInstancedMesh) o.dispose();
    });
    this.materials?.forEach((m) => m.dispose());
    this.textures.forEach((t) => t.dispose());
  }
}
