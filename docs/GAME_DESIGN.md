# Game Design

## Pillars

Jet Legends Academy is a bright arcade aviation game. It is not a hardcore simulator. The goal is to make a child feel that their prototype became a real, explorable sky world.

## Modes

- **Discovery Flight**: free flight around the airport, city, ocean, mountains, tanker, landmarks, and traffic.
- **Sky Cadet Training**: guided steps for engine start, taxi, takeoff, checkpoint, landing, and parking.
- **Ace Challenge**: kid-safe drone dogfight with friendly wingmen, missiles, guns, lock-on, explosions, and scoring.
- **Ring Racer**: glowing sky rings with timer, boost gates, and medals.
- **Cargo Captain**: non-combat cargo delivery to an island depot.
- **Airport Commander**: passenger route focused on smooth flight and landing.
- **Rescue Hero**: helicopter-friendly rescue flare mission.
- **Spy Recon Photo**: scan landmark routes with recon aircraft.
- **Refuel Drill**: fly close to the yellow tanker to refuel.

## Aircraft

The hangar includes fighters, airliners, recon aircraft, bombers, cargo planes, helicopters, and tankers. Aircraft are defined in `src/data/aircraft.ts` so a learner can edit stats safely without digging through engine code.

## Progression

Progress is saved in localStorage:

- unlocked aircraft
- completed missions
- achievements
- best race times
- settings

## World

The world keeps the original fantasy: one huge academy airport, parallel runways, an air force area, terminal, cargo depot, huge hangar, service vehicles, passengers, city, ocean, mountains, clouds, race course, and tanker zone.
