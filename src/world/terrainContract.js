import {
  BoxGeometry, Float32BufferAttribute, FrontSide, Group, InstancedMesh, Matrix4, Mesh,
  MeshLambertMaterial, PlaneGeometry, Quaternion, Vector3,
} from 'three';

/**
 * TERRAIN CONTRACT. Implement in `src/world/lunarTerrain.js`:
 *
 *   export class LunarWorld { constructor(ctx) { ... } }
 *
 * main.js finds that file by itself. While it does not exist, FallbackWorld
 * below is used. A file without a `LunarWorld` export is an error.
 *
 * Frame: metres, +Y up, the visitor walks toward -Z, and Earth hangs over -Z at
 * 11.5 degrees altitude (Mare Crisium near-limb geometry). Frame the rim notch
 * on x = 0 so it holds Earth cleanly above the far crater wall.
 *
 * Light: main.js owns every light. Do not add lights. Regolith albedo of about
 * 0.09 to 0.13 is what the exposure expects. The sun shadow map covers a box
 * near the visitor (SHADOW in main.js: 48 m wide, about 75 m along the light).
 * Shade farther relief in the material. Meshes that shape near shadows need
 * castShadow and receiveShadow. Materials that patch shaders must keep the
 * standard three.js light and shadow chunks.
 *
 * Two traps at this low sun, both seen in the stand-in: MeshStandardMaterial gives
 * regolith a false bright sheen toward the Sun even at roughness 1, so remove its
 * specular part. Rocks need `shadowSide: FrontSide`, or a line of light shows
 * between a rock and its own shadow.
 *
 * @typedef {object} SceneContext
 * @property {import('three').Scene} scene
 * @property {import('three').WebGLRenderer} renderer
 * @property {import('three').PerspectiveCamera} camera
 * @property {import('../state/eclipseState.js').EclipseState} state
 *
 * @typedef {object} FootstepInfo
 * @property {number} intensity 0 to 1
 * @property {number} speed metres per second
 * @property {boolean} hop true when both boots land from a hop
 *
 * @typedef {object} LunarWorldContract
 * @property {{x:number, z:number, yaw?:number, pitch?:number}} spawn Start pose. Angles in degrees.
 * @property {() => Promise<void>} [init] Awaited once before the entry button opens.
 * @property {(x:number, z:number) => number} getHeightAt Ground height. Fast: many calls a frame.
 *   It must match the drawn surface within about 2 cm near the visitor.
 * @property {(x:number, z:number, target?:Vector3) => Vector3} getNormalAt Unit normal.
 *   Write into `target` when given. Smooth it over about one boot length.
 * @property {(x:number, z:number) => {x:number, z:number}} clampPosition Nearest allowed
 *   place: walk bounds and boulder push-out. Return the same x and z when free.
 * @property {(pos:Vector3, dir:Vector3, foot:'left'|'right', info:FootstepInfo) => void} onFootstep
 *   One boot landed. `pos` is on the ground and `dir` is the unit travel direction.
 *   Both vectors are reused by the caller, so copy them.
 * @property {(x:number, z:number) => 'regolith'|'rock'} [getSurfaceAt] For footstep sound.
 * @property {(dt:number, elapsed:number, state:object, camera:object) => void} [update]
 * @property {() => void} [reset] Restart: clear bootprints and other session marks.
 * @property {() => void} [dispose]
 */

export const REQUIRED_WORLD_METHODS = ['getHeightAt', 'getNormalAt', 'clampPosition', 'onFootstep'];

/** Plain stand-in ground: a low rise, a few blocks for shadows. Not final art. */
export class FallbackWorld {
  constructor({ scene }) {
    this.isFallback = true;
    this.spawn = { x: 0, z: 0, yaw: 0, pitch: 4 };
    this.group = new Group();
    const material = new MeshLambertMaterial({ color: 0x625f5c, shadowSide: FrontSide });

    const plane = new PlaneGeometry(400, 400, 200, 200).rotateX(-Math.PI / 2);
    const p = plane.attributes.position;
    for (let i = 0; i < p.count; i++) p.setY(i, this.getHeightAt(p.getX(i), p.getZ(i)));
    plane.setAttribute('position', new Float32BufferAttribute(p.array, 3));
    plane.computeVertexNormals();
    const ground = new Mesh(plane, material);
    ground.receiveShadow = true;

    this.rocks = [[-3, -9, 0.7], [2.4, -6, 0.4], [6, -15, 1.3], [-8, -22, 1.6], [1.5, -28, 0.8]];
    const blocks = new InstancedMesh(new BoxGeometry(1, 1, 1), material, this.rocks.length);
    this.rocks.forEach(([x, z, s], i) => {
      const spin = new Quaternion().setFromAxisAngle(new Vector3(0.3, 1, 0.2).normalize(), i * 1.7);
      blocks.setMatrixAt(i, new Matrix4().compose(new Vector3(x, this.getHeightAt(x, z) + s * 0.3, z), spin, new Vector3(s, s, s)));
    });
    blocks.castShadow = blocks.receiveShadow = true;
    this.group.add(ground, blocks);
    scene.add(this.group);
  }

  getHeightAt(x, z) {
    return 0.25 * Math.sin(x * 0.11) * Math.cos(z * 0.09) + 2.2 * Math.exp(-(((z + 45) / 14) ** 2));
  }

  getNormalAt(x, z, target = new Vector3()) {
    const e = 0.15;
    return target.set(
      this.getHeightAt(x - e, z) - this.getHeightAt(x + e, z),
      2 * e,
      this.getHeightAt(x, z - e) - this.getHeightAt(x, z + e),
    ).normalize();
  }

  clampPosition(x, z) {
    for (const [rx, rz, s] of this.rocks) {
      const d = Math.hypot(x - rx, z - rz);
      const min = s * 0.7 + 0.3;
      if (d < min && d > 1e-6) {
        x = rx + ((x - rx) / d) * min;
        z = rz + ((z - rz) / d) * min;
      }
    }
    return { x: Math.min(60, Math.max(-60, x)), z: Math.min(40, Math.max(-60, z)) };
  }

  onFootstep() {}
}
