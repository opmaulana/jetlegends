export type AircraftCategory =
  | "Fighter Jets"
  | "Commercial Airliners"
  | "Spy / Recon Jets"
  | "Bombers"
  | "Cargo Planes"
  | "Support / Special Aircraft";

export type AircraftTag =
  | "stealth"
  | "airliner"
  | "cargo"
  | "tanker"
  | "helicopter"
  | "bomber"
  | "spy"
  | "support"
  | "modern"
  | "classic"
  | "training";

export interface AircraftSpec {
  id: string;
  displayName: string;
  category: AircraftCategory;
  role: string;
  speed: number;
  acceleration: number;
  turnRate: number;
  pitchRate: number;
  health: number;
  fuel: number;
  ammo: number;
  missiles: number;
  takeoffSpeed: number;
  scale: number;
  /**
   * Optional glTF model served from `public/`. When present it replaces the
   * procedural mesh and is rigged from its own animation; see AircraftModel.
   * Everything without one keeps the procedural build.
   */
  model?: string;
  color: string;
  tags: AircraftTag[];
  description: string;
  difficulty: 1 | 2 | 3 | 4 | 5;
  unlockCondition: string;
  passengers?: number;
  cargoLoad?: string;
}

export function hasAircraftTag(spec: AircraftSpec, tag: AircraftTag): boolean {
  return spec.tags.includes(tag);
}
