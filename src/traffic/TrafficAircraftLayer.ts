import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { TrafficEntityView } from "./TrafficSystem";
import {
  TrafficMetadataResolver,
  type TrafficCategory
} from "./TrafficMetadataResolver";
import {
  TRAFFIC_ASSETS,
  detailForDistance,
  groundOffsetFor,
  lifeSizeScale,
  simplifyMaterials,
  type TrafficDetail
} from "./TrafficAssetLibrary";
import {
  applyLivery,
  isolateMaterials,
  liveryFor,
  liveryForOperator
} from "./AirlineLiveries";

/**
 * Draws live traffic as real aircraft.
 *
 * ## What this replaces, and what it deliberately does not
 *
 * The old layer drew every aeroplane in the sky as a capsule with a box through
 * it. That is what changes here — and *only* that. Everything upstream stays
 * exactly as it was: the provider still owns fetching and backoff, the traffic
 * system still owns dead reckoning, interpolation, staleness and the
 * runway-exclusivity rule. Those parts were already correctly separated and
 * working, and the fastest way to break live traffic would have been to rewrite
 * them while changing how it looks.
 *
 * So this class knows how to pose and draw an aircraft, and nothing else.
 *
 * ## Why the models are pooled by category rather than per aircraft
 *
 * There are three models and up to several dozen aircraft. Cloning a GLB per
 * contact would mean dozens of copies of the same geometry, dozens of draw
 * calls, and a hitch every time an aeroplane came into range. Instead each
 * category keeps a small pool of posed clones that are reused frame to frame;
 * geometry and textures are shared by reference, so a second 747 costs a matrix
 * update rather than a load.
 *
 * Anything beyond the far LOD band is drawn by the instanced impostor layer
 * instead, which is a single draw call for the whole distant sky.
 */

export interface TrafficAircraftLayerOptions {
  /** Hard cap on full-detail models on screen at once. */
  maxDetailed?: number;
  loader?: GLTFLoader;
}

interface CategoryAssets {
  /** The loaded source model, cloned per visible aircraft. */
  source: THREE.Object3D | null;
  simplified: THREE.Object3D | null;
  /** Reusable posed clones. */
  pool: THREE.Object3D[];
  loading: boolean;
  scale: number;
  /**
   * Metres from the model's origin down to its lowest point, after scaling.
   *
   * Source models put their origin wherever the author felt like — the belly,
   * the wing root, the centre of the bounding box. Lifting by this puts the
   * wheels on the surface instead of the origin, which is the difference between
   * a parked aeroplane and one sunk to its wings or floating above the apron.
   */
  groundOffset: number;
}

/** Body axes: the source models are normalised to face +Z on load. */
const MODEL_FORWARD = new THREE.Vector3(0, 0, 1);

export class TrafficAircraftLayer {
  readonly group = new THREE.Group();

  private readonly loader: GLTFLoader;
  private readonly maxDetailed: number;
  /**
   * Terrain elevation at a point, metres MSL.
   *
   * Injected because the layer has no business knowing about the world's
   * elevation providers, and because tests need to place traffic on a known
   * surface without one. Returns null when the elevation is not known yet, in
   * which case a grounded aircraft is simply not drawn rather than being guessed
   * into the air.
   */
  private groundElevationAt: ((lat: number, lon: number) => number | null) | null = null;
  private readonly assets: Record<TrafficCategory, CategoryAssets>;
  private readonly active: THREE.Object3D[] = [];

  private readonly position = new THREE.Vector3();
  private readonly ahead = new THREE.Vector3();
  private readonly up = new THREE.Vector3();
  private readonly quaternion = new THREE.Quaternion();
  private readonly bankAxis = new THREE.Vector3();
  private readonly pitchAxis = new THREE.Vector3();
  private readonly matrix = new THREE.Matrix4();

  constructor(
    private readonly metadata: TrafficMetadataResolver,
    options: TrafficAircraftLayerOptions = {}
  ) {
    this.loader = options.loader ?? new GLTFLoader();
    this.maxDetailed = options.maxDetailed ?? 14;
    this.assets = {
      boeing: emptyAssets(),
      airbus: emptyAssets(),
      private: emptyAssets()
    };
  }

  /** Supply the terrain sampler used to seat grounded traffic. */
  setGroundSampler(sampler: (lat: number, lon: number) => number | null): void {
    this.groundElevationAt = sampler;
  }

