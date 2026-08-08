import { X } from "lucide-react";
import { useGameStore } from "../game/store";

const BINDINGS: Array<[string, string]> = [
  ["↑ ↓", "Pitch nose up / down"],
  ["← →", "Roll left / right"],
  ["W S", "Throttle up / down"],
  ["A D", "Yaw — flat strafe left / right"],
  ["Q E", "Pitch trim — hold a climb or descent hands-off"],
  ["T", "Reset trim"],
  ["Space", "Afterburner"],
  ["Shift", "Direct law — unlock the envelope"],
  ["B", "Airbrake / wheel brakes"],
  ["G", "Landing gear"],
  ["C", "Change camera"],
  ["R", "Restart the flight"],
  ["P / Esc", "Pause"],
  ["F3", "Show framerate"]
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
          {BINDINGS.map(([key, action]) => (
            <div className="keys__row" key={key}>
              <kbd>{key}</kbd>
              <span>{action}</span>
            </div>
          ))}
        </div>

        <p className="field__hint" style={{ marginTop: 22, maxWidth: "none" }}>
          <strong style={{ color: "var(--text)" }}>Taking off:</strong> hold <kbd>W</kbd> for full
          throttle, let the speed build down the runway, then ease back on <kbd>↑</kbd> to rotate.
          Raise the gear with <kbd>G</kbd>.
        </p>
        <p className="field__hint" style={{ marginTop: 12, maxWidth: "none" }}>
          <strong style={{ color: "var(--text)" }}>Flying a Cobra:</strong> get fast and level, cut
          the throttle with <kbd>S</kbd>, then hold <kbd>Shift</kbd> and pull all the way back. The
          wing stalls, the nose swings up past vertical, and the aircraft keeps sliding forward
          before the nose drops back down. A gamepad works too.
        </p>
      </section>
    </div>
  );
}
