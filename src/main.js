import {
  ACESFilmicToneMapping, AmbientLight, Color, DirectionalLight, HalfFloatType, HemisphereLight,
  MathUtils, PCFShadowMap, PerspectiveCamera, REVISION, Scene, SRGBColorSpace, TextureUtils, Vector2, Vector3,
  WebGLRenderer, WebGLRenderTarget,
} from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { VacuumAudio } from './audio/vacuumAudio.js';
import { ECLIPSE_TIMING } from './config/experienceConfig.js';
import { FirstPersonController } from './controls/firstPersonController.js';
import { AdaptiveResolution } from './core/adaptiveResolution.js';
import { AWAKENING_DURATION, Awakening, createAwakeningPass } from './core/awakeningIntro.js';
import { FallbackSky } from './sky/skyContract.js';
import { easeTimePace, EclipsePacer, EclipseState } from './state/eclipseState.js';
import { FallbackWorld, REQUIRED_WORLD_METHODS } from './world/terrainContract.js';

const DEG = Math.PI / 180;
const MAX_STEP = 0.05;
// A tall screen is narrow, so it starts between the Hero Massif and Earth, and lower, for more ground and less empty sky.
const PORTRAIT = { aspect: 0.85, yaw: -2, pitch: -3.5 };
const STEEP = { from: Math.cos(12 * DEG), full: Math.cos(32 * DEG) }; // Ground slope that a step begins to sound heavy on.
const BLOOM_START = 2.4; // Display level where bloom begins. Sunlit ground stays below it.
const BLOOM_RADIUS = 0.22; // A tight optical glow. There is no air to spread it.
// Bloom strength in plain sunlight, in copper totality and at the peak of the diamond ring.
const BLOOM = { sun: 0.105, ring: 0.24, diamond: 0.42 };

// At a grazing 10.5 degree sun, a short box in light space covers a long strip of ground
// and the 8 m walls of the cleft.
const SHADOW = { size: 2048, halfWidth: 34, halfHeight: 18, distance: 220, depth: 460, lead: 6 };
const SHADOW_NORMAL_BIAS = 2.3; // In shadow texels, so each map size stays free of acne.

// max: every pixel of the display, a finer shadow map, and no change during play.
// adaptive: a bounded pixel ratio that follows the frame time.
const QUALITY_MODES = ['max', 'adaptive'];
const QUALITY_KEY = 'last-sunset.quality';
const MAX_SHADOW_SIZE = 4096;

const LOADER_FADE_MS = 360; // The same time as #loader in style.css.
const PACE_NOTICE_MS = 2200; // How long the return to 1x stays on screen.

const $ = (id) => document.getElementById(id);
const ui = {
  canvas: $('view'), entry: $('entry'), enter: $('enter'), error: $('entry-error'), pause: $('pause'),
  resume: $('resume'), replay: $('replay-eclipse'), restart: $('restart'), corner: $('corner-pause'), hint: $('touch-hint'), veil: $('veil'),
  loader: $('loader'), loaderBar: $('loader-bar'), loaderStage: $('loader-stage'),
  runBadge: $('run-badge'), paceBadge: $('pace-badge'), touchControls: $('touch-controls'), runToggle: $('run-toggle'),
  paceToggle: $('pace-toggle'), paceChoice: $('pace-choice'),
  quality: [...document.querySelectorAll('.quality input')], // The same two options in both dialogs.
};

// --- URL parameters

const params = new URLSearchParams(location.search);
const number = (key, fallback) => {
  const raw = params.get(key);
  const value = raw === null || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(value) ? value : fallback;
};
const flag = (key) => params.has(key) && !['0', 'false', 'no'].includes(params.get(key));

// --- Loader

/** Let the page draw. A hidden tab draws no frames, so a timer goes on there. */
const nextFrame = () => new Promise((resolve) => {
  requestAnimationFrame(resolve);
  setTimeout(resolve, 100);
});

/**
 * Name the stage that starts now, and send the bar toward `target`, 0 to 1. The bar is a CSS transition of `seconds`
 * that eases out, so the browser keeps it in smooth motion while this thread is busy. The next stage picks it up from
 * wherever it is, and it never runs back.
 */
async function loadStage(label, target, seconds) {
  ui.loaderStage.textContent = label;
  ui.loaderBar.style.transitionDuration = `${seconds}s`;
  ui.loaderBar.style.transform = `scaleX(${target})`;
  await nextFrame();
  await nextFrame(); // The first call runs just before the new words are drawn, the second just after.
}

