export function stableUrbanSeed(value: string): number;
export function urbanChannelSeed(sourceId: string, channel: string): number;
export function urbanUnit(seed: number): number;
export function urbanDistrictSeed(
  longitude: number,
  latitude: number,
  cellDegrees?: number
): number;
