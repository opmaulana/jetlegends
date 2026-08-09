import type { HudSnapshot } from "../game/store";
import { projectMiniMapTraffic, regionalMapDestination } from "./RegionalTerrainMap";

export function WorldMiniMap({ hud }: { hud: HudSnapshot }): JSX.Element {
  const destination = {
    latitude: hud.destinationLatitude,
    longitude: hud.destinationLongitude
  };
  const current = { latitude: hud.latitude, longitude: hud.longitude };
  const destinationPoint = regionalMapDestination(current, destination, hud.mapRadiusMeters);
  const traffic = projectMiniMapTraffic(hud.traffic, current, hud.mapRadiusMeters);

  return (
    <aside className="miniMap" aria-label="Regional terrain map">
      <svg viewBox="0 0 100 100" role="img" aria-label={`Regional terrain and route to ${hud.navDestination}`}>
        <defs>
          <radialGradient id="terrainMapFade" cx="50%" cy="50%" r="50%">
            <stop offset="0" stopColor="white" />
            <stop offset="0.72" stopColor="white" stopOpacity="0.92" />
            <stop offset="1" stopColor="white" stopOpacity="0" />
          </radialGradient>
          <mask id="terrainMapMask">
            <rect width="100" height="100" fill="url(#terrainMapFade)" />
          </mask>
        </defs>
        <g mask="url(#terrainMapMask)">
          <g className="miniMap__terrain">
            {hud.mapTerrainContours.map((contour) => (
              <path
                className={contour.shoreline ? "miniMap__shore" : "miniMap__contour"}
                d={contour.path}
                key={`${contour.elevation}-${contour.path.slice(0, 18)}`}
              />
            ))}
          </g>
          <path
            className="miniMap__route"
            d={`M50 50L${destinationPoint.x.toFixed(2)} ${destinationPoint.y.toFixed(2)}`}
          />
        </g>
        <circle
          className={destinationPoint.inside ? "miniMap__destination" : "miniMap__destination miniMap__destination--edge"}
          cx={destinationPoint.x}
          cy={destinationPoint.y}
          r={destinationPoint.inside ? 2.2 : 1.7}
        />

        {/*
          Live traffic. Only aircraft genuinely inside the mapped radius get a
          blip — clamping distant ones to the rim would ring the map with
          contacts that are nowhere near the player. Each blip is a chevron
          pointing along the aircraft's real ground track, so the map shows
          which way the traffic is going and not merely that it is there.
        */}
        {traffic.map((contact) => (
          <g className="miniMap__traffic" key={contact.id}>
            {contact.trackPath ? (
              <path className="miniMap__trafficTrack" d={contact.trackPath} />
            ) : null}
            <path
              className={
                contact.onGround ? "miniMap__trafficMark--ground" : "miniMap__trafficMark"
              }
              d="M0 -2.4 L1.6 1.8 0 0.7 -1.6 1.8 Z"
              transform={`translate(${contact.x.toFixed(2)} ${contact.y.toFixed(2)}) rotate(${contact.headingDeg.toFixed(0)})`}
            />
            {contact.label ? (
              <text className="miniMap__trafficLabel" x={contact.x + 2.8} y={contact.y + 1.1}>
                {contact.label}
              </text>
            ) : null}
          </g>
        ))}

        <path
          className="miniMap__aircraft"
          d="M0 -4 L1.2 -0.8 4.2 1.2 4.2 2.2 0.8 1.7 0 4.5 -0.8 1.7 -4.2 2.2 -4.2 1.2 -1.2 -0.8 Z"
          transform={`translate(50 50) rotate(${hud.heading})`}
        />
      </svg>
    </aside>
  );
}