/** Fade to the entry screen. `hidden` then takes the loader out of the page, and its animations with it. */
async function revealScene() {
  ui.loaderBar.style.transitionDuration = '0.25s';
  ui.loaderBar.style.transform = 'scaleX(1)';
  ui.loader.classList.add('done');
  await new Promise((resolve) => setTimeout(resolve, LOADER_FADE_MS));
  ui.loader.hidden = true;
}

// --- Quality choice. Storage can throw in a private window.

function savedQuality() {
  try {
    return localStorage.getItem(QUALITY_KEY);
  } catch {
    return null;
  }
}

function saveQuality(mode) {
  try {
    localStorage.setItem(QUALITY_KEY, mode);
  } catch {
    // The choice still holds for this visit.
  }
}

/** The URL first, then the visitor's last choice, then the hardware. */
function initialQuality({ maxTextureSize }) {
  const capable = maxTextureSize >= MAX_SHADOW_SIZE && !matchMedia('(any-pointer: coarse)').matches;
  return [params.get('quality'), savedQuality(), capable ? 'max' : 'adaptive'].find((mode) => QUALITY_MODES.includes(mode));
}

// --- World and sky modules. If a file is missing, its plain stand-in takes over.

const worldFiles = import.meta.glob('./world/lunarTerrain.js');
const skyFiles = import.meta.glob('./sky/eclipseSystem.js');

async function loadClass(files, name, Fallback) {
  const load = Object.values(files)[0];
  if (!load) {
    console.warn(`[last-sunset] ${name} is not built yet. A plain stand-in is on screen.`);
    return Fallback;
  }
  const module = await load();
  if (typeof module[name] !== 'function') throw new Error(`${Object.keys(files)[0]} must export class ${name}`);
  return module[name];
}

// --- Renderer

function createRenderer() {
  const renderer = new WebGLRenderer({ canvas: ui.canvas, antialias: false, powerPreference: 'high-performance' });
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.shadowMap.enabled = true;
  // three.js r186 retired PCFSoftShadowMap. PCFShadowMap now holds the soft filter.
  renderer.shadowMap.type = PCFShadowMap;
  renderer.setClearColor(0x000000, 1);
  renderer.info.autoReset = false;
  return renderer;
}

function readLimits(renderer) {
  const gl = renderer.getContext();
  const { maxTextureSize, maxSamples } = renderer.capabilities;
  return {
    maxTextureSize,
    maxRenderbufferSize: gl.getParameter(gl.MAX_RENDERBUFFER_SIZE),
    maxSamples,
    maxAnisotropy: renderer.capabilities.getMaxAnisotropy(),
  };
}

function createPipeline(renderer, scene, camera, samples) {
  const target = new WebGLRenderTarget(1, 1, { type: HalfFloatType, samples });
  const composer = new EffectComposer(renderer, target);
  const bloom = new UnrealBloomPass(new Vector2(1, 1), BLOOM.sun, BLOOM_RADIUS, BLOOM_START);
  const output = new OutputPass();
  // Noise of at most one 8-bit step hides bands in the dark copper light. It is the sum of two hashes, so no pattern
  // repeats. Toward black and white it narrows to half a step: a black sky stays black, and the mean stays exact.
  output.material.fragmentShader = output.material.fragmentShader
    .replace(
      'void main() {',
      `vec2 ditherHash( vec2 p ) {
         vec3 q = fract( p.xyx * vec3( 0.1031, 0.1030, 0.0973 ) );
         q += dot( q, q.yzx + 33.33 );
         return fract( ( q.xx + q.yz ) * q.zy );
       }
       void main() {`,
    )
    .replace(
      /\}\s*$/,
      `  vec2 n = ditherHash( gl_FragCoord.xy ) - 0.5;
         vec3 room = clamp( min( gl_FragColor.rgb, 1.0 - gl_FragColor.rgb ) * 255.0, 0.0, 1.0 );
         gl_FragColor.rgb += ( n.x + n.y * room ) / 255.0;
       }`,
    );
  // The last pass draws to the screen. Without a swap, the spare buffer never takes GPU memory.
  output.needsSwap = false;
  composer.addPass(new RenderPass(scene, camera));
  composer.addPass(bloom);
  const eyes = createAwakeningPass();
  composer.addPass(eyes);
  composer.addPass(output);
  return { composer, bloom, eyes };
}

