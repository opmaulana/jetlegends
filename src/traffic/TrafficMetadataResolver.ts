/**
 * Turns an ICAO 24-bit address into something we can choose a model for.
 *
 * ## The gap this fills
 *
 * The state-vector feed carries position, track and a callsign — and nothing at
 * all about what the aircraft *is*. So every aeroplane in the sky was drawn with
 * the same geometry regardless of whether it was a widebody freighter or a
 * business jet. Picking a sensible model needs a manufacturer, and that has to
 * come from somewhere else.
 *
 * ## Why it is a cache with a pluggable lookup
 *
 * Registry lookups are per-aircraft, not per-frame, and the answer never changes
 * for a given airframe. Resolving one is therefore a one-shot with a permanent
 * cache; the renderer asks every frame and gets an immediate answer, which is
 * either the resolved record or the neutral fallback while the lookup is in
 * flight. Nothing blocks and nothing is fetched twice.
 *
 * The lookup itself is injected rather than hard-coded, because there is no
 * single free registry worth committing the game to, and because tests need to
 * run without a network.
 */

/** Which of the three aircraft families to draw. */
export type TrafficCategory = "boeing" | "airbus" | "private";

export interface TrafficMetadata {
  icao24: string;
  manufacturer: string | null;
  /** Type designator, e.g. "B77W", "A320". */
  model: string | null;
  operator: string | null;
  registration: string | null;
  category: TrafficCategory;
}

/** Resolves an airframe record, or null if it cannot be found. */
export type TrafficMetadataLookup = (
  icao24: string
) => Promise<Omit<TrafficMetadata, "category"> | null>;

/**
 * Classify an airframe into one of exactly three families.
 *
 * Deliberately three, and deliberately coarse. Modelling the real diversity of
 * the world's fleet means either a hundred GLBs or a hundred wrong ones; three
 * good models covering "big Boeing", "big Airbus" and "everything smaller" reads
 * honestly at every distance a player will ever see them from, which a
 * half-right silhouette does not.
 */
export function classifyAircraft(
  manufacturer: string | null | undefined,
  model?: string | null
): TrafficCategory {
  const maker = (manufacturer ?? "").toLowerCase();
  if (maker.includes("boeing")) return "boeing";
  if (maker.includes("airbus")) return "airbus";

  // Manufacturer is missing far more often than the type designator is, so fall
  // back to the designator's prefix — "B738", "A320" — which is unambiguous
  // where it exists.
  const designator = (model ?? "").trim().toUpperCase();
  if (/^B\d/.test(designator)) return "boeing";
  if (/^A\d/.test(designator)) return "airbus";

  // Everything else — business jets, regionals, unknown, and anything the
  // registry has no record of — gets the private jet.
  return "private";
}

/** The record used while a lookup is pending, or after one fails. */
export function unknownMetadata(icao24: string): TrafficMetadata {
  return {
    icao24,
    manufacturer: null,
    model: null,
    operator: null,
    registration: null,
    category: "private"
  };
}

export class TrafficMetadataResolver {
  private readonly cache = new Map<string, TrafficMetadata>();
  private readonly pending = new Set<string>();

  constructor(
    private readonly lookup: TrafficMetadataLookup,
    /** Cap, so a long session over a busy airport cannot grow without bound. */
    private readonly maxEntries = 2_000
  ) {}

  /**
   * The metadata for an airframe, resolving it in the background if needed.
   *
   * Always returns immediately. The first call for an aircraft returns the
   * neutral record and starts a lookup; once that completes, later calls return
   * the real one and the renderer swaps the model on the next frame.
   */
  resolve(icao24: string): TrafficMetadata {
    const cached = this.cache.get(icao24);
    if (cached) return cached;

    if (!this.pending.has(icao24)) {
      this.pending.add(icao24);
      void this.lookup(icao24)
        .then((record) => {
          this.store(
            record
              ? { ...record, category: classifyAircraft(record.manufacturer, record.model) }
              // Cache the failure too. Re-asking a registry that has never heard
              // of this airframe, once per aircraft per session, is the whole
              // cost; re-asking it every frame is a denial-of-service on
              // ourselves.
              : unknownMetadata(icao24)
          );
        })
        .catch(() => this.store(unknownMetadata(icao24)))
        .finally(() => this.pending.delete(icao24));
    }

    return unknownMetadata(icao24);
  }

  /** Everything resolved so far, for tests and the development panel. */
  get size(): number {
    return this.cache.size;
  }

  private store(record: TrafficMetadata): void {
    if (this.cache.size >= this.maxEntries) {
      // Oldest first. Insertion order is a good enough proxy for "least likely
      // to still be in the sky around the player".
      const oldest = this.cache.keys().next();
      if (!oldest.done) this.cache.delete(oldest.value);
    }
    this.cache.set(record.icao24, record);
  }
}
