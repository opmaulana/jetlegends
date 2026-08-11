# Technical Architecture

## Stack

- Vite
- TypeScript
- React for HUD, menus, settings, hangar, and learning UI
- Three.js for rendering
- Zustand for central game state and localStorage persistence
- Web Audio generated effects
- Vitest and Playwright for tests

## Loop

`GameLoop` uses `requestAnimationFrame` and clamps delta time to avoid physics spikes. `Game` owns the simulation and updates systems in a stable order:

1. sample input
2. update settings and performance
3. update world animation
4. update aircraft flight
5. update landing, taxi, tow, and refuel systems
6. update mission rings, enemies, friendlies, weapons, and explosions
7. update mission status
8. update camera
9. throttle HUD state updates
10. render

## Rendering

World visuals are procedural and lightweight. Repeated scenery uses instanced meshes. Aircraft are low-poly procedural models with readable silhouettes. Quality presets adjust pixel ratio, shadows, and particle intensity.

## Performance

Rendering is refresh-aware with independent Auto/60/90/120/144/Unlimited targets. A target-relative governor scales visual work without changing flight integration. The game avoids per-frame React rerenders by pushing HUD snapshots at a controlled interval. Projectiles and explosions use object pools. The world uses batched/instanced geometry, bounded streaming uploads, culling, and an adaptive pixel ratio.

## Extensibility

Systems are separated by responsibility:

- aircraft flight and visuals do not know about React
- missions do not directly render UI
- combat systems manage projectiles and lock-on
- airport systems manage runway, landing, taxi, gates, tow, and refuel behavior
- UI reads snapshots from Zustand