function createLights(scene) {
  const direct = new DirectionalLight(0xffffff, 1);
  direct.castShadow = true;
  direct.shadow.mapSize.set(SHADOW.size, SHADOW.size);
  Object.assign(direct.shadow.camera, {
    left: -SHADOW.halfWidth, right: SHADOW.halfWidth, bottom: -SHADOW.halfHeight, top: SHADOW.halfHeight,
    near: 1, far: SHADOW.depth,
  });
  direct.shadow.camera.updateProjectionMatrix();
  direct.shadow.bias = -0.00005;
  const setNormalBias = (size) => (direct.shadow.normalBias = (SHADOW_NORMAL_BIAS * 2 * SHADOW.halfHeight) / size);
  setNormalBias(SHADOW.size);
  const copper = new HemisphereLight(0xffffff, 0x000000, 0);
  const fill = new AmbientLight(0xffffff, 1);
  scene.add(direct, direct.target, copper, fill);

  const right = new Vector3();
  const up = new Vector3();
  const focus = new Vector3();
  const worldUp = new Vector3(0, 1, 0);

  return {
    direct,
    /** The next frame draws into a new map of this size. */
    setShadowSize(size) {
      const { shadow } = direct;
      if (shadow.mapSize.x === size) return;
      shadow.mapSize.set(size, size);
      setNormalBias(size);
      shadow.map?.depthTexture?.dispose();
      shadow.map?.dispose();
      shadow.map = null;
    },
    update(state, position, yaw) {
      const size = direct.shadow.mapSize.x;
      const dir = state.directLightDir;
      direct.intensity = state.directLightIntensity;
      direct.color.copy(state.directLightColor);
      direct.shadow.intensity = state.shadowStrength;
      // The radius is in texels. The soft part scales, so a finer map keeps the same penumbra.
      direct.shadow.radius = 1.1 + 4.8 * state.shadowSoftness * (size / SHADOW.size);
      copper.intensity = state.copperAmbientIntensity;
      copper.color.copy(state.copperAmbientColor);
      // Light from below is dark charcoal-umber, so crevices do not turn brick red.
      const { r, g, b } = state.copperAmbientColor;
      copper.groundColor.setRGB(r * 0.16, g * 0.17, b * 0.22);
      fill.color.copy(state.earthshineFillColor);

      // Follow the visitor in whole shadow texels, so edges never swim.
      right.crossVectors(worldUp, dir).normalize();
      up.crossVectors(dir, right);
      focus.set(position.x - Math.sin(yaw) * SHADOW.lead, position.y, position.z - Math.cos(yaw) * SHADOW.lead);
      const tx = (2 * SHADOW.halfWidth) / size;
      const ty = (2 * SHADOW.halfHeight) / size;
      const x = focus.dot(right);
      const y = focus.dot(up);
      focus.addScaledVector(right, Math.round(x / tx) * tx - x).addScaledVector(up, Math.round(y / ty) * ty - y);
      direct.target.position.copy(focus);
      direct.position.copy(focus).addScaledVector(dir, SHADOW.distance);
    },
  };
}

// --- Telemetry

/**
 * An estimate, never a driver reading: size x format of each texture that the scene's
 * materials use and of each render target in use, with mip levels, depth and MSAA samples.
 * It leaves out geometry, the canvas itself and any padding the driver adds.
 */
function estimateTextureMB(renderer, scene, targets) {
  const { properties } = renderer;
  const seen = new Set();
  let bytes = 0;

  for (const target of targets) {
    if (!target || !properties.get(target).__webglFramebuffer) continue; // Not on the GPU yet.
    const { width, height, texture, samples } = target;
    seen.add(texture.source);
    bytes += TextureUtils.getByteLength(width, height, texture.format, texture.type) * (1 + samples);
    if (target.depthBuffer) bytes += width * height * 4 * Math.max(1, samples);
  }

  const add = (value) => {
    if (Array.isArray(value)) return value.forEach(add);
    if (!value?.isTexture || value.isDepthTexture || seen.has(value.source)) return;
    seen.add(value.source);
    const { width, height } = value.image ?? {};
    if (!width || !height) return;
    const mips = value.generateMipmaps || value.mipmaps.length > 1 ? 4 / 3 : 1;
    bytes += TextureUtils.getByteLength(width, height, value.format, value.type) * mips;
  };
  scene.traverse(({ material }) => {
    for (const item of [material ?? []].flat()) {
      Object.values(item).forEach(add);
      // The compiled set also holds uniforms that onBeforeCompile adds.
      const uniforms = properties.get(item).uniforms ?? item.uniforms ?? {};
      for (const uniform of Object.values(uniforms)) add(uniform?.value);
    }
  });
  return Math.round(bytes / 2 ** 20);
}

