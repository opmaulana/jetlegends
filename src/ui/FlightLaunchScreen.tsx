import type { ZenTarget } from "../game/store";

export interface FlightLaunchRequest {
  mode: "manual" | "zen";
  target?: ZenTarget;
}

export function FlightLaunchScreen({
  request,
  ready
}: {
  request: FlightLaunchRequest;
  ready: boolean;
}): JSX.Element {
  const zen = request.mode === "zen";
  const destination = request.target
    ? `${request.target.name} · ${request.target.country}`
    : "Runway departure";

  return (
    <div className="flightLaunch" role="status" aria-live="polite">
      <div className="flightLaunch__content">
        <div className="flightLaunch__brand">Jet Legends 2</div>
        <div className="flightLaunch__mode">{zen ? "Zen Autopilot" : "Manual flight"}</div>
        <h1>{ready ? "Flight synchronized" : "Preparing world"}</h1>
        <p>{destination}</p>
        <div className="flightLaunch__line" data-ready={ready} aria-hidden="true">
          <span />
        </div>
        <small>
          {ready
            ? "Releasing aircraft"
            : "Loading terrain, runway, weather and aircraft systems"}
        </small>
      </div>
    </div>
  );
}
