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
    id: "nyc",
    name: "Lower Manhattan (New York)",
    description: "Semantic civilization and metropolitan LOD acceptance corridor",
    // Centred on the checked-in RoadGraph/building QA extract so browser
    // descent captures exercise the semantic renderers, not just nearby tiles.
    coord: { latitude: 40.713, longitude: -74.006, altitude: 11_846 }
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
    id: "mississippi",
    name: "Lower Mississippi River (Louisiana)",
    description: "Production HydroRIVERS and HydroLAKES acceptance corridor",
    coord: { latitude: 30.45, longitude: -91.19, altitude: 1_500 }
  },
  {
    id: "tokyo",
    name: "Central Tokyo (Japan)",
    description: "Dense low/mid-rise semantic stress region",
    coord: { latitude: 35.69, longitude: 139.76, altitude: 610 }
  },
  {
    id: "dubai",
    name: "Central Dubai (UAE)",
    description: "Supertall clusters, motorways and sparse urban gaps",
    coord: { latitude: 25.21, longitude: 55.28, altitude: 610 }
  },
  {
    id: "mumbai",
    name: "South Mumbai (India)",
    description: "Dense irregular coastal morphology",
    coord: { latitude: 18.96, longitude: 72.85, altitude: 610 }
  },
  {
    id: "london",
    name: "Central London (United Kingdom)",
    description: "Non-grid roads, irregular blocks and pitched roofs",
    coord: { latitude: 51.52, longitude: -0.12, altitude: 610 }
  },
  {
    id: "setagaya",
    name: "Setagaya (Tokyo suburb)",
    description: "Dense small-building suburb",
    coord: { latitude: 35.65, longitude: 139.64, altitude: 300 }
  },
  {
    id: "marfa",
    name: "Marfa (Texas)",
    description: "Small desert town",
    coord: { latitude: 30.305, longitude: -104.025, altitude: 250 }
  },
  {
    id: "zermatt",
    name: "Zermatt (Switzerland)",
    description: "Mountain settlement and pitched-roof QA",
    coord: { latitude: 46.02, longitude: 7.745, altitude: 350 }
  },
  {
    id: "rotterdam_port",
    name: "Port of Rotterdam (Netherlands)",
    description: "Industrial port and coastal infrastructure",
    coord: { latitude: 51.91, longitude: 4.39, altitude: 400 }
  },
  {
    id: "atlantic_shelf",
    name: "North Atlantic Continental Shelf",
    description: "Bathymetry shelf and open-water performance acceptance",
    coord: { latitude: 40.0, longitude: -70.0, altitude: 500 }
  },
  {
    id: "atlantic_deep",
    name: "North Atlantic Abyssal Plain",
    description: "Deep-ocean bathymetry and local wave acceptance",
    coord: { latitude: 35.0, longitude: -45.0, altitude: 500 }
  },
  {
    id: "greenland",
    name: "Greenland Ice Sheet",
    description: "Polar ice cap and high-latitude tundra",
    coord: { latitude: 71.7069, longitude: -42.6043, altitude: 3200 }
  }
];
