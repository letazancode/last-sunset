import { Vector3 } from 'three';
import { MOVEMENT } from '../config/experienceConfig.js';

/**
 * First-person lunar walk.
 *
 * Terrain sampler (see src/world/terrainContract.js):
 *   getHeightAt(x, z) -> number
 *   getNormalAt(x, z, target?) -> Vector3
 *   clampPosition(x, z) -> { x, z }
 *   onFootstep(pos, dir, foot, info)
 *
 * Shift turns the run on and off. On a touch screen, a far pull on the walking thumb runs while it lasts.
 * Hold the right mouse button, Z or F to focus: a slow optical zoom on the far Earth.
 * On a touch screen, spread two fingers on the look side. The zoom eases out when one lifts.
 *
 * Angles are radians in here. Yaw 0 looks along -Z and grows to the left.
 */

export const WALK_SPEED = MOVEMENT.walkSpeed;
export const BRISK_SPEED = MOVEMENT.runSpeed;
export const EYE_HEIGHT = MOVEMENT.eyeHeight;
export const MOON_GRAVITY = MOVEMENT.moonGravity;

const HOP_SPEED = Math.sqrt(2 * MOON_GRAVITY * MOVEMENT.hopHeight);
const GROUND_FOLLOW = 14; // 1/s. How fast the body takes up a change in the ground.
const HALF_STANCE = 0.12;
const SETTLE_DEPTH = 0.025; // Metres the eye dips when a hop on level ground lands.
const SETTLE_SECONDS = 0.22;
const MAX_CLIMB_NORMAL_Y = Math.cos((38 * Math.PI) / 180);
const PITCH_LIMIT = (86 * Math.PI) / 180;

const MOUSE_SENSITIVITY = 0.0019;
const DRAG_SENSITIVITY = 0.0032;
const TOUCH_SENSITIVITY = 0.0046;
const MAX_LOOK_DELTA = 180; // Pixels in one event. More is a browser or touch-panel fault, not a hand.
const LOCK_SETTLE_MS = 50; // Browsers can report the cursor's own jump just after a lock.
const LOCK_RETRY_MS = 1350; // Chrome refuses a new lock for 1.25 s after Esc.
const STICK_RADIUS = 56;
const STICK_RUN = 92;

export const FOCUS_ZOOM = MOVEMENT.focusZoom;
const FOCUS_RATE = 8; // Spring rate, 1/s. The view settles in about 0.7 s.
const PINCH_RATE = 20; // The zoom stays close to the fingers.
const PINCH_MIN_GAP = 60; // Pixels. Fingers that start closer than this would zoom too fast.
// One finger on each half is walk and look. It is a pinch only if both land together, close to
// each other, with the visitor at rest, and both then move apart at once.
const SPREAD_TOGETHER_MS = 200;
const SPREAD_MS = 500;
const SPREAD_MAX_GAP = 0.45; // Of the canvas width. Two thumbs rest wider than this.
const SPREAD_EACH = 18; // Pixels, each finger.
const STICK_DEAD = 8; // Pixels a thumb may rest off centre.
// A turn that means "I want to look": 2.3 degrees in a moment. The hand that just clicked moves the mouse less.
const LOOK_INTENT = 0.04;
const LOOK_INTENT_FADE = 2; // 1/s

const AXIS_KEYS = {
  KeyW: ['forward', 1], ArrowUp: ['forward', 1],
  KeyS: ['forward', -1], ArrowDown: ['forward', -1],
  KeyD: ['right', 1], ArrowRight: ['right', 1],
  KeyA: ['right', -1], ArrowLeft: ['right', -1],
};
const RUN_KEYS = ['ShiftLeft', 'ShiftRight'];
const FOCUS_KEYS = ['KeyZ', 'KeyF'];

