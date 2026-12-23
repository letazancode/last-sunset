import { BufferAttribute, BufferGeometry, DynamicDrawUsage, Mesh, Sphere, Vector3 } from 'three';
import { PRINT } from './regolithTextures.js';
import { albedoShift } from './terrainMath.js';
import { hollowShade } from './worldBake.js';

const POOL = 360; // Out of the cleft, along the spur and back.
const COLS = 6; // Quads across and along one print.
const ROWS = 10;
const VERTS = (COLS + 1) * (ROWS + 1);
const LIFT = 0.004; // Clearance on even ground, metres.
const MORE_LIFT = 0.008; // The most that a ridge under the boot can add.
const WOBBLE = (4 * Math.PI) / 180;
const RING = 0.9; // The near grid measures its hollows at this reach.

// Every quad edge and the diagonal it is cut on, as [column, row] steps.
const EDGES = [[1, 0], [0, 1], [-1, 1]];

const between = (a, b) => a + (b - a) * Math.random();

/**
 * Bootprints in one mesh. Each print is a small patch that follows the drawn
 * ground. Its shader repeats the ground shading and adds the tread relief, so the
 * patch edge cannot be seen. The oldest print is used again when the pool is full.
 *
 * No two steps match: each takes one of four baked boots (never the last one again) with
 * its own pressure, size and angle. Pressure sets how deep and how dark the print is.
 */
export class Bootprints {
  constructor(material, heightAt, surfaceAt) {
    this.heightAt = heightAt;
    this.surfaceAt = surfaceAt;
    this.next = 0;
    this.count = 0;
    this.variant = 0;

    const attribute = (size) => {
      const a = new BufferAttribute(new Float32Array(POOL * VERTS * size), size);
      a.setUsage(DynamicDrawUsage);
      return a;
    };
    this.position = attribute(3);
    this.normal = attribute(3);
    this.print = attribute(4);
    this.aux = attribute(4);
    this.spots = new Float64Array(VERTS * 3); // Scratch for one print: x, ground height, z.
    this.ridge = new Float64Array(VERTS);
    const index = new Uint16Array(POOL * COLS * ROWS * 6);
    let o = 0;
    for (let p = 0; p < POOL; p++) {
      for (let j = 0; j < ROWS; j++) {
        for (let i = 0; i < COLS; i++) {
          const a = p * VERTS + j * (COLS + 1) + i;
          const c = a + COLS + 1;
          index.set([a, a + 1, c, a + 1, c + 1, c], o);
          o += 6;
        }
      }
    }
    const g = new BufferGeometry();
    g.setAttribute('position', this.position);
    g.setAttribute('normal', this.normal);
    g.setAttribute('print', this.print);
    g.setAttribute('aux', this.aux);
    g.setIndex(new BufferAttribute(index, 1));
    g.setDrawRange(0, 0);
    g.boundingSphere = new Sphere(new Vector3(0, 0, -17), 120);
    this.mesh = new Mesh(g, material);
    this.mesh.name = 'bootprints';
    this.mesh.receiveShadow = true;
    this.mesh.renderOrder = 1;
  }

