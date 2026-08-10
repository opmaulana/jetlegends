import { useEffect, useRef, useState } from "react";
import { useGameStore } from "../game/store";
import { UI_POINTER_ATTRIBUTE } from "../game/InputManager";
import { shapeVirtualStick, type VirtualStickReading } from "../aircraft/VirtualStick";

type TouchAction =
  | "throttleUp"
  | "throttleDown"
  | "afterburner"
  | "direct"
  | "gear"
  | "camera"
  | "shockwave"
  | "pause";

function emitStick(x: number, y: number): void {
  window.dispatchEvent(new CustomEvent("jla-touch-stick", { detail: { x, y } }));
}

function emitAction(action: TouchAction, pressed: boolean): void {
  window.dispatchEvent(new CustomEvent("jla-touch-action", { detail: { action, pressed } }));
}

const BUTTONS: Array<[TouchAction, string]> = [
  ["throttleUp", "Thr +"],
  ["throttleDown", "Thr −"],
  ["afterburner", "Burner"],
  ["shockwave", "Boom"],
  ["direct", "Direct"],
  ["camera", "View"],
  ["pause", "Menu"]
];

/**
 * On-screen stick and buttons for touch devices. Rendered only when the browser
 * reports a coarse pointer, so it never appears on desktop.
 *
 * ## A stick, not four buttons wearing a circle
 *
 * The thumb's offset goes through `shapeVirtualStick`, which is the same
 * radial deadzone, radial clamp and expo curve a physical stick would have. So
 * direction comes from the vector angle and authority from the radius, both
 * continuous — "37 % roll and 62 % pull" is as reachable as any cardinal push,
 * and there is no eight-way quantisation anywhere in the path.
 *
 * ## Ownership
 *
 * The whole overlay is marked `data-jl-ui` and the stick takes a pointer
 * capture on press. Between them, a thumb that starts on the stick is never
 * offered to the camera, and a thumb that starts on open sky is never offered
 * to the stick — see `PointerLookRouter`. That is what lets one finger fly
 * while another looks around.
 */
export function TouchControls(): JSX.Element | null {
  const phase = useGameStore((state) => state.phase);
  const [isTouch, setIsTouch] = useState(false);
  const stickRef = useRef<HTMLDivElement | null>(null);
  const [knob, setKnob] = useState({ x: 0, y: 0 });
  // Reused between events so a dragging thumb allocates nothing per frame.
  const readingRef = useRef<VirtualStickReading>({
    x: 0,
    y: 0,
    magnitude: 0,
    angle: 0,
    active: false
  });

  useEffect(() => {
    setIsTouch(window.matchMedia("(pointer: coarse)").matches);
  }, []);

  if (!isTouch || phase !== "flying") return null;

  const handleMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const element = stickRef.current;
    if (!element) return;
    const bounds = element.getBoundingClientRect();
    const radius = bounds.width / 2;
    const dx = (event.clientX - (bounds.left + radius)) / radius;
    const dy = (event.clientY - (bounds.top + radius)) / radius;
    const reading = shapeVirtualStick(dx, dy, undefined, readingRef.current);
    // The knob is drawn from the *shaped* reading, so what the player sees is
    // what the aircraft was told — a knob that tracks the raw thumb while the
    // deadzone silently eats the command is a control that appears to lie.
    setKnob({ x: reading.x * radius * 0.55, y: reading.y * radius * 0.55 });
    emitStick(reading.x, reading.y);
  };

  const release = () => {
    setKnob({ x: 0, y: 0 });
    emitStick(0, 0);
  };

  return (
    <div className="touch" {...{ [UI_POINTER_ATTRIBUTE]: "" }}>
      <div
        className="touch__stick"
        ref={stickRef}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          handleMove(event);
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) handleMove(event);
        }}
        onPointerUp={release}
        onPointerCancel={release}
      >
        <div
          className="touch__knob"
          style={{ transform: `translate(${knob.x}px, ${knob.y}px)` }}
        />
      </div>

      <div className="touch__buttons">
        {BUTTONS.map(([action, label]) => (
          <button
            key={action}
            className="touch__btn"
            onPointerDown={() => emitAction(action, true)}
            onPointerUp={() => emitAction(action, false)}
            onPointerCancel={() => emitAction(action, false)}
            onPointerLeave={() => emitAction(action, false)}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}
