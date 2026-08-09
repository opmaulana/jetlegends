import { useEffect, useState } from "react";
import { useGameStore } from "../game/store";
import { DEFAULT_TUNING, type ExhaustTuning } from "../effects/ExhaustSystem";

/**
 * The development readout: the whole control chain, and live exhaust knobs.
 *
 * ## Why the chain is shown end to end
 *
 * Control feel is a pipeline —
 *
 * ```
 *   raw key → filtered stick → fly-by-wire demand → surface → aircraft → camera
 * ```
 *
 * — and when it feels wrong, the useful question is *which stage* is wrong.
 * A commanded roll rate the airframe never reaches is a gain problem; a
 * filtered stick that lags the key is a shaping problem; an aircraft tracking
 * its command perfectly while the view is unreadable is a camera problem. Each
 * of those needs a different fix, and none of them can be told apart by feel.
 * Every row below is one stage of that pipeline, next to the stage before it.
 *
 * Hidden in production builds, and off by default in development.
 */

/** Development-only overlay. `import.meta.env.DEV` compiles it out of a build. */
const TUNING_KEYS: Array<[keyof ExhaustTuning, string, number]> = [
  ["plumeLength", "Plume length", 3],
  ["plumeWidth", "Plume width", 3],
  ["coreIntensity", "Core intensity", 4],
  ["shockSpacing", "Shock spacing", 3],
  ["shockIntensity", "Shock intensity", 3],
  ["turbulence", "Turbulence", 3],
  ["heatDistortion", "Heat distortion", 3],
  ["smokeAmount", "Smoke", 6],
  ["glow", "Bloom contribution", 3]
];

function Row({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <div className="devPanel__row">
      <span>{label}</span>
      <b>{value}</b>
    </div>
  );
}

const degrees = (radians: number): string => `${((radians * 180) / Math.PI).toFixed(1)}°`;
const axis = (value: number): string => value.toFixed(3);

