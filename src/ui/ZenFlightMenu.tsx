import { useEffect, useMemo, useState } from "react";
import { Compass, Map, PlaneLanding, Search, Sparkles, X } from "lucide-react";
import {
  airportMatchesQuery,
  airportSearchRank,
  countryDisplayName,
  loadAirportCatalog,
  type AirportCatalogEntry
} from "../data/AirportCatalog";
import { useGameStore, type ZenTarget } from "../game/store";
import { parseCoordinateTarget } from "./ZenFlightSearch";

function targetForAirport(airport: AirportCatalogEntry, mode: ZenTarget["mode"]): ZenTarget {
  return {
    mode,
    name: mode === "airport" ? airport.name : airport.municipality || airport.name,
    country: countryDisplayName(airport.country),
    latitude: airport.latitude,
    longitude: airport.longitude,
    airport: mode === "airport" ? airport : undefined
  };
}

export function ZenFlightMenu({ onLaunch }: { onLaunch: (target: ZenTarget) => void }): JSX.Element {
  const setPanel = useGameStore((state) => state.setPanel);
  const [airports, setAirports] = useState<AirportCatalogEntry[]>([]);
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    loadAirportCatalog()
      .then((catalog) => { if (live) setAirports(catalog.airports); })
      .catch((caught) => { if (live) setError(caught instanceof Error ? caught.message : String(caught)); });
    return () => { live = false; };
  }, []);

  const coordinateTarget = useMemo(() => parseCoordinateTarget(query), [query]);
  const visible = useMemo(() => {
    const needle = query.trim();
    const matches = airports.filter((airport) =>
      needle ? airportMatchesQuery(airport, needle) : airport.scenic || airport.type === "large_airport"
    );
    if (needle) matches.sort((a, b) => airportSearchRank(a, needle) - airportSearchRank(b, needle));
    return matches.slice(0, 36);
  }, [airports, query]);

  const begin = (target: ZenTarget) => onLaunch(target);

  return (
    <div className="overlay overlay--front" onClick={() => setPanel("none")}>
      <section className="panel zenPanel" onClick={(event) => event.stopPropagation()}>
        <header className="panel__head">
          <div>
            <div className="zenPanel__eyebrow"><Sparkles size={13} /> Autonomous world flight</div>
            <h2 className="panel__title">Zen Autopilot</h2>
          </div>
          <button className="panel__close" onClick={() => setPanel("none")} aria-label="Close">
            <X size={16} />
          </button>
        </header>

        <p className="zenPanel__intro">
          Choose an airport for an ATC-guided takeoff, precision route and landing, or choose any
          city/coordinate for a calm scenic overflight. Flight controls lock while camera look,
          orbit and zoom remain available.
        </p>

        <label className="airportSearch zenPanel__search">
          <Search size={16} aria-hidden="true" />
          <input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search city, country, IATA — or type 27.9881, 86.9250"
          />
        </label>

        {coordinateTarget ? (
          <button className="zenCoordinate" onClick={() => begin(coordinateTarget)}>
            <Map size={18} />
            <span><strong>Fly over exact coordinate</strong><small>{coordinateTarget.name}</small></span>
          </button>
        ) : null}

        {error ? <p className="airportPanel__error">{error}</p> : null}
        <div className="airportList zenPanel__list">
          {visible.map((airport) => (
            <article className="airportRow" key={airport.id}>
              <div className="airportRow__code">{airport.iata || airport.icao}</div>
              <div className="airportRow__identity">
                <strong>{airport.name}</strong>
                <span>{[airport.municipality, countryDisplayName(airport.country)].filter(Boolean).join(", ")}</span>
              </div>
              <div className="airportRow__actions">
                <button onClick={() => begin(targetForAirport(airport, "overfly"))}>
                  <Compass size={15} /> Scenic overfly
                </button>
                <button data-primary="true" onClick={() => begin(targetForAirport(airport, "airport"))}>
                  <PlaneLanding size={15} /> Fly & land
                </button>
              </div>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
