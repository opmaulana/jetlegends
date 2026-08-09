/**
 * What, if anything, to tell a first-time pilot right now.
 *
 * Pure and separate from the overlay that renders it, so the priority order —
 * which is the whole design of the thing — can be tested without a DOM, and so
 * the component file exports nothing but a component.
 */

export interface Hint {
  id: string;
  text: string;
  tone: "danger" | "warm" | "accent";
}

/**
 * Which single hint, if any, this flight state deserves.
 *
 * Ordered by urgency and returning at most one: two pieces of advice at once is
 * how a player learns to ignore both. Exported so the priority order can be
 * tested without a renderer.
 */
export function coachingFor(hud: {
  stalled: boolean;
  alpha: number;
  roll: number;
  speed: number;
  radarAltitude: number;
  gearDown: boolean;
  landed: boolean;
  verticalSpeed: number;
}): Hint | null {
  if (hud.landed) {
    if (!hud.gearDown) return { id: "gear-up-ground", text: "Gear up on the ground — press G", tone: "danger" };
    return null;
  }
  if (hud.stalled || hud.alpha > 24) {
    return { id: "stall", text: "Stall — lower the nose with S", tone: "danger" };
  }
  // Terrain closing fast, nose down: the one situation where a beginner runs
  // out of altitude before they realise it.
  if (hud.radarAltitude < 250 && hud.verticalSpeed < -18) {
    return { id: "terrain", text: "Terrain — pull up with W", tone: "danger" };
  }
  if (Math.abs(hud.roll) > 62) {
    return {
      id: "roll",
      text: hud.roll > 0 ? "Steep bank — roll left with A" : "Steep bank — roll right with D",
      tone: "warm"
    };
  }
  if (hud.gearDown && hud.speed > 130 && hud.radarAltitude > 300) {
    return { id: "gear", text: "Gear still down — press G", tone: "warm" };
  }
  if (!hud.gearDown && hud.radarAltitude < 400 && hud.verticalSpeed < -3 && hud.speed < 130) {
    return { id: "gear-down", text: "Approaching — lower the gear with G", tone: "accent" };
  }
  return null;
}
