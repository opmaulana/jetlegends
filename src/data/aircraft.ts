import type { AircraftCategory, AircraftSpec, AircraftTag } from "../aircraft/AircraftData";

interface LegacyAircraft {
  name: string;
  category: string;
  role: string;
  color: string;
  max: number;
  accel: number;
  turn: number;
  pitch: number;
  hp: number;
  fuel: number;
  ammo: number;
  missiles: number;
  takeoff: number;
  scale: number;
  /** Optional glTF served from `public/`, replacing the procedural mesh. */
  model?: string;
  tags?: AircraftTag[];
  passengers?: number;
  cargoLoad?: string;
}

const legacyAircraft: LegacyAircraft[] = [
  {
    name: "F-14 Tomcat",
    category: "Fighter Jets",
    role: "Heavy missile fighter",
    color: "#79c7ff",
    max: 3.8,
    accel: 0.012,
    turn: 0.014,
    pitch: 0.011,
    hp: 150,
    fuel: 100,
    ammo: 520,
    missiles: 6,
    takeoff: 1.9,
    scale: 1.1,
    tags: ["modern"]
  },
  {
    name: "F-16 Fighting Falcon",
    category: "Fighter Jets",
    role: "Agile multirole fighter",
    color: "#66ffb7",
    max: 4,
    accel: 0.0145,
    turn: 0.018,
    pitch: 0.014,
    hp: 120,
    fuel: 96,
    ammo: 460,
    missiles: 5,
    takeoff: 1.7,
    scale: 0.92,
    tags: ["modern", "training"]
  },
  {
    name: "F-22 Raptor",
    category: "Fighter Jets",
    role: "Elite stealth air dominance",
    color: "#d8e4ee",
    max: 4.55,
    accel: 0.0205,
    turn: 0.019,
    pitch: 0.015,
    hp: 160,
    fuel: 105,
    ammo: 560,
    missiles: 8,
    takeoff: 1.65,
    scale: 1,
    model: "/models/f22_raptor.glb",
    tags: ["stealth", "modern"]
  },
  {
    name: "A-10 Thunderbolt II",
    category: "Fighter Jets",
    role: "Ground-attack cannon aircraft",
    color: "#9aa08f",
    max: 2.85,
    accel: 0.0095,
    turn: 0.012,
    pitch: 0.01,
    hp: 210,
    fuel: 112,
    ammo: 900,
    missiles: 5,
    takeoff: 2,
    scale: 1.15,
    tags: ["modern"]
  },
  {
    name: "Spitfire Mk IX",
    category: "Fighter Jets",
    role: "Classic agile fighter",
    color: "#7fa586",
    max: 3.05,
    accel: 0.011,
    turn: 0.018,
    pitch: 0.013,
    hp: 108,
    fuel: 90,
    ammo: 500,
    missiles: 2,
    takeoff: 1.6,
    scale: 0.86,
    tags: ["classic"]
  },
  {
    name: "Airbus A380 Passenger Jet",
    category: "Commercial Airliners",
    role: "Heavy passenger airliner",
    color: "#f4f8ff",
    max: 2.35,
    accel: 0.0048,
    turn: 0.0048,
    pitch: 0.0052,
    hp: 420,
    fuel: 230,
    ammo: 0,
    missiles: 0,
    takeoff: 2.05,
    scale: 1.85,
    tags: ["airliner"],
    passengers: 520
  },
  {
    name: "Boeing 787 Dreamliner",
    category: "Commercial Airliners",
    role: "Efficient long-range airliner",
    color: "#f3fbff",
    max: 2.48,
    accel: 0.0058,
    turn: 0.0057,
    pitch: 0.0057,
    hp: 360,
    fuel: 205,
    ammo: 0,
    missiles: 0,
    takeoff: 1.98,
    scale: 1.46,
    tags: ["airliner", "modern"],
    passengers: 296
  },
  {
    name: "Concorde Supersonic",
    category: "Commercial Airliners",
    role: "Supersonic passenger jet",
    color: "#ffffff",
    max: 3.25,
    accel: 0.008,
    turn: 0.0065,
    pitch: 0.006,
    hp: 300,
    fuel: 205,
    ammo: 0,
    missiles: 0,
    takeoff: 2.25,
    scale: 1.35,
    tags: ["airliner", "classic"],
    passengers: 100
  },
  {
    name: "SR-71 Blackbird",
    category: "Spy / Recon Jets",
    role: "High-speed strategic reconnaissance",
    color: "#101418",
    max: 5,
    accel: 0.012,
    turn: 0.006,
    pitch: 0.007,
    hp: 190,
    fuel: 170,
    ammo: 0,
    missiles: 0,
    takeoff: 2.4,
    scale: 1.45,
    tags: ["spy", "modern"]
  },
  {
    name: "E-3 Sentry AWACS",
    category: "Spy / Recon Jets",
    role: "Airborne radar command aircraft",
    color: "#dce7ee",
    max: 2.2,
    accel: 0.005,
    turn: 0.0047,
    pitch: 0.005,
    hp: 360,
    fuel: 220,
    ammo: 0,
    missiles: 0,
    takeoff: 2.15,
    scale: 1.6,
    tags: ["spy", "airliner"],
    passengers: 30
  },
  {
    name: "MQ-9 Reaper",
    category: "Spy / Recon Jets",
    role: "Recon drone with strike ability",
    color: "#bec8d1",
    max: 1.85,
    accel: 0.006,
    turn: 0.008,
    pitch: 0.007,
    hp: 110,
    fuel: 120,
    ammo: 200,
    missiles: 4,
    takeoff: 1.5,
    scale: 0.72,
    tags: ["spy"]
  },
  {
    name: "B-52 Stratofortress",
    category: "Bombers",
    role: "Strategic bomber",
    color: "#8f9693",
    max: 2.35,
    accel: 0.0046,
    turn: 0.0038,
    pitch: 0.004,
    hp: 520,
    fuel: 260,
    ammo: 1100,
    missiles: 8,
    takeoff: 2.5,
    scale: 2.05,
    tags: ["bomber", "classic"]
  },
  {
    name: "B-2 Spirit",
    category: "Bombers",
    role: "Stealth flying-wing bomber",
    color: "#202832",
    max: 2.75,
    accel: 0.006,
    turn: 0.0045,
    pitch: 0.0048,
    hp: 460,
    fuel: 240,
    ammo: 0,
    missiles: 10,
    takeoff: 2.35,
    scale: 1.85,
    tags: ["bomber", "stealth"]
  },
  {
    name: "Su-34 Fullback",
    category: "Bombers",
    role: "Modern strike bomber",
    color: "#88aacf",
    max: 2.85,
    accel: 0.0075,
    turn: 0.0075,
    pitch: 0.007,
    hp: 320,
    fuel: 175,
    ammo: 660,
    missiles: 7,
    takeoff: 1.95,
    scale: 1.25,
    tags: ["bomber", "modern"]
  },
  {
    name: "C-130 Hercules",
    category: "Cargo Planes",
    role: "Tactical cargo transport",
    color: "#8fa08f",
    max: 2,
    accel: 0.0055,
    turn: 0.0058,
    pitch: 0.0054,
    hp: 360,
    fuel: 190,
    ammo: 0,
    missiles: 0,
    takeoff: 1.85,
    scale: 1.45,
    tags: ["cargo"],
    cargoLoad: "20 tons"
  },
  {
    name: "C-17 Globemaster III",
    category: "Cargo Planes",
    role: "Strategic airlift cargo aircraft",
    color: "#b4bfc7",
    max: 2.15,
    accel: 0.005,
    turn: 0.0046,
    pitch: 0.0048,
    hp: 430,
    fuel: 235,
    ammo: 0,
    missiles: 0,
    takeoff: 2.1,
    scale: 1.75,
    tags: ["cargo", "modern"],
    cargoLoad: "77 tons"
  },
  {
    name: "A330 Beluga XL",
    category: "Cargo Planes",
    role: "Oversized cargo transport",
    color: "#ffffff",
    max: 2.1,
    accel: 0.0047,
    turn: 0.0044,
    pitch: 0.0044,
    hp: 390,
    fuel: 220,
    ammo: 0,
    missiles: 0,
    takeoff: 2.22,
    scale: 1.82,
    tags: ["cargo", "airliner"],
    cargoLoad: "51 tons"
  },
  {
    name: "Rescue Helicopter",
    category: "Support / Special Aircraft",
    role: "VTOL rescue and patrol helicopter",
    color: "#4da3ff",
    max: 1.45,
    accel: 0.02,
    turn: 0.026,
    pitch: 0.01,
    hp: 170,
    fuel: 125,
    ammo: 180,
    missiles: 0,
    takeoff: 0.2,
    scale: 1,
    tags: ["helicopter", "training"],
    passengers: 6
  },
  {
    name: "Aerial Refueler Tanker",
    category: "Support / Special Aircraft",
    role: "Support tanker and refueler",
    color: "#dfe7f0",
    max: 2.85,
    accel: 0.0085,
    turn: 0.0085,
    pitch: 0.0085,
    hp: 240,
    fuel: 150,
    ammo: 0,
    missiles: 0,
    takeoff: 2.15,
    scale: 1.22,
    tags: ["tanker", "support" as AircraftTag]
  }
];

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function descriptionFor(aircraft: LegacyAircraft): string {
  if (aircraft.tags?.includes("airliner")) {
    return "A gentle giant for learning smooth climbs, wide turns, and passenger route missions.";
  }
  if (aircraft.tags?.includes("cargo")) {
    return "A powerful hauler for Cargo Captain missions where careful takeoffs matter.";
  }
  if (aircraft.tags?.includes("spy")) {
    return "A smart recon aircraft for Discovery Flight photo missions and high-altitude exploring.";
  }
  if (aircraft.tags?.includes("helicopter")) {
    return "A rescue hero that can hover, land almost anywhere, and teach vertical flight.";
  }
  if (aircraft.tags?.includes("bomber")) {
    return "A big, steady aircraft with lots of health, built here as a friendly arcade challenge plane.";
  }
  return "A fast academy jet for takeoff practice, sky races, and kid-safe ace challenges.";
}