  /** `side` is -1 for the left boot and 1 for the right boot. */
  add(x, z, dirX, dirZ, side) {
    if (this.surfaceAt(x, z) === 'rock') return;
    // Feet turn out a little.
    const turn = side * 0.09 + between(-WOBBLE, WOBBLE);
    const pressure = between(0.5, 0.92);
    const size = between(0.94, 1.06);
    this.variant = (this.variant + 1 + Math.floor(Math.random() * (PRINT.variants - 1))) % PRINT.variants;
    const c = Math.cos(turn);
    const s = Math.sin(turn);
    const ax = dirX * c - dirZ * s;
    const az = dirX * s + dirZ * c;
    const rx = -az;
    const rz = ax;
    const width = PRINT.width * size;
    const length = PRINT.length * size;
    this.#lay(x, z, ax, az, width, length);
    this.#findRidges();
    const { spots, ridge } = this;
    const shift = albedoShift(x, z) * 0.5 + 0.5;
    const base = this.next * VERTS;
    const e = 0.14;
    for (let j = 0, n = 0; j <= ROWS; j++) {
      for (let i = 0; i <= COLS; i++, n++) {
        const k = base + n;
        const px = spots[n * 3];
        const y = spots[n * 3 + 1];
        const pz = spots[n * 3 + 2];
        const sx = (this.heightAt(px + e, pz) - this.heightAt(px - e, pz)) / (2 * e);
        const sz = (this.heightAt(px, pz + e) - this.heightAt(px, pz - e)) / (2 * e);
        const l = 1 / Math.hypot(sx, 1, sz);
        const ring = (this.heightAt(px - RING, pz) + this.heightAt(px + RING, pz) + this.heightAt(px, pz - RING) + this.heightAt(px, pz + RING)) / 4 - y;
        this.position.setXYZ(k, px, y + LIFT / l + ridge[n], pz);
        this.normal.setXYZ(k, -sx * l, l, -sz * l);
        this.print.setXYZW(k, (this.variant + i / COLS) / PRINT.variants, j / ROWS, rx, rz);
        this.aux.setXYZW(k, pressure, shift, Math.min(1, hollowShade(ring)), 0.24);
      }
    }
    for (const a of [this.position, this.normal, this.print, this.aux]) {
      a.addUpdateRange(base * a.itemSize, VERTS * a.itemSize);
      a.needsUpdate = true;
    }
    this.next = (this.next + 1) % POOL;
    this.count = Math.min(POOL, this.count + 1);
    this.mesh.geometry.setDrawRange(0, this.count * COLS * ROWS * 6);
  }

  /**
   * Set the patch on the ground. The heights at toe, heel, left and right give the plane under
   * the boot, and the print is laid out in that plane. So it keeps its true size and its square
   * corners on a steep ramp. Then each vertex takes the exact ground height.
   */
  #lay(x, z, ax, az, width, length) {
    const rx = -az;
    const rz = ax;
    const rise = (this.heightAt(x + (ax * length) / 2, z + (az * length) / 2) - this.heightAt(x - (ax * length) / 2, z - (az * length) / 2)) / length;
    const tilt = (this.heightAt(x + (rx * width) / 2, z + (rz * width) / 2) - this.heightAt(x - (rx * width) / 2, z - (rz * width) / 2)) / width;
    // The plane's own axes, seen from above: one along the boot, one square to it in the plane.
    const forward = 1 / Math.hypot(1, rise);
    const up = 1 / Math.hypot(1, rise, tilt);
    const sideways = up / forward;
    const skew = -rise * tilt * up * forward;
    for (let j = 0, o = 0; j <= ROWS; j++) {
      for (let i = 0; i <= COLS; i++, o += 3) {
        const right = (i / COLS - 0.5) * width;
        const across = right * sideways;
        const along = (j / ROWS - 0.5) * length * forward + right * skew;
        const px = x + rx * across + ax * along;
        const pz = z + rz * across + az * along;
        this.spots[o] = px;
        this.spots[o + 1] = this.heightAt(px, pz);
        this.spots[o + 2] = pz;
      }
    }
  }

  /** The patch is straight between vertices. Where the ground bulges above an edge, raise both ends. */
  #findRidges() {
    const { spots, ridge } = this;
    ridge.fill(0);
    for (let j = 0, a = 0; j <= ROWS; j++) {
      for (let i = 0; i <= COLS; i++, a++) {
        for (const [di, dj] of EDGES) {
          if (i + di < 0 || i + di > COLS || j + dj > ROWS) continue;
          const b = a + dj * (COLS + 1) + di;
          const ground = this.heightAt((spots[a * 3] + spots[b * 3]) / 2, (spots[a * 3 + 2] + spots[b * 3 + 2]) / 2);
          const bulge = Math.min(MORE_LIFT, ground - (spots[a * 3 + 1] + spots[b * 3 + 1]) / 2);
          ridge[a] = Math.max(ridge[a], bulge);
          ridge[b] = Math.max(ridge[b], bulge);
        }
      }
    }
  }

  /** Remove every print. */
  clear() {
    this.next = this.count = 0;
    this.mesh.geometry.setDrawRange(0, 0);
  }
}
