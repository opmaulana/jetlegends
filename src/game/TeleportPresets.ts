import type { GeodeticCoord } from "../world/GeoCoordinates";

export interface TeleportPreset {
  id: string;
  name: string;
  description: string;
  coord: GeodeticCoord;
}

export const TELEPORT_PRESETS: TeleportPreset[] = [
  {
    id: "jfk",
    name: "JFK International (New York)",
    description: "Coastal lowland airfield near Atlantic shoreline",
    coord: { latitude: 40.6413, longitude: -73.7781, altitude: 500 }
  },
  {
    id: "everest",
    name: "Mount Everest (Himalayas)",
    description: "Extreme high-altitude alpine terrain",
    coord: { latitude: 27.9881, longitude: 86.925, altitude: 9500 }
  },
  {
    id: "lukla",
    name: "Tenzing-Hillary Airport (Lukla)",
    description: "Short sloped mountain runway with valley departure on runway 24",
    coord: { latitude: 27.686768, longitude: 86.729479, altitude: 3_000 }
  },
  {
    id: "grand_canyon",
    name: "Grand Canyon (Arizona)",
    description: "Deep desert canyon and mesa topography",
    coord: { latitude: 36.1069, longitude: -112.1129, altitude: 2500 }
  },
  {
    id: "alps",
    name: "Swiss Alps (Matterhorn)",
    description: "Steep glaciated mountain ranges",
    coord: { latitude: 45.9763, longitude: 7.6586, altitude: 4800 }
  },
  {
    id: "sahara",
    name: "Sahara Desert (Erg Chebbi)",
    description: "Rolling sand dunes and desert basins",
    coord: { latitude: 31.1, longitude: -3.9667, altitude: 1200 }
  },
  {
    id: "amazon",
    name: "Amazon Basin (Rio Negro)",
    description: "Lowland rainforest and trunk-river drainage",
    coord: { latitude: -3.1, longitude: -60.0, altitude: 1500 }
  },
  {
    id: "tokyo",
    name: "Tokyo Bay (Japan)",
    description: "Metropolitan coastal island archipelago",
    coord: { latitude: 35.6762, longitude: 139.6503, altitude: 800 }
  },
  {
    id: "greenland",
    name: "Greenland Ice Sheet",
    description: "Polar ice cap and high-latitude tundra",
    coord: { latitude: 71.7069, longitude: -42.6043, altitude: 3200 }
  }
];
