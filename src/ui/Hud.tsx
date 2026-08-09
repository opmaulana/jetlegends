import { useEffect, useState } from "react";
import { useGameStore } from "../game/store";
import { WorldMiniMap } from "./WorldMiniMap";

/** Compass letters every 45°, numbers in between. */
function tickLabel(degrees: number): string {
  const normalized = ((degrees % 360) + 360) % 360;
  switch (normalized) {
    case 0:
      return "N";
    case 90:
      return "E";
    case 180:
      return "S";
    case 270:
      return "W";
    default:
      return String(normalized / 10).padStart(2, "0");
  }
}

/** A sliding heading ribbon centred on the current heading. */
function Compass({ heading }: { heading: number }): JSX.Element {
  const spacing = 46;
  // Draw a window of ticks either side of the current heading and slide the
  // whole strip, so it reads as continuous rotation rather than snapping.
  const centre = Math.round(heading / 10) * 10;
  const ticks: number[] = [];
  for (let offset = -60; offset <= 60; offset += 10) ticks.push(centre + offset);
  const shift = -((heading - centre) / 10) * spacing - ticks.length * spacing * 0.5 + spacing * 0.5;

  return (
    <div className="compass" aria-hidden="true">
      <div className="compass__strip" style={{ transform: `translateX(${shift}px)` }}>
        {ticks.map((tick) => {
          const normalized = ((tick % 360) + 360) % 360;
          return (
            <span
              className="compass__tick"
              data-major={normalized % 90 === 0}
              key={tick}
            >
              {tickLabel(tick)}
            </span>
          );
        })}
      </div>
      <div className="compass__needle" />
    </div>
  );
}

/** Style-points toast, shown briefly when a maneuver is recognised. */
function StuntToast(): JSX.Element | null {
  const stunt = useGameStore((state) => state.stunt);
  const clearStunt = useGameStore((state) => state.clearStunt);

  useEffect(() => {
    if (!stunt) return undefined;
    const timer = window.setTimeout(clearStunt, 2600);
    return () => window.clearTimeout(timer);
  }, [stunt, clearStunt]);

  if (!stunt) return null;
  return (
    <div className="stunt" key={stunt.id}>
      <div className="stunt__name">{stunt.name}</div>
      <div className="stunt__flavour">{stunt.flavour}</div>
      <div className="stunt__points">+{stunt.points}</div>
    </div>
  );
}

