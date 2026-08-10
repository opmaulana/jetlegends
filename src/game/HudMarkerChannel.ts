/**
 * The one HUD symbol that is not allowed to run at HUD rate.
 *
 * ## Why this exists at all
 *
 * Everything else on the HUD is a *number*. Airspeed, altitude, fuel, heading —
 * a reading that changes twelve times a second is indistinguishable from one
 * that changes a hundred and twenty times a second, because the eye cannot read
 * digits faster than that anyway. So `Game` publishes the whole HUD snapshot on
 * a 0.08 s timer and React re-renders it at ~12.5 Hz, which is the right answer
 * for text and the reason the HUD costs nothing.
 *
 * The flight path marker is not a number. It is a symbol pinned to a *place in
 * the world*, and the camera underneath it is redrawn every rendered frame. A
 * marker republished on a wall-clock timer therefore beats against the frame
 * rate: it holds still for six frames while the scene moves under it, then jumps
 * to catch up. At 120 fps that is a symbol standing still for 48 ms and then
 * stepping — which reads as the marker juddering across a perfectly smooth
 * world, and is exactly the artefact this channel removes.
 *
 * ## Why it is not simply published into the store more often
 *
 * Because the store is React state. Pushing the marker at 120 Hz through
 * `updateHud` would re-render the *entire* HUD tree — every readout, every
 * ribbon, every warning caption — a hundred and twenty times a second to move
 * one `<div>` a pixel and a half. That trades a visual artefact for a
 * substantial and permanent frame cost, on the main thread, during flight.
 *
 * So the position takes a separate, deliberately narrow path:
 *
 * ```
 *   physics velocity ──► ScreenProjection ──► this channel ──► element.style
 *                        (every render frame)                  (no React)
 * ```
 *
 * The marker's *appearance* — whether it is diverged, what the divergence label
 * says — stays on the ordinary 12.5 Hz store path, because that genuinely is a
 * number and it genuinely does not need to be faster.
 *
 * ## The contract
 *
 * One publisher (`Game`), at most one subscriber (`FlightPathMarker`), no
 * allocation on the publish path, and a value that is *pushed straight at the
 * DOM node* rather than stored and reconciled. If nothing has subscribed the
 * publish is a couple of field writes and a null check.
 *
 * Offsets are in CSS pixels from the centre of the viewport, because that is
 * what a `translate3d` can consume without provoking layout — a `left`/`top`
 * in percent would reflow the HUD subtree on every rendered frame and hand back
 * most of what this is here to save.
 */

/** Where the marker should be drawn this frame. */
export interface MarkerPlacement {
  /** CSS pixels right of viewport centre. */
  offsetX: number;
  /** CSS pixels below viewport centre. */
  offsetY: number;
  visible: boolean;
}

/**
 * The element being driven, and the last placement pushed at it.
 *
 * Module state rather than a class instance, because there is exactly one HUD
 * and threading a handle from `Game` through React's tree to one leaf component
 * would be more machinery than the thing it carries.
 */
let node: HTMLElement | null = null;
let lastX = Number.NaN;
let lastY = Number.NaN;
let lastVisible: boolean | null = null;

/** The most recent placement, so a late subscriber paints correctly at once. */
const latest: MarkerPlacement = { offsetX: 0, offsetY: 0, visible: false };

function paint(): void {
  if (!node) return;
  // Skip the write when nothing moved. A parked aircraft, a paused game and a
  // menu frame all republish the same placement, and a style write that changes
  // nothing still dirties the element.
  if (latest.visible !== lastVisible) {
    lastVisible = latest.visible;
    node.style.visibility = latest.visible ? "visible" : "hidden";
  }
  if (!latest.visible) return;
  if (latest.offsetX === lastX && latest.offsetY === lastY) return;
  lastX = latest.offsetX;
  lastY = latest.offsetY;
  // Sub-pixel offsets are kept: the compositor honours them, and rounding here
  // would reintroduce a one-pixel step exactly where this channel exists to
  // remove one. The trailing translate re-centres the symbol on the point, the
  // job the stylesheet's own `translate(-50%, -50%)` used to do.
  node.style.transform =
    `translate3d(${latest.offsetX}px, ${latest.offsetY}px, 0) translate(-50%, -50%)`;
}

/**
 * Publish this frame's placement. Called once per *rendered* frame.
 *
 * Allocation-free and safe to call with no subscriber attached.
 */
export function publishFlightPathMarker(
  offsetX: number,
  offsetY: number,
  visible: boolean
): void {
  latest.offsetX = Number.isFinite(offsetX) ? offsetX : 0;
  latest.offsetY = Number.isFinite(offsetY) ? offsetY : 0;
  latest.visible = visible;
  paint();
}

/**
 * Attach the element the channel drives, or `null` to detach.
 *
 * Returned placement state is reset on attach so a remount — a mode change, a
 * React refresh — repaints from scratch rather than trusting cached values that
 * belonged to an element no longer in the document.
 */
export function bindFlightPathMarker(element: HTMLElement | null): void {
  node = element;
  lastX = Number.NaN;
  lastY = Number.NaN;
  lastVisible = null;
  paint();
}

/** The last published placement. Read by telemetry; never mutated by callers. */
export function currentFlightPathMarker(): Readonly<MarkerPlacement> {
  return latest;
}
