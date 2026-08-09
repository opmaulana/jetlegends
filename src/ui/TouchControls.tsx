import { useEffect, useRef, useState } from "react";
import { useGameStore } from "../game/store";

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
 */
export function TouchControls(): JSX.Element | null {
  const phase = useGameStore((state) => state.phase);
  const [isTouch, setIsTouch] = useState(false);
  const stickRef = useRef<HTMLDivElement | null>(null);
  const [knob, setKnob] = useState({ x: 0, y: 0 });

  useEffect(() => {
    setIsTouch(window.matchMedia("(pointer: coarse)").matches);
  }, []);

  if (!isTouch || phase !== "flying") return null;

  const handleMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const element = stickRef.current;
    if (!element) return;
    const bounds = element.getBoundingClientRect();
    const radius = bounds.width / 2;
    let dx = (event.clientX - (bounds.left + radius)) / radius;
    let dy = (event.clientY - (bounds.top + radius)) / radius;
    const length = Math.hypot(dx, dy);
    if (length > 1) {
      dx /= length;
      dy /= length;
    }
    setKnob({ x: dx * radius * 0.55, y: dy * radius * 0.55 });
    emitStick(dx, dy);
  };

  const release = () => {
    setKnob({ x: 0, y: 0 });
    emitStick(0, 0);
  };

  return (
    <div className="touch">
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
