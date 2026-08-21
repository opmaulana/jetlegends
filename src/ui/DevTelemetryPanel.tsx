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
      // F3 cycles the imagery isolation mode: composite → Sentinel → night →
      // detail. The isolation modes ignore altitude and the sun mask, so a
      // layer can be inspected at any height and any time of day.
      if (event.code === "F3") {
        event.preventDefault();
        window.dispatchEvent(new CustomEvent("jla-imagery-debug"));
        return;
      }
      if (event.code === "F4") {
        event.preventDefault();
        window.dispatchEvent(new CustomEvent("jla-civilization-debug"));
        return;
      }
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
              label="regime / source"
              value={`${telemetry.regime} · ${telemetry.maneuverSource}`}
            />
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
              label="A/D turn · B · Shift"
              value={`${axis(telemetry.command.turn)} ${telemetry.brakeHeld ? "B" : "–"} ${telemetry.directHeld ? "SH" : "–"}`}
            />
            <Row
              label="turn intensity / bank tgt"
              value={`${telemetry.turnIntensity.toFixed(2)} / ${degrees(telemetry.turnBankTarget)}`}
            />
            <Row
              label="steer req / act (°/s)"
              value={`${((telemetry.steeringDemand * 180) / Math.PI).toFixed(1)} / ${((telemetry.trackRate * 180) / Math.PI).toFixed(1)}`}
            />
            <Row
              label="nose hdg / track"
              value={`${degrees(telemetry.noseHeading)} / ${degrees(telemetry.trackHeading)}`}
            />
            <Row label="path angle" value={degrees(telemetry.flightPathAngle)} />
            <Row
              label="break / extra G"
              value={`${telemetry.breakDemand.toFixed(2)} / ${telemetry.commandedExtraLoad.toFixed(2)}`}
            />
            <Row
              label="speed brake / surplus"
              value={`${telemetry.speedBrake.toFixed(2)} / ${telemetry.energySurplus.toFixed(2)}`}
            />
            <Row
              label="throttle ceiling"
              value={telemetry.throttleLimit >= 0.999 ? "—" : telemetry.throttleLimit.toFixed(2)}
            />
            <Row
              label="lever / engine / AB hold"
              value={`${telemetry.pilotThrottle.toFixed(2)} / ${telemetry.throttle.toFixed(2)} ${telemetry.suppressAfterburner ? "·AB↓" : ""}`}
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
            <Row label="departure (law)" value={telemetry.departure.toFixed(2)} />
            <Row
              label="surface eff f/s/r"
              value={`${telemetry.surfaceEffectiveness.flaperon.toFixed(2)} ${telemetry.surfaceEffectiveness.stabilator.toFixed(2)} ${telemetry.surfaceEffectiveness.rudder.toFixed(2)}`}
            />
            <Row
              label="V / M / q"
              value={`${telemetry.airspeed.toFixed(0)} / ${telemetry.mach.toFixed(2)} / ${Math.round(telemetry.dynamicPressure)}`}
            />
            <Row label="yaw rate" value={degrees(telemetry.yawRate)} />
            <Row
              label="Es / trend"
              value={`${Math.round(telemetry.specificEnergy)} m / ${telemetry.energyTrend.toFixed(1)}`}
            />
            <Row
              label="speed / alt trend"
              value={`${telemetry.speedTrend.toFixed(1)} / ${telemetry.altitudeTrend.toFixed(1)}`}
            />
            <Row label="nose vs path" value={degrees(telemetry.flightPathDivergence)} />
            <Row
              label="state / severity"
              value={`${telemetry.departureState} ${telemetry.departureSeverity.toFixed(2)}`}
            />
            <Row
              label="spin / dir / tumble"
              value={`${telemetry.spinSeverity.toFixed(2)} ${telemetry.spinDirection > 0 ? "R" : telemetry.spinDirection < 0 ? "L" : "–"} ${telemetry.tumbleSeverity.toFixed(2)}`}
            />
            <Row
              label="recovery / session"
              value={`${telemetry.recovery.toFixed(2)} / #${telemetry.sessionId}`}
            />
            <Row
              label="cam look y/p"
              value={`${degrees(telemetry.cameraLookYaw)} / ${degrees(telemetry.cameraLookPitch)}`}
            />
            {/*
              The row that proves the camera has no flight authority: the angle
              between the physics quaternion and the drawn quaternion. It reads
              0.000° while the look angles above run — if it ever does not, the
              camera has found a way to touch the aircraft and that is a bug.
            */}
            <Row label="cam→aircraft authority" value={degrees(telemetry.cameraPoseMatch)} />
            <Row label="camera lag" value={`${telemetry.cameraLagDegrees.toFixed(1)}°`} />
            <Row
              label="cam dist / fov"
              value={`${telemetry.cameraDistanceScale.toFixed(2)}× / +${telemetry.cameraFovOffset.toFixed(1)}°`}
            />
            <Row
              label="cam lead v / turn"
              value={`${telemetry.cameraVelocityLead.toFixed(2)} / ${telemetry.cameraTurnLead.toFixed(2)}`}
            />
            <Row
              label="cam world / roll"
              value={`${telemetry.cameraWorldStabilisation.toFixed(2)} / ${telemetry.cameraRollFollow.toFixed(2)}`}
            />
            <Row
              label="throttle / reheat"
              value={`${telemetry.throttle.toFixed(2)} / ${telemetry.afterburner.toFixed(2)}`}
            />
            <Row label="plume" value={`${telemetry.plumeLength.toFixed(1)} m`} />
            <Row
              label="soot / heat"
              value={`${telemetry.smokeParticles} / ${telemetry.heatIntensity.toFixed(2)}`}
            />
            <Row
              label="ground res"
              value={
                Number.isFinite(telemetry.imageryGroundMpp)
                  ? `${telemetry.imageryGroundMpp.toFixed(1)} m/px`
                  : "—"
              }
            />
            <Row
              label="earth layer"
              value={
                telemetry.imageryDetailActive
                  ? `SENTINEL + DETAIL ${(telemetry.imageryDetailBlend * 100).toFixed(0)}%`
                  : "SENTINEL 3954"
              }
            />
            <Row
              label="night 3812"
              value={
                telemetry.imageryNightReady
                  ? `${telemetry.imageryNightAlpha.toFixed(3)} α · night ${telemetry.imageryNightFactor.toFixed(2)}`
                  : "unavailable"
              }
            />
            {/* The imagery stack, bottom to top. Index order is the whole
                point: a night overlay above the detail layer is the fault this
                makes visible at a glance. */}
            {telemetry.imageryLayers.length > 0 ? (
              <>
                <Row
                  label="imagery mode (F3)"
                  value={
                    telemetry.imageryDebugMode === "composite"
                      ? "COMPOSITE · normal"
                      : `ISOLATED: ${telemetry.imageryDebugMode.toUpperCase()}`
                  }
                />
                <Row
                  label="imagery stack"
                  value={`${telemetry.imageryLayers.length} layers · bottom → top`}
                />
                {telemetry.imageryLayers.map((layer) => (
                  <Row
                    key={layer.index}
                    label={`  ${layer.index} ${layer.name}`}
                    value={
                      `${layer.show ? "on " : "OFF"}` +
                      ` α${layer.alpha.toFixed(3)}` +
                      ` d${layer.dayAlpha.toFixed(2)}` +
                      ` n${layer.nightAlpha.toFixed(2)}` +
                      `${layer.ready ? "" : " · LOADING"}`
                    }
                  />
                ))}
              </>
            ) : null}
            <Row
              label="atmospheric flow / valid"
              value={`${telemetry.environment.flowSource.toUpperCase()} / ${telemetry.environment.flowValidAt ?? "fallback"}`}
            />
            <Row
              label="NWP model run"
              value={telemetry.environment.flowModelRunAt ?? "not exposed by provider"}
            />
            <Row
              label="flow shear / terrain / convection"
              value={`${telemetry.environment.flowVerticalShearPerSecond.toFixed(4)} s⁻¹ / ${telemetry.environment.flowTerrainCorrectionMetersPerSecond.toFixed(2)} / ${telemetry.environment.flowConvectiveCorrectionMetersPerSecond.toFixed(2)} m/s`}
            />
            <Row
              label="T / p / RH"
              value={`${telemetry.environment.flowTemperatureKelvin.toFixed(1)} K / ${(telemetry.environment.flowPressurePascals / 100).toFixed(0)} hPa / ${(telemetry.environment.flowRelativeHumidity * 100).toFixed(0)}%`}
            />
            <Row
              label="density / viscosity / sound"
              value={`${telemetry.environment.flowDensityKilogramsPerCubicMeter.toFixed(3)} kg/m³ / ${telemetry.environment.flowDynamicViscosityPascalSeconds.toExponential(2)} Pa·s / ${telemetry.environment.flowSpeedOfSoundMetersPerSecond.toFixed(1)} m/s`}
            />
            <Row
              label="wind E / N / up"
              value={`${telemetry.environment.flowWindEastMetersPerSecond.toFixed(1)} / ${telemetry.environment.flowWindNorthMetersPerSecond.toFixed(1)} / ${telemetry.environment.flowWindUpMetersPerSecond.toFixed(1)} m/s`}
            />
            <Row
              label="turbulence / Reynolds"
              value={`${telemetry.environment.flowTurbulence.toFixed(3)} / ${telemetry.environment.reynoldsNumber.toExponential(2)}`}
            />
            <Row
              label="satellite / observation"
              value={`${telemetry.environment.satelliteProvider} / ${telemetry.environment.cloudObservationTimestamp ?? "no assimilated observation"}`}
            />
            <Row
              label="cloud authority / handoff"
              value={`${telemetry.environment.cloudAuthorityMode} / ${(telemetry.environment.cloudTransitionWeight * 100).toFixed(1)}%${telemetry.environment.cloudFallbackReason ? ` · ${telemetry.environment.cloudFallbackReason}` : ""}`}
            />
            <Row
              label="live manifest / regions"
              value={`${telemetry.environment.liveManifestRevision ?? "not loaded"} / W${telemetry.environment.liveManifestWeatherRegions} O${telemetry.environment.liveManifestOceanRegions} · ${(telemetry.environment.liveManifestResidentBytes / 1024).toFixed(1)} KiB`}
            />
            <Row
              label="manifest req/hit/retry/fail/pending"
              value={`${telemetry.environment.liveManifestRequests} / ${telemetry.environment.liveManifestCacheHits} / ${telemetry.environment.liveManifestRetries} / ${telemetry.environment.liveManifestFailures} / ${telemetry.environment.liveManifestPending}`}
            />
            <Row
              label="cloud req/hit/retry/fail/pending"
              value={`${telemetry.environment.cloudCacheRequests} / ${telemetry.environment.cloudCacheHits} / ${telemetry.environment.cloudCacheRetries} / ${telemetry.environment.cloudCacheFailures} / ${telemetry.environment.cloudCachePending}`}
            />
            <Row
              label="cloud active / predicted"
              value={`${telemetry.environment.cloudCacheResidentRegions.join(", ") || "fallback"} / ${telemetry.environment.cloudCacheNextRegion ?? "none"}`}
            />
            <Row
              label="sat products / age"
              value={`${telemetry.environment.satelliteProducts.join(", ") || "none"} / ${telemetry.environment.cloudObservationAgeHours?.toFixed(2) ?? "n/a"} h`}
            />
            <Row
              label="cloud cells / grid"
              value={`${telemetry.environment.cloudObservationCount} / ${telemetry.environment.cloudObservationGridCells}`}
            />
            <Row
              label="cloud source / assimilation"
              value={`${telemetry.environment.cloudObservationSource} / ${(telemetry.environment.cloudAssimilationWeight * 100).toFixed(1)}% / conf ${telemetry.environment.cloudObservationConfidence.toFixed(2)}`}
            />
            <Row
              label="cloud phase / top / optical"
              value={`${telemetry.environment.cloudPhase} / ${telemetry.environment.cloudTopAGL.toFixed(0)} m AGL / ${telemetry.environment.cloudOpticalThickness.toFixed(2)}`}
            />
            <Row
              label="cloud base / source"
              value={`${telemetry.environment.cloudBaseAGL.toFixed(0)} m AGL / ${telemetry.environment.cloudBaseSource}`}
            />
            <Row
              label="cloud-top T / p"
              value={`${telemetry.environment.cloudTopTemperatureKelvin?.toFixed(1) ?? "n/a"} K / ${telemetry.environment.cloudTopPressureHectopascals?.toFixed(1) ?? "n/a"} hPa`}
            />
            <Row
              label="bathymetry source / depth"
              value={`${telemetry.environment.bathymetrySource} / ${telemetry.environment.bathymetryDepthMeters.toFixed(1)} m`}
            />
            <Row
              label="bathymetry req / hit / pending / failed"
              value={`${telemetry.environment.bathymetryRequests} / ${telemetry.environment.bathymetryCacheHits} / ${telemetry.environment.bathymetryPending} / ${telemetry.environment.bathymetryFailed}`}
            />
            <Row
              label="ocean mask / coverage"
              value={`${telemetry.environment.oceanMaskSource} / ${(telemetry.environment.oceanMaskCoverage * 100).toFixed(1)}%`}
            />
            <Row
              label="ocean data / waves"
              value={`${telemetry.environment.oceanDataSource}${telemetry.environment.oceanDataConfigured ? "" : " · fallback"} / ${telemetry.environment.waveSource}`}
            />
            <Row
              label="ocean cache schema / cells"
              value={`v${telemetry.environment.oceanDataSchemaVersion ?? "-"} / ${telemetry.environment.oceanDataGridCells}`}
            />
            <Row
              label="ocean req/hit/retry/fail/pending"
              value={`${telemetry.environment.oceanDataRequests} / ${telemetry.environment.oceanDataCacheHits} / ${telemetry.environment.oceanDataRetries} / ${telemetry.environment.oceanDataFailures} / ${telemetry.environment.oceanDataPending}`}
            />
            <Row
              label="ocean active / predicted"
              value={`${telemetry.environment.oceanDataActiveRegions.join(", ") || "fallback"} / ${telemetry.environment.oceanDataNextRegion ?? "none"}`}
            />
            <Row
              label="ocean resident / memory"
              value={`${telemetry.environment.oceanDataResidentRegions.join(", ") || "none"} / ${(telemetry.environment.oceanDataResidentBytes / 1024).toFixed(1)} KiB`}
            />
            <Row
              label="colour valid / freshness"
              value={`${telemetry.environment.oceanColourValidTime ?? "unavailable"} / ${telemetry.environment.oceanColourFreshness}`}
            />
            <Row
              label="ocean Rrs 443 / 555 / 670"
              value={`${telemetry.environment.oceanRrs443.toFixed(5)} / ${telemetry.environment.oceanRrs560.toFixed(5)} / ${telemetry.environment.oceanRrs665.toFixed(5)}`}
            />
            <Row
              label="waves valid / freshness"
              value={`${telemetry.environment.waveValidTime ?? "unavailable"} / ${telemetry.environment.waveFreshness}`}
            />
            <Row
              label="waves Hs / period / direction"
              value={`${telemetry.environment.significantWaveHeightMeters.toFixed(2)} m / ${telemetry.environment.meanWavePeriodSeconds.toFixed(1)} s / ${degrees(telemetry.environment.meanWaveDirectionRadians)}`}
            />
            <Row
              label="currents valid / freshness"
              value={`${telemetry.environment.currentValidTime ?? "unavailable"} / ${telemetry.environment.currentFreshness}`}
            />
            <Row
              label="current E / N"
              value={`${telemetry.environment.currentEastMetersPerSecond.toFixed(2)} / ${telemetry.environment.currentNorthMetersPerSecond.toFixed(2)} m/s`}
            />
            <Row
              label="wake vertical / strength / count"
              value={`${telemetry.environment.wakeInducedVerticalMetersPerSecond.toFixed(2)} m/s / ${telemetry.environment.wakeEncounterStrength.toFixed(2)} / ${telemetry.environment.wakeVortexCount}`}
            />
            <Row
              label="contrail nodes / probability"
              value={`${telemetry.environment.contrailNodes} / ${telemetry.environment.contrailProbability.toFixed(2)}`}
            />
            <Row
              label="inside cloud / icing"
              value={`${telemetry.environment.insideCloud ? "yes" : "no"} / ${telemetry.environment.icingPhase} ${telemetry.environment.icingPotential.toFixed(2)}`}
            />
            <Row label="aero authority" value={telemetry.environment.aeroSource} />
            {telemetry.civilization ? (
              <>
                <Row
                  label="CPU frame / Cesium / Three"
                  value={`${telemetry.renderProfile.frameCpuMs.toFixed(1)} / ${telemetry.renderProfile.cesiumCpuMs.toFixed(1)} / ${telemetry.renderProfile.threeCpuMs.toFixed(1)} ms`}
                />
                <Row
                  label="GPU contexts Cesium / Three"
                  value={`${telemetry.renderProfile.cesiumGpuMs?.toFixed(1) ?? "n/a"} / ${telemetry.renderProfile.threeGpuMs?.toFixed(1) ?? "n/a"} ms`}
                />
                <Row
                  label="GPU pressure estimate"
                  value={`${telemetry.renderProfile.frameBudget.gpuFrameMs?.toFixed(1) ?? "n/a"} ms · concurrent max, not summed`}
                />
                <Row
                  label="resolution Cesium / Three"
                  value={`${telemetry.renderProfile.cesiumResolutionScale.toFixed(2)} / ${telemetry.renderProfile.renderScale.toFixed(2)}×`}
                />
                <Row
                  label="CSS / DPR"
                  value={`${telemetry.renderProfile.cssViewportWidth}×${telemetry.renderProfile.cssViewportHeight} / ${telemetry.renderProfile.devicePixelRatio.toFixed(2)}`}
                />
                <Row
                  label="buffers Cesium / Three"
                  value={`${telemetry.renderProfile.cesiumDrawingBufferWidth}×${telemetry.renderProfile.cesiumDrawingBufferHeight} / ${telemetry.renderProfile.threeDrawingBufferWidth}×${telemetry.renderProfile.threeDrawingBufferHeight}`}
                />
                <Row
                  label="frame target / display"
                  value={`${String(telemetry.renderProfile.frameBudget.target).toUpperCase()} · ${telemetry.renderProfile.frameBudget.targetFps} fps / ${telemetry.renderProfile.frameBudget.displayRefreshHz} Hz`}
                />
                <Row
                  label="frame ms avg / p95 / p99"
                  value={`${telemetry.renderProfile.frameBudget.shortAverageMs.toFixed(1)} / ${telemetry.renderProfile.frameBudget.p95Ms.toFixed(1)} / ${telemetry.renderProfile.frameBudget.p99Ms.toFixed(1)}`}
                />
                <Row
                  label="governor pressure / level"
                  value={`${telemetry.renderProfile.frameBudget.pressure.toFixed(2)}× / ${telemetry.renderProfile.frameBudget.governorLevel} · ${telemetry.renderProfile.frameBudget.bottleneck.toUpperCase()}${telemetry.renderProfile.frameBudget.unsustainable ? " · UNSUSTAINABLE" : ""}`}
                />
                <Row
                  label="detail road / building / windows"
                  value={`${telemetry.renderProfile.frameBudget.budget.roadDetail.toFixed(2)} / ${telemetry.renderProfile.frameBudget.budget.buildingDetail.toFixed(2)} / ${telemetry.renderProfile.frameBudget.budget.windowDetail.toFixed(2)}`}
                />
                <Row
                  label="building radii mass / structural / full"
                  value={`${Math.round(telemetry.renderProfile.frameBudget.budget.buildingMassingRadius / 1000)} / ${Math.round(telemetry.renderProfile.frameBudget.budget.buildingStructuralRadius / 1000)} / ${Math.round(telemetry.renderProfile.frameBudget.budget.buildingFullGeometryRadius / 1000)} km`}
                />
                <Row
                  label="building caps mass / structural / full"
                  value={`${telemetry.renderProfile.frameBudget.budget.maxMassingInstances} / ${telemetry.renderProfile.frameBudget.budget.maxStructuralBuildings} / ${telemetry.renderProfile.frameBudget.budget.maxFullBuildings}`}
                />
                <Row
                  label="GPU uploads / frame"
                  value={telemetry.renderProfile.frameBudget.budget.maxGpuUploadsPerFrame.toString()}
                />
                <Row
                  label="cloud steps / volumes / scale"
                  value={`${telemetry.renderProfile.cloudRaymarchSteps} / ${telemetry.renderProfile.cloudVisibleVolumes} / ${telemetry.renderProfile.cloudResolutionScale.toFixed(2)}×`}
                />
                <Row
                  label="terrain / OSM SSE"
                  value={`${telemetry.renderProfile.terrainSse.toFixed(1)} / ${telemetry.renderProfile.osmBuildingSse.toFixed(1)}`}
                />
                <Row label="semantic world" value={`OVERTURE ${telemetry.civilization.release}`} />
                <Row label="semantic manifest" value={telemetry.civilization.manifestUrl} />
                <Row
                  label="hydrology river / lake"
                  value={`${telemetry.civilization.hydroRiverTiles} tiles · ${telemetry.civilization.hydroRiverReaches} reaches / ${telemetry.civilization.hydroLakeTiles} tiles · ${telemetry.civilization.hydroLakes} lakes`}
                />
                <Row
                  label="hydro visible / batches"
                  value={`${telemetry.civilization.hydroRenderedReaches} reaches / ${telemetry.civilization.hydroRenderedLakePolygons} lake polys · ${telemetry.civilization.hydroRiverBatches + telemetry.civilization.hydroLakeBatches} batches`}
                />
                <Row
                  label="semantic stream camera"
                  value={`${telemetry.civilization.streamLatitude.toFixed(5)} ${telemetry.civilization.streamLongitude.toFixed(5)}`}
                />
                <Row
                  label="civilization debug (F4)"
                  value={telemetry.civilization.debugMode.toUpperCase()}
                />
                <Row
                  label="road tiles / segments"
                  value={`${telemetry.civilization.roadTiles} / ${telemetry.civilization.roadSegments}`}
                />
                <Row
                  label="road resident / pending / failed"
                  value={`${telemetry.civilization.roadTilesLoaded} / ${telemetry.civilization.roadTilesPending} / ${telemetry.civilization.roadTilesFailed}`}
                />
                <Row
                  label="road expected / resolved / missing / negative"
                  value={`${telemetry.civilization.roadTilesExpected} / ${telemetry.civilization.roadTilesResolved} / ${telemetry.civilization.roadTilesMissing} / ${telemetry.civilization.roadTilesNegativeCached}`}
                />
                <Row
                  label="road target / resident radius km"
                  value={`${(telemetry.civilization.roadTargetRadiusMeters / 1000).toFixed(0)} / ${(telemetry.civilization.roadActualResidentRadiusMeters / 1000).toFixed(1)}`}
                />
                <Row
                  label="connectors / vertices"
                  value={`${telemetry.civilization.connectors} / ${telemetry.civilization.roadVertices}`}
                />
                <Row
                  label="road rendered seg / vertices / triangles"
                  value={`${telemetry.civilization.roadRenderedSegments} / ${telemetry.civilization.roadRenderedVertices} / ${telemetry.civilization.roadTriangles}`}
                />
                <Row
                  label="road draw batches"
                  value={telemetry.civilization.roadDrawBatches.toString()}
                />
                <Row
                  label="lit roads / glow generated / visible"
                  value={`${telemetry.civilization.eligibleLitRoads} / ${telemetry.civilization.roadGlowSegments} / ${telemetry.civilization.visibleRoadGlowSegments}`}
                />
                <Row
                  label="lamp fixtures candidate / selected"
                  value={`${telemetry.civilization.candidateLampFixtures} / ${telemetry.civilization.selectedLampFixtures}`}
                />
                <Row
                  label="lamp billboards materialized / visible"
                  value={`${telemetry.civilization.materializedLampBillboards} / ${telemetry.civilization.visibleLampBillboards}`}
                />
                <Row
                  label="connector lamps cand / sel / mat / vis"
                  value={`${telemetry.civilization.connectorLampCandidates} / ${telemetry.civilization.connectorLampSelected} / ${telemetry.civilization.connectorLampMaterialized} / ${telemetry.civilization.connectorLampVisible}`}
                />
                <Row
                  label="lamp collections / horizon / skipped"
                  value={`${telemetry.civilization.lampCollections} / ${telemetry.civilization.lampHorizonTiles} / ${telemetry.civilization.lampSkippedTiles}`}
                />
                <Row
                  label="lamp scene owners / destroyed"
                  value={`${telemetry.civilization.sceneLampPrimitiveOwners} / ${telemetry.civilization.destroyedLampCollections}`}
                />
                <Row
                  label="lamp altitude / speed / prewarm km"
                  value={`${telemetry.civilization.lampAltitudeBand} / ${telemetry.civilization.lampSpeedBand} / ${(telemetry.civilization.lampPrewarmMeters / 1000).toFixed(1)}`}
                />
                <Row
                  label="lamp guard tier / scale / cap"
                  value={`${telemetry.civilization.lampGuardTier} / ${telemetry.civilization.lampGuardTierScale.toFixed(3)} / ${telemetry.civilization.lampInstanceBudget}`}
                />
                <Row
                  label="lamp plan / density / emergency changes"
                  value={`${telemetry.civilization.lampPhysicalPlanChanges} / ${telemetry.civilization.lampDensityChanges} / ${telemetry.civilization.lampEmergencyTierChanges}`}
                />
                <Row
                  label="lamp admissions / removals / road queue"
                  value={`${telemetry.civilization.lampTileAdmissions} / ${telemetry.civilization.lampTileRemovals} / ${telemetry.civilization.roadRebuildQueueDepth}`}
                />
                <Row
                  label="metric road vertices / triangles / calls"
                  value={`${telemetry.civilization.metricRoadVertices} / ${telemetry.civilization.metricRoadTriangles} / ${telemetry.civilization.metricRoadDrawCalls}`}
                />
                <Row
                  label="building tiles / features"
                  value={`${telemetry.civilization.buildingTiles} / ${telemetry.civilization.buildings}`}
                />
                <Row
                  label="building resident / pending / failed"
                  value={`${telemetry.civilization.buildingTilesLoaded} / ${telemetry.civilization.buildingTilesPending} / ${telemetry.civilization.buildingTilesFailed}`}
                />
                <Row
                  label="building expected / resolved / missing / negative"
                  value={`${telemetry.civilization.buildingTilesExpected} / ${telemetry.civilization.buildingTilesResolved} / ${telemetry.civilization.buildingTilesMissing} / ${telemetry.civilization.buildingTilesNegativeCached}`}
                />
                <Row
                  label="building target / resident radius km"
                  value={`${(telemetry.civilization.buildingTargetRadiusMeters / 1000).toFixed(0)} / ${(telemetry.civilization.buildingActualResidentRadiusMeters / 1000).toFixed(1)}`}
                />
                <Row
                  label="parts / procedural"
                  value={`${telemetry.civilization.buildingParts} / ${telemetry.civilization.proceduralBuildings}`}
                />
                <Row
                  label="blueprints / massing / structural / full"
                  value={`${telemetry.civilization.buildingBlueprints} / ${telemetry.civilization.buildingMassingInstances} / ${telemetry.civilization.structuralBuildings} / ${telemetry.civilization.fullProceduralBuildings}`}
                />
                <Row
                  label="irregular / premium"
                  value={`${telemetry.civilization.irregularBuildings} / ${telemetry.civilization.premium3dActive ? "ACTIVE" : "off"}`}
                />
                <Row
                  label="GLB resident / pending / batches"
                  value={`${telemetry.civilization.buildingChunksResident} / ${telemetry.civilization.buildingChunksPending} / ${telemetry.civilization.buildingDrawBatches}`}
                />
                <Row
                  label="worker / GPU upload queue"
                  value={`${telemetry.civilization.buildingWorkerQueue} / ${telemetry.civilization.buildingUploadQueue}`}
                />
                <Row
                  label="building vertices / triangles"
                  value={`${telemetry.civilization.buildingVertices.toLocaleString()} / ${telemetry.civilization.buildingTriangles.toLocaleString()}`}
                />
                <Row
                  label="building GLB resident"
                  value={`${(telemetry.civilization.buildingGlbBytes / 1_048_576).toFixed(1)} MiB`}
                />
                <Row
                  label="worker / upload max"
                  value={`${telemetry.civilization.buildingWorkerMaxMs.toFixed(1)} / ${telemetry.civilization.buildingUploadMaxMs.toFixed(1)} ms`}
                />
                <Row
                  label="premium ID matches"
                  value={telemetry.civilization.premiumMatchedIdentities.toString()}
                />
                <Row
                  label="premium pending / recovery"
                  value={`${telemetry.civilization.premiumPendingRepresentations} / ${telemetry.civilization.proceduralRecoveryRepresentations}`}
                />
                <Row
                  label="Cesium commands / primitives"
                  value={`${telemetry.civilization.cesiumCommands} / ${telemetry.civilization.cesiumPrimitives}`}
                />
                <Row
                  label="OSM tiles selected / ready"
                  value={`${telemetry.civilization.cesiumTilesSelected} / ${telemetry.civilization.cesiumTilesReady}`}
                />
                <Row
                  label="OSM / Three triangles"
                  value={`${telemetry.civilization.cesiumTriangles.toLocaleString()} / ${telemetry.renderProfile.threeTriangles.toLocaleString()}`}
                />
                <Row
                  label="Three draw calls"
                  value={telemetry.renderProfile.threeDrawCalls.toString()}
                />
                <Row
                  label="road lights"
                  value={telemetry.civilization.roadLightInstances.toString()}
                />
                <Row
                  label="road glow vertices"
                  value={telemetry.civilization.roadGlowVertices.toLocaleString()}
                />
                <Row
                  label="traffic streams / instances"
                  value={`${telemetry.civilization.trafficStreams} / ${telemetry.civilization.trafficInstances}`}
                />
                <Row
                  label="procedural / generated buildings"
                  value={`${telemetry.civilization.proceduralBuildings.toLocaleString()} / ${telemetry.civilization.generatedBuildings.toLocaleString()}`}
                />
                <Row
                  label="airport / obstruction lights"
                  value={`${telemetry.civilization.airportLights} / ${telemetry.civilization.obstructionLights}`}
                />
                <Row
                  label="active airport / runway"
                  value={`${telemetry.civilization.airportLightTelemetry.activeAirport ?? "none"} / ${telemetry.civilization.airportLightTelemetry.activeRunways.join(", ") || "none"}`}
                />
                <Row
                  label="runway lights generated / visible"
                  value={`${telemetry.civilization.airportLightTelemetry.generatedTotal} / ${telemetry.civilization.airportLightTelemetry.visibleTotal}`}
                />
                <Row
                  label="edge g/v · threshold g/v"
                  value={`${telemetry.civilization.airportLightTelemetry.generated.edge}/${telemetry.civilization.airportLightTelemetry.visible.edge} · ${telemetry.civilization.airportLightTelemetry.generated.threshold}/${telemetry.civilization.airportLightTelemetry.visible.threshold}`}
                />
                <Row
                  label="end g/v · approach g/v"
                  value={`${telemetry.civilization.airportLightTelemetry.generated["runway-end"]}/${telemetry.civilization.airportLightTelemetry.visible["runway-end"]} · ${telemetry.civilization.airportLightTelemetry.generated.approach}/${telemetry.civilization.airportLightTelemetry.visible.approach}`}
                />
                <Row
                  label="airport surface-light max Δ"
                  value={`${telemetry.civilization.airportSurfaceDeltaMeters.toFixed(3)} m`}
                />
                <Row
                  label="semantic admission queue"
                  value={`${telemetry.civilization.roadActivationPending} road / ${telemetry.civilization.buildingActivationPending} building`}
                />
                <Row
                  label="road fetch/decode/activate max"
                  value={`${telemetry.civilization.roadFetchMaxMs.toFixed(1)} / ${telemetry.civilization.roadDecodeMaxMs.toFixed(1)} / ${telemetry.civilization.roadActivationMaxMs.toFixed(1)} ms`}
                />
                <Row
                  label="building fetch/decode/activate max"
                  value={`${telemetry.civilization.buildingFetchMaxMs.toFixed(1)} / ${telemetry.civilization.buildingDecodeMaxMs.toFixed(1)} / ${telemetry.civilization.buildingActivationMaxMs.toFixed(1)} ms`}
                />
                <Row
                  label="earth-night"
                  value={telemetry.civilization.lod.earthNightWeight.toFixed(2)}
                />
                <Row
                  label="road major / local"
                  value={`${telemetry.civilization.lod.majorRoadGlowWeight.toFixed(2)} / ${telemetry.civilization.lod.localRoadGlowWeight.toFixed(2)}`}
                />
                <Row
                  label="proxy / aggregate"
                  value={`${telemetry.civilization.lod.buildingProxyWeight.toFixed(2)} / ${telemetry.civilization.lod.buildingAggregateWeight.toFixed(2)}`}
                />
                <Row
                  label="floor / window"
                  value={`${telemetry.civilization.lod.floorWeight.toFixed(2)} / ${telemetry.civilization.lod.windowWeight.toFixed(2)}`}
                />
                <Row
                  label="lamp / traffic / spill"
                  value={`${telemetry.civilization.lod.streetLampWeight.toFixed(2)} / ${telemetry.civilization.lod.trafficWeight.toFixed(2)} / ${telemetry.civilization.lod.localLightInteractionWeight.toFixed(2)}`}
                />
                {/* The §9 envelope. Must never fall while descending. */}
                <Row
                  label="perceived civ energy"
                  value={telemetry.civilization.lod.perceivedCivilizationEnergy.toFixed(3)}
                />
                <Row
                  label="night time / emission"
                  value={`${telemetry.civilization.lod.localTimeHours.toFixed(2)} / ${telemetry.civilization.lod.regionalEmission.toFixed(2)}`}
                />
                <Row
                  label="OSM/procedural night"
                  value={`${telemetry.civilization.osmNightActive ? "ACTIVE" : "off"} / ACTIVE`}
                />
              </>
            ) : null}
            {telemetry.traffic ? (
              <>
                <Row
                  label="traffic nearest"
                  value={`${telemetry.traffic.callsign || telemetry.traffic.id}${telemetry.traffic.onGround ? " ·gnd" : ""}`}
                />
                <Row
                  label="traffic age / conf"
                  value={`${telemetry.traffic.sampleAge.toFixed(1)} s / ${telemetry.traffic.confidence.toFixed(2)}`}
                />
                <Row
                  label="traffic spd / hdg"
                  value={`${telemetry.traffic.speed.toFixed(0)} m/s / ${telemetry.traffic.heading.toFixed(0)}°`}
                />
                <Row
                  label="traffic pos"
                  value={`${telemetry.traffic.latitude.toFixed(4)} ${telemetry.traffic.longitude.toFixed(4)} ${Math.round(telemetry.traffic.altitude)} m`}
                />
              </>
            ) : null}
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