// --- App

async function boot() {
  await loadStage('Preparing lunar sky\u2026', 0.24, 1.5);
  const renderer = createRenderer();
  const limits = readLimits(renderer);
  const scene = new Scene();
  scene.background = new Color(0x000000);
  const camera = new PerspectiveCamera(46, 1, 0.12, 20000);
  const { composer, bloom, eyes } = createPipeline(renderer, scene, camera, Math.min(4, limits.maxSamples));
  const lights = createLights(scene);
  const state = new EclipseState({ t: number('t', 0), paused: flag('paused') });
  const pacer = new EclipsePacer({ fixed: flag('fixedclock') });
  const audio = new VacuumAudio({ muted: flag('muted') });

  const [World, Sky] = await Promise.all([
    loadClass(worldFiles, 'LunarWorld', FallbackWorld),
    loadClass(skyFiles, 'EclipseSky', FallbackSky),
  ]);
  const context = { scene, renderer, camera, state };
  await loadStage('Sculpting crater basin & boulders\u2026', 0.72, 6);
  const world = new World(context);
  await nextFrame();
  const sky = new Sky(context);
  await Promise.all([world.init?.(), sky.init?.()]);
  for (const method of REQUIRED_WORLD_METHODS) {
    if (typeof world[method] !== 'function') throw new Error(`LunarWorld must have ${method}()`);
  }

  const underfoot = new Vector3();
  const steepness = ({ x, z }) => 1 - MathUtils.smoothstep((world.getNormalAt(x, z, underfoot) ?? underfoot).y, STEEP.full, STEEP.from);
  const controller = new FirstPersonController({
    camera,
    element: ui.canvas,
    terrain: world,
    onExit: () => pause(),
    onFootstep: (pos, dir, foot, info) =>
      audio.playFootstep(info.intensity, world.getSurfaceAt?.(pos.x, pos.z) ?? 'regolith', foot, info.hop, steepness(pos)),
    onRunChange: () => updateHud(),
  });
  /** Read the screen shape each time: a phone may turn before Restart. The URL wins over both views. */
  function toSpawn() {
    const { x = 0, z = 0, yaw = 0, pitch = 0 } = world.spawn ?? {};
    const portrait = ui.canvas.clientWidth < PORTRAIT.aspect * ui.canvas.clientHeight;
    controller.teleport(
      number('x', x),
      number('z', z),
      number('yaw', portrait ? yaw + PORTRAIT.yaw : yaw) * DEG,
      number('pitch', portrait ? PORTRAIT.pitch : pitch) * DEG,
    );
  }
  toSpawn();

  const skipIntro = flag('skipIntro');
  const awakening = new Awakening({
    controller,
    pass: eyes,
    onRise: () => audio.playWakeShift(),
    onEnd: () => {
      showHint();
      updateHud();
    },
  });
  let fresh = true; // Nobody has entered or moved the visitor yet, so Enter wakes them.

  // --- Size and resolution

  const fixedDpr = Math.max(0, number('dpr', 0));
  const sizeLimit = Math.min(limits.maxTextureSize, limits.maxRenderbufferSize);
  const deviceDpr = () => window.devicePixelRatio || 1;
  const dprLocked = () => qualityMode === 'max' || fixedDpr > 0;
  let qualityMode = initialQuality(limits);
  let range = {};
  let resolution;
  let devicePixels = null; // The canvas in whole display pixels, where the browser reports it.

  /** Only the device's own buffer limit may hold `max` below the display. */
  function dprRange(width, height) {
    const cap = sizeLimit / Math.max(width, height);
    const wanted = fixedDpr || (qualityMode === 'max' ? deviceDpr() : Math.min(deviceDpr(), 2));
    return { max: Math.min(wanted, cap), min: Math.min(0.75, deviceDpr(), cap), locked: dprLocked() };
  }

  /**
   * CSS sizes are rounded, so at 125% or 150% display scale they can miss by a pixel, and
   * the browser would then resample the whole picture. Use the exact count when it fits.
   */
  function bufferSize(width, height, dpr) {
    const css = [width * dpr, height * dpr];
    const exact = devicePixels && dpr === deviceDpr() && css.every((n, i) => Math.abs(n - devicePixels[i]) <= dpr);
    return (exact ? devicePixels : css).map((n) => Math.min(sizeLimit, Math.max(1, Math.floor(n))));
  }

  function resize() {
    const width = Math.max(1, ui.canvas.clientWidth);
    const height = Math.max(1, ui.canvas.clientHeight);
    camera.aspect = width / height;
    // Portrait screens keep 48 degrees across: the west foot of the Hero Massif at -19.5, and Earth at +18
    // with its corona out to +22.5, all clear of the sides. Only screens taller than 19.5:9 reach the limit.
    const vertical = 2 * Math.atan(Math.tan(24 * DEG) / camera.aspect);
    camera.fov = Math.min(88, Math.max(46, vertical / DEG));
    camera.updateProjectionMatrix();

    const next = dprRange(width, height);
    if (next.max !== range.max || next.min !== range.min || next.locked !== range.locked) {
      range = next;
      resolution = new AdaptiveResolution(range);
    }
    const { dpr } = resolution;
    const [w, h] = bufferSize(width, height, dpr);
    const { renderTarget1 } = composer;
    if (renderTarget1.width !== w || renderTarget1.height !== h || renderer.getPixelRatio() !== dpr) {
      // three.js floors size x ratio. The small margin stops a float error from losing a pixel.
      renderer.setDrawingBufferSize((w + 1e-3) / dpr, (h + 1e-3) / dpr, dpr);
      // The composer keeps ratio 1 and takes whole pixels, so its buffers match the canvas exactly.
      composer.setSize(w, h);
    }
    resolution.reset();
  }

  const observer = new ResizeObserver(([entry]) => {
    const box = entry.devicePixelContentBoxSize?.[0];
    devicePixels = box ? [box.inlineSize, box.blockSize] : null;
    resize();
  });
  try {
    observer.observe(ui.canvas, { box: 'device-pixel-content-box' });
  } catch {
    observer.observe(ui.canvas); // Safari.
  }
  window.addEventListener('resize', resize);

  /** Apply a mode to the buffers, the shadow map and both dialogs. An unknown mode changes nothing. */
  function setQualityMode(next) {
    if (!QUALITY_MODES.includes(next)) return qualityMode;
    qualityMode = next;
    const fine = next === 'max' && limits.maxTextureSize >= MAX_SHADOW_SIZE;
    lights.setShadowSize(fine ? MAX_SHADOW_SIZE : SHADOW.size);
    for (const input of ui.quality) input.checked = input.value === next;
    resize();
    return qualityMode;
  }
  setQualityMode(qualityMode);

  // --- Frame

  let mode = 'entry';
  let elapsed = 0;
  let last = 0;
  let frames = 0;
  const intervals = new Float32Array(240);
  let intervalCount = 0;

  let timePace = ECLIPSE_TIMING.defaultPace; // The visitor's choice.
  let paceInUse = timePace; // Eases to the choice, so the Sun never lurches.

  function simulate(dt) {
    elapsed += dt;
    if (mode === 'playing') {
      controller.update(dt);
      awakening.update(dt);
      // The clock creeps at the pace of the cleft all through the Awakening, so it has no jump at the handover.
      paceInUse = easeTimePace(paceInUse, timePace, dt);
      state.update(dt, pacer.update(dt, state.t, controller.position, controller.speed) * paceInUse);
    }
    camera.updateMatrixWorld();
    world.update?.(dt, elapsed, state, camera);
    sky.update?.(dt, elapsed, state, camera);
  }

  function render() {
    lights.update(state, controller.position, controller.yaw);
    renderer.toneMappingExposure = state.exposure;
    bloom.threshold = BLOOM_START / state.exposure;
    bloom.highPassUniforms.smoothWidth.value = bloom.threshold;
    const ringGlow = MathUtils.lerp(BLOOM.sun, BLOOM.ring, MathUtils.smoothstep(state.copperRingIntensity, 0.2, 0.8));
    bloom.strength = MathUtils.lerp(ringGlow, BLOOM.diamond, state.diamondRingIntensity ** 2);
    renderer.info.reset();
    composer.render();
    frames += 1;
  }

  function frame(now) {
    const ms = last ? now - last : 16.7;
    last = now;
    if (ms < 250) {
      intervals[intervalCount++ % intervals.length] = ms;
      if (mode === 'playing' && resolution.sample(ms)) resize();
    }
    simulate(Math.min(ms / 1000, MAX_STEP));
    render();
  }

  // --- Entry, pause, replay and restart

  let hintTimer = 0;
  let hintWaits = false;

  /** The touch hint comes only when the visitor has control. */
  function showHint() {
    if (!hintWaits) return;
    hintWaits = false;
    ui.hint.hidden = false;
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => (ui.hint.hidden = true), 4300);
  }

  // --- Run and Time Pace on screen. On foot at 1x, a mouse and keyboard visitor sees nothing.

  const paceLabel = (pace) => `${pace}\u00d7`;
  let paceNotice = 0; // The timer of the short notice that the pace is back at 1x.

  function updateHud() {
    const live = mode === 'playing' && !awakening.active;
    const touch = matchMedia('(any-pointer: coarse)').matches;
    ui.runBadge.classList.toggle('on', live && !touch && controller.running);
    ui.paceBadge.classList.toggle('on', live && !touch && (timePace !== 1 || paceNotice !== 0));
    ui.touchControls.hidden = !live || !touch;
    ui.runToggle.setAttribute('aria-pressed', String(controller.running));
  }

  function setPaceNotice(on) {
    clearTimeout(paceNotice);
    paceNotice = on ? setTimeout(() => {
      paceNotice = 0;
      updateHud();
    }, PACE_NOTICE_MS) : 0;
  }

  /** One of the presets. Any other value changes nothing. */
  function setTimePace(next) {
    if (!ECLIPSE_TIMING.pacePresets.includes(next) || next === timePace) return timePace;
    timePace = next;
    if (mode !== 'playing') paceInUse = next; // The clock stands still, so there is nothing to ease.
    setPaceNotice(next === 1 && mode === 'playing');
    showTimePace();
    return timePace;
  }

  function showTimePace() {
    // The badge keeps its last words while it fades out.
    ui.paceBadge.textContent = `Eclipse ${paceLabel(timePace)} \u00b7 T`;
    ui.paceToggle.textContent = paceLabel(timePace);
    ui.paceToggle.setAttribute('aria-label', `Eclipse pace ${paceLabel(timePace)}`);
    for (const input of ui.paceChoice.querySelectorAll('input')) input.checked = Number(input.value) === timePace;
    updateHud();
  }

  function cycleTimePace() {
    const { pacePresets } = ECLIPSE_TIMING;
    setTimePace(pacePresets[(pacePresets.indexOf(timePace) + 1) % pacePresets.length]);
  }

  // The pause menu offers exactly the presets of experienceConfig.js.
  for (const pace of ECLIPSE_TIMING.pacePresets) {
    const label = document.createElement('label');
    const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'pause-pace', value: String(pace) });
    const text = Object.assign(document.createElement('span'), { textContent: paceLabel(pace) });
    input.addEventListener('change', () => setTimePace(pace));
    label.append(input, text);
    ui.paceChoice.append(label);
  }

  function show(next) {
    mode = next;
    document.body.dataset.mode = next;
    ui.entry.hidden = next !== 'entry';
    ui.pause.hidden = next !== 'paused';
    ui.corner.hidden = next !== 'playing' || !matchMedia('(any-pointer: coarse)').matches;
    audio.setActive(next === 'playing');
    resolution.reset();
    updateHud();
  }

  /** `intro: false` starts a fresh visit on foot. After the first play, only restart() brings the Awakening back. */
  function play({ touch = false, lock = !touch, hint = false, intro = true } = {}) {
    audio.unlock();
    show('playing');
    controller.engage({ lock });
    ui.canvas.focus({ preventScroll: true });
    if (intro && fresh && !skipIntro && !awakening.held) awakening.start();
    fresh = false;
    updateHud(); // The Awakening may have begun.
    hintWaits ||= touch && hint;
    if (!awakening.active) showHint();
  }

  function pause() {
    if (mode !== 'playing') return;
    show('paused');
    ui.hint.hidden = true;
    controller.release();
    ui.resume.focus({ preventScroll: true });
  }

  /** Play on, and make a change of time or place while the veil is black. */
  function playBehindVeil(change, options) {
    ui.veil.classList.add('on');
    setTimeout(() => {
      change();
      ui.veil.classList.remove('on');
    }, 430);
    play(options);
  }

  const restart = (options) => playBehindVeil(() => {
    state.setTime(0);
    pacer.restart();
    world.reset?.();
    toSpawn();
    controller.setRunning(false);
    if (skipIntro) awakening.end();
    else awakening.start();
    updateHud();
  }, options);

  /** The visitor keeps their place, their view and their bootprints. */
  const replayEclipse = (options) => playBehindVeil(() => {
    state.setTime(ECLIPSE_TIMING.replayTime);
    pacer.replay();
    awakening.end(); // For a visitor who paused before they stood up.
  }, options);

  const byTouch = (e) => e.pointerType === 'touch' || e.pointerType === 'pen';
  ui.enter.addEventListener('click', (e) => play({ touch: byTouch(e), hint: true }));
  ui.resume.addEventListener('click', (e) => play({ touch: byTouch(e) }));
  ui.replay.addEventListener('click', (e) => replayEclipse({ touch: byTouch(e) }));
  ui.restart.addEventListener('click', (e) => restart({ touch: byTouch(e) }));
  ui.corner.addEventListener('click', pause);

  /** A tap counts at once, also while the other thumb walks: a browser sends no click for a second finger. */
  function onTap(button, act) {
    button.addEventListener('touchstart', (e) => {
      e.preventDefault(); // No click follows, so one tap never acts twice.
      act();
    }, { passive: false });
    button.addEventListener('click', act); // A mouse, a pen or the keyboard.
  }
  onTap(ui.runToggle, () => controller.toggleRunning());
  onTap(ui.paceToggle, cycleTimePace);

  window.addEventListener('keydown', (e) => {
    if (e.code !== 'KeyT' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if (mode !== 'playing' || awakening.active) return;
    if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]')) return;
    cycleTimePace();
  });
  for (const input of ui.quality) {
    input.addEventListener('change', () => saveQuality(setQualityMode(input.value)));
  }
  ui.pause.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return; // Keep focus inside the dialog.
    e.preventDefault();
    const stops = [
      ui.resume, ui.replay, ui.restart, ui.paceChoice.querySelector('input:checked'), ui.pause.querySelector('.quality input:checked'),
    ];
    const at = stops.indexOf(document.activeElement);
    stops[at < 0 ? 0 : (at + (e.shiftKey ? stops.length - 1 : 1)) % stops.length].focus();
  });

  if (flag('debug')) {
    window.addEventListener('keydown', (e) => {
      if (e.code === 'BracketLeft') state.setTime(state.t - 0.01);
      if (e.code === 'BracketRight') state.setTime(state.t + 0.01);
    });
  }

  ui.canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    renderer.setAnimationLoop(null);
    pause();
  });
  ui.canvas.addEventListener('webglcontextrestored', () => {
    last = 0;
    renderer.setAnimationLoop(frame);
  });

  // --- Inspection API

  function getMetrics() {
    const n = Math.min(intervalCount, intervals.length);
    const sorted = Array.from(intervals.subarray(0, n)).sort((a, b) => a - b);
    const mean = sorted.reduce((a, b) => a + b, 0) / (n || 1);
    const at = (q) => sorted[Math.min(n - 1, Math.floor(n * q))] ?? 0;
    const { render: r, memory, programs } = renderer.info;
    const buffer = renderer.getDrawingBufferSize(new Vector2());
    const { renderTarget1, renderTarget2 } = composer;
    const { shadow } = lights.direct;
    const heap = performance.memory?.usedJSHeapSize;
    return {
      fps: mean ? 1000 / mean : 0,
      frameMs: { mean, median: at(0.5), p95: at(0.95), max: at(1) },
      frames,
      dpr: resolution.dpr,
      dprChanges: resolution.changes,
      size: [ui.canvas.width, ui.canvas.height],
      drawCalls: r.calls,
      triangles: r.triangles,
      points: r.points,
      geometries: memory.geometries,
      textures: memory.textures,
      programs: programs?.length ?? 0,
      three: REVISION,
      qualityMode,
      deviceDpr: deviceDpr(),
      effectiveDpr: renderer.getPixelRatio(),
      dprLocked: dprLocked(),
      cssSize: [ui.canvas.clientWidth, ui.canvas.clientHeight],
      drawingBufferSize: [buffer.x, buffer.y],
      composerTargetSize: [renderTarget1.width, renderTarget1.height],
      composerSamples: renderTarget1.samples ?? 0,
      /** The first bloom level. By design it is half the composer size. */
      bloomTargetSize: [bloom.renderTargetBright.width, bloom.renderTargetBright.height],
      shadowMapSize: [shadow.mapSize.x, shadow.mapSize.y],
      limits: { ...limits },
      jsHeapMB: heap ? Math.round(heap / 2 ** 20) : null,
      /** An estimate from sizes and formats, not a driver reading. */
      estimatedTextureMB: estimateTextureMB(renderer, scene, [
        renderTarget1, renderTarget2, shadow.map,
        eyes.softTarget, bloom.renderTargetBright, ...bloom.renderTargetsHorizontal, ...bloom.renderTargetsVertical,
      ]),
    };
  }

  const api = {
    /** Eclipse time, 0 to 1. */
    setTime: (t) => state.setTime(t),
    /** Freeze only the eclipse clock. The visitor can still walk. */
    setPaused: (paused) => state.setPaused(paused),
    /** Metres and degrees. Positive yaw turns left and positive pitch looks up. */
    teleport(x, z, yaw, pitch) {
      fresh = false; // The Awakening belongs to the spawn. A placed visitor stands, now and at the next play().
      awakening.end();
      controller.teleport(x, z, yaw === undefined ? undefined : yaw * DEG, pitch === undefined ? undefined : pitch * DEG);
    },
    /**
     * Hold one moment of the Awakening, 0 to 4.8 s, at the visitor's place, and draw it.
     * null, or a time from 4.8 s on, ends it. Any other value changes nothing.
     */
    setIntroTime(seconds) {
      if (seconds === null || seconds >= AWAKENING_DURATION) awakening.end();
      else if (Number.isFinite(seconds) && seconds >= 0) awakening.hold(seconds);
      updateHud();
      render();
      return api.getState();
    },
    getMetrics,
    /** 'max' or 'adaptive'. Draws once with the new buffers. Only the dialogs save the choice. */
    setQualityMode(mode) {
      const applied = setQualityMode(mode);
      render();
      return applied;
    },
    /** 1, 3 or 6 times the eclipse speed (pacePresets). Another value changes nothing. Returns the pace in force. */
    setTimePace: (mult) => setTimePace(mult),
    /** The same as Shift. Returns the choice in force. */
    setRunning(running) {
      controller.setRunning(running);
      return controller.running;
    },
    getState: () => ({
      ...state.snapshot(),
      /** Eclipse seconds per real second. It eases with the visitor's place, and is the Time Pace in the payoff. */
      paceRate: pacer.rate * paceInUse,
      /** The visitor's choice, 1 by default. */
      timePace,
      running: controller.running,
      hasReachedRim: pacer.reachedRim,
      mode,
      pointerLocked: controller.pointerLocked,
      position: controller.position.toArray(),
      eye: camera.position.toArray(),
      yaw: controller.yaw / DEG,
      pitch: controller.pitch / DEG,
      /** Of the camera itself. 0 outside the Awakening. */
      roll: camera.rotation.z / DEG,
      intro: awakening.state,
      /** Vertical, in degrees, without the held zoom. */
      fov: camera.fov,
      speed: controller.speed,
      grounded: controller.grounded,
      steps: controller.stepCount,
      audio: audio.state,
      fallback: { world: Boolean(world.isFallback), sky: Boolean(sky.isFallback) },
    }),
    /** Run n exact 1/60 s steps now, then draw once. */
    stepFrames(n = 1) {
      for (let i = 0; i < n; i++) simulate(1 / 60);
      render();
      return api.getState();
    },
    play: () => play({ lock: false }),
    pause,
    restart: () => restart({ lock: false }),
    /** The same as Watch Eclipse Again on the pause screen. */
    replayEclipse: () => replayEclipse({ lock: false }),
    ready: false,
  };
  window.__LAST_SUNSET__ = api;

  await loadStage('Compiling shaders\u2026', 0.9, 3);
  simulate(0);
  lights.update(state, controller.position, controller.yaw);
  await renderer.compileAsync(scene, camera);
  await loadStage('Warming first frame\u2026', 0.97, 1);
  eyes.enabled = !skipIntro; // Wide open, it changes no pixel. Its shader compiles now, not in the first blink.
  render();
  eyes.enabled = false;
  eyes.release();
  renderer.setAnimationLoop(frame);

  showTimePace();
  show('entry'); // Under the loader.
  if (flag('autostart')) {
    ui.loader.hidden = true;
    api.ready = true;
    play({ lock: false, intro: false }); // Skip the menu and the Awakening, and walk at once.
    return;
  }
  await nextFrame(); // The first lunar frame is on screen before the loader lets it through.
  await revealScene();
  api.ready = true; // A still taken from here on has no loader in it.
}

boot().catch((error) => {
  console.error(error);
  const webgl = document.createElement('canvas').getContext('webgl2');
  ui.loader.hidden = true;
  ui.entry.hidden = false;
  ui.enter.hidden = true;
  for (const group of document.querySelectorAll('.quality')) group.hidden = true;
  ui.error.textContent = webgl ? 'The scene did not load. Reload the page.' : 'This browser has WebGL 2 off. Turn it on, or use another browser.';
  ui.error.hidden = false;
});
