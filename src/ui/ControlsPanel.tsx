import { X } from "lucide-react";
import { useGameStore } from "../game/store";

const FLYING: Array<[string, string]> = [
  ["W S", "Throttle up / down — on the runway and in the air"],
  ["A D", "Rudder — yaw the nose left / right"],
  ["↑ ↓", "Pitch — nose up / down"],
  ["← →", "Roll — bank left / right"],
  ["Q E", "Rudder — same as A / D"],
  ["+ −", "Throttle up / down (also PageUp / PageDown)"],
  ["Space", "Afterburner on / off — also drives the throttle to full"],
  ["Shift", "Direct law, while held — the full envelope is yours"],
  ["L", "Cycle control law: Assisted → Realistic → Direct"],
  [", .", "Pitch trim wheel"],
  ["T", "Reset trim"],
  ["B", "Airbrake / wheel brakes"]
];

const SYSTEMS: Array<[string, string]> = [
  ["G", "Landing gear"],
  ["C", "Change camera"],
  ["X", "Pressure wave / air-pocket shock effect"],
  ["R", "Restart the flight"],
  ["P / Esc", "Pause"],
  ["Two-finger scroll", "Look around the aircraft — full 360° orbit"],
  ["Pinch / wheel", "Camera distance"],
  ["F3", "Streaming counters"]
];

export function ControlsPanel(): JSX.Element {
  const setPanel = useGameStore((state) => state.setPanel);

  return (
    <div className="overlay" onClick={() => setPanel("none")}>
      <section className="panel" onClick={(event) => event.stopPropagation()}>
        <header className="panel__head">
          <h2 className="panel__title">Controls</h2>
          <button className="panel__close" onClick={() => setPanel("none")} aria-label="Close">
            <X size={16} />
          </button>
        </header>

        <div className="keys">
          {FLYING.map(([key, action]) => (
            <div className="keys__row" key={key}>
              <kbd>{key}</kbd>
              <span>{action}</span>
            </div>
          ))}
        </div>

        <div className="keys" style={{ marginTop: 18 }}>
          {SYSTEMS.map(([key, action]) => (
            <div className="keys__row" key={key}>
              <kbd>{key}</kbd>
              <span>{action}</span>
            </div>
          ))}
        </div>

        <p className="field__hint" style={{ marginTop: 22, maxWidth: "none" }}>
          <strong style={{ color: "var(--text)" }}>Your first flight:</strong> hold{" "}
          <kbd>Space</kbd> for full power, let the speed build down the runway, then ease back on{" "}
          <kbd>↑</kbd> to rotate — the aircraft stays on the wheels until you ask
          it to fly. <kbd>W</kbd> stays on the throttle the whole time, so nothing changes under
          your fingers at liftoff. Raise the gear with <kbd>G</kbd>. To turn, tap <kbd>→</kbd> until
          the aircraft is banked and let go — it holds the bank and keeps turning, so you never
          have to hold the key through a whole turn.
        </p>
        <p className="field__hint" style={{ marginTop: 12, maxWidth: "none" }}>
          <strong style={{ color: "var(--text)" }}>Flying a Cobra:</strong> get fast and level, cut
          the throttle with <kbd>S</kbd>, then hold <kbd>Shift</kbd> and pull all the way back on{" "}
          <kbd>↑</kbd>. The
          wing stalls, the nose swings up past vertical, and the aircraft keeps sliding forward
          before the nose drops back down. A gamepad works too.
        </p>
      </section>
    </div>
  );
}