export function Hud(): JSX.Element | null {
  const phase = useGameStore((state) => state.phase);
  const hud = useGameStore((state) => state.hud);
  const training = useGameStore((state) => state.training);
  const [showFps, setShowFps] = useState(false);

  // F3 toggles the performance readout, the way most games do it.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code === "F3") setShowFps((current) => !current);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (phase !== "flying") return null;

  // Colour-code against the two targets this build is aimed at: 120 fps is the
  // goal, 60 the floor. A bare number tells you nothing at a glance about which
  // side of the floor you are on.
  const fpsClass = hud.fps >= 120 ? " hud__fps--good"
    : hud.fps >= 60 ? " hud__fps--ok"
      : " hud__fps--poor";

  // Convert m/s to knots for airspeed — the unit a pilot would actually read.
  const knots = Math.round(hud.speed * 1.94384);
  const feet = Math.round(hud.altitude * 3.28084);

  return (
    <div className="hud">
      <Compass heading={hud.heading} />

      <WorldMiniMap hud={hud} />

      <div className="hud__corner hud__corner--tr">
        <div className="hud__clock">{hud.clock}</div>
        <div className="hud__weather">{hud.weatherLabel}</div>
        <div className="hud__location">{hud.locationLabel}</div>
        <div className="hud__meta">Wind {hud.windLabel}</div>
        <div className="hud__meta">
          {hud.latFormatted} · {hud.lonFormatted}
        </div>
        <div className="hud__meta">
          NAV {hud.navDestination} ({hud.navDistanceNM.toFixed(1)} NM)
        </div>
        <div className="hud__meta">
          {hud.aircraftName} · {hud.cameraMode}
        </div>
        {/*
          Frame rate is always on. It is the number this build is being tuned
          against, and one that only appears after a keypress is one nobody
          checks — including when a change quietly costs 20 fps. The deeper
          streaming counters stay behind F3, where they belong.
        */}
        <div className={`hud__fps${fpsClass}`}>{hud.fps} fps</div>
        {showFps ? (
          <>
            <div className="hud__meta">
              LOD z{hud.terrainZoom} · {hud.terrainTiles} tiles · {hud.terrainProvider}
            </div>
            <div className="hud__meta">
              Real surface {hud.terrainSurfaceReady} ready · {hud.terrainSurfaceLoading} loading
            </div>
            <div className="hud__meta">
              AGL {Math.round(hud.radarAltitude)} m · queue {hud.terrainQueued} · building{" "}
              {hud.terrainBuilding}
            </div>
          </>
        ) : null}
      </div>

      <div className="hud__corner hud__corner--bl">
        <div className="readout">
          <div className="readout__value">{knots}</div>
          <div className="readout__unit">Knots</div>
        </div>
        <div className="readout readout--sm">
          <div className="readout__value">{feet.toLocaleString()}</div>
          <div className="readout__unit">Feet AGL</div>
        </div>
        <div className="readout readout--sm">
          <div className="readout__value">M {hud.mach.toFixed(2)}</div>
          <div className="readout__unit">Mach</div>
        </div>
      </div>

      <div className="hud__corner hud__corner--br">
        <div className="readout readout--sm" style={{ textAlign: "right" }}>
          <div className="readout__value">
            {hud.verticalSpeed >= 0 ? "+" : ""}
            {Math.round(hud.verticalSpeed * 196.85).toLocaleString()}
          </div>
          <div className="readout__unit">Feet / min</div>
        </div>
        <div className="throttle">
          <span className="throttle__label">Thr</span>
          <div className="throttle__track">
            <div
              className="throttle__fill"
              style={{ width: `${Math.round(hud.throttle * 100)}%` }}
            />
            {/* Reheat overlays the bar so you can see the burner spool in. */}
            <div
              className="throttle__reheat"
              style={{ width: `${Math.round(hud.afterburner * 100)}%` }}
            />
          </div>
          {/* A number as well as the bar: W/S move the lever, and without a
              readout there was no confirmation the key had done anything. */}
          <span className="throttle__value">
            {Math.round(hud.throttle * 100)}%
            {hud.afterburner > 0.02 ? ` · AB ${Math.round(hud.afterburner * 100)}%` : ""}
          </span>
        </div>
      </div>

      <div className="chips">
        {hud.zenActive ? <span className="chip" data-tone="accent">Zen AP · controls locked</span> : null}
        <span className="chip" data-tone="accent">{hud.atmosphericRegime}</span>
        <span className="chip">{hud.gForce.toFixed(1)} G</span>
        <span className="chip">α {Math.round(hud.alpha)}°</span>
        {hud.rcsActive ? (
          <span className="chip" data-tone="accent">
            RCS Active
          </span>
        ) : null}
        {hud.afterburner > 0.02 ? (
          <span className="chip" data-tone="warm">
            Reheat {Math.round(hud.afterburner * 100)}%
          </span>
        ) : null}
        {hud.directLaw ? (
          <span className="chip" data-tone="warm">
            Direct Law
          </span>
        ) : null}
        {hud.stalled ? (
          <span className="chip" data-tone="danger">
            High Alpha
          </span>
        ) : null}
        {hud.gearDown ? (
          <span className="chip" data-tone="accent">
            Gear
          </span>
        ) : null}
      </div>

      {hud.zenActive ? (
        <aside className="zenStatus" aria-live="polite">
          <div className="zenStatus__top">
            <strong>Zen · {hud.zenPhase}</strong>
            <span>{Math.round(hud.zenProgress * 100)}%</span>
          </div>
          <p>{hud.zenMessage}</p>
        </aside>
      ) : null}

      {training.active ? (
        <aside className="zenStatus trainingStatus" aria-live="polite">
          <div className="zenStatus__top">
            <strong>
              Instructor · {training.phase === "practice"
                ? `step ${training.stepIndex + 1}/${training.stepCount}`
                : training.phase}
            </strong>
            <span>{Math.round(training.progress * 100)}%</span>
          </div>
          <p>{training.instruction}</p>
          {training.hint ? <p className="trainingStatus__hint">{training.hint}</p> : null}
        </aside>
      ) : null}

      {hud.landingReport ? (
        <div className="landingReport">{hud.landingReport}</div>
      ) : null}

      {hud.crashed ? (
        <div className="crash">
          <div className="crash__title">Aircraft Lost</div>
          <div className="crash__sub">Respawning at the airfield…</div>
        </div>
      ) : null}

      <StuntToast />
    </div>
  );
}
