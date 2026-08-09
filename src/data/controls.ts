/**
 * The canonical binding list.
 *
 * `ControlsPanel` renders its own annotated version for the in-game reference;
 * this is the plain data behind the same scheme, for anything that needs the
 * bindings without the prose.
 */
export const keyboardControls = [
  ["W / S", "Throttle — ground and air"],
  ["A / D", "Rudder — yaw left / right"],
  ["↑ / ↓", "Pitch — nose up / down"],
  ["← / →", "Roll — bank left / right"],
  ["Q / E", "Rudder (same as A / D)"],
  ["+ / −", "Throttle (also PageUp / PageDown)"],
  ["Space", "Afterburner on / off — also drives the throttle to full"],
  ["Shift", "Direct law while held"],
  ["L", "Cycle control law"],
  [", / .", "Pitch trim · T resets"],
  ["B", "Airbrake / wheel brakes"],
  ["G", "Landing gear"],
  ["C", "Camera"],
  ["X", "Pressure wave"],
  ["R", "Restart"],
  ["P / Esc", "Pause"]
] as const;

export const gamepadControls = [
  ["Left stick", "Roll and pitch"],
  ["Right stick X", "Rudder"],
  ["RT / LT", "Throttle up / down"],
  ["A", "Afterburner"],
  ["X", "Direct law"],
  ["B", "Landing gear"],
  ["Y", "Camera"],
  ["LB", "Airbrake"]
] as const;