function difficultyFor(aircraft: LegacyAircraft): AircraftSpec["difficulty"] {
  if (aircraft.tags?.includes("training")) return 1;
  if (aircraft.tags?.includes("airliner") || aircraft.tags?.includes("cargo")) return 2;
  if (aircraft.max > 4.2 || aircraft.tags?.includes("stealth")) return 4;
  if (aircraft.tags?.includes("bomber")) return 3;
  return 2;
}

export const aircraft: AircraftSpec[] = legacyAircraft.map((item) => ({
  id: slugify(item.name),
  displayName: item.name,
  category: item.category as AircraftCategory,
  role: item.role,
  speed: Math.round(item.max * 92),
  acceleration: Math.round(item.accel * 11500),
  turnRate: Math.round(item.turn * 9200) / 100,
  pitchRate: Math.round(item.pitch * 9600) / 100,
  health: item.hp,
  fuel: item.fuel,
  ammo: item.ammo,
  missiles: item.missiles,
  takeoffSpeed: Math.round(item.takeoff * 66),
  scale: item.scale,
  model: item.model,
  color: item.color,
  tags: item.tags ?? [],
  description: descriptionFor(item),
  difficulty: difficultyFor(item),
  unlockCondition: item.tags?.includes("stealth")
    ? "Complete Ace Challenge Level 2"
    : item.tags?.includes("bomber")
      ? "Complete Airport Academy"
      : "Available in the academy hangar",
  passengers: item.passengers,
  cargoLoad: item.cargoLoad
}));

export const aircraftCategories = Array.from(new Set(aircraft.map((item) => item.category)));

export function getAircraftById(id: string): AircraftSpec {
  return aircraft.find((item) => item.id === id) ?? aircraft[0];
}
