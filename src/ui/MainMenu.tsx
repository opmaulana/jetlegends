import { Plane, Settings2, Keyboard, Play, MapPin } from "lucide-react";
import { useGameStore } from "../game/store";

/**
 * The main menu renders *over* the live 3D scene — the world keeps flying
 * behind it, so the menu doubles as an attract-mode shot of the sky.
 */
export function MainMenu(): JSX.Element {
  const startFlight = useGameStore((state) => state.startFlight);
  const setPanel = useGameStore((state) => state.setPanel);
  // Select the individual primitives rather than the whole HUD object: the HUD
  // is republished several times a second, and subscribing to it wholesale
  // re-rendered this entire menu on every one of those updates.
  const clock = useGameStore((state) => state.hud.clock);
  const aircraftName = useGameStore((state) => state.hud.aircraftName);
  const weatherLabel = useGameStore((state) => state.hud.weatherLabel);
  const stuntPoints = useGameStore((state) => state.stuntPoints);
  const stuntsLogged = useGameStore((state) => state.stuntsLogged);

  return (
    <div className="menu">
      <div className="menu__brand">Jet Legends 2 · Planetary Engine</div>

      <div className="menu__body">
        <h1 className="menu__title">
          Planetary
          <strong>Flight</strong>
        </h1>
        <p className="menu__tagline">
          Seamless ground-to-space flight simulator. Take off from runway, fly across continuous WGS84 Earth geography, climb into upper space orbit, and land using ILS precision navigation.
        </p>
        <div className="menu__actions">
          <button className="btn btn--primary" onClick={startFlight}>
            <Play size={17} strokeWidth={2.4} aria-hidden="true" />
            Take Off
          </button>
          <button className="btn" onClick={() => setPanel("hangar")}>
            <Plane size={16} aria-hidden="true" />
            Hangar
          </button>
          <button className="btn" onClick={() => setPanel("airports")}>
            <MapPin size={16} aria-hidden="true" />
            Airports
          </button>
          <button className="btn" onClick={() => setPanel("settings")}>
            <Settings2 size={16} aria-hidden="true" />
            Settings
          </button>
          <button className="btn" onClick={() => setPanel("controls")}>
            <Keyboard size={16} aria-hidden="true" />
            Controls
          </button>
        </div>
      </div>

      <div className="menu__footer">
        <div className="menu__stats">
          <div className="menu__stat">
            <b>{stuntPoints.toLocaleString()}</b>
            <span>Style</span>
          </div>
          <div className="menu__stat">
            <b>{stuntsLogged.length}</b>
            <span>Maneuvers</span>
          </div>
          <div className="menu__stat">
            <b>{clock}</b>
            <span>Local time</span>
          </div>
        </div>
        <div>
          {aircraftName} · {weatherLabel}
        </div>
      </div>
    </div>
  );
}
