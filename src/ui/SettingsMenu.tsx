import { X } from "lucide-react";
import type { ControlLawMode } from "../aircraft/FlyByWire";
import { useGameStore, type QualityPreset } from "../game/store";
import type { FrameRateTarget } from "../game/AdaptiveQuality";

const QUALITY: QualityPreset[] = ["low", "medium", "high", "ultra"];
const FRAME_RATE_TARGETS: readonly FrameRateTarget[] = [
  "auto",
  60,
  90,
  120,
  144,
  "unlimited"
];

/**
 * The two laws a player chooses between.
 *
 * Direct is deliberately absent. It is a *momentary* mode held on Shift, not a
 * setting: an aircraft left parked in it has no auto-trim, no protections and a
 * divergent airframe, which reads as the game being broken rather than as the
 * player having chosen something. Pinning it on permanently remains available
 * through the development telemetry panel, where the person switching it on
 * knows exactly what they are asking for.
 */
const CONTROL_LAWS: Array<[ControlLawMode, string]> = [
  ["assisted", "Assisted"],
  ["realistic", "Realistic"]
];

/**
 * One line each, because the difference between these is the whole feel of the
 * aircraft and a player should not have to fly all three to find out.
 */
const CONTROL_LAW_HINT: Record<ControlLawMode, string> = {
  assisted:
    "Roll commands a rate and the bank you leave is the bank you keep. Pitch, trim and rudder look after themselves, and alpha and G are protected. Hold Shift for a momentary Direct override.",
  realistic:
    "The same fly-by-wire loops with the gameplay assistance removed: higher limits, weaker protection, no auto-trim, no departure recovery.",
  direct:
    "Stick position is surface deflection. Departures, spins and the Cobra are all available, and all yours."
};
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
            <div className="field__label">World source</div>
            <span className="field__hint">
              Hybrid keeps Cesium terrain, water and OSM buildings and swaps only the
              imagery for Google 2D satellite. Google 3D uses ion asset 2275207 and reloads
              the world with a higher GPU/network cost.
            </span>
          </div>
          <div className="segmented">
            <button
              data-active={settings.worldSource === "cesium-standard"}
              onClick={() => updateSettings({ worldSource: "cesium-standard" })}
            >
              Cesium
            </button>
            <button
              data-active={settings.worldSource === "hybrid"}
              disabled={!import.meta.env.VITE_CESIUM_ION_TOKEN?.trim()}
              onClick={() => updateSettings({ worldSource: "hybrid" })}
            >
              Hybrid
            </button>
            <button
              data-active={settings.worldSource === "google-photorealistic"}
              disabled={!import.meta.env.VITE_CESIUM_ION_TOKEN?.trim()}
              onClick={() => updateSettings({ worldSource: "google-photorealistic" })}
            >
              Google 3D
            </button>
          </div>
        </div>

        <div className="field">
          <div>
            <div className="field__label">Frame rate target</div>
            <span className="field__hint">
              Auto follows the display and adapts visual work. This never changes flight physics.
            </span>
          </div>
          <div className="segmented">
            {FRAME_RATE_TARGETS.map((target) => (
              <button
                key={target}
                data-active={(settings.frameRateTarget ?? "auto") === target}
                onClick={() => updateSettings({ frameRateTarget: target })}
              >
                {typeof target === "number" ? target : target === "auto" ? "Auto" : "Unlimited"}
              </button>
            ))}
          </div>
        </div>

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
              Current Open-Meteo cloud, rain, visibility and wind observations follow the aircraft worldwide.
            </span>
          </div>
          <div className="liveWeatherBadge"><i /> Live actual</div>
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
            <div className="field__label">Control law</div>
            <span className="field__hint">{CONTROL_LAW_HINT[settings.controlLaw]}</span>
          </div>
          <div className="segmented">
            {CONTROL_LAWS.map(([law, label]) => (
              <button
                key={law}
                data-active={settings.controlLaw === law}
                onClick={() => updateSettings({ controlLaw: law })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="field">
          <div>
            <div className="field__label">Bank protection</div>
            <span className="field__hint">
              Any bank up to about 55° is held when you let go. On, the aircraft will not roll
              past its limit and eases a steeper bank back to that band. Off, steep bank is only
              resisted, so a full deflection still rolls all the way round.
            </span>
          </div>
          <Toggle
            label="Bank protection"
            on={settings.envelopeProtection}
            onChange={(value) => updateSettings({ envelopeProtection: value })}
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
            <div className="field__label">Live air traffic</div>
            <span className="field__hint">
              Real aircraft from the OpenSky Network fly their actual routes around you. Your
              active runway stays clear while you take off and land.
            </span>
          </div>
          <Toggle
            label="Live air traffic"
            on={settings.liveTraffic}
            onChange={(value) => updateSettings({ liveTraffic: value })}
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
          <div>
            <div className="field__label">Render layers (F6)</div>
            <span className="field__hint">
              Switch individual layers off in flight — base map, Overture city, OSM buildings,
              building tiers, road detail, night lighting, water — and watch fps, Cesium commands
              and triangles respond. Draw only: streaming and semantics keep running.
            </span>
          </div>
          <Toggle
            label="Render layers"
            on={settings.renderLayersPanel}
            onChange={(value) => updateSettings({ renderLayersPanel: value })}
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
