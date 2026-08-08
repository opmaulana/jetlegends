import { create } from "zustand";
import { persist } from "zustand/middleware";
import { aircraft } from "../data/aircraft";
import { SAVE_KEY } from "../utils/constants";
import type { AirportCatalogEntry } from "../data/AirportCatalog";

export type QualityPreset = "low" | "medium" | "high" | "ultra";
export type UiPanel = "none" | "hangar" | "airports" | "settings" | "controls";
export type GamePhase = "menu" | "flying";

/** "auto" lets the weather director roam; anything else pins a preset. */
export type WeatherChoice = "auto" | "clear" | "fair" | "cloudy" | "mist" | "rain" | "storm";

export interface GameSettings {
  quality: QualityPreset;
  volume: number;
  muted: boolean;
  /** Fly-by-wire envelope protection. */
  assist: boolean;
  autoLevel: boolean;
  infiniteFuel: boolean;
  /** When off, a bad arrival bounces instead of wrecking the aircraft. */
  crashesEnabled: boolean;
  /** Start each flight on the runway rather than already airborne. */
  startOnRunway: boolean;
  shadows: boolean;
  pixelRatioCap: number;
  /** Advance the day/night cycle automatically. */
  dayCycle: boolean;
  /** Time of day used when the cycle is paused, 0..1. */
  timeOfDay: number;
  weather: WeatherChoice;
  worldSeed: number;
}

/** Everything the in-flight HUD renders. Updated on a fixed interval. */
export interface HudSnapshot {
  /** m/s */
  speed: number;
  altitude: number;
  /** Height above the terrain directly below. */
  radarAltitude: number;
  throttle: number;
  fuel: number;
  /** Compass heading in degrees, 0..360. */
  heading: number;
  /** Degrees. */
  pitch: number;
  /** Degrees. */
  roll: number;
  verticalSpeed: number;
  gForce: number;
  /** Angle of attack, degrees. */
  alpha: number;
  stalled: boolean;
  directLaw: boolean;
  gearDown: boolean;
  landed: boolean;
  boost: boolean;
  /** 0..1 afterburner spool state. */
  afterburner: number;
  crashed: boolean;
  /** Set briefly after a touchdown so the HUD can grade it. */
  landingReport: string;
  fps: number;
  clock: string;
  weatherLabel: string;
  /** Prevailing wind, e.g. "270° / 18 kt". */
  windLabel: string;
  aircraftName: string;
  cameraMode: string;
  /** Deepest terrain zoom being drawn, and the elevation source feeding it. */
  terrainZoom: number;
  terrainTiles: number;
  terrainProvider: string;
  terrainSurfaceReady: number;
  terrainSurfaceLoading: number;
  terrainQueued: number;
  terrainBuilding: number;

  // ── Geospatial, Space & Navigation Telemetry ──────────────────────────────
  latFormatted: string;
  lonFormatted: string;
  mach: number;
  atmosphericRegime: string;
  rcsActive: boolean;
  reentryGlow: number;
  navDestination: string;
  navDistanceNM: number;
  localizerDev: number;
  glideslopeDev: number;
}

export interface StuntToast {
  id: number;
  name: string;
  flavour: string;
  points: number;
}

export interface AirportLoadingState {
  active: boolean;
  iata: string;
  name: string;
  stage: string;
  detail: string;
  progress: number;
}

interface GameState {
  phase: GamePhase;
  selectedAircraftId: string;
  paused: boolean;
  panel: UiPanel;
  hud: HudSnapshot;
  settings: GameSettings;
  stunt: StuntToast | null;
  stuntPoints: number;
  /** Names of stunts pulled off at least once, for the flight journal. */
  stuntsLogged: string[];
  airportCommand: {
    nonce: number;
    kind: "takeoff" | "destination";
    airport: AirportCatalogEntry;
  } | null;
  airportLoading: AirportLoadingState;

  startFlight: () => void;
  returnToMenu: () => void;
  setSelectedAircraft: (id: string) => void;
  setPaused: (paused: boolean) => void;
  togglePause: () => void;
  setPanel: (panel: UiPanel) => void;
  updateHud: (hud: Partial<HudSnapshot>) => void;
  updateSettings: (settings: Partial<GameSettings>) => void;
  awardStunt: (name: string, flavour: string, points: number) => void;
  clearStunt: () => void;
  resetProgress: () => void;
  requestAirportAction: (kind: "takeoff" | "destination", airport: AirportCatalogEntry) => void;
  updateAirportLoading: (loading: Partial<AirportLoadingState>) => void;
  finishAirportLoading: () => void;
}

