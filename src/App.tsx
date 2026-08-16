import { useEffect, useRef, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { Game } from "./game/Game";
import type { FrameRateTarget } from "./game/AdaptiveQuality";
import { useGameStore } from "./game/store";
import { ControlsPanel } from "./ui/ControlsPanel";
import { DevTelemetryPanel } from "./ui/DevTelemetryPanel";
import { LiveEnvironmentDebugMap } from "./ui/LiveEnvironmentDebugMap";
import { FlightOnboarding } from "./ui/FlightOnboarding";
import { Hud } from "./ui/Hud";
import { LoadingScreen } from "./ui/LoadingScreen";
import { MainMenu } from "./ui/MainMenu";
import { PauseMenu } from "./ui/PauseMenu";
import { SettingsMenu } from "./ui/SettingsMenu";
import { TouchControls } from "./ui/TouchControls";
import { AirportMenu } from "./ui/AirportMenu";
import { AirportLoadingScreen } from "./ui/AirportLoadingScreen";
import { ZenFlightMenu } from "./ui/ZenFlightMenu";
import { TrainingMenu } from "./ui/TrainingMenu";
import { FlightLaunchScreen, type FlightLaunchRequest } from "./ui/FlightLaunchScreen";
import {
  REAL_SURFACE_ATTRIBUTION,
  REAL_SURFACE_ATTRIBUTION_URL
} from "./world/RealSurfaceProvider";

export function App(): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const gameRef = useRef<Game | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [flightReady, setFlightReady] = useState(false);
  const [launchRequest, setLaunchRequest] = useState<FlightLaunchRequest | null>(null);
  const [launchSceneReady, setLaunchSceneReady] = useState(false);

  const phase = useGameStore((state) => state.phase);
  const panel = useGameStore((state) => state.panel);
  const paused = useGameStore((state) => state.paused);
  const zenActive = useGameStore((state) => state.zenFlight.active);
  const activeWorldSource = useGameStore((state) => state.worldSourceStatus.active);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    setReady(false);
    setFlightReady(false);
    setError(null);
    const bootParams = new URLSearchParams(window.location.search);
    const qualityParam = bootParams.get("quality");
    if (["low", "medium", "high", "ultra"].includes(qualityParam ?? "")) {
      useGameStore.getState().updateSettings({
        quality: qualityParam as "low" | "medium" | "high" | "ultra"
      });
    }
    const initialWorldSource = useGameStore.getState().settings.worldSource;
    useGameStore.getState().setWorldSourceStatus({
      requested: initialWorldSource,
      state: "loading",
      detail:
        initialWorldSource === "google-photorealistic"
          ? "Connecting to Google Photorealistic 3D Tiles · asset 2275207"
          : "Preparing Cesium World Terrain"
    });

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
    // Guards the async reveal against an HMR unmount landing first.
    let cancelled = false;
    try {
      game = new Game(canvas, cesiumHost);
      gameRef.current = game;
      game.start();
      if (import.meta.env.DEV) {
        // Dev-only handle so the running game can be inspected and posed from
        // the console while tuning visuals.
        (window as unknown as Record<string, unknown>).__JL = game;
      }
      const booting = game;
      void booting.menuReady.then(() => {
        if (!cancelled) setReady(true);
      });
      void booting.ready
        .then(() => {
          if (cancelled) return;
          setFlightReady(true);
          if (import.meta.env.DEV) {
            // Apply visual-regression poses only after boot has installed the
            // final airport. Previously boot's last runway launch silently
            // overwrote high-altitude query poses before they could be inspected.
            const params = bootParams;
            const teleportPreset = params.get("teleport");
            const altitudeParam = Number(params.get("altitude"));
            const latitudeValue = params.get("latitude");
            const longitudeValue = params.get("longitude");
            const latitudeParam = Number(latitudeValue);
            const longitudeParam = Number(longitudeValue);
            const captureMode = params.get("capture") === "1";
            const liveQaMode = params.get("liveQa") === "1";
            const freezeLiveQa = liveQaMode && params.get("qaFreeze") !== "0";
            if (captureMode || liveQaMode) useGameStore.getState().startFlight();
            // Arm the capture before teleporting or applying scene overrides. A
            // destination provider may still be settling here; benchmark warmup
            // intentionally absorbs that work, while the capture itself can no
            // longer be skipped by a later QA setup failure.
            const benchmark = params.get("benchmark");
            if (benchmark) {
              const rawTarget = params.get("perfTarget") ?? "auto";
              const target: FrameRateTarget = ["60", "90", "120", "144"].includes(rawTarget)
                ? (Number(rawTarget) as 60 | 90 | 120 | 144)
                : rawTarget === "unlimited"
                  ? "unlimited"
                  : "auto";
              booting.startPerformanceBenchmark({
                benchmark,
                target,
                warmupSeconds: Number(params.get("perfWarmup")) || 3,
                durationSeconds: Number(params.get("perfDuration")) || 10
              });
            }
            if (
              latitudeValue !== null &&
              longitudeValue !== null &&
              Number.isFinite(latitudeParam) &&
              Number.isFinite(longitudeParam)
            ) {
              booting.teleportTo(
                latitudeParam,
                longitudeParam,
                Number.isFinite(altitudeParam) && altitudeParam > 0 ? altitudeParam : 3_000
              );
            } else if (teleportPreset) {
              booting.teleportPreset(
                teleportPreset,
                Number.isFinite(altitudeParam) && altitudeParam > 0 ? altitudeParam : undefined
              );
            }
            if (captureMode) booting.prepareDebugCapture();
            // Let a handful of real flight frames seed telemetry, then hold the
            // aircraft inside the finite QA extract. Short later one-frame pulses
            // refresh diagnostics after Cesium and the semantic workers settle.
            if (freezeLiveQa) {
              window.setTimeout(() => booting.setDebugFrozen(true), 250);
              for (const delay of [5_000, 15_000, 30_000]) {
                window.setTimeout(() => {
                  booting.setDebugFrozen(false);
                  window.setTimeout(() => booting.setDebugFrozen(true), 80);
                }, delay);
              }
            }
            const pressureParam = params.get("govPressure");
            const forcedPressure = pressureParam === null ? Number.NaN : Number(pressureParam);
            if (
              params.get("govOff") === "1" ||
              params.get("govFreeze") === "1" ||
              Number.isFinite(forcedPressure)
            ) {
              booting.setGovernorDebug({
                disabled: params.get("govOff") === "1",
                frozen: params.get("govFreeze") === "1",
                forcePressure: Number.isFinite(forcedPressure) ? forcedPressure : null
              });
            }
            const timeParam = Number(params.get("time"));
            if (Number.isFinite(timeParam)) booting.setDebugTime(timeParam);
            const weatherPreset = params.get("weather");
            if (weatherPreset) booting.setDebugWeather(weatherPreset);
            const cloudProfile = params.get("clouds");
            if (cloudProfile) booting.setDebugCloudProfile(cloudProfile);
            if (params.get("contrail") === "1") booting.prepareDebugContrailEnvironment();
            if (params.get("wakeEncounter") === "1") booting.prepareDebugWakeEncounter();
            if (params.get("afterburner") === "1") booting.prepareDebugAfterburner();
            const cameraMode = params.get("camera");
            if (cameraMode) booting.setDebugCamera(cameraMode);
            const cameraYaw = Number(params.get("cameraYaw") ?? params.get("heading"));
            const cameraPitch = Number(params.get("cameraPitch") ?? params.get("pitch"));
            if (Number.isFinite(cameraYaw) || Number.isFinite(cameraPitch)) {
              booting.setDebugCameraLook(
                Number.isFinite(cameraYaw) ? cameraYaw : 0,
                Number.isFinite(cameraPitch) ? cameraPitch : 0
              );
            }
            if (params.get("hideAircraft") === "1") {
              booting.setDebugAircraftVisibility(false);
            }
          }
        })
        .catch((caught) => {
          if (cancelled) return;
          console.warn("World preparation completed in fallback mode", caught);
          useGameStore.getState().setWorldSourceStatus({
            state: "fallback",
            detail: "Optional scenery unavailable · runway flight is ready"
          });
          setFlightReady(true);
        });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }

    return () => {
      cancelled = true;
      if (gameRef.current === game) gameRef.current = null;
      game?.dispose();
      canvas.remove();
      cesiumHost.remove();
      // Drop the dev handle with the instance it points at. HMR can remount in
      // development, so leaving it behind means `__JL` can name a
      // disposed Game whose stats are frozen — which reads exactly like an
      // engine bug and sends you chasing one.
      const globals = window as unknown as Record<string, unknown>;
      if (globals.__JL === game) delete globals.__JL;
    };
  }, []);

  useEffect(() => {
    if (!launchRequest || !flightReady) return undefined;
    let cancelled = false;
    const delay = (milliseconds: number): Promise<void> =>
      new Promise((resolve) => window.setTimeout(resolve, milliseconds));
    void (async () => {
      await Promise.all([gameRef.current?.prepareLaunchView() ?? Promise.resolve(), delay(900)]);
      if (cancelled) return;
      setLaunchSceneReady(true);
      await delay(300);
      if (cancelled) return;
      const store = useGameStore.getState();
      if (launchRequest.mode === "zen" && launchRequest.target) {
        store.startZenFlight(launchRequest.target);
      } else {
        store.startFlight();
      }
      // The fully opaque transition stays above the canvases while the new
      // phase renders several final airport/aircraft frames behind it.
      await delay(450);
      if (cancelled) return;
      setLaunchRequest(null);
      setLaunchSceneReady(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [flightReady, launchRequest]);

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

      {ready && phase === "menu" ? (
        <MainMenu
          flightReady={flightReady}
          onTakeOff={() => {
            setLaunchSceneReady(false);
            setLaunchRequest({ mode: "manual" });
          }}
        />
      ) : null}
      {ready && phase === "flying" ? <Hud /> : null}
      {ready && phase === "flying" ? <FlightOnboarding /> : null}
      {ready ? <DevTelemetryPanel /> : null}
      {ready ? <LiveEnvironmentDebugMap /> : null}
      {ready && phase === "flying" && !zenActive ? <TouchControls /> : null}
      {ready && phase === "flying" && paused ? <PauseMenu /> : null}

      {panel === "airports" ? <AirportMenu /> : null}
      {panel === "settings" ? <SettingsMenu /> : null}
      {panel === "controls" ? <ControlsPanel /> : null}
      {panel === "training" ? <TrainingMenu /> : null}
      {panel === "zen" ? (
        <ZenFlightMenu
          onLaunch={(target) => {
            setLaunchSceneReady(false);
            setLaunchRequest({ mode: "zen", target });
          }}
        />
      ) : null}

      <AirportLoadingScreen />
      {launchRequest ? (
        <FlightLaunchScreen request={launchRequest} ready={launchSceneReady} />
      ) : null}

      {ready &&
      activeWorldSource !== "google-photorealistic" &&
      import.meta.env.VITE_DISABLE_REAL_SURFACE !== "true" ? (
        <a
          className="surfaceAttribution"
          href={REAL_SURFACE_ATTRIBUTION_URL}
          target="_blank"
          rel="noreferrer"
        >
          {REAL_SURFACE_ATTRIBUTION}
        </a>
      ) : null}
      {ready ? (
        <a
          className="weatherAttribution"
          href="https://open-meteo.com/"
          target="_blank"
          rel="noreferrer"
        >
          Weather data by Open-Meteo.com
        </a>
      ) : null}
    </main>
  );
}
