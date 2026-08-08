import { Check, Database, MapPinned, PlaneTakeoff, TowerControl } from "lucide-react";
import { useGameStore } from "../game/store";

const stages = [
  { threshold: 0.12, label: "Airport data", icon: Database },
  { threshold: 0.48, label: "DEM terrain", icon: MapPinned },
  { threshold: 0.72, label: "Runways & earthworks", icon: PlaneTakeoff },
  { threshold: 0.9, label: "Terminal & facilities", icon: TowerControl }
] as const;

export function AirportLoadingScreen(): JSX.Element | null {
  const loading = useGameStore((state) => state.airportLoading);
  if (!loading.active) return null;

  return (
    <div className="airportLoading" role="status" aria-live="polite">
      <div className="airportLoading__panel">
        <div className="airportLoading__eyebrow">Building real-world airport</div>
        <div className="airportLoading__code">{loading.iata}</div>
        <h1>{loading.name}</h1>
        <p className="airportLoading__stage">{loading.stage}</p>
        <p className="airportLoading__detail">{loading.detail}</p>

        <div
          className="airportLoading__progress"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(loading.progress * 100)}
        >
          <span style={{ width: `${Math.round(loading.progress * 100)}%` }} />
        </div>
        <div className="airportLoading__percent">{Math.round(loading.progress * 100)}%</div>

        <div className="airportLoading__stages">
          {stages.map(({ threshold, label, icon: Icon }) => {
            const done = loading.progress >= threshold;
            return (
              <div key={label} data-done={done}>
                {done ? <Check size={15} /> : <Icon size={15} />}
                <span>{label}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