const defaultHud: HudSnapshot = {
  speed: 0,
  altitude: 0,
  radarAltitude: 0,
  throttle: 0,
  fuel: 100,
  heading: 180,
  pitch: 0,
  roll: 0,
  verticalSpeed: 0,
  gForce: 1,
  alpha: 0,
  stalled: false,
  directLaw: false,
  gearDown: true,
  landed: true,
  boost: false,
  afterburner: 0,
  crashed: false,
  landingReport: "",
  fps: 0,
  terrainZoom: -1,
  terrainTiles: 0,
  terrainProvider: "",
  terrainSurfaceReady: 0,
  terrainSurfaceLoading: 0,
  terrainQueued: 0,
  terrainBuilding: 0,
  clock: "07:40",
  weatherLabel: "Clear",
  windLabel: "000° / 0 kt",
  aircraftName: aircraft[0].displayName,
  cameraMode: "Chase",
  latFormatted: "40°38'28.7\" N",
  lonFormatted: "73°46'41.2\" W",
  mach: 0,
  atmosphericRegime: "TROPOSPHERE",
  rcsActive: false,
  reentryGlow: 0,
  navDestination: "KJFK",
  navDistanceNM: 0,
  localizerDev: 0,
  glideslopeDev: 0
};

const defaultSettings: GameSettings = {
  quality: "high",
  volume: 0.7,
  muted: false,
  assist: true,
  autoLevel: true,
  infiniteFuel: true,
  crashesEnabled: true,
  startOnRunway: true,
  shadows: true,
  pixelRatioCap: 2,
  dayCycle: true,
  timeOfDay: 0.32,
  weather: "auto",
  worldSeed: 42_007
};

let stuntCounter = 0;
let airportCommandCounter = 0;

export const useGameStore = create<GameState>()(
  persist(
    (set) => ({
      phase: "menu",
      selectedAircraftId: aircraft[0].id,
      paused: false,
      panel: "none",
      hud: defaultHud,
      settings: defaultSettings,
      stunt: null,
      stuntPoints: 0,
      stuntsLogged: [],
      airportCommand: null,
      airportLoading: {
        active: false,
        iata: "",
        name: "",
        stage: "",
        detail: "",
        progress: 0
      },

      startFlight: () => set({ phase: "flying", panel: "none", paused: false }),
      returnToMenu: () => set({ phase: "menu", panel: "none", paused: false }),
      setSelectedAircraft: (id) => set({ selectedAircraftId: id }),
      setPaused: (paused) => set({ paused }),
      togglePause: () => set((state) => ({ paused: !state.paused })),
      setPanel: (panel) => set({ panel }),
      updateHud: (hud) => set((state) => ({ hud: { ...state.hud, ...hud } })),
      updateSettings: (settings) =>
        set((state) => ({ settings: { ...state.settings, ...settings } })),
      awardStunt: (name, flavour, points) =>
        set((state) => {
          stuntCounter += 1;
          return {
            stunt: { id: stuntCounter, name, flavour, points },
            stuntPoints: state.stuntPoints + points,
            stuntsLogged: state.stuntsLogged.includes(name)
              ? state.stuntsLogged
              : [...state.stuntsLogged, name]
          };
        }),
      clearStunt: () => set({ stunt: null }),
      resetProgress: () => set({ stuntPoints: 0, stuntsLogged: [], settings: defaultSettings }),
      requestAirportAction: (kind, airport) => {
        airportCommandCounter += 1;
        set({
          airportCommand: { nonce: airportCommandCounter, kind, airport },
          airportLoading: kind === "takeoff"
            ? {
                active: true,
                iata: airport.iata,
                name: airport.name,
                stage: "Preparing destination",
                detail: "Reading airport and runway engineering data",
                progress: 0.03
              }
            : {
                active: false,
                iata: "",
                name: "",
                stage: "",
                detail: "",
                progress: 0
              }
        });
      },
      updateAirportLoading: (loading) =>
        set((state) => ({ airportLoading: { ...state.airportLoading, ...loading } })),
      finishAirportLoading: () =>
        set((state) => ({ airportLoading: { ...state.airportLoading, active: false, progress: 1 } }))
    }),
    {
      name: SAVE_KEY,
      // Bump whenever the persisted shape changes. Discard stale cached states.
      version: 3,
      migrate: () => ({}) as Partial<GameState>,
      // Only durable preferences and progress are persisted — never the live
      // phase/HUD, or a reload would drop the player straight into a stale
      // flight with a frozen HUD.
      partialize: (state) => ({
        selectedAircraftId: state.selectedAircraftId,
        settings: state.settings,
        stuntPoints: state.stuntPoints,
        stuntsLogged: state.stuntsLogged
      }),
      // Guard against a partial or hand-edited save: always fill gaps in
      // `settings` from the defaults rather than trusting what was stored.
      merge: (persisted, current) => {
        const saved = (persisted ?? {}) as Partial<GameState>;
        return {
          ...current,
          ...saved,
          settings: { ...defaultSettings, ...(saved.settings ?? {}) }
        };
      }
    }
  )
);