  /**
   * Pose every aircraft close enough to be worth drawing as a model.
   *
   * @param entities Live traffic views, from `TrafficSystem.collect`.
   * @param project Geodetic → render-local; see `FloatingOrigin`.
   * @param cameraPosition Render-local camera, for the distance bands.
   * @returns The entities *not* drawn here, for the impostor layer to take.
   */
  update(
    entities: readonly TrafficEntityView[],
    project: (
      geo: { latitude: number; longitude: number; altitude: number },
      target: THREE.Vector3
    ) => THREE.Vector3,
    cameraPosition: THREE.Vector3,
    distant: TrafficEntityView[] = []
  ): TrafficEntityView[] {
    distant.length = 0;
    for (const object of this.active) object.visible = false;

    // Nearest first, so the detail budget is spent where it is most visible
    // rather than on whichever aircraft happened to be first in the map.
    const candidates = entities
      .filter((entity) => !entity.suppressed)
      .map((entity) => {
        project(
          {
            latitude: entity.latitudeDeg,
            longitude: entity.longitudeDeg,
            altitude: entity.altitudeMeters
          },
          this.position
        );
        return { entity, distance: this.position.distanceTo(cameraPosition) };
      })
      .sort((a, b) => a.distance - b.distance);

    let drawn = 0;
    for (const { entity, distance } of candidates) {
      const detail: TrafficDetail = detailForDistance(distance);
      if (detail === "impostor" || drawn >= this.maxDetailed) {
        distant.push(entity);
        continue;
      }

      const category = this.metadata.resolve(entity.id).category;
      const model = this.acquire(category, detail);
      if (!model) {
        // Still loading. Draw it as an impostor rather than as nothing, so an
        // aircraft never pops out of existence while its model arrives.
        distant.push(entity);
        continue;
      }

      // Operator colours, from the one piece of operator identity a state
      // vector reliably carries: the callsign prefix. Unknown operators stay
      // neutral rather than being guessed — a wrong livery is worse than none.
      // This is a no-op when the pooled clone already wears the right scheme.
      applyLivery(model, liveryForOperator(entity.callsign));

      this.pose(model, entity, this.assets[category].groundOffset, project);
      model.visible = true;
      drawn += 1;
    }

    return distant;
  }

  /**
   * Place and orient one aircraft.
   *
   * Heading comes from the reported track, and pitch and bank from the inferred
   * attitude — see `TrafficAttitude`. Applying them in that order matters: bank
   * is a rotation about the aircraft's own longitudinal axis, so it has to be
   * composed after the aircraft is already pointing where it is going, not
   * before.
   */
  private pose(
    model: THREE.Object3D,
    entity: TrafficEntityView,
    groundOffset: number,
    project: (
      geo: { latitude: number; longitude: number; altitude: number },
      target: THREE.Vector3
    ) => THREE.Vector3
  ): void {
    const altitude = this.altitudeFor(entity, groundOffset);
    project(
      {
        latitude: entity.latitudeDeg,
        longitude: entity.longitudeDeg,
        altitude
      },
      this.position
    );

    // A point along the ground track, re-projected, so the heading stays correct
    // in whatever tangent frame the floating origin currently uses.
    const headingRad = (entity.headingDeg * Math.PI) / 180;
    const aheadMeters = 500;
    project(
      {
        latitude: entity.latitudeDeg + (Math.cos(headingRad) * aheadMeters) / 111_320,
        longitude:
          entity.longitudeDeg
          + (Math.sin(headingRad) * aheadMeters)
            / (111_320 * Math.max(0.05, Math.cos((entity.latitudeDeg * Math.PI) / 180))),
        altitude
      },
      this.ahead
    );

    model.position.copy(this.position);

    // ── Which way is up ──────────────────────────────────────────────────────
    // Render-local space is a local ENU tangent frame — east on +X, **up on
    // +Y**, north on +Z — so "up" is simply the world Y axis. It is emphatically
    // not the normalised position vector: that is an ENU *offset* from the
    // floating origin to this aircraft, which is very nearly horizontal, and
    // using it here pointed every contact in an arbitrary direction. It is what
    // produced aircraft standing on their tails over the runway.
    this.up.set(0, 1, 0);

    // `Matrix4.lookAt` is the *camera* convention: it aims -Z at the target.
    // These models face +Z, which is why `Object3D.lookAt` swaps eye and target
    // for anything that is not a camera. Match that, or every aircraft flies
    // backwards along its own track.
    this.matrix.lookAt(this.ahead, this.position, this.up);
    this.quaternion.setFromRotationMatrix(this.matrix);

    // Pitch about the wing axis, bank about the longitudinal axis — both in the
    // aircraft's own frame, which is what makes a climbing turn look like one.
    // Negated: the pitch axis is the right wing, and by the right-hand rule a
    // positive rotation about it takes +Y toward +Z — nose *down*. Positive
    // pitch has to raise the nose.
    this.pitchAxis.set(1, 0, 0).applyQuaternion(this.quaternion);
    this.quaternion.premultiply(
      new THREE.Quaternion().setFromAxisAngle(this.pitchAxis, -entity.pitchRad)
    );
    this.bankAxis.copy(MODEL_FORWARD).applyQuaternion(this.quaternion);
    this.quaternion.premultiply(
      new THREE.Quaternion().setFromAxisAngle(this.bankAxis, -entity.bankRad)
    );

    model.quaternion.copy(this.quaternion);
  }

