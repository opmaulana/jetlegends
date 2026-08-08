import { X } from "lucide-react";
import { aircraft } from "../data/aircraft";
import { useGameStore } from "../game/store";

/** Normalise a spec value into a 0..100 bar against the whole roster. */
function ratio(value: number, values: number[]): number {
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (max === min) return 50;
  return ((value - min) / (max - min)) * 100;
}

const speeds = aircraft.map((item) => item.speed);
const turns = aircraft.map((item) => item.turnRate);
const accels = aircraft.map((item) => item.acceleration);

export function HangarMenu(): JSX.Element {
  const selected = useGameStore((state) => state.selectedAircraftId);
  const setSelected = useGameStore((state) => state.setSelectedAircraft);
  const setPanel = useGameStore((state) => state.setPanel);

  return (
    <div className="overlay" onClick={() => setPanel("none")}>
      <section className="panel" onClick={(event) => event.stopPropagation()}>
        <header className="panel__head">
          <h2 className="panel__title">Hangar</h2>
          <button className="panel__close" onClick={() => setPanel("none")} aria-label="Close">
            <X size={16} />
          </button>
        </header>

        <div className="hangar__grid">
          {aircraft.map((spec) => (
            <button
              key={spec.id}
              className="craft"
              data-selected={spec.id === selected}
              onClick={() => setSelected(spec.id)}
            >
              <div className="craft__swatch" style={{ background: spec.color }} />
              <div className="craft__name">{spec.displayName}</div>
              <div className="craft__role">{spec.role}</div>
              <div className="craft__bars">
                <div className="craft__bar">
                  Speed <i style={{ "--v": `${ratio(spec.speed, speeds)}%` } as React.CSSProperties} />
                </div>
                <div className="craft__bar">
                  Agility <i style={{ "--v": `${ratio(spec.turnRate, turns)}%` } as React.CSSProperties} />
                </div>
                <div className="craft__bar">
                  Accel <i style={{ "--v": `${ratio(spec.acceleration, accels)}%` } as React.CSSProperties} />
                </div>
              </div>
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}
