import { useEffect, useState } from "react";

const HINTS = [
  "Hold Space to unlock the flight envelope",
  "Pull hard at speed to fly Pugachev's Cobra",
  "Press C to change camera",
  "The weather rolls in on its own — wait for a storm",
  "Press R to start a fresh flight anywhere",
  "There is no way to lose. Just fly."
];

/** Full-screen loader shown while the world builds its first frame. */
export function LoadingScreen(): JSX.Element {
  const [hint, setHint] = useState(0);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setHint((current) => (current + 1) % HINTS.length);
    }, 2600);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <div className="loading">
      <div className="loading__inner">
        <div className="loading__mark">Jet Legends</div>
        <h1 className="loading__title">
          Zen <strong>Flight</strong>
        </h1>
        <p className="loading__sub">Building the world</p>
        <div className="loading__bar">
          <span />
        </div>
        <p className="loading__hint">{HINTS[hint]}</p>
      </div>
    </div>
  );
}
