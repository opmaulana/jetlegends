import {
  Box,
  Globe2,
  GraduationCap,
  Keyboard,
  Layers,
  MapPin,
  Play,
  Settings2,
  Sparkles
} from "lucide-react";
import { useGameStore } from "../game/store";

/**
 * The main menu overlays the dedicated interior hangar presentation.
 */
export function MainMenu({
  flightReady,
  onTakeOff
}: {
  flightReady: boolean;
  onTakeOff: () => void;
}): JSX.Element {
  const setPanel = useGameStore((state) => state.setPanel);
  // Select the individual primitives rather than the whole HUD object: the HUD
  // is republished several times a second, and subscribing to it wholesale
  // re-rendered this entire menu on every one of those updates.
  const clock = useGameStore((state) => state.hud.clock);
  const aircraftName = useGameStore((state) => state.hud.aircraftName);
  const weatherLabel = useGameStore((state) => state.hud.weatherLabel);
  const stuntPoints = useGameStore((state) => state.stuntPoints);
  const stuntsLogged = useGameStore((state) => state.stuntsLogged);
  const worldSource = useGameStore((state) => state.settings.worldSource);
  const worldSourceStatus = useGameStore((state) => state.worldSourceStatus);
  const updateSettings = useGameStore((state) => state.updateSettings);
  const googleAvailable = Boolean(import.meta.env.VITE_CESIUM_ION_TOKEN?.trim());
  // Hybrid takes its imagery, terrain and buildings all from ion, so the ion
  // token is the only requirement. A direct Google Maps key is an optional
  // override, not a precondition.
  const hybridAvailable = googleAvailable;

  return (
    <div className="menu">
      <div className="menu__brand">Jet Legends 2 · Aircraft Hangar</div>

      <div className="menu__body">
        <div className="menu__eyebrow">Flight line 01 · One aircraft</div>
        <h1 className="menu__title">
          F-22
          <strong>Raptor</strong>
        </h1>
        <p className="menu__tagline">
          The air-dominance fighter is staged and ready. Choose the world renderer, then depart manually or hand the route to Zen Autopilot.
        </p>
        <div className="worldPicker" aria-label="Choose world renderer">
          <div className="worldPicker__label">World source</div>
          <div className="worldPicker__options">
            <button
              className="worldPicker__option"
              data-active={worldSource === "cesium-standard"}
              onClick={() => updateSettings({ worldSource: "cesium-standard" })}
              aria-pressed={worldSource === "cesium-standard"}
            >
              <Globe2 size={17} aria-hidden="true" />
              <span>
                <b>Cesium World</b>
                <small>Fast · terrain + aerial</small>
              </span>
            </button>
            <button
              className="worldPicker__option"
              data-active={worldSource === "hybrid"}
              onClick={() => updateSettings({ worldSource: "hybrid" })}
              aria-pressed={worldSource === "hybrid"}
              disabled={!hybridAvailable}
              title={hybridAvailable
                ? "Cesium World Terrain and OSM Buildings with Google 2D satellite imagery"
                : "Add VITE_CESIUM_ION_TOKEN to enable this source"}
            >
              <Layers size={17} aria-hidden="true" />
              <span>
                <b>Hybrid</b>
                <small>
                  {hybridAvailable
                    ? "Google imagery · Cesium terrain"
                    : "Cesium ion token required"}
                </small>
              </span>
            </button>
            <button
              className="worldPicker__option"
              data-active={worldSource === "google-photorealistic"}
              onClick={() => updateSettings({ worldSource: "google-photorealistic" })}
              aria-pressed={worldSource === "google-photorealistic"}
              disabled={!googleAvailable}
              title={googleAvailable
                ? "Stream Google Photorealistic 3D Tiles through Cesium ion asset 2275207"
                : "Add VITE_CESIUM_ION_TOKEN to enable this source"}
            >
              <Box size={17} aria-hidden="true" />
              <span>
                <b>Google 3D</b>
                <small>{googleAvailable ? "Photoreal · higher GPU load" : "Cesium ion token required"}</small>
              </span>
            </button>
          </div>
          <div
            className="worldPicker__status"
            data-state={worldSourceStatus.state}
            aria-live="polite"
          >
            {worldSourceStatus.state === "loading" ? "Loading · " : ""}
            {worldSourceStatus.state === "fallback" ? "Fallback · " : ""}
            {worldSourceStatus.detail}
          </div>
        </div>
        <div className="menu__actions">
          <button
            className="btn btn--primary"
            onClick={onTakeOff}
            title="Prepare the complete world, then begin the takeoff roll"
          >
            <Play size={17} strokeWidth={2.4} aria-hidden="true" />
            Take Off
          </button>
          <button
            className="btn btn--zen"
            onClick={() => setPanel("zen")}
          >
            <Sparkles size={16} aria-hidden="true" />
            Zen Autopilot
          </button>
          <button className="btn" onClick={() => setPanel("training")}>
            <GraduationCap size={16} aria-hidden="true" />
            Flight School
          </button>
          <button
            className="btn"
            onClick={() => setPanel("airports")}
            disabled={!flightReady}
          >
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