export function DevTelemetryPanel(): JSX.Element | null {
  const enabled = useGameStore((state) => state.settings.devTelemetry);
  const updateSettings = useGameStore((state) => state.updateSettings);
  const telemetry = useGameStore((state) => state.telemetry);
  const hud = useGameStore((state) => state.hud);
  const [tuning, setTuning] = useState<ExhaustTuning>({ ...DEFAULT_TUNING });
  const [showTuning, setShowTuning] = useState(false);

  // F2 toggles it, the way a debug overlay should be reachable without leaving
  // the aircraft to open a menu.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.code !== "F2") return;
      event.preventDefault();
      updateSettings({ devTelemetry: !useGameStore.getState().settings.devTelemetry });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [updateSettings]);

  if (!import.meta.env.DEV || !enabled) return null;

  const applyTuning = (key: keyof ExhaustTuning, value: number): void => {
    const next = { ...tuning, [key]: value };
    setTuning(next);
    // Dispatched rather than called: the panel has no handle on the running
    // Game, and giving it one would wire a debug overlay into the engine's
    // lifetime for the sake of nine sliders.
    window.dispatchEvent(new CustomEvent("jla-exhaust-tuning", { detail: next }));
  };

  return (
    <aside className="devPanel">
      <header className="devPanel__head">
        <strong>Control telemetry</strong>
        <button onClick={() => setShowTuning((current) => !current)}>
          {showTuning ? "Control" : "Exhaust"}
        </button>
        <button onClick={() => updateSettings({ devTelemetry: false })}>F2</button>
      </header>

      {!showTuning ? (
        telemetry ? (
          <div className="devPanel__grid">
            <Row label="law" value={telemetry.law} />
            <Row
              label="raw p/r/y"
              value={`${axis(telemetry.raw.pitch)} ${axis(telemetry.raw.roll)} ${axis(telemetry.raw.yaw)}`}
            />
            <Row
              label="filtered"
              value={`${axis(telemetry.filtered.pitch)} ${axis(telemetry.filtered.roll)} ${axis(telemetry.filtered.yaw)}`}
            />
            <Row
              label="command"
              value={`${axis(telemetry.command.pitch)} ${axis(telemetry.command.roll)} ${axis(telemetry.command.yaw)}`}
            />
            <Row
              label="roll rate cmd / act"
              value={`${degrees(telemetry.rollRateCommand)} / ${degrees(telemetry.rollRate)}`}
            />
            <Row
              label="bank ref / act"
              value={`${degrees(telemetry.bankReference)} / ${degrees(telemetry.bank)}`}
            />
            <Row
              label="C* demand / act"
              value={`${telemetry.pitchDemand.toFixed(2)} / ${telemetry.cStar.toFixed(2)}`}
            />
            <Row
              label="G / pitch rate"
              value={`${telemetry.loadFactor.toFixed(2)} / ${degrees(telemetry.pitchRate)}`}
            />
            <Row
              label="alpha / beta"
              value={`${degrees(telemetry.alpha)} / ${degrees(telemetry.beta)}`}
            />
            <Row
              label="elev / ail / rud"
              value={`${axis(telemetry.elevator)} ${axis(telemetry.aileron)} ${axis(telemetry.rudder)}`}
            />
            <Row
              label="SAS p / r / y"
              value={`${axis(telemetry.sasPitch)} ${axis(telemetry.sasRoll)} ${axis(telemetry.sasYaw)}`}
            />
            <Row label="direct blend" value={telemetry.directBlend.toFixed(2)} />
            <Row label="TV share" value={telemetry.thrustVectorShare.toFixed(2)} />
            <Row
              label="stab L / R"
              value={`${axis(telemetry.effectors.stabilatorLeft)} ${axis(telemetry.effectors.stabilatorRight)}`}
            />
            <Row
              label="flaperon L / R"
              value={`${axis(telemetry.effectors.flaperonLeft)} ${axis(telemetry.effectors.flaperonRight)}`}
            />
            <Row
              label="rudder L / R"
              value={`${axis(telemetry.effectors.rudderLeft)} ${axis(telemetry.effectors.rudderRight)}`}
            />
            <Row label="nozzle pitch" value={axis(telemetry.effectors.nozzlePitch)} />
            <Row label="auto-trim" value={axis(telemetry.autoTrim)} />
            <Row
              label="prot α / G / bank"
              value={`${telemetry.alphaProtection.toFixed(2)} ${telemetry.gProtection.toFixed(2)} ${telemetry.bankProtection.toFixed(2)}`}
            />
            <Row label="departure" value={telemetry.departure.toFixed(2)} />
            <Row label="camera lag" value={`${telemetry.cameraLagDegrees.toFixed(1)}°`} />
            <Row
              label="throttle / reheat"
              value={`${telemetry.throttle.toFixed(2)} / ${telemetry.afterburner.toFixed(2)}`}
            />
            <Row label="plume" value={`${telemetry.plumeLength.toFixed(1)} m`} />
            <Row label="soot / heat" value={`${telemetry.smokeParticles} / ${telemetry.heatIntensity.toFixed(2)}`} />
            <Row label="fps" value={String(hud.fps)} />
          </div>
        ) : (
          <p className="devPanel__empty">Waiting for a flight frame…</p>
        )
      ) : (
        <div className="devPanel__tuning">
          {TUNING_KEYS.map(([key, label, max]) => (
            <label key={key}>
              <span>
                {label}
                <b>{tuning[key].toFixed(2)}</b>
              </span>
              <input
                type="range"
                min={0}
                max={max}
                step={0.05}
                value={tuning[key]}
                onChange={(event) => applyTuning(key, Number(event.target.value))}
              />
            </label>
          ))}
          <button
            className="devPanel__reset"
            onClick={() => {
              setTuning({ ...DEFAULT_TUNING });
              window.dispatchEvent(
                new CustomEvent("jla-exhaust-tuning", { detail: { ...DEFAULT_TUNING } })
              );
            }}
          >
            Reset to physical
          </button>
        </div>
      )}
    </aside>
  );
}
