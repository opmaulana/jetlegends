import { useEffect, useMemo } from "react";
import { useGameStore } from "../game/store";
import {
  RENDER_LAYER_DEFINITIONS,
  RENDER_LAYER_GROUPS,
  defaultRenderLayers,
  disabledRenderLayers,
  renderLayersAllEnabled,
  type RenderLayerGroup,
  type RenderLayerId
} from "../game/RenderLayers";

/**
 * Live render-layer switchboard.
 *
 * Every switch is subtractive and takes effect on the next frame, so a layer's draw cost can be
 * attributed by watching the readout while flying rather than by rebuilding with a different
 * isolation arm. Semantics, streaming and admission keep running throughout: what a toggle
 * removes is the DRAW, which is why the frame delta is attributable to that layer alone.
 */
export function RenderLayersPanel(): JSX.Element | null {
  const open = useGameStore((state) => state.settings.renderLayersPanel);
  const layers = useGameStore((state) => state.settings.renderLayers);
  const updateSettings = useGameStore((state) => state.updateSettings);
  const hud = useGameStore((state) => state.hud);
  const telemetry = useGameStore((state) => state.telemetry);

  const grouped = useMemo(() => {
    const map = new Map<RenderLayerGroup, typeof RENDER_LAYER_DEFINITIONS>();
    for (const group of RENDER_LAYER_GROUPS) {
      map.set(
        group,
        RENDER_LAYER_DEFINITIONS.filter(
          (definition) => definition.group === group
        ) as unknown as typeof RENDER_LAYER_DEFINITIONS
      );
    }
    return map;
  }, []);

  // F6 toggles the panel. Deliberately not gated on `import.meta.env.DEV`: attributing a
  // layer's cost is a thing to do while actually flying, including in a shipped build.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.code !== "F6") return;
      event.preventDefault();
      updateSettings({
        renderLayersPanel: !useGameStore.getState().settings.renderLayersPanel
      });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [updateSettings]);

  if (!open) return null;

  const setLayer = (id: RenderLayerId, value: boolean): void => {
    updateSettings({ renderLayers: { ...layers, [id]: value } });
  };
  const setGroup = (group: RenderLayerGroup, value: boolean): void => {
    const next = { ...layers };
    for (const definition of RENDER_LAYER_DEFINITIONS) {
      if (definition.group === group) next[definition.id] = value;
    }
    updateSettings({ renderLayers: next });
  };

  const off = disabledRenderLayers(layers);
  const civilization = telemetry?.civilization;

  return (
    <section
      className="layerPanel"
      aria-label="Render layers"
      // The flight controls listen on window. Without this, a focused checkbox would swallow
      // Space as "toggle layer" instead of afterburner - and worse, every game keypress would
      // flip whichever control happened to hold focus.
      onKeyDown={(event) => event.stopPropagation()}
      onKeyUp={(event) => event.stopPropagation()}
    >
      <header className="layerPanel__head">
        <strong>Render layers</strong>
        <button type="button" onClick={() => updateSettings({ renderLayersPanel: false })}>
          close
        </button>
      </header>

      {/*
        The attribution readout. Toggle a layer, watch these move.

        Two different kinds of number, kept visually apart because confusing them is the easy
        mistake here.

        DRAWN (fps / cmds / prims) is what a toggle actually changes. Hiding a layer withholds
        its draw while its geometry stays streamed in, so these are the honest per-layer
        attribution signals.

        RESIDENT (city / road / osm triangles, chunks, bldgs) is what is loaded, and barely moves
        when a layer is hidden - that is the point of a draw-only switch, not a bug. Note also
        that the Overture city is GPU-instanced, so thousands of buildings share one small
        prototype mesh, and `osm` is the OSM 3D Tileset's own selected-triangle statistic rather
        than a scene total.
      */}
      <div className="layerPanel__meters">
        <span>
          fps <b>{hud.fps}</b>
        </span>
        <span>
          cmds <b>{civilization ? civilization.cesiumCommands : "—"}</b>
        </span>
        <span>
          prims <b>{civilization ? civilization.cesiumPrimitives : "—"}</b>
        </span>
        <span>
          chunks <b>{civilization ? civilization.buildingChunksResident : "—"}</b>
        </span>
        <span title="Resident Overture city triangles, GPU instancing expanded">
          city△ <b>{civilization ? civilization.buildingTriangles.toLocaleString() : "—"}</b>
        </span>
        <span title="Road raster tiles painted by the world workers">
          roads <b>{civilization ? civilization.roadRasterPainted.toLocaleString() : "—"}</b>
        </span>
        <span title="Street lamps and vehicle lights in the GPU light field">
          lights{" "}
          <b>
            {civilization
              ? (civilization.roadLightInstances + civilization.trafficInstances).toLocaleString()
              : "—"}
          </b>
        </span>
        <span title="Cesium OSM Buildings tileset, selected triangles">
          osm△ <b>{civilization ? civilization.cesiumTriangles.toLocaleString() : "—"}</b>
        </span>
        <span title="Resident Overture building identities">
          bldgs <b>{civilization ? civilization.proceduralBuildings.toLocaleString() : "—"}</b>
        </span>
      </div>

      <div className="layerPanel__legend">
        <em>drawn: fps · cmds · prims — resident: △ · chunks · roads · lights · bldgs</em>
      </div>

      {/*
        Overture layers only have something to switch off where a compiled world revision
        actually covers the ground. Outside that footprint they are live but empty, which reads
        exactly like a broken toggle - so say so instead of leaving the pilot to guess.
      */}
      {civilization && layers.overtureBuildings && civilization.proceduralBuildings === 0 ? (
        <div className="layerPanel__warn">
          No Overture data here. The compiled world covers its own corridor only — fly there to
          exercise the Overture and building-detail layers.
        </div>
      ) : null}

      <div className="layerPanel__status">
        {renderLayersAllEnabled(layers) ? (
          <em>All layers on — shipping visual.</em>
        ) : (
          <em>{off.length} layer(s) hidden. Draw only; streaming still runs.</em>
        )}
      </div>

      {RENDER_LAYER_GROUPS.map((group) => {
        const definitions = grouped.get(group) ?? [];
        const allOn = definitions.every((definition) => layers[definition.id]);
        return (
          <div className="layerPanel__group" key={group}>
            <div className="layerPanel__groupHead">
              <span>{group}</span>
              <button
                type="button"
                onClick={(event) => {
                  setGroup(group, !allOn);
                  event.currentTarget.blur();
                }}
              >
                {allOn ? "none" : "all"}
              </button>
            </div>
            {definitions.map((definition) => (
              <label className="layerPanel__row" key={definition.id} title={definition.hint}>
                <input
                  type="checkbox"
                  checked={layers[definition.id]}
                  onChange={(event) => {
                    setLayer(definition.id, event.target.checked);
                    // Hand focus straight back to the flight, so the next keypress flies the
                    // aeroplane rather than re-toggling this row.
                    event.target.blur();
                  }}
                />
                <span>{definition.label}</span>
              </label>
            ))}
          </div>
        );
      })}

      <button
        className="layerPanel__reset"
        type="button"
        onClick={(event) => {
          updateSettings({ renderLayers: defaultRenderLayers() });
          event.currentTarget.blur();
        }}
      >
        Reset all layers on
      </button>
    </section>
  );
}
