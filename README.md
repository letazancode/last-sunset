# Elsewhere — The Last Sunset

You wake on the floor of a rock cleft on the Moon, stand up, and walk out to a crater rim. Then Earth covers the Sun.

From Earth, this event is a total lunar eclipse. From the lunar surface, it is a total eclipse of the Sun: the light drains from the basin, the last bead of sunlight flares on Earth's edge, and a copper ring of every sunrise and sunset on the planet lights the ground. This is a first-person browser scene about standing there.

**[Play it live](https://letazancode.com/play/last-sunset/)** · **[More free assets](https://letazancode.com/free-assets)** · **[MIT License](LICENSE)**

![Totality from the crater rim: a copper ring around Earth, the corona, and the Milky Way over a copper-lit mountain](docs/media/totality-4k.png)

## Stills

All five images are unedited PNG frames from the running scene, captured shortly before the current movement and pacing update. The two rim views are 3840 × 2160. The other three are 1440 × 900.

**Low sunlight from the rim, early in the eclipse**

![The crater basin and the main massif in low, raking sunlight](docs/media/rim-sun-4k.png)

**The retroreflector and gnomon on the plateau**

![An Apollo-style laser retroreflector and a gnomon among boulders on the lunar plateau](docs/media/apollo-hardware.png)

**The diamond ring, as shadow climbs out of the basin**

![The last bead of sunlight on Earth's edge, with the summit of the massif still lit](docs/media/diamond-ring.png)

**Your own bootprints**

![Ribbed bootprints in lunar dust, in raking light beside large boulders](docs/media/bootprints.png)

## What's inside

Everything is generated in code. There are no image textures, models or audio files to download. Terrain, rocks, textures and shadow maps are computed in web workers when the page loads.

- **The loader.** A small copper eclipse turns on screen while the world builds, then fades to the first view.
- **The awakening.** The scene opens through your own eyes: they open from dark through a slow blink and blurred focus, then you sit up and stand. Move or look around and you take control early.
- **The ground.** Layered regolith with grains, pits and craters down to a few millimetres. Breccia boulders are cut from fracture planes, then chipped and weathered, with small clasts scattered around them.
- **Bootprints.** Each step on dust leaves a ribbed print with its own depth and angle, shaped to the slope under your boot. Bare rock takes no print.
- **Apollo hardware.** A laser ranging retroreflector and a gnomon stand on the plateau, modelled after the equipment left by Apollo crews.
- **The landscape.** An 11 km impact basin with a massif modelled after Mons Hadley in the Apennines, a winding rille, and a fault gorge at the end of a side path.
- **Natural limits.** About 819 m² of ground is open to walk. The terrain itself ends the walk: rock walls, steep drops, and boulders that sit in the dust and stand low enough to see over.
- **The eclipse.** The angular sizes of Earth and the Sun are true to life. The shadow climbs the terrain, so the basin floor goes dark first and the highest summit last. The diamond ring gives way to copper totality.
- **The dark sky.** As your eyes adapt, city lights appear on Earth's night side, followed by the stars and the Milky Way. Named stars use real catalogue positions.
- **The sound.** The Moon has no air, so there is no wind and no music. You hear only what travels through the suit: synthesized stereo footsteps, the thud of a hop, and the shift of the suit as you stand.

A real eclipse like this takes hours. Here it runs in about 165 seconds at the normal 1× pace. The clock slows while you are in the cleft and on parts of the side path, so you have time to look around. You can also speed the eclipse up to 3× or 6×.

## Controls

### Mouse and keyboard

| Input | Action |
| --- | --- |
| `W` `A` `S` `D` or arrow keys | Walk |
| Mouse | Look |
| `Shift` | Toggle run on/off (brisk walk 3.6 m/s, run 7.4 m/s) |
| `Space` | Hop |
| Right mouse button, `Z` or `F` (hold) | Focus: 2.2× zoom |
| `T` | Cycle eclipse pace (1× / 3× / 6×) |
| `Esc` | Pause |

If the browser does not lock the pointer, hold the left mouse button and drag to look.

### Touch

| Input | Action |
| --- | --- |
| Drag on the left half | Walk. Drag farther to run while you hold it there |
| Drag on the right half | Look |
| Double tap on the right half | Hop |
| Spread two fingers on the right half | Zoom |
| Tap **Run** at the bottom | Toggle run on/off |
| Tap **1×** at the bottom | Cycle eclipse pace (1× / 3× / 6×) |
| Tap the top-right corner | Pause |

The pause screen has **Resume**, **Watch Eclipse Again** (keeps your place and your bootprints), **Restart**, **Eclipse Pace** (1× / 3× / 6×) and the quality setting.

### Customizing feel & pacing

The main movement and timing values are in one commented file, [`src/config/experienceConfig.js`](src/config/experienceConfig.js). Change a number and reload.

| Setting | Default |
| --- | --- |
| `walkSpeed`, `runSpeed` | 3.6 and 7.4 m/s |
| `hopHeight` | 0.48 m |
| `durationSeconds` | 165 seconds at 1× |
| `pacePresets`, `defaultPace` | 1, 3 and 6, starting at 1 |

The same file sets step length, eye height, gravity, zoom and the point where **Watch Eclipse Again** begins. The `T` key, the touch control and the pause screen all follow `pacePresets`.

## Quick start

You need Node.js 20.19 or later in the 20 series, or 22.12 or later, and a browser with WebGL 2.

```sh
git clone https://github.com/letazancode/last-sunset.git
cd last-sunset
npm install
npm run dev
```

Open <http://127.0.0.1:5212/>.

| Command | Result |
| --- | --- |
| `npm run dev` | Starts the development server |
| `npm run build` | Writes the production build to `dist/` |
| `npm run preview` | Serves the production build locally |

### Deploy

The build is static and uses relative paths (`base: './'`). Copy the contents of `dist/` to a domain root or any subfolder. It must be served over HTTP: opening `index.html` from disk does not work.

## Performance

Measured on an NVIDIA GeForce RTX 4070 in Chromium on Windows, during a walk at Maximum quality with 4096 × 4096 shadows and 4× MSAA:

| Resolution | Average | 95th percentile frame time |
| --- | --- | --- |
| 2560 × 1440 | 144 FPS | 7.0 ms |
| 3840 × 2160 | 121.3 FPS | 13.9 ms |

The table was measured shortly before the current movement and pacing update. The current version draws about 4.62 million triangles from the crater rim, and a walk at 1440 × 900 on the same computer held 144 FPS. Draw calls range from about 78 to 99, depending on the view.

There are two quality settings:

- **Maximum (Native)** renders every display pixel and keeps that resolution. It is the default on most desktops.
- **Adaptive** caps the pixel ratio at 2, uses a smaller shadow map, and lowers the resolution if frames run slow. It is the default on touch devices.

If your browser asks for reduced motion, the opening is calmer and the walking motion of the camera is off.

## URL options

These options help with screenshots and development. None is needed for a normal visit. Combine them as usual, for example `?t=0.6&skipIntro`.

| Option | Effect |
| --- | --- |
| `t=0.6` | Start at this point of the eclipse, from 0 to 1 |
| `paused` | Freeze the eclipse clock. You can still walk |
| `fixedclock` | Keep the eclipse clock at one constant rate, wherever you stand |
| `x`, `z`, `yaw`, `pitch` | Set the start position in metres and the view in degrees |
| `quality=max` or `quality=adaptive` | Choose the quality for this visit |
| `dpr=1` | Fix the pixel ratio |
| `skipIntro` | Skip the awakening |
| `autostart` | Skip the menu and the awakening. Sound may stay off until you press a key or click |
| `muted` | Turn sound off |
| `debug` | Step the eclipse clock with `[` and `]` |

The page also exposes `window.__LAST_SUNSET__` in the browser console, with functions such as `setTime(0.6)`, `setTimePace(3)`, `teleport(x, z, yaw, pitch)` and `getMetrics()`. It controls only the scene in your own tab.

## Source layout

| Path | Contents |
| --- | --- |
| `src/main.js` | Renderer, lights, loader, menus, frame loop |
| `src/config/experienceConfig.js` | Walk and run speeds, hop, eclipse length and pace presets |
| `src/state/` | Eclipse geometry, light and exposure as a function of time |
| `src/sky/` | Sun, Earth, corona, stars and Milky Way |
| `src/world/` | Terrain, rocks, textures, shading and bootprints |
| `src/controls/` | First-person movement and input |
| `src/core/` | Opening sequence and adaptive resolution |
| `src/audio/` | Synthesized suit sound |

## Credits

Built with [Three.js](https://threejs.org/) and [Vite](https://vite.dev/). Star positions, magnitudes and colours come from the Yale Bright Star Catalogue (BSC5).

## License

[MIT](LICENSE). Copyright (c) 2026 Azan / letazancode.
