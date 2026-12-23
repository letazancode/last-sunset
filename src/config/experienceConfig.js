/**
 * How the visit feels, in one file. Change a number here, reload, and walk.
 * Units are metres, seconds and metres per second.
 */

export const MOVEMENT = {
  /** A brisk walk. Backward is 25 % slower, and a climb slows every pace. */
  walkSpeed: 3.6,
  /** Shift turns the run on and off. On a touch screen, tap Run, or pull the walking thumb far out. */
  runSpeed: 7.4,

  /** Metres between boot landings, at walking and at running speed. Bootprints and sound follow them. */
  walkStepMeters: 1.05,
  runStepMeters: 1.55,
  /**
   * The most landings in one second. Above this the visitor bounds: each step grows longer, not faster.
   * With 7.4 m/s and 1.55 m alone, there would be 4.8 landings a second, which sounds frantic.
   */
  maxStepsPerSecond: 3.45,

  /** Eyes above the ground, for a visitor who stands. */
  eyeHeight: 1.68,
  /** Metres per second squared. Earth has 9.81. */
  moonGravity: 1.62,
  /** Top of a hop on level ground. Less gravity makes the same hop last longer. */
  hopHeight: 0.48,

  /** The most that right-click, Z, F or a pinch can magnify. 1 is no zoom. */
  focusZoom: 2.2,
};

export const ECLIPSE_TIMING = {
  /** The whole eclipse at 1x, for a visitor in the open. The clock runs slower in the cleft. */
  durationSeconds: 165,
  /** The choices of the T key, the touch control and the pause menu, in order. Each must be above 0. */
  pacePresets: [1, 3, 6],
  /** The pace of a new visit. It must be one of the presets. */
  defaultPace: 1,
  /** Where Watch Eclipse Again begins, from 0 to 1: clean sunlight, just before the light starts to go. */
  replayTime: 0.08,
};
