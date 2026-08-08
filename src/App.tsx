import { useEffect, useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { Game } from "./game/Game";
import { useGameStore } from "./game/store";
import { ControlsPanel } from "./ui/ControlsPanel";
import { HangarMenu } from "./ui/HangarMenu";
import { Hud } from "./ui/Hud";
import { LoadingScreen } from "./ui/LoadingScreen";
import { MainMenu } from "./ui/MainMenu";
import { PauseMenu } from "./ui/PauseMenu";
import { SettingsMenu } from "./ui/SettingsMenu";
import { TouchControls } from "./ui/TouchControls";
import { AirportMenu } from "./ui/AirportMenu";
import { AirportLoadingScreen } from "./ui/AirportLoadingScreen";
import {
  REAL_SURFACE_ATTRIBUTION,
  REAL_SURFACE_ATTRIBUTION_URL
} from "./world/RealSurfaceProvider";

export function App(): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  const phase = useGameStore((state) => state.phase);
  const panel = useGameStore((state) => state.panel);
  const paused = useGameStore((state) => state.paused);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;

    // A WebGL context is bound to its canvas for the canvas's whole lifetime —
    // once disposed it can never be revived. So each Game gets a *freshly
    // created* canvas rather than a long-lived one from JSX. Without this, any
    // remount (React StrictMode's double-invoke in dev, or an HMR update) would
    // hand the new Game the previous instance's dead context and render nothing.
    // Cesium mounts first so it sits underneath the transparent Three.js canvas
    // in paint order. Like the canvas below, it is created fresh per mount:
    // Cesium binds its own WebGL context to the element it is given.
    const cesiumHost = document.createElement("div");
    cesiumHost.className = "cesiumHost";
    container.appendChild(cesiumHost);

    const canvas = document.createElement("canvas");
    canvas.className = "gameCanvas";
    canvas.setAttribute("aria-label", "Zen Flight 3D view");
    container.appendChild(canvas);

    let game: Game | null = null;
    // Guards the async reveal against a StrictMode/HMR unmount landing first.
    let cancelled = false;
    try {
      game = new Game(canvas, cesiumHost);
      game.start();
      if (import.meta.env.DEV) {
        // Dev-only handle so the running game can be inspected and posed from
        // the console while tuning visuals.
        (window as unknown as Record<string, unknown>).__JL = game;
        // Visual-regression entry point: e.g. `?teleport=everest`. Keeping this
        // dev-only prevents test locations from becoming a player-facing cheat.
        const params = new URLSearchParams(window.location.search);
        const teleportPreset = params.get("teleport");
        const altitudeParam = Number(params.get("altitude"));
        const captureMode = params.get("capture") === "1";
        const cameraMode = params.get("camera");
        if (captureMode) useGameStore.getState().startFlight();
        if (teleportPreset) {
          game.teleportPreset(
            teleportPreset,
            Number.isFinite(altitudeParam) && altitudeParam > 0 ? altitudeParam : undefined
          );
        }
        if (captureMode) game.prepareDebugCapture();
        if (cameraMode) game.setDebugCamera(cameraMode);
      }
      // Hold the loading screen until the globe, the real airport and the
      // terrain under it have all settled. Revealing the world earlier meant
      // watching it rebuild itself, and taking off mid-assembly departed from
      // whichever airfield existed at that moment rather than the final one.
      // Reveal the menu only once the world behind it is final. The menu still
      // comes first — it is the entry point — but it is now shown over KJFK's
      // runway threshold as it will actually be flown, rather than over a world
      // that keeps rebuilding itself while the player reads the buttons.
      const booting = game;
      void booting.ready.then(() => {
        if (!cancelled) setReady(true);
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }

    return () => {
      cancelled = true;
      game?.dispose();
      canvas.remove();
      cesiumHost.remove();
      // Drop the dev handle with the instance it points at. StrictMode mounts
      // twice in development, so leaving it behind means `__JL` can name a
      // disposed Game whose stats are frozen — which reads exactly like an
      // engine bug and sends you chasing one.
      const globals = window as unknown as Record<string, unknown>;
      if (globals.__JL === game) delete globals.__JL;
    };
  }, []);

  return (
    <main className="appShell">
      <div ref={containerRef} className="gameCanvasHost" />

      {!ready && !error ? <LoadingScreen /> : null}

      {error ? (
        <section className="errorPanel" role="alert">
          <AlertTriangle aria-hidden="true" size={30} />
          <h1>Zen Flight could not launch</h1>
          <p>{error}</p>
        </section>
      ) : null}

      {ready && phase === "menu" ? <MainMenu /> : null}
      {ready && phase === "flying" ? <Hud /> : null}
      {ready && phase === "flying" ? <TouchControls /> : null}
      {ready && phase === "flying" && paused ? <PauseMenu /> : null}

      {panel === "hangar" ? <HangarMenu /> : null}
      {panel === "airports" ? <AirportMenu /> : null}
      {panel === "settings" ? <SettingsMenu /> : null}
      {panel === "controls" ? <ControlsPanel /> : null}

      <AirportLoadingScreen />

      {ready && import.meta.env.VITE_DISABLE_REAL_SURFACE !== "true" ? (
        <a
          className="surfaceAttribution"
          href={REAL_SURFACE_ATTRIBUTION_URL}
          target="_blank"
          rel="noreferrer"
        >
          {REAL_SURFACE_ATTRIBUTION}
        </a>
      ) : null}
    </main>
  );
}
