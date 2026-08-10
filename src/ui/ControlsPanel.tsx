import { X } from "lucide-react";
import { useGameStore } from "../game/store";

const FLYING: Array<[string, string]> = [
  ["W S", "Throttle up / down — on the runway and in the air"],
  ["A D", "Steer left / right — bends the flight path, banking and pulling for you"],
  ["↑ ↓", "Pitch — nose up / down"],
  ["← →", "Roll — bank left / right"],
  ["Q E", "Rudder — yaw left / right, on its own"],
  ["+ −", "Throttle up / down (also PageUp / PageDown)"],
  ["Space", "Afterburner on / off — also drives the throttle to full"],
  ["Shift", "Direct law, while held — the full envelope is yours"],
  ["B", "Speed brake · with a turn or a pull, a Tactical Break"],
  ["L", "Switch control law: Assisted ⇄ Realistic"],
  [", .", "Pitch trim wheel"],
  ["T", "Reset trim"]
];

const SYSTEMS: Array<[string, string]> = [
  ["G", "Landing gear"],
  ["C", "Change camera"],
  ["X", "Pressure wave / air-pocket shock effect"],
  ["R", "Restart the flight"],
  ["P / Esc", "Pause"],
  ["Drag", "Look around the aircraft — full 360° orbit. Camera only"],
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
          your fingers at liftoff. Raise the gear with <kbd>G</kbd>. To turn, just hold{" "}
          <kbd>D</kbd> — the aircraft banks, pulls and coordinates the turn for you, and the nose
          comes round. Let go and it rolls level and keeps going on the new heading.
        </p>
        <p className="field__hint" style={{ marginTop: 12, maxWidth: "none" }}>
          <strong style={{ color: "var(--text)" }}>Four ways to turn, and they all work at
          once.</strong> <kbd>D</kbd> asks for a turn and lets the aircraft work out the bank and
          the g — a firm, coordinated <em>navigation</em> turn, deliberately short of what the
          airframe can do. <kbd>→</kbd> then <kbd>↑</kbd> is the same turn flown by hand, and a
          committed one beats it. <kbd>E</kbd> is rudder alone, which yaws and slips rather than
          turning. And <kbd>B</kbd> with any of them is a Tactical Break: it spends the rest of the
          envelope, giving you the hardest turn the aircraft can make from the energy it has right
          now, with the speed brake scheduled for you.
        </p>
        <p className="field__hint" style={{ marginTop: 12, maxWidth: "none" }}>
          <strong style={{ color: "var(--text)" }}>Flying a loop:</strong> get fast, get some
          height under you, and just hold <kbd>↑</kbd>. <kbd>↑</kbd> and <kbd>↓</kbd> bend the
          flight path rather than aiming at an attitude, so holding one keeps bending it — over the
          top, inverted, and round. Down low the aircraft will not take you over the top, because
          there is no room to come back down.
        </p>
        <p className="field__hint" style={{ marginTop: 12, maxWidth: "none" }}>
          <strong style={{ color: "var(--text)" }}>Flying a Cobra:</strong> get fast and level, cut
          the throttle with <kbd>S</kbd>, then hold <kbd>Shift</kbd> and pull all the way back on{" "}
          <kbd>↑</kbd>. The
          wing stalls, the nose swings up past vertical, and the aircraft keeps sliding forward
          before the nose drops back down. A gamepad works too.
        </p>
        <p className="field__hint" style={{ marginTop: 12, maxWidth: "none" }}>
          <strong style={{ color: "var(--text)" }}>There are no stunt keys.</strong>{" "}
          <kbd>Shift</kbd> + <kbd>↑</kbd> + <kbd>E</kbd> is not "spin" — it is Direct law, nose up
          and right rudder, and what happens next depends entirely on how fast you are, how much
          alpha you are carrying and which way the aircraft is already rotating. The same three
          keys will give you a climbing yaw, a post-stall reversal, a departure or a spin, and the
          aeroplane decides which.
        </p>
      </section>
    </div>
  );
}
