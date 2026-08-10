import { useEffect, useMemo, useRef, useState } from "react";
import { useGameStore } from "../game/store";
import { coachingFor, type Hint } from "./flightCoaching";

/**
 * The first-minute overlay, and the coaching that follows it.
 *
 * ## The rule this obeys
 *
 * A tutorial that has to be dismissed is a tutorial that interrupts the thing
 * it is teaching. This never blocks anything: four key chips low in the frame,
 * gone within ten seconds — or sooner, the moment the player demonstrates they
 * have found the controls by actually manoeuvring.
 *
 * The coaching afterwards is the same idea in one line at a time. It only fires
 * on states a first-time pilot genuinely cannot read off the HUD — approaching
 * a stall, holding a bank they may not have noticed, arriving fast with the
 * gear still up — and only during the player's first few flights. After that it
 * stops permanently, because a hint you have already read five times is noise.
 */

const KEYS: Array<[string, string]> = [
  ["W / S", "Throttle"],
  ["A / D", "Steer left / right"],
  ["↑↓", "Pitch"],
  ["←→", "Roll"],
  ["Space", "Afterburner"]
];

/** Flights after which the player is no longer a first-time pilot. */
const COACHED_FLIGHTS = 3;
/** Seconds the key legend stays up if the player has not moved the stick. */
const LEGEND_SECONDS = 11;
/** A hint stays up this long, and cannot repeat for this long afterwards. */
const HINT_SECONDS = 3.2;
const HINT_COOLDOWN_SECONDS = 9;

export function FlightOnboarding(): JSX.Element | null {
  const phase = useGameStore((state) => state.phase);
  const paused = useGameStore((state) => state.paused);
  const zenActive = useGameStore((state) => state.zenFlight.active);
  const flightsFlown = useGameStore((state) => state.flightsFlown);
  const hud = useGameStore((state) => state.hud);

  const [legendVisible, setLegendVisible] = useState(true);
  const [hint, setHint] = useState<Hint | null>(null);
  const hintUntil = useRef(0);
  const lastHintAt = useRef<Record<string, number>>({});

  const coaching = useMemo(() => flightsFlown <= COACHED_FLIGHTS, [flightsFlown]);
  const flying = phase === "flying" && !paused && !zenActive;

  // The legend times out — or leaves early once the aircraft has clearly been
  // manoeuvred, which is a better signal than any timer that the player has
  // understood it.
  useEffect(() => {
    if (!flying || !coaching) return undefined;
    setLegendVisible(true);
    const timer = window.setTimeout(() => setLegendVisible(false), LEGEND_SECONDS * 1000);
    return () => window.clearTimeout(timer);
  }, [flying, coaching]);

  useEffect(() => {
    if (!legendVisible) return;
    if (Math.abs(hud.roll) > 18 || Math.abs(hud.pitch) > 14) setLegendVisible(false);
  }, [hud.roll, hud.pitch, legendVisible]);

  useEffect(() => {
    if (!flying || !coaching) {
      setHint(null);
      return;
    }
    const now = performance.now() / 1000;
    if (now < hintUntil.current) return;

    const candidate = coachingFor(hud);
    if (!candidate) {
      setHint(null);
      return;
    }
    const last = lastHintAt.current[candidate.id] ?? -Infinity;
    if (now - last < HINT_COOLDOWN_SECONDS) return;
    lastHintAt.current[candidate.id] = now;
    hintUntil.current = now + HINT_SECONDS;
    setHint(candidate);
  }, [hud, flying, coaching]);

  if (!flying) return null;
  if (!legendVisible && !hint) return null;

  return (
    <div className="onboarding" aria-live="polite">
      {hint ? (
        <div className="onboarding__hint" data-tone={hint.tone} key={hint.id}>
          {hint.text}
        </div>
      ) : null}
      {legendVisible ? (
        <div className="onboarding__keys">
          {KEYS.map(([key, action]) => (
            <span className="onboarding__key" key={key}>
              <kbd>{key}</kbd>
              {action}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
