import { useGameStore } from "../game/store";

export function PauseMenu(): JSX.Element {
  const setPaused = useGameStore((state) => state.setPaused);
  const returnToMenu = useGameStore((state) => state.returnToMenu);
  const setPanel = useGameStore((state) => state.setPanel);
  const stuntPoints = useGameStore((state) => state.stuntPoints);
  const stuntsLogged = useGameStore((state) => state.stuntsLogged);

  return (
    <div className="overlay">
      <section className="panel" style={{ maxWidth: 520 }}>
        <header className="panel__head">
          <h2 className="panel__title">Paused</h2>
        </header>

        <div className="menu__stats" style={{ marginBottom: 24 }}>
          <div className="menu__stat">
            <b>{stuntPoints.toLocaleString()}</b>
            <span>Style points</span>
          </div>
          <div className="menu__stat">
            <b>{stuntsLogged.length}</b>
            <span>Maneuvers flown</span>
          </div>
        </div>

        {stuntsLogged.length > 0 ? (
          <p className="field__hint" style={{ marginBottom: 22 }}>
            Logged: {stuntsLogged.join(" · ")}
          </p>
        ) : (
          <p className="field__hint" style={{ marginBottom: 22 }}>
            No maneuvers logged yet — hold Space and pull for your first Cobra.
          </p>
        )}

        <div className="menu__actions">
          <button className="btn btn--primary" onClick={() => setPaused(false)}>
            Resume
          </button>
          <button className="btn" onClick={() => setPanel("settings")}>
            Settings
          </button>
          <button className="btn" onClick={() => setPanel("airports")}>
            Airports & destination
          </button>
          <button className="btn" onClick={() => setPanel("controls")}>
            Controls
          </button>
          <button className="btn" onClick={returnToMenu}>
            Main menu
          </button>
        </div>
      </section>
    </div>
  );
}
