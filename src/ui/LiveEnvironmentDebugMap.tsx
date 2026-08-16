import { useEffect, useState } from "react";
import type {
  LiveEnvironmentManifestDocument,
  LiveRegionBounds
} from "../world/live/LiveEnvironmentManifest";
import type { LiveEnvironmentRouteQaResult } from "../world/live/LiveEnvironmentRouteQa";

interface DebugSnapshot {
  mode: string;
  manifest: LiveEnvironmentManifestDocument;
  observer: { latitude: number; longitude: number };
  route: LiveEnvironmentRouteQaResult | null;
  cloudResident: readonly string[];
  oceanActive: readonly string[];
  oceanResident: readonly string[];
  oceanNext: string | null;
  authority: {
    mode: string;
    sources: readonly { provider: string; satellite: string; weight: number }[];
    fallbackReason: string | null;
  };
}

type DebugBridge = {
  state: { liveEnvironment: { index: { document: LiveEnvironmentManifestDocument } | null } };
  debug: { mode: string };
  telemetry(): {
    observer: { latitude: number; longitude: number };
    cloudCache: { residentRegions: readonly string[] };
    cloudAuthority: DebugSnapshot["authority"];
    world: {
      ocean: {
        oceanDataProvider: {
          activeRegions: readonly string[];
          residentRegions: readonly string[];
          nextRegion: string | null;
        };
      };
    };
    liveRouteQa(): LiveEnvironmentRouteQaResult | null;
  };
};

const WIDTH = 720;
const HEIGHT = 360;

export function LiveEnvironmentDebugMap(): JSX.Element | null {
  const [snapshot, setSnapshot] = useState<DebugSnapshot | null>(null);

  useEffect(() => {
    if (!import.meta.env.DEV) return undefined;
    const refresh = (): void => {
      const bridge = (window as unknown as { __JL_PLANETARY__?: DebugBridge }).__JL_PLANETARY__;
      const manifest = bridge?.state.liveEnvironment.index?.document;
      const mode = bridge?.debug.mode ?? "FINAL";
      if (!bridge || !manifest || !["LIVE CACHE REGIONS", "SATELLITE AUTHORITY"].includes(mode)) {
        setSnapshot(null);
        return;
      }
      const telemetry = bridge.telemetry();
      setSnapshot({
        mode,
        manifest,
        observer: telemetry.observer,
        route: telemetry.liveRouteQa(),
        cloudResident: telemetry.cloudCache.residentRegions,
        oceanActive: telemetry.world.ocean.oceanDataProvider.activeRegions,
        oceanResident: telemetry.world.ocean.oceanDataProvider.residentRegions,
        oceanNext: telemetry.world.ocean.oceanDataProvider.nextRegion,
        authority: telemetry.cloudAuthority
      });
    };
    refresh();
    const interval = window.setInterval(refresh, 500);
    return () => window.clearInterval(interval);
  }, []);

  if (!import.meta.env.DEV || !snapshot) return null;
  const now = Date.now();
  return (
    <aside className="liveEnvironmentMap" data-jl-live-environment-map={snapshot.mode}>
      <header>
        <strong>{snapshot.mode}</strong>
        <span>{snapshot.manifest.revision}</span>
      </header>
      <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} role="img" aria-label="Live environment coverage map">
        <rect width={WIDTH} height={HEIGHT} className="liveEnvironmentMap__missing" />
        {Array.from({ length: 11 }, (_, index) => (
          <line
            key={`lat-${index}`}
            x1={0}
            x2={WIDTH}
            y1={index * 36}
            y2={index * 36}
            className="liveEnvironmentMap__grid"
          />
        ))}
        {Array.from({ length: 13 }, (_, index) => (
          <line
            key={`lon-${index}`}
            y1={0}
            y2={HEIGHT}
            x1={index * 60}
            x2={index * 60}
            className="liveEnvironmentMap__grid"
          />
        ))}
        {snapshot.manifest.ocean.regions.flatMap((region) =>
          rectangles(region.bbox).map((box, index) => (
            <rect
              key={`ocean-${region.id}-${index}`}
              {...box}
              className={[
                "liveEnvironmentMap__ocean",
                snapshot.oceanResident.includes(region.id) ? "is-resident" : "",
                snapshot.oceanActive.includes(region.id) ? "is-active" : "",
                snapshot.oceanNext === region.id ? "is-next" : ""
              ].join(" ")}
            >
              <title>{`${region.id} · ${region.provider}`}</title>
            </rect>
          ))
        )}
        {snapshot.manifest.weather.regions.flatMap((region) => {
          const stale = now - Date.parse(region.validTime) > 12 * 3_600_000;
          return rectangles(region.bbox).map((box, index) => (
            <rect
              key={`weather-${region.id}-${index}`}
              {...box}
              className={[
                "liveEnvironmentMap__weather",
                snapshot.cloudResident.includes(region.id) ? "is-resident" : "",
                stale ? "is-stale" : ""
              ].join(" ")}
            >
              <title>{`${region.id} · ${region.satellite} · ${stale ? "stale" : "fresh"}`}</title>
            </rect>
          ));
        })}
        {snapshot.route?.route.map((point) => (
          <circle
            key={point.name}
            cx={longitudeX(point.longitude)}
            cy={latitudeY(point.latitude)}
            r={2.2}
            className={
              point.weatherMode === "nwp-fallback" && point.oceanMode === "climatology-fallback"
                ? "liveEnvironmentMap__route is-missing"
                : "liveEnvironmentMap__route"
            }
          >
            <title>{`${point.name} · ${point.weatherMode} · ${point.oceanMode}`}</title>
          </circle>
        ))}
        <circle
          cx={longitudeX(snapshot.observer.longitude)}
          cy={latitudeY(snapshot.observer.latitude)}
          r={5}
          className="liveEnvironmentMap__observer"
        />
      </svg>
      <div className="liveEnvironmentMap__legend">
        <span>cyan Marine</span>
        <span>amber physical satellite</span>
        <span>red stale</span>
        <span>dark missing/fallback</span>
      </div>
      <p>
        {snapshot.authority.mode}
        {snapshot.authority.sources.length
          ? ` · ${snapshot.authority.sources
              .map((source) => `${source.satellite} ${(source.weight * 100).toFixed(0)}%`)
              .join(" + ")}`
          : ` · ${snapshot.authority.fallbackReason ?? "fallback"}`}
      </p>
    </aside>
  );
}

function rectangles(bounds: LiveRegionBounds) {
  const [west, south, east, north] = bounds;
  const spans =
    west <= east
      ? [[west, east]]
      : [
          [west, 180],
          [-180, east]
        ];
  return spans.map(([left, right]) => ({
    x: longitudeX(left),
    y: latitudeY(north),
    width: Math.max(0.5, (right - left) * 2),
    height: Math.max(0.5, (north - south) * 2)
  }));
}

const longitudeX = (longitude: number): number => ((longitude + 180) / 360) * WIDTH;
const latitudeY = (latitude: number): number => ((90 - latitude) / 180) * HEIGHT;
