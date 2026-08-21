# Third-party notices

## Procedural Clouds — Three.js Skill

Cloud shader structure and artistic profiles were adapted from
[`CK42BB/procedural-clouds-threejs`](https://github.com/CK42BB/procedural-clouds-threejs).

MIT License

Copyright (c) 2026 Kingsley

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Open-Meteo

Current weather data is provided by [Open-Meteo](https://open-meteo.com/) under
CC BY 4.0. The application transforms model values into visual atmosphere and
flight-weather parameters. See the provider's
[licence and data-source notice](https://open-meteo.com/en/license).

## Aircraft Hangar

“Aircraft Hangar” by [jimbogies](https://sketchfab.com/jimbogies), sourced from
[Sketchfab](https://sketchfab.com/3d-models/aircraft-hangar-a5b17ba2e3494873abd313f720097614),
is used under the [Creative Commons Attribution 4.0 International
licence](https://creativecommons.org/licenses/by/4.0/).

## Hangar Character

“Connor RK900 — Detroit Become Human” by
[Q.SARDOR](https://sketchfab.com/qsardor57913), sourced from
[Sketchfab](https://sketchfab.com/3d-models/connor-rk900-detroit-become-human-623e3f52b7da4116a4576f38479eaaaf),
is used under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
The native character, materials, skeleton and standing idle are retained.
Horizontal hip travel is removed to prevent menu sliding while preserving the
source breathing, weight shift, torso, head, hand and foot motion.

## Live Air Traffic

Real-time aircraft state vectors are provided by
[The OpenSky Network](https://opensky-network.org), a community-based receiver
network, under its
[terms of use](https://opensky-network.org/about/terms-of-use) for
non-commercial use. The application queries bounded regional snapshots at a
low rate and interpolates between them; no OpenSky data is stored or
redistributed.

## Jet Engine Recordings

The engine beds, passes and shutdown in `public/audio/` are cut from six
third-party field recordings, listed here with the filenames they arrived
under. The score itself is an original composition and is not derived from any
of them; these recordings supply texture and one-shots only, and every asset is
trimmed, filtered, loudness-normalised and loop-crossfaded by
`scripts/audio/build-audio-assets.mjs`. `docs/AUDIO_DESIGN.md` records which cut
came from which source.

- “Airplane jet aircraft take off” by **cryptowista** —
  `cryptowista-airplane-jet-aircraft-take-off-121951.mp3`
- “Afterburner” by the **Freesound Community** —
  `freesound_community-afterburner-100712.mp3`
- “F16 takeoff 4” by the **Freesound Community** —
  `freesound_community-f16-takeoff-4-32368.mp3`
- “Fighter jet aircraft fly-by, synthesised” by the **Freesound Community** —
  `freesound_community-fighter-jet-aircraft-fly-by-synthesised-31710.mp3`
- “Fighter jets passing overhead” by the **Freesound Community** —
  `freesound_community-fighter-jets-passing-overhead-30115.mp3`
- “Jet engine powering down” by the **Freesound Community** —
  `freesound_community-jet-engine-powering-down-101014.mp3`

The `<contributor>-<title>-<id>.mp3` naming and the `freesound_community`
uploader account are the download convention of
[Pixabay](https://pixabay.com/service/license-summary/), whose content licence
permits commercial use without attribution but prohibits redistributing the
audio unmodified as a standalone file. On that basis the derived assets in
`public/audio/` are within the licence and the raw sources are not
redistributed. **This attribution was reconstructed from the filenames rather
than from a recorded download receipt — confirm each source against its
original page before release**, and if any turns out to have come from
Freesound directly rather than via Pixabay, check whether it carries CC BY,
which would make the credits above mandatory rather than courtesy.