const damp = (rate, dt) => 1 - Math.exp(-rate * dt);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export class FirstPersonController {
  /**
   * @param {object} o
   * @param {import('three').PerspectiveCamera} o.camera
   * @param {HTMLElement} o.element Canvas that takes the input.
   * @param {object} o.terrain Terrain sampler.
   * @param {() => void} [o.onExit] The visitor left (Esc or a lost pointer lock).
   * @param {(pos, dir, foot, info) => void} [o.onFootstep] Extra listener, for audio.
   * @param {(running: boolean) => void} [o.onRunChange] The run went on or off.
   */
  constructor({ camera, element, terrain, onExit = () => {}, onFootstep = () => {}, onRunChange = () => {} }) {
    this.camera = camera;
    this.element = element;
    this.terrain = terrain;
    this.onExit = onExit;
    this.onFootstep = onFootstep;
    this.onRunChange = onRunChange;
    this.reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

    this.active = false;
    this.position = new Vector3(); // Boots, on the ground.
    this.velocity = new Vector3(); // Horizontal, metres per second.
    this.yaw = 0;
    this.pitch = 0;
    this.speed = 0;
    this.grounded = true;
    this.stepCount = 0;
    this._running = false;

    this._yawTarget = 0;
    this._pitchTarget = 0;
    this._lookRate = Infinity; // The mouse is direct. Drag and touch are eased.
    this._keys = new Set(); // Key codes, oldest press first.
    this._axes = { right: 0, forward: 0 };
    this._focusButton = false;
    this._zoomSpeed = 0;
    this._zoomFrame = 0;
    this._stick = null;
    this._look = null;
    this._pinch = null;
    this._spread = null; // Two fingers that may become a pinch.
    this._lastTap = 0;
    this._skipMouse = 0;
    this._mouseFrom = 0;
    this._lockRetry = 0;
    this._mayRetryLock = false;
    this._locked = false;
    this._verticalSpeed = 0;
    this._hopQueued = false;
    this._stride = 0.5; // 0 to 1 between landings. The first landing comes early.
    this._foot = 'left';
    this._bob = 0;
    this._settleDepth = 0;
    this._settleTime = SETTLE_SECONDS;
    this._override = null; // A pose that stands in for the visitor's own eyes.
    this._acted = false;
    this._looked = 0;
    this._normal = new Vector3();
    this._stepPos = new Vector3();
    this._stepDir = new Vector3();

    this._abort = new AbortController();
    const signal = this._abort.signal;
    const on = (target, type, fn, extra) => target.addEventListener(type, fn, { signal, ...extra });
    on(window, 'keydown', this._onKeyDown);
    on(window, 'keyup', this._onKeyUp);
    on(window, 'blur', this.clearInput);
    on(document, 'visibilitychange', () => document.hidden && this.clearInput());
    on(document, 'pointerlockchange', this._onLockChange);
    on(document, 'pointerlockerror', this._onLockError);
    on(document, 'mousemove', this._onMouseMove);
    // A second mouse button sends no pointer event, so focus uses mouse events.
    on(element, 'mousedown', this._onMouseDown);
    on(window, 'mouseup', this._onMouseUp);
    on(element, 'pointerdown', this._onPointerDown);
    on(element, 'pointermove', this._onPointerMove);
    on(element, 'pointerup', this._onPointerEnd);
    on(element, 'pointercancel', this._onPointerCancel);
    on(element, 'lostpointercapture', this._onPointerEnd);
    on(window, 'touchend', this._onTouchEnd);
    on(window, 'touchcancel', this._onTouchEnd);
    on(document, 'contextmenu', this._onContextMenu);
  }

  get pointerLocked() {
    return this._locked;
  }

  /** The visitor's choice. It holds through a pause, a blur and a teleport, until setRunning() or Shift. */
  get running() {
    return this._running;
  }

  setRunning(running) {
    const next = Boolean(running);
    if (next === this._running) return;
    this._running = next;
    this.onRunChange(next);
  }

  toggleRunning() {
    this.setRunning(!this._running);
  }

  /** Start to take input. Pass `lock` only from a mouse or keyboard gesture. */
  engage({ lock = false } = {}) {
    this.clearInput();
    this.active = true;
    if (lock) this._requestLock();
  }

  /** Stop taking input and give the pointer back. */
  release() {
    this.active = false;
    this.clearInput();
    this.velocity.set(0, 0, 0);
    this._easeZoomOut();
    if (document.pointerLockElement === this.element) document.exitPointerLock();
  }

  /** Let go of every key, finger, button and the focus zoom, and hold the view where it is. */
  clearInput = () => {
    this._keys.clear();
    this._stick = null;
    this._look = null;
    this._pinch = null;
    this._spread = null;
    this._focusButton = false;
    this._hopQueued = false;
    this._lastTap = 0;
    this._mayRetryLock = false;
    clearTimeout(this._lockRetry);
    this._settleLook();
  };

  /**
   * Show another pose from the same boots: metres above the ground, and radians. The visitor's own
   * yaw, pitch and place go on underneath. Pass null for the visitor's own eyes.
   * @param {{ eyeHeight: number, yaw: number, pitch: number, roll: number } | null} pose
   */
  setCameraOverride(pose) {
    this._override = pose;
    this._placeCamera();
  }

  /** True once the visitor walks, hops, focuses or clearly looks, after the last forgetInput(). */
  hasPlayerInput() {
    if (!this.active) return false;
    const { right, forward } = this._heldAxes();
    const pull = this._stick ? Math.hypot(this._stick.dx, this._stick.dy) : 0;
    return this._acted || right !== 0 || forward !== 0 || pull > STICK_DEAD || this._focusing() || this._pinch !== null;
  }

  forgetInput() {
    this._acted = false;
    this._looked = 0;
  }

  /** Place the visitor. `yaw` and `pitch` are radians; leave them out to keep them. */
  teleport(x, z, yaw = this.yaw, pitch = this.pitch) {
    const p = this.terrain.clampPosition(x, z);
    this.position.set(p.x, this.terrain.getHeightAt(p.x, p.z), p.z);
    this.yaw = this._yawTarget = yaw;
    this.pitch = this._pitchTarget = clamp(pitch, -PITCH_LIMIT, PITCH_LIMIT);
    this.velocity.set(0, 0, 0);
    this.speed = 0;
    this.grounded = true;
    this._verticalSpeed = 0;
    this._stride = 0.5;
    this._bob = 0;
    this._settleTime = SETTLE_SECONDS;
    this._override = null;
    this._dropFocus();
    this._placeCamera();
  }

  update(dt) {
    if (dt <= 0) return;
    this._updateZoom(dt);
    this._updateLook(dt);
    this._updateMove(dt);
    this._updateVertical(dt);
    this._updateStride(dt);
    this._placeCamera();
  }

  dispose() {
    this.release();
    cancelAnimationFrame(this._zoomFrame);
    this._abort.abort();
  }

  // --- Simulation

  _updateLook(dt) {
    const k = this._lookRate === Infinity ? 1 : damp(this._lookRate, dt);
    this.yaw += (this._yawTarget - this.yaw) * k;
    this.pitch += (this._pitchTarget - this.pitch) * k;
    this._looked *= Math.exp(-LOOK_INTENT_FADE * dt);
  }

  /** A critically damped spring, solved exactly, so the feel is the same at any frame rate. */
  _updateZoom(dt) {
    const { camera } = this;
    const focusing = this._focusing();
    const target = focusing ? FOCUS_ZOOM : (this._pinch?.zoom ?? 1);
    const rate = this._pinch && !focusing ? PINCH_RATE : FOCUS_RATE;
    if (camera.zoom === target && this._zoomSpeed === 0) return;
    const offset = camera.zoom - target;
    const drive = (this._zoomSpeed + rate * offset) * dt;
    const fall = Math.exp(-rate * dt);
    let zoom = target + (offset + drive) * fall;
    this._zoomSpeed = (this._zoomSpeed - rate * drive) * fall;
    const settled = Math.abs(zoom - target) < 5e-4 && Math.abs(this._zoomSpeed) < 5e-3;
    if (settled) zoom = target;
    zoom = clamp(zoom, 1, FOCUS_ZOOM);
    if (settled || zoom === 1 || zoom === FOCUS_ZOOM) this._zoomSpeed = 0;
    if (zoom === camera.zoom) return;
    camera.zoom = zoom;
    camera.updateProjectionMatrix();
  }

  /** update() does not run on the pause screen, so the zoom eases out on its own frames there. */
  _easeZoomOut() {
    cancelAnimationFrame(this._zoomFrame);
    let last = performance.now();
    const tick = (now) => {
      if (this.active || this.camera.zoom === 1) return;
      this._updateZoom(clamp((now - last) / 1000, 0, 0.05));
      last = now;
      this._zoomFrame = requestAnimationFrame(tick);
    };
    this._zoomFrame = requestAnimationFrame(tick);
  }

  _updateMove(dt) {
    let right = 0;
    let forward = 0;
    let run = this._running;
    if (this.active) {
      ({ right, forward } = this._heldAxes());
      if (this._stick) {
        const { dx, dy } = this._stick;
        const pull = Math.hypot(dx, dy);
        if (pull > STICK_DEAD) {
          const amount = Math.min(1, (pull - STICK_DEAD) / (STICK_RADIUS - STICK_DEAD));
          right += (dx / pull) * amount;
          forward -= (dy / pull) * amount;
          run ||= pull > STICK_RUN;
        }
      }
    }
    const length = Math.hypot(right, forward);
    if (length > 1) {
      right /= length;
      forward /= length;
    }

    // A pressure suit walks backward slowly.
    let top = run ? BRISK_SPEED : WALK_SPEED;
    if (forward < 0) top *= 0.75;
    const sin = Math.sin(this.yaw);
    const cos = Math.cos(this.yaw);
    let wantX = (right * cos - forward * sin) * top;
    let wantZ = (-right * sin - forward * cos) * top;

    if (this.grounded && (wantX || wantZ)) {
      const n = this.terrain.getNormalAt(this.position.x, this.position.z, this._normal) ?? this._normal;
      const rise = -(n.x * wantX + n.z * wantZ) / Math.max(n.y, 0.2); // Vertical speed.
      const grade = rise / Math.hypot(wantX, wantZ);
      const ease = grade > 0 ? 1 / (1 + 1.1 * grade) : 1 / (1 + 0.35 * -grade);
      wantX *= ease;
      wantZ *= ease;
      if (n.y < MAX_CLIMB_NORMAL_Y && grade > 0) {
        // Too steep: keep only the motion that follows the contour.
        const flat = Math.hypot(n.x, n.z);
        const into = (wantX * n.x + wantZ * n.z) / (flat * flat);
        wantX -= n.x * into;
        wantZ -= n.z * into;
      }
    }

    // Lunar inertia: a moment to start, a glide to stop, little control in a hop.
    const moving = wantX !== 0 || wantZ !== 0;
    const k = damp(this.grounded ? (moving ? 4.6 : 5.5) : 0.7, dt);
    this.velocity.x += (wantX - this.velocity.x) * k;
    this.velocity.z += (wantZ - this.velocity.z) * k;
    if (!moving && this.grounded && Math.hypot(this.velocity.x, this.velocity.z) < 0.02) this.velocity.set(0, 0, 0);

    const { x, z } = this.position;
    if (this.velocity.x || this.velocity.z) {
      const next = this.terrain.clampPosition(x + this.velocity.x * dt, z + this.velocity.z * dt);
      const dx = next.x - x;
      const dz = next.z - z;
      this.position.x = next.x;
      this.position.z = next.z;
      // Walking into a rock must stop the stride, not only the body.
      const real = Math.hypot(dx, dz) / dt;
      const asked = Math.hypot(this.velocity.x, this.velocity.z);
      if (real < asked * 0.98) this.velocity.set(dx / dt, 0, dz / dt);
      this.speed = Math.min(real, asked);
    } else {
      this.speed = 0;
    }
  }

  _updateVertical(dt) {
    this._settleTime = Math.min(SETTLE_SECONDS, this._settleTime + dt);
    const ground = this.terrain.getHeightAt(this.position.x, this.position.z);
    if (this._hopQueued && this.grounded && this.active) {
      this.grounded = false;
      this._verticalSpeed = HOP_SPEED;
    }
    this._hopQueued = false;

    if (this.grounded) {
      this.position.y += (ground - this.position.y) * damp(GROUND_FOLLOW, dt);
    } else {
      this.position.y += this._verticalSpeed * dt - 0.5 * MOON_GRAVITY * dt * dt;
      this._verticalSpeed -= MOON_GRAVITY * dt;
      const under = ground - this.position.y;
      if (under >= 0 && this._verticalSpeed >= 0) {
        // A run uphill can climb faster than the hop. The ground then lifts the boots, so the eye never goes under it.
        this.position.y += under * damp(GROUND_FOLLOW, dt);
      } else if (under >= 0) {
        const impact = -this._verticalSpeed; // The ground follow takes up the last centimetres, with no jump.
        this.grounded = true;
        this._verticalSpeed = 0;
        this._settleDepth = SETTLE_DEPTH * Math.min(1.5, impact / HOP_SPEED);
        this._settleTime = 0;
        this._land(Math.min(1, 0.55 + impact * 0.3), true);
        this._stride = 0;
      }
    }
  }

  _updateStride(dt) {
    const pace = clamp((this.speed - WALK_SPEED) / Math.max(BRISK_SPEED - WALK_SPEED, 0.01), 0, 1);
    if (this.grounded && this.speed > 0.12) {
      const { walkStepMeters, runStepMeters, maxStepsPerSecond } = MOVEMENT;
      const step = walkStepMeters + (runStepMeters - walkStepMeters) * pace;
      this._stride += Math.min(this.speed / step, maxStepsPerSecond) * dt;
      if (this._stride >= 1) {
        this._stride %= 1;
        // At most 0.84. The sound takes more than 0.85 as a two-boot landing.
        this._land(0.42 + 0.3 * Math.min(1, this.speed / WALK_SPEED) + 0.12 * pace);
      }
    } else if (this.grounded && this._stride !== 0.5) {
      // The trailing boot comes down once beside the other, then all is still.
      if (this._stride > 0.3 && this._stride < 1 && this.stepCount > 0) this._land(0.3);
      this._stride = 0.5;
    }
    const weight = this.grounded ? Math.min(1, this.speed / WALK_SPEED) : 0;
    this._bob += (weight * (1 + 0.35 * pace) - this._bob) * damp(6, dt);
  }

  _land(intensity, both = false) {
    const feet = both ? ['left', 'right'] : [this._foot];
    const sin = Math.sin(this.yaw);
    const cos = Math.cos(this.yaw);
    if (this.speed > 0.1) this._stepDir.set(this.velocity.x, 0, this.velocity.z).normalize();
    else this._stepDir.set(-sin, 0, -cos);
    for (const foot of feet) {
      const side = foot === 'left' ? -HALF_STANCE : HALF_STANCE;
      // Right of the direction of travel.
      const x = this.position.x - this._stepDir.z * side;
      const z = this.position.z + this._stepDir.x * side;
      this._stepPos.set(x, this.terrain.getHeightAt(x, z), z);
      const info = { intensity, speed: this.speed, hop: both };
      this.stepCount += 1;
      this.terrain.onFootstep?.(this._stepPos, this._stepDir, foot, info);
      this.onFootstep(this._stepPos, this._stepDir, foot, info);
    }
    if (!both) this._foot = this._foot === 'left' ? 'right' : 'left';
  }

  _placeCamera() {
    let up = 0;
    let side = 0;
    if (!this.reducedMotion) {
      // Lowest at each landing, highest between them.
      const s = Math.sin(Math.PI * this._stride);
      up = (s - 0.6) * 0.032 * this._bob;
      side = s * (this._foot === 'left' ? 1 : -1) * 0.012 * this._bob;
      // The knees take up a landing. The eye goes on down, eases back up and ends at exactly zero.
      const t = this._settleTime / SETTLE_SECONDS;
      up -= this._settleDepth * 6.75 * t * (1 - t) ** 2;
    }
    this.camera.position.set(
      this.position.x + Math.cos(this.yaw) * side,
      this.position.y + (this._override?.eyeHeight ?? EYE_HEIGHT) + up,
      this.position.z - Math.sin(this.yaw) * side,
    );
    const { yaw, pitch, roll } = this._override ?? { yaw: this.yaw, pitch: this.pitch, roll: 0 };
    this.camera.rotation.set(pitch, yaw, roll, 'YXZ');
  }

  // --- Input

  /** The newest key wins on each axis. When it lifts, the older key takes over again. */
  _heldAxes() {
    const axes = this._axes;
    axes.right = axes.forward = 0;
    for (const code of this._keys) {
      const bind = AXIS_KEYS[code];
      if (bind) axes[bind[0]] = bind[1];
    }
    return axes;
  }

  _focusing() {
    return this.active && (this._focusButton || FOCUS_KEYS.some((code) => this._keys.has(code)));
  }

  _dropFocus() {
    this._focusButton = false;
    for (const code of FOCUS_KEYS) this._keys.delete(code);
    this._endPinch();
  }

  /** `gap` is the finger distance that stands for the zoom at this moment. */
  _startPinch(a, b, gap) {
    this._pinch = { a, b, gap: Math.max(gap, PINCH_MIN_GAP), from: this.camera.zoom, zoom: this.camera.zoom };
    this._look = null;
    this._spread = null;
    this._hopQueued = false;
    this._lastTap = 0; // The next tap is not a double tap.
  }

  _movePinch(e) {
    const { a, b, gap, from } = this._pinch;
    const finger = a.id === e.pointerId ? a : b;
    // The point between the fingers turns the view, so a pure pinch holds it still.
    this._turn((e.clientX - finger.x) / 2, (e.clientY - finger.y) / 2, TOUCH_SENSITIVITY, 13);
    finger.x = e.clientX;
    finger.y = e.clientY;
    this._pinch.zoom = clamp((from * Math.hypot(b.x - a.x, b.y - a.y)) / gap, 1, FOCUS_ZOOM);
  }

  /** The finger that stays goes on as the look finger, from where it is. */
  _endPinch(stays = this._pinch?.a) {
    if (!this._pinch) return;
    this._pinch = null;
    this._look = { ...stays, mouse: false };
  }

  /** Called when the second of a walk and a look finger lands. */
  _watchSpread(now) {
    const { _stick: a, _look: b } = this;
    if (!a || !b || b.mouse || Math.abs(a.at - b.at) > SPREAD_TOGETHER_MS) return;
    if (!this.grounded || this.speed > 0.12) return;
    const from = { ax: a.x + a.dx, ay: a.y + a.dy, bx: b.x, by: b.y };
    const gap = Math.hypot(from.bx - from.ax, from.by - from.ay);
    if (gap === 0 || gap > this.element.clientWidth * SPREAD_MAX_GAP) return;
    this._spread = { ...from, gap, until: now + SPREAD_MS, yaw: this._yawTarget, pitch: this._pitchTarget };
  }

  _checkSpread(now) {
    const s = this._spread;
    if (!s) return;
    if (now > s.until) {
      this._spread = null;
      return;
    }
    const { _stick: stick, _look: look } = this;
    const a = { id: stick.id, x: stick.x + stick.dx, y: stick.y + stick.dy };
    const b = { id: look.id, x: look.x, y: look.y };
    const ux = (s.bx - s.ax) / s.gap;
    const uy = (s.by - s.ay) / s.gap;
    const outA = (s.ax - a.x) * ux + (s.ay - a.y) * uy;
    const outB = (b.x - s.bx) * ux + (b.y - s.by) * uy;
    if (Math.min(outA, outB) < SPREAD_EACH) return;
    this._yawTarget = s.yaw; // Take back the turn that the spread made.
    this._pitchTarget = s.pitch;
    this._stick = null;
    this._startPinch(a, b, s.gap);
  }

  /** Drop any look motion still to come, and distrust the next mouse reports. */
  _settleLook() {
    this._yawTarget = this.yaw;
    this._pitchTarget = this.pitch;
    this._skipMouse = 2;
    this._mouseFrom = performance.now() + LOCK_SETTLE_MS;
  }

  _turn(dx, dy, pixelSensitivity, rate) {
    if (Math.abs(dx) > MAX_LOOK_DELTA || Math.abs(dy) > MAX_LOOK_DELTA) return;
    const sensitivity = pixelSensitivity / this.camera.zoom;
    this._lookRate = rate;
    this._looked += Math.hypot(dx, dy) * sensitivity;
    if (this._looked > LOOK_INTENT) this._acted = true;
    this._yawTarget -= dx * sensitivity;
    this._pitchTarget = clamp(this._pitchTarget - dy * sensitivity, -PITCH_LIMIT, PITCH_LIMIT);
  }

  _requestLock() {
    if (!this.element.requestPointerLock || document.pointerLockElement === this.element) return;
    clearTimeout(this._lockRetry);
    this._mayRetryLock = true;
    this._askForLock();
  }

  _askForLock() {
    try {
      // A refusal is normal (embedded page, or too soon after Esc). Drag-look stays on.
      Promise.resolve(this.element.requestPointerLock()).catch(() => {});
    } catch {
      /* Same as a refusal. */
    }
  }

  /** A quick Resume after Esc is refused once. Ask again while the click still counts. */
  _onLockError = () => {
    if (!this._mayRetryLock) return;
    this._mayRetryLock = false;
    clearTimeout(this._lockRetry);
    this._lockRetry = setTimeout(() => {
      if (this.active && !this._locked) this._askForLock();
    }, LOCK_RETRY_MS);
  };

  _onLockChange = () => {
    const locked = document.pointerLockElement === this.element;
    const lost = this._locked && !locked;
    this._locked = locked;
    this._mayRetryLock = false;
    clearTimeout(this._lockRetry);
    this._settleLook();
    if (locked && !this.active) document.exitPointerLock(); // Granted after a pause.
    else if (locked && this._look?.mouse) this._look = null;
    else if (lost && this.active) this.onExit();
  };

  _onMouseMove = (e) => {
    if (this._focusButton && !(e.buttons & 2)) this._focusButton = false; // The release was missed.
    if (!this.active || !this._locked) return;
    if (this._skipMouse > 0 || e.timeStamp < this._mouseFrom) {
      this._skipMouse -= 1;
      return;
    }
    this._turn(e.movementX, e.movementY, MOUSE_SENSITIVITY, Infinity);
  };

  _onMouseDown = (e) => {
    if (this.active && e.button === 2) this._focusButton = true;
  };

  _onMouseUp = (e) => {
    if (e.button === 2) this._focusButton = false;
  };

  /**
   * The canvas never opens a menu, so a right-click or a long press there keeps the walk going.
   * A menu anywhere else takes the key releases with it, so let go of everything first.
   */
  _onContextMenu = (e) => {
    if (e.target === this.element) e.preventDefault();
    else this.clearInput();
  };

  _onKeyDown = (e) => {
    if (e.metaKey) this._keys.clear(); // macOS sends no key releases while Command is down.
    if (!this.active || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code === 'Escape') {
      this.onExit();
      return;
    }
    if (e.code === 'Space') {
      if (e.target instanceof HTMLButtonElement) return; // Space presses it.
      if (!e.repeat) this._hopQueued = this._acted = true;
      e.preventDefault();
    } else if (FOCUS_KEYS.includes(e.code)) {
      if (!e.repeat) this._acted = true;
      if (!e.repeat) this._keys.add(e.code); // After a teleport or blur, focus needs a new press.
      e.preventDefault();
    } else if (RUN_KEYS.includes(e.code)) {
      if (!e.repeat) this.toggleRunning();
      e.preventDefault();
    } else if (AXIS_KEYS[e.code]) {
      this._keys.add(e.code);
      this._acted = true; // A tap can be over before the next frame.
      e.preventDefault();
    }
  };

  _onKeyUp = (e) => {
    this._keys.delete(e.code);
  };

  _onPointerDown = (e) => {
    if (!this.active) return;
    if (e.pointerType === 'mouse') {
      if (this._locked || (e.button !== 0 && e.button !== 2)) return;
      this._look = { id: e.pointerId, x: e.clientX, y: e.clientY, mouse: true };
      this._capture(e.pointerId);
      this._requestLock();
      return;
    }
    e.preventDefault();
    const left = e.clientX < this.element.clientWidth / 2;
    const finger = { id: e.pointerId, x: e.clientX, y: e.clientY };
    if (left && !this._stick) {
      this._stick = { ...finger, dx: 0, dy: 0, at: e.timeStamp };
      this._watchSpread(e.timeStamp);
    } else if (!left && this._look && !this._look.mouse) {
      const { id, x, y } = this._look;
      this._startPinch({ id, x, y }, finger, Math.hypot(finger.x - x, finger.y - y));
    } else if (!left && !this._look && !this._pinch) {
      this._look = { ...finger, mouse: false, at: e.timeStamp };
      this._watchSpread(e.timeStamp);
      // Double tap on the look side hops.
      if (e.timeStamp - this._lastTap < 300) this._hopQueued = this._acted = true;
      this._lastTap = e.timeStamp;
    } else return;
    this._capture(e.pointerId);
  };

  _capture(id) {
    try {
      this.element.setPointerCapture(id);
    } catch {
      /* The pointer already left. */
    }
  }

  _onPointerMove = (e) => {
    if (!this.active) return;
    if (this._pinch?.a.id === e.pointerId || this._pinch?.b.id === e.pointerId) {
      this._movePinch(e);
    } else if (this._stick?.id === e.pointerId) {
      this._stick.dx = e.clientX - this._stick.x;
      this._stick.dy = e.clientY - this._stick.y;
      this._checkSpread(e.timeStamp);
    } else if (this._look?.id === e.pointerId) {
      const look = this._look;
      if (look.mouse && (this._locked || e.buttons === 0)) {
        this._look = null; // The lock took over, or the release was missed.
        return;
      }
      this._turn(
        e.clientX - look.x,
        e.clientY - look.y,
        look.mouse ? DRAG_SENSITIVITY : TOUCH_SENSITIVITY,
        look.mouse ? 24 : 13,
      );
      look.x = e.clientX;
      look.y = e.clientY;
      this._checkSpread(e.timeStamp);
    }
  };

  _onPointerEnd = (e) => {
    const { _stick: stick, _look: look, _pinch: pinch } = this;
    if (stick?.id === e.pointerId || look?.id === e.pointerId) this._spread = null;
    if (stick?.id === e.pointerId) this._stick = null;
    if (look?.id === e.pointerId) this._look = null;
    if (pinch?.a.id === e.pointerId) this._endPinch(pinch.b);
    else if (pinch?.b.id === e.pointerId) this._endPinch(pinch.a);
  };

  /** One lost finger must not stop the other thumb. A lost mouse lets go of everything. */
  _onPointerCancel = (e) => {
    if (e.pointerType === 'mouse') this.clearInput();
    else this._onPointerEnd(e);
  };

  /** With no finger on the glass, no thumb can still be held, whatever pointer events were lost. */
  _onTouchEnd = (e) => {
    if (e.touches.length > 0) return;
    this._stick = null;
    this._pinch = null;
    this._spread = null;
    if (!this._look?.mouse) this._look = null;
  };
}
