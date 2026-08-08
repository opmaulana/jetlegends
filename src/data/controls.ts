export const keyboardControls = [
  ["W / S", "Throttle / brake"],
  ["A / D", "Yaw and taxi steering"],
  ["Arrow Up / Down", "Pitch"],
  ["Q / E", "Roll"],
  ["Shift / X", "Boost"],
  ["Space / J", "Fire gun"],
  ["K", "Launch missile"],
  ["G", "Landing gear"],
  ["C", "Camera"],
  ["P", "Pause"],
  ["1 / 2 / 3 / 4", "Free, academy, dogfight, race"]
] as const;

export const gamepadControls = [
  ["Left stick", "Bank, yaw, taxi"],
  ["Right stick", "Pitch and camera feel"],
  ["RT / LT", "Throttle and brake"],
  ["A", "Boost"],
  ["X", "Gun"],
  ["Y", "Missile"],
  ["B", "Landing gear"]
] as const;
