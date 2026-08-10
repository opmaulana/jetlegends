/**
 * The canonical binding list.
 *
 * `ControlsPanel` renders its own annotated version for the in-game reference;
 * this is the plain data behind the same scheme, for anything that needs the
 * bindings without the prose.
 */
export const keyboardControls = [
  ["W / S", "Throttle — ground and air"],
  ["↑ / ↓", "Pitch — nose up / down"],
  ["← / →", "Roll — bank left / right"],
  ["Q / E", "Rudder — yaw left / right"],
  ["A / D", "Fighter steering — turn left / right"],
  ["+ / −", "Throttle (also PageUp / PageDown)"],
  ["Space", "Afterburner on / off — also drives the throttle to full"],
  ["Shift", "Direct law while held"],
  ["B", "Speed brake · Tactical Break with a manoeuvre input"],
  ["L", "Cycle control law"],
  [", / .", "Pitch trim · T resets"],
  ["G", "Landing gear"],
  ["C", "Camera"],
  ["X", "Pressure wave"],
  ["R", "Restart"],
  ["P / Esc", "Pause"]
] as const;

export const gamepadControls = [
  ["Left stick", "Roll and pitch"],
  ["Right stick X", "Rudder"],
  ["D-pad ← / →", "Fighter steering"],
  ["RT / LT", "Throttle up / down"],
  ["A", "Afterburner"],
  ["X", "Direct law"],
  ["B", "Landing gear"],
  ["Y", "Camera"],
  ["LB", "Speed brake / Tactical Break"]
] as const;
