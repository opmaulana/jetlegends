# Learning Guide For A Young Pilot-Coder

You already had the most important part: the idea.

This project turns that idea into code that is easier to learn from. Big games are made from small pieces. Each file has a job.

## Start Here

Open `src/data/aircraft.ts`.

Try one tiny change:

- change a plane color
- make one plane a little faster
- change a description
- change how many missiles a jet has

Run:

```bash
npm run dev
```

Refresh the browser and see what changed.

## Small Coding Missions

1. Add a new plane by copying one aircraft object.
2. Change the name of a mission in `src/data/missions.ts`.
3. Make a race harder by adding one more ring in `src/game/Game.ts`.
4. Change a celebration message.
5. Tune the F-16 speed and see how takeoff feels.
6. Change the HUD text color in `src/styles/global.css`.

## Concepts In The Game

- **Game loop**: code that runs every frame.
- **Object**: one thing that keeps related data together, like a plane.
- **Velocity**: speed plus direction.
- **Collision**: checking whether two things touched.
- **Function**: a named action the computer can run.
- **Input**: keyboard, touch, and gamepad controls.
- **Radar**: a top-down map made from positions.
- **FPS**: frames per second, or how many pictures the game draws each second.

## A Good Rule

Change one thing, run the game, and see what happened. That is how real game developers learn too.
