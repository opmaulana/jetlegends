export const WORLD_LIMIT = 3600;
export const WORLD_SIZE = WORLD_LIMIT * 2;
export const RUNWAY = {
  x: 0,
  z: 520,
  width: 96,
  length: 2600
} as const;

export const PLAYER_START = {
  x: RUNWAY.x,
  y: 8,
  z: RUNWAY.z + RUNWAY.length / 2 - 160,
  yaw: Math.PI
} as const;

export const HUD_UPDATE_INTERVAL = 0.08;
export const MAX_DELTA_SECONDS = 1 / 30;
/** Fallback before refresh detection; it is a default, never a ceiling. */
export const DEFAULT_TARGET_FPS = 120;
export const SAVE_KEY = "jet-legends-academy-save";
