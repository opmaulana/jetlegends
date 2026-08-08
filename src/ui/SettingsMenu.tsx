import { X } from "lucide-react";
import { useGameStore, type QualityPreset, type WeatherChoice } from "../game/store";

const QUALITY: QualityPreset[] = ["low", "medium", "high", "ultra"];
const WEATHER: Array<{ id: WeatherChoice; label: string }> = [
  { id: "auto", label: "Auto" },
  { id: "clear", label: "Clear" },
  { id: "fair", label: "Fair" },
  { id: "cloudy", label: "Cloud" },
  { id: "mist", label: "Mist" },
  { id: "rain", label: "Rain" },
  { id: "storm", label: "Storm" }
];

function Toggle({
  label,
  on,
  onChange
}: {
  label: string;
  on: boolean;
  onChange: (value: boolean) => void;
}): JSX.Element {
  return (
    <button
      className="switch"
      data-on={on}
      onClick={() => onChange(!on)}
      aria-label={label}
      aria-pressed={on}
    />
  );
}

export function SettingsMenu(): JSX.Element {
  const settings = useGameStore((state) => state.settings);
  const updateSettings = useGameStore((state) => state.updateSettings);
  const setPanel = useGameStore((state) => state.setPanel);

  return (
    <div className="overlay" onClick={() => setPanel("none")}>
      <section className="panel" onClick={(event) => event.stopPropagation()}>
        <header className="panel__head">
          <h2 className="panel__title">Settings</h2>
          <button className="panel__close" onClick={() => setPanel("none")} aria-label="Close">
            <X size={16} />
          </button>
        </header>

        <div className="field">
          <div>
            <div className="field__label">Graphics quality</div>
            <span className="field__hint">
              Higher settings add bloom, antialiasing and sharper shadows.
            </span>
          </div>
          <div className="segmented">
            {QUALITY.map((preset) => (
              <button
                key={preset}
                data-active={settings.quality === preset}
                onClick={() => updateSettings({ quality: preset })}
              >
                {preset}
              </button>
            ))}
          </div>
        </div>

        <div className="field">
          <div>
            <div className="field__label">Weather</div>
            <span className="field__hint">
              Auto lets the sky roam between clear, cloud, mist, rain and thunderstorms.
            </span>
          </div>
          <div className="segmented">
            {WEATHER.map((option) => (
              <button
                key={option.id}
                data-active={settings.weather === option.id}
                onClick={() => updateSettings({ weather: option.id })}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        <div className="field">
          <div>
            <div className="field__label">Day / night cycle</div>
            <span className="field__hint">A full day passes every eight minutes.</span>
          </div>
          <Toggle
            label="Day / night cycle"
            on={settings.dayCycle}
            onChange={(value) => updateSettings({ dayCycle: value })}
          />
        </div>

        {!settings.dayCycle ? (
          <div className="field">
            <div>
              <div className="field__label">Time of day</div>
              <span className="field__hint">
                {formatClock(settings.timeOfDay)} — sunrise is 06:00, sunset 18:00.
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={1}
              step={0.005}
              value={settings.timeOfDay}
              onChange={(event) => updateSettings({ timeOfDay: Number(event.target.value) })}
            />
          </div>
        ) : null}

        <div className="field">
          <div>
            <div className="field__label">Flight assist</div>
            <span className="field__hint">
              On enables stability and envelope protection. Off is persistent full-manual Direct
              Law; hold Shift for a temporary override while assist is on.
            </span>
          </div>
          <Toggle
            label="Flight assist"
            on={settings.assist}
            onChange={(value) => updateSettings({ assist: value })}
          />
        </div>

        <div className="field">
          <div>
            <div className="field__label">Auto level</div>
            <span className="field__hint">Gently rolls the wings level when you let go.</span>
          </div>
          <Toggle
            label="Auto level"
            on={settings.autoLevel}
            onChange={(value) => updateSettings({ autoLevel: value })}
          />
        </div>

        <div className="field">
          <div>
            <div className="field__label">Crash damage</div>
            <span className="field__hint">
              Fly into the ground, land too hard or arrive with the gear up and the aircraft is
              lost. Turn this off and a bad arrival simply bounces.
            </span>
          </div>
          <Toggle
            label="Crash damage"
            on={settings.crashesEnabled}
            onChange={(value) => updateSettings({ crashesEnabled: value })}
          />
        </div>

        <div className="field">
          <div>
            <div className="field__label">Start on the runway</div>
            <span className="field__hint">
              Begin each flight parked at the airfield for a full takeoff roll, instead of already
              airborne.
            </span>
          </div>
          <Toggle
            label="Start on the runway"
            on={settings.startOnRunway}
            onChange={(value) => updateSettings({ startOnRunway: value })}
          />
        </div>

        <div className="field">
          <div>
            <div className="field__label">Unlimited fuel</div>
            <span className="field__hint">On by default — Zen Flight has no fail state.</span>
          </div>
          <Toggle
            label="Unlimited fuel"
            on={settings.infiniteFuel}
            onChange={(value) => updateSettings({ infiniteFuel: value })}
          />
        </div>

        <div className="field">
          <div className="field__label">Shadows</div>
          <Toggle
            label="Shadows"
            on={settings.shadows}
            onChange={(value) => updateSettings({ shadows: value })}
          />
        </div>

        <div className="field">
          <div className="field__label">Volume</div>
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={settings.muted ? 0 : settings.volume}
            onChange={(event) =>
              updateSettings({ volume: Number(event.target.value), muted: false })
            }
          />
        </div>
      </section>
    </div>
  );
}

function formatClock(timeOfDay: number): string {
  const minutes = Math.floor(timeOfDay * 24 * 60);
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}
