# Migration Notes

## Preserved

The original prototype has been preserved at:

`legacy/Jet_Legends_3D_Core_V54_Huge_Hangar_Expansion_Firefox.html`

Core ideas preserved:

- big 3D airport
- huge hangar
- many aircraft categories
- fighter, airliner, spy, bomber, cargo, tanker, and helicopter fantasy
- runway takeoff and landing
- taxi and tow truck concept
- dogfight mode with missiles, guns, enemies, friendlies, and explosions
- sky ring race
- radar side map
- touch controls
- passengers, terminals, traffic, service vehicles
- aerial refueling
- looping large world
- kid-friendly arcade feel

## Refactored

The monolithic HTML was rebuilt into typed modules:

- aircraft data moved to `src/data/aircraft.ts`
- flight behavior moved to `src/aircraft/FlightModel.ts`
- world construction moved to `src/world`
- airport behavior moved to `src/airport`
- combat moved to `src/combat`
- missions moved to `src/missions`
- HUD and menus moved to `src/ui`
- state and saves moved to Zustand in `src/game/store.ts`

## Changed

The new version uses procedural low-poly assets, modern React UI, localStorage progression, quality presets, a Coding Coach, tests, docs, and a build pipeline. The purpose is not to copy every line of the old prototype. The purpose is to keep its imagination and give it a structure a motivated child can grow with.
