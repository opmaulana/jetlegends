/** Pure release gates shared by the runtime-world materializer and unit tests. */

export const MATERIALIZATION_STATE_VERSION = 2;

export function normalizeMaterializationState(value) {
  const canonical = value?.canonical && typeof value.canonical === "object" ? value.canonical : {};
  if (value?.formatVersion === MATERIALIZATION_STATE_VERSION) {
    return {
      formatVersion: MATERIALIZATION_STATE_VERSION,
      units: value.units && typeof value.units === "object" ? value.units : {},
      canonical
    };
  }
  // V1 marked a unit verified before overlap conflicts were known. Preserve
  // canonical object evidence, but force every unit through the corrected gate.
  return { formatVersion: MATERIALIZATION_STATE_VERSION, units: {}, canonical };
}

export function canSkipMaterializationUnit(state, unitName) {
  const unit = state?.units?.[unitName];
  return (
    state?.formatVersion === MATERIALIZATION_STATE_VERSION &&
    unit?.verified === true &&
    (!Array.isArray(unit.errors) || unit.errors.length === 0)
  );
}

export function recordMaterializationUnit(state, unitName, summary, errors) {
  const normalizedErrors = [...new Set(errors.map(String))].sort();
  state.units[unitName] = {
    ...summary,
    verified: normalizedErrors.length === 0,
    errors: normalizedErrors
  };
  return state.units[unitName];
}

export function unverifiedMaterializationUnits(state, unitNames) {
  return unitNames.filter((name) => !canSkipMaterializationUnit(state, name));
}

export function publishedMaterializationDisposition({ manifestExists, force, state, unitNames }) {
  if (!manifestExists) return "writable";
  const unverified = unverifiedMaterializationUnits(state, unitNames);
  if (force || unverified.length > 0) {
    throw new Error(
      "Refusing to mutate a published immutable revision; use a new compiler revision or output root."
    );
  }
  return "sealed";
}

export function requiresCertifiedDigest(compilerVersion, certifiedCompilerVersion, kind) {
  // U1 changes building semantics only. Roads remain certified c1 bytes even in
  // a c2 revision, so weakening their oracle would hide an unrelated regression.
  return compilerVersion === certifiedCompilerVersion || kind === "roads";
}

function materializedFootprintIsValid(geometry) {
  const validOuter = (ring) => {
    if (!Array.isArray(ring) || ring.length < 3) return false;
    if (
      !ring.every(
        (coordinate) =>
          Array.isArray(coordinate) &&
          Number.isFinite(Number(coordinate[0])) &&
          Number.isFinite(Number(coordinate[1]))
      )
    ) {
      return false;
    }
    const first = ring[0];
    const last = ring.at(-1);
    return first[0] === last[0] && first[1] === last[1] ? ring.length >= 4 : ring.length + 1 >= 4;
  };
  const validPolygon = (coordinates) =>
    Array.isArray(coordinates) && coordinates.length > 0 && validOuter(coordinates[0]);
  if (geometry?.type === "Polygon") return validPolygon(geometry.coordinates);
  if (geometry?.type === "MultiPolygon") {
    return Array.isArray(geometry.coordinates) && geometry.coordinates.some(validPolygon);
  }
  return false;
}

export function assertMaterializedEnvelope(envelope, { compilerVersion, kind }) {
  const compiledBuildings = compilerVersion === "c2" && kind === "buildings";
  if (compiledBuildings) {
    if (envelope?.urbanCompilerVersion !== "u1" || envelope?.urbanMode !== "compiled-basic") {
      throw new Error("C2 building tile is missing the canonical u1/compiled-basic marker.");
    }
    const currentTile = `${envelope.address?.z}/${envelope.address?.x}/${envelope.address?.y}`;
    for (const feature of envelope.features ?? []) {
      if (
        feature?.urban?.descriptorVersion !== 1 ||
        !materializedFootprintIsValid(feature?.geometry) ||
        typeof feature?.authoritative !== "boolean" ||
        typeof feature?.authorityTile !== "string" ||
        !feature.authorityTile ||
        feature.authoritative !== (feature.authorityTile === currentTile)
      ) {
        throw new Error(`C2 building ${String(feature?.id ?? "<missing-id>")} is incomplete.`);
      }
      for (const part of feature.parts ?? []) {
        if (!materializedFootprintIsValid(part?.geometry)) {
          throw new Error(`C2 building part ${String(part?.id ?? "<missing-id>")} is incomplete.`);
        }
      }
    }
    return;
  }
  if (envelope?.urbanCompilerVersion !== undefined || envelope?.urbanMode !== undefined) {
    throw new Error(`${compilerVersion} ${kind} tile unexpectedly carries compiled-urban markers.`);
  }
}

export function canPublishMaterialization({
  state,
  unitNames,
  failures,
  canonicalObjects,
  expectedObjects,
  roads,
  buildings,
  addresses,
  networkAttempts
}) {
  return (
    failures.length === 0 &&
    unverifiedMaterializationUnits(state, unitNames).length === 0 &&
    canonicalObjects === expectedObjects &&
    roads === buildings &&
    roads === addresses &&
    networkAttempts === 0
  );
}
