# Deluge song optimizer (proof of concept)

A static web page that checks a Deluge song package for what makes it heavy on CPU, RAM and SD bandwidth, and
rewrites the samples it safely can. It runs entirely in the browser: no server, no upload, no dependencies, no build.

## Run it

ES modules don't load over `file://`, so serve the folder:

    cd contrib/song_optimizer
    python3 -m http.server

Open <http://localhost:8000/>. Drop a zip, or a folder (a whole SD card works), pick the song, read the report, tick
the fixes, and download the optimized package. Copy the zip's contents onto the card root.

A test package: `node tools/make_test_package.js /tmp/test_package.zip` (add `--small` for a 200k-frame LONG.WAV).
It holds the firmware-saved `test/fixtures/kit_song.XML` with generated WAVs, and a hand-written `DEMO.XML` that
hits every rule.

## Tests

    node --test contrib/song_optimizer/test/

Pure logic only (`lib/` has no DOM). Not wired into CI.

## What the output is

Non-destructive. Converted files get new names next to the originals, named after their content
(`KICK_OPT_1A2B3C4D.WAV`, the CRC-32 of the converted file): the page sees only the package, not the card, so an
`_OPT` file already on the card from optimizing another song can only share the name if it holds the same audio. The
song is written as a new song (`SONGS/<NAME> OPT.XML`) with every reference repointed. A reference found only through the
collect-media folder (`SONGS/<song>/…`) is written out in full, since the new song name breaks that fallback. The zip
holds the new song, every sample it uses and `OPTIMIZED.txt`. Other songs and presets keep the originals: a resampled
file under the old name would break their sample positions.

The song XML is never re-serialized: the scanner (`lib/songxml.js`) records each value's byte span and the planner
splices new values in, so every other byte stays as the firmware wrote it (raw `&`, CP437 names, element or
attribute form, several top-level elements).

## Rules

The rules are a table in `lib/rules.js`: one entry each, `{id, kind, title, cite, detect(analysis)}`; a fix finding
adds `apply(op)`. Paths are under `src/deluge/`.

Errors:

- `E-missing`: a referenced file isn't in the package; that track is silent. No card-wide search exists
  (`storage/audio/audio_file_manager.cpp:481-760`); the load error is ignored (`processing/source.cpp:112-125`).
- `E-unloadable`: the file breaks a load rule: EXTENSIBLE, format tag, depth, channels, rate 5000-96000, AIFC, AIFF
  COMM ≠ 18 bytes (`storage/audio/audio_file.cpp:131-186, 308-354`; `audio_file_manager.cpp:861-875`).

Fixes (ticked by default unless noted):

- `F-rate`: rate ≠ 44.1 kHz → resample (Kaiser-windowed sinc) and rescale the song's positions and the `smpl` loops.
  Non-44.1 files go through 16-tap sinc on every voice, even at root pitch
  (`model/sample/sample_holder_for_voice.cpp:179`, `model/voice/voice_sample.cpp:1082-1106`).
- `F-mono-safe`: stereo with identical channels, one near-silent channel (the AUTO rule of
  gismya/deluge-generative#614), or L-R below -60 dB → mono. A stereo file makes the whole voice stereo
  (`processing/source.cpp:89-101`).
- `F-mono-stereo` (not ticked): real stereo → MIX (L+R)/2. Loses the stereo width.
- `F-bits`: 24/32-bit/float → 16-bit with TPDF dither. RAM and SD only; play-time CPU is the same at any depth
  (`model/sample/sample_low_level_reader.cpp:1121-1133`).
- `F-format`: EXTENSIBLE (doesn't load at all), float or AIFF (converted on every load) → plain PCM WAV
  (`audio_file.cpp:159-166, 336-340`; `storage/cluster/cluster.cpp:68-161`).

Every written WAV is format tag 1, 16-bit (24 if the depth wasn't reduced), 1-2 channels, with `fmt `, then
`smpl`/`inst` (kept), then `data` last (a chunk after `data` costs a cluster read at load, `audio_file.cpp:64-71`).
Wavetables (a wavetable osc, or a `clm ` chunk) are never touched (`audio_file.cpp:107-119`).

Advice (settings to change on the Deluge; nothing written):

- `A-unison`: unison > 1, ×2 with a stereo sample (`model/voice/voice.cpp:1970`).
- `A-timestretch`: time-stretched sample oscillators (`model/voice/voice_unison_part_source.cpp:143-150, 201-218`).
- `A-clip-stretch`: audio clip with PITCH/SPEED independent on a non-44.1 kHz file probably runs the stretcher all the
  time (`model/clip/audio_clip.cpp:617-651`; from the code, not checked on hardware).
- `A-poly`: POLYPHONY poly with the arpeggiator or a long release (`processing/sound/sound.cpp:1612-1644`).
- `A-many-sounds`: more than 50 sounds (`processing/sound/sound.cpp:2176-2215`).
- `A-drive`: LPF mode Drive always runs (`processing/sound/sound.cpp:2526-2537`).
- `A-grain`: grain mod FX (`model/mod_controllable/mod_controllable_audio.cpp:168-174`).
- `A-dx7`: DX7 oscillators, MkI engine (`dsp/dx/dx7note.cpp:66-78`).
- `A-priority`: all sounds share one voice priority on a heavy song (`model/voice/voice.cpp:2565-2581`).

No "convert to 32-bit": it's never cheaper (2× the RAM and SD of 16-bit, and float costs a pass on every load).

## Not done yet

- AIFF `MARK`/`INST` loops and root note aren't carried into the WAV (WAV `smpl`/`inst` are).
- No peak SD read-rate estimate for the song; the table shows the rate per voice only.
- No trimming past the zone end, no dedupe of identical files, no baking of transpose.
- Work runs on the main thread, yielding between files; a very long file can freeze the page for a moment.
- Whole-card drops read every file lazily, but a zip is held in memory whole.
- Advice reads only the settings stored in the sound; per-clip param automation is ignored.
- Folder input and drag-and-drop were not exercised by browser automation (the zip input was).
- Not tested on hardware: the output has only been checked against the load rules in code.