  /**
   * Where this aircraft actually sits, metres MSL.
   *
   * An aircraft on the ground is on the ground: its altitude is the elevation of
   * the surface underneath it, plus whatever it takes to stand the model on its
   * wheels rather than bury its belly. The feed's own altitude is not usable for
   * this — it is normally absent for grounded traffic, and even when present it
   * is a barometric or GNSS figure that has no relationship to the terrain mesh
   * being rendered, so trusting it leaves parked aeroplanes hovering a few
   * metres over the apron.
   *
   * Airborne aircraft keep their reported altitude, which is the one thing the
   * feed is genuinely good at.
   */
  private altitudeFor(entity: TrafficEntityView, groundOffset: number): number {
    if (!entity.onGround && entity.altitudeReported) return entity.altitudeMeters;

    const ground = this.groundElevationAt?.(entity.latitudeDeg, entity.longitudeDeg);
    if (ground === null || ground === undefined) {
      // Unknown surface. Fall back to the reported altitude if there is one and
      // the aircraft is flying; otherwise leave it where the feed put it rather
      // than inventing a height.
      return entity.altitudeReported ? entity.altitudeMeters : 0;
    }
    return ground + groundOffset;
  }

  /** Take a posed clone from the pool, loading the category if necessary. */
  private acquire(category: TrafficCategory, detail: TrafficDetail): THREE.Object3D | null {
    const assets = this.assets[category];
    if (!assets.source) {
      this.load(category);
      return null;
    }

    // Reuse the first hidden clone, or grow the pool.
    const free = assets.pool.find((object) => !object.visible);
    if (free) {
      swapDetail(free, detail);
      return free;
    }

    const template = detail === "full" ? assets.source : assets.simplified ?? assets.source;
    const clone = template.clone(true);
    // Before this clone is ever tinted: `clone(true)` shares materials, so an
    // operator's colours applied to it would repaint every aircraft in the
    // family. See `isolateMaterials`.
    isolateMaterials(clone);
    clone.scale.setScalar(assets.scale);
    clone.userData.detail = detail;
    assets.pool.push(clone);
    this.active.push(clone);
    this.group.add(clone);
    return clone;
  }

  private load(category: TrafficCategory): void {
    const assets = this.assets[category];
    if (assets.loading) return;
    assets.loading = true;
    const descriptor = TRAFFIC_ASSETS[category];
    this.loader.load(
      descriptor.url,
      (gltf) => {
        const model = gltf.scene;
        assets.scale = lifeSizeScale(model, descriptor.wingspanMeters);
        assets.groundOffset = groundOffsetFor(model, assets.scale);
        liveryFor(category, model);
        assets.source = model;
        const simplified = model.clone(true);
        simplifyMaterials(simplified);
        assets.simplified = simplified;
        assets.loading = false;
      },
      undefined,
      () => {
        // A model that will not load must not take live traffic down with it —
        // the aircraft simply stays an impostor.
        assets.loading = false;
      }
    );
  }

  dispose(): void {
    for (const object of this.active) this.group.remove(object);
    this.active.length = 0;
    for (const category of Object.keys(this.assets) as TrafficCategory[]) {
      this.assets[category] = emptyAssets();
    }
  }
}

function emptyAssets(): CategoryAssets {
  return { source: null, simplified: null, pool: [], loading: false, scale: 1, groundOffset: 0 };
}

/** Cheap detail swap — the clone already holds both, so this is a flag. */
function swapDetail(object: THREE.Object3D, detail: TrafficDetail): void {
  object.userData.detail = detail;
  object.castShadow = detail === "full";
}
