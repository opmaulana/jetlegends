import { useEffect, useMemo, useState } from "react";
import { Compass, MapPin, PlaneTakeoff, Search, X } from "lucide-react";
import {
  airportMatchesQuery,
  airportSearchRank,
  countryDisplayName,
  loadAirportCatalog,
  type AirportCatalogEntry
} from "../data/AirportCatalog";
import { useGameStore } from "../game/store";

type Filter = "featured" | "major" | "all";

function airportSubtitle(airport: AirportCatalogEntry): string {
  const place = [airport.municipality, countryDisplayName(airport.country)].filter(Boolean).join(", ");
  const primary = airport.runways[0];
  return `${place} · ${Math.round(airport.elevationM).toLocaleString()} m · ${primary.id} · ${Math.round(primary.lengthM).toLocaleString()} m`;
}

export function AirportMenu(): JSX.Element {
  const setPanel = useGameStore((state) => state.setPanel);
  const request = useGameStore((state) => state.requestAirportAction);
  const [airports, setAirports] = useState<AirportCatalogEntry[]>([]);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("featured");
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    loadAirportCatalog()
      .then((catalog) => { if (live) setAirports(catalog.airports); })
      .catch((caught) => { if (live) setError(caught instanceof Error ? caught.message : String(caught)); });
    return () => { live = false; };
  }, []);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matches = airports
      .filter((airport) => {
        // A typed query is global. Tabs only curate the idle browse list; they
        // must never hide Delhi because the user happened to open on Scenic.
        if (needle) {
          return airportMatchesQuery(airport, needle);
        }
        if (filter === "featured") return airport.scenic;
        if (filter === "major") return airport.type === "large_airport";
        return true;
      });
    if (needle) matches.sort((a, b) => airportSearchRank(a, needle) - airportSearchRank(b, needle));
    return matches.slice(0, needle ? 120 : 80);
  }, [airports, filter, query]);

  const takeOff = (airport: AirportCatalogEntry) => {
    request("takeoff", airport);
    setPanel("none");
  };

  const setDestination = (airport: AirportCatalogEntry) => {
    request("destination", airport);
    setPanel("none");
  };

  return (
    <div className="overlay" onClick={() => setPanel("none")}>
      <section className="panel airportPanel" onClick={(event) => event.stopPropagation()}>
        <header className="panel__head">
          <div>
            <h2 className="panel__title">World Airports</h2>
            <div className="airportPanel__count">
              {airports.length ? `${airports.length.toLocaleString()} global airports · real runways` : "Loading global catalog…"}
            </div>
          </div>
          <button className="panel__close" onClick={() => setPanel("none")} aria-label="Close">
            <X size={16} />
          </button>
        </header>

        <div className="airportToolbar">
          <label className="airportSearch">
            <Search size={16} aria-hidden="true" />
            <input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search any airport, ICAO/local code, city or country"
            />
          </label>
          <div className="segmented">
            {(["featured", "major", "all"] as Filter[]).map((item) => (
              <button key={item} data-active={filter === item} onClick={() => setFilter(item)}>
                {item === "featured" ? "Scenic" : item[0].toUpperCase() + item.slice(1)}
              </button>
            ))}
          </div>
        </div>

        {error ? <p className="airportPanel__error">{error}</p> : null}
        <div className="airportList">
          {visible.map((airport) => (
            <article className="airportRow" key={airport.id}>
              <div className="airportRow__code">{airport.iata || airport.icao}</div>
              <div className="airportRow__identity">
                <strong>{airport.name}</strong>
                <span>{airportSubtitle(airport)}</span>
              </div>
              <div className="airportRow__actions">
                <button title="Use as navigation destination" onClick={() => setDestination(airport)}>
                  <Compass size={15} /> Destination
                </button>
                <button data-primary="true" title="Build airport and start on its runway" onClick={() => takeOff(airport)}>
                  <PlaneTakeoff size={15} /> Take off
                </button>
              </div>
            </article>
          ))}
          {!error && airports.length > 0 && visible.length === 0 ? (
            <div className="airportPanel__empty"><MapPin size={20} /> No matching airport</div>
          ) : null}
        </div>
        <footer className="airportPanel__source">
          Airport and runway records: OurAirports public-domain dataset. Terrain elevation is reconciled with the live DEM before takeoff.
        </footer>
      </section>
    </div>
  );
}
