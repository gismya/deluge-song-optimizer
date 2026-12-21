# Deluge song optimizer (early version)

A static web page that checks a Deluge song package for what makes it heavy on CPU, RAM and SD bandwidth, and
rewrites the samples it safely can. It runs entirely in the browser: no server, no upload, no dependencies, no build.
It reads a zip, a folder, or the Deluge itself over USB, and writes a zip or, over USB, straight back to the card.

Live: <https://deluge-song-optimizer.ecnh.workers.dev>

Feedback, bugs and ideas: [issues](https://github.com/gismya/deluge-song-optimizer/issues). Not made by Synthstrom
Audible. Firmware paths in the code and the cards' references (`processing/sound/sound.cpp:...`) are under
`src/deluge/` in the [Deluge community firmware](https://github.com/SynthstromAudible/DelugeFirmware). The page was
started in [gismya/deluge-generative](https://github.com/gismya/deluge-generative) (a firmware fork) and moved here
with its history.

## Run it

ES modules don't load over `file://`, so serve the folder:

    git clone https://github.com/gismya/deluge-song-optimizer
    cd deluge-song-optimizer
    python3 -m http.server

Open <http://localhost:8000/>. Drop a zip, or a folder (a whole SD card works), pick the song, read the report, tick
the fixes, and download the optimized package. Copy the zip's contents onto the card root.

"Try an example song" opens `DEMO`, a made-up song with generated samples that trips every check but "Many sounds"
and "Other songs use these samples" (`lib/example.js`, built in the browser: nothing to download).

A test package: `node tools/make_test_package.js /tmp/test_package.zip` (add `--small` for a 200k-frame LONG.WAV).
It holds the firmware-saved `test/fixtures/kit_song.XML` with generated WAVs, and the example song.

### The test URL: `?fake-deluge=<zip>`

`http://localhost:8000/?fake-deluge=test_package.zip` puts a pretend Deluge behind "Connect to the Deluge" whose card
holds the zip's files (`tools/fake_midi.js` over `test/fake_deluge.js`), so the USB mode can be tried without
hardware. The page fetches the zip relative to itself and swaps Web MIDI for the fake before anything else runs; any
zip laid out like a card works. The fake answers as `smsysex.cpp` does, with its limits (4 open files, 1024-byte
messages), paced at about the real Deluge's 130 KB/s. Writes go to the fake card in memory: `fakeDeluge.snapshot()`
in the console shows it, and a reload starts again from the zip. It never sends MIDI clock. `.assetsignore` keeps
`tools/` and `test/` off the site, so the flag does nothing there.

`help.html` lists every check from the rules table (each rule's `gist`, `ticked`, `when`, `why` and `cite` in
`lib/rules.js`), what the report's numbers mean and what isn't checked yet. It's linked from the page's header.

## Hosting

The page is published as a Cloudflare Worker with static assets only: no Worker code, so nothing runs server-side
and songs never leave the browser. `wrangler.jsonc` names it, `.assetsignore` keeps `test/`, `tools/` and the docs
off the site, and `_headers` sets a strict Content-Security-Policy plus `Permissions-Policy: midi=(self)`. HTTPS is
what lets Web MIDI with SysEx work there. To publish (needs `npx wrangler login` to the account first):

    npx wrangler deploy

## Over USB: "Connect to Deluge (USB)"

With the Deluge plugged in by USB, the page reads the song and its samples straight off the SD card, and "Write to the
Deluge…" puts the optimized song and samples back on it. No card swapping.

- **Browsers:** Chrome, Edge and Opera on a computer (Web MIDI with SysEx; the browser asks for the permission).
  Safari has no Web MIDI. Firefox needs the site-permission add-on it offers when a page asks for SysEx. The page
  says which, when it can't connect. Web MIDI needs a secure context: `http://localhost` (as above) or https.
- **Ports:** it picks the ports named like "Deluge" that are both an input and an output, "Port 3" first, and pings
  each. If none answers (other names on Windows) it shows a picker for the input and output.
- **Firmware:** any community firmware with the SysEx file API (`src/deluge/storage/smsysex.cpp`, 1.2 on).
- **What it reads:** it lists `SONGS/` (and subfolders), then only the folders the song's references point into. Each
  sample's first 4 KiB first (format, rate, bits, channels decide most findings; 64 KiB, then the whole file, if the
  data chunk isn't there yet), and whole files only where the audio matters: stereo files (to compare their channels)
  and the files it converts. Unchanged samples are never read. The status line shows bytes, speed and time left.
- **Other songs:** "Check the other songs" reads every other song file (the page says how much first) and adds an
  advice finding for each converted sample another song uses: those songs keep the original.
- **Writing back:** a confirmation lists every file it will write and asks you to stop playback first (the firmware
  has no way to tell over SysEx whether it's playing; if the Deluge sends MIDI clock, the page warns that it seems to
  be playing). Each file is written as `<name>.TMP`, checked for its size, then renamed to its real name; on an error
  the temp file is deleted and the write stops. A name that exists is never written over: the planner picks free
  names from the card's own listing (`<NAME> OPT2.XML`, ...), the write checks again before each file, and the
  firmware's rename never replaces. A converted file already on the card with the same bytes is used, not written
  again. Samples go first and the song last. Then load `<NAME> OPT` on the Deluge.
- **Speed:** see "Measured" below.

The code: `lib/sysexfs.js` is the protocol client over an injected transport (`send(bytes)` plus a message callback;
no DOM, no Web MIDI), `packageFromDevice` in `lib/package.js` the package, `lib/writeback.js` the write-back.
`test/fake_deluge.js` is a fake card that handles the messages as `smsysex.cpp` does.

### Protocol facts the client relies on

From the firmware (paths under `src/deluge/`), not from other clients:

- A request is `F0 00 21 7B 01 04 <id> <JSON> [00 <7-bit packed data>] F7`, the reply the same with `05`
  (`io/midi/midi_engine.cpp:868`, `storage/smsysex.cpp:123-128`). The session reply alone comes as `04` with id 0
  (`smsysex.cpp:116-121, 745`).
- A request over 1024 bytes, F0 to F7, overflows the receive buffer and is dropped without a reply
  (`io/midi/midi_device.h:161`, `midi_engine.cpp:741-745`). A read returns at most 1024 bytes (`smsysex.cpp:524`).
- At most 4 files are open; a fifth open silently closes the least recently used one (`smsysex.cpp:97-114`), whose
  fid then answers `FR_NOT_ENABLED` (12). A failed open still takes a slot and a fid.
- A write block that doesn't unpack to exactly `size` bytes is written as 0 bytes with `err 0`
  (`smsysex.cpp:635`, `util/pack.c:41`): the client checks every reply's size.
- `open` with `write: 1` is `FA_CREATE_ALWAYS`: it truncates an existing file (`smsysex.cpp:146`). `rename` is
  `f_rename`, which fails with `FR_EXIST` rather than replace.
- `delete`, `mkdir` and `rename` with an empty path get no reply at all (`smsysex.cpp:325, 363, 406`).
- Names travel as raw code-page-437 bytes in the JSON, unescaped (`storage/JSONSerializer.cpp`); a byte over 0x7F
  can't go in a SysEx message, so a non-ASCII name can't be opened, and a folder that holds one lists badly.
- Requests are handled one at a time, in order, only while the card is idle (`smsysex.cpp:781-787`). The client keeps
  2 reads or 2 writes in flight, matches each reply by id and by fid and address (an id is reused after 7), and
  retries a lost reply. A retried `open` closes the handle the lost try opened before writing anything: closing it
  later would write its empty directory entry over the file.
- The Deluge's USB send ring holds 1024 USB-MIDI packets of 3 bytes and drops what doesn't fit
  (`io/midi/midi_device_manager.h:42`, `midi_device_manager.cpp:692-695`). A 1024-byte read reply is 1242 bytes: 2
  fit, 4 in flight lost replies on the desk Deluge every few hundred requests. A reply that arrives with less data
  than its `size` is treated as lost and retried.
- Writes go in 512-byte blocks: on the desk Deluge a 757-byte USB write once came out a byte short (cause unknown,
  `scripts/generative/deluge_files.py` USB_BLOCKS); 833 would still fit the buffer.

### Measured

On the desk Deluge (USB, macOS, `tools/device_run.mjs` through `tools/midi_socket_bridge.py`, a Release build of
`generative`), with the test package's song under `SONGS/OPTIMIZER_TEST.XML`:

| what | bytes | time | rate |
| --- | --- | --- | --- |
| list `SONGS/` (92 songs, subfolders) | | 0.2 s | |
| analyze: song + 5 headers + 4 stereo files whole | 518 KB of 831 KB | 4.1 s | 127 KB/s |
| read one file whole (LONG.WAV) | 400 KB | 3.0 s | 135 KB/s |
| write 6 files (`writeFile` only) | 898 KB | 18.3 s | 49 KB/s |
| write back 4 files (temp name, size check, rename) | 274 KB | 10.4 s | 26 KB/s |
| "Check the other songs": 91 songs | 6.5 MB | 52 s | 125 KB/s |

No lost replies in that run (0 retries in 9897 requests). Reads are about 130 KB/s, not the 200 KB/s hoped for;
writes about 50 KB/s. Per-file overhead (a listing to pick the temp name and to check its size, open, close,
rename) is what drags the write-back's rate down on small files.

## Tests

    node --test "test/*.test.js"

Pure logic only (`lib/` has no DOM). GitHub Actions runs them on every push and pull request. `test/sysexfs.test.js` and `test/device.test.js` cover the
USB mode against the fake Deluge: packing, framing, chunked reads and writes, the open-file limit, lost replies,
write-then-rename, cleanup on an error, and the whole flow (the card gains exactly the new song and `_OPT_` files).

Against real firmware (these run from a checkout of [gismya/deluge-generative](https://github.com/gismya/deluge-generative)
with this repo at `contrib/song_optimizer`: they use its emulator, its `./dbt` and its USB scripts):

    # delugemu (a ./dbt build release; takes an emulator slot). Over the DIN port: with the pinned delugemu
    # (nightly-20261102-23d1e74) the firmware's USB-MIDI output reaches the host but nothing sent to it arrives, so
    # --link usb gets no reply. DIN SysEx goes to the same file handler (io/midi/midi_engine.cpp:677-682).
    python3 contrib/song_optimizer/tools/emu_usb_check.py --firmware $PWD/build/Release/deluge.elf --work /tmp/sopt-emu
    # the Deluge on the desk (shared lock; writes only SONGS/OPTIMIZER_TEST*.XML and SAMPLES/OPTIMIZER_TEST/, then
    # deletes them)
    ./dbt exec "python3 contrib/song_optimizer/tools/midi_socket_bridge.py -- node contrib/song_optimizer/tools/device_run.mjs --socket {sock} --seed --cleanup --measure-read"

## What the output is

Non-destructive. Converted files get new names next to the originals, named after their content
(`KICK_OPT_1A2B3C4D.WAV`, the CRC-32 of the converted file): the page sees only the package, not the card, so an
`_OPT` file already on the card from optimizing another song can only share the name if it holds the same audio. The
song is written as a new song (`SONGS/<NAME> OPT.XML`) with every reference repointed. A reference found only through the
collect-media folder (`SONGS/<song>/…`) is written out in full, since the new song name breaks that fallback. The zip
holds the new song, every sample it uses and `OPTIMIZED.txt`. Other songs and presets keep the originals: a resampled
file under the old name would break their sample positions.

Experimental, off by default, a choice per song in step 3: "Replace the original song" writes the song under its own
name, and "Replace the original samples" keeps each converted WAV's name (an AIFF still gets a new `.wav` name). The
page warns that every song, kit and synth using a replaced sample gets the converted one, and that a resampled one's
points are moved in this song only. Over USB a replacement is written to a temp file, checked for size, the original
renamed to `<name>.OLD`, the new file renamed in and the original deleted; a failed rename puts the original back.
After such a write, step 3 waits until the song is checked again, since what the page read is out of date.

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

The settings come from the sound and from each clip that plays it (a synth clip's `soundParams`, a kit row's
`noteRow` `soundParams`), including automation in either of the firmware's param forms (`0x` + value + nodes on
1.3, `1:` + value + offsets on 1.4; `lib/songxml.js` `paramValues`): a rule takes the setting's heaviest value.
A synth's arpeggiator is read from its clips, where the firmware keeps it.

- `A-unison`: unison > 1, ×2 with a stereo sample (`model/voice/voice.cpp:1970`).
- `A-timestretch`: time-stretched sample oscillators (`model/voice/voice_unison_part_source.cpp:143-150, 201-218`).
- `A-clip-stretch`: audio clip the Deluge stretches in real time: PITCH/SPEED independent with a non-44.1 kHz or
  transposed file, or one that doesn't fit the clip's length at the song's tempo (within about 0.7%), or transposed
  with PITCH/SPEED linked (`model/clip/audio_clip.cpp:602-675`; from the code, not checked on hardware).
- `A-arp-notes`: arpeggiator chords (up to 4 notes a step, not on kit rows) or ratchets (2, 4 or 8 notes a step)
  (`modulation/arpeggiator.cpp:588-616, 1415-1440`). The voice estimate doesn't include them.
- `A-delay`: a delay with ANALOG on and feedback above 0 (`dsp/delay/delay.cpp:98, 330-350`); its cost is from the
  docs (`cpu_and_memory.mdx`), not measured.
- `A-poly`: POLYPHONY poly with the arpeggiator or a long release (`processing/sound/sound.cpp:1612-1644`).
- `A-many-sounds`: more than 50 sounds (`processing/sound/sound.cpp:2176-2215`).
- `A-filters`: a played sound's LPF or HPF runs on every voice (`processing/sound/sound.cpp:2526-2537`); open filters
  kept on only by the default Y cable (MPE or mod wheel, nothing without a controller) first.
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
- Folder input and drag-and-drop were not exercised by browser automation (the zip input was).
- USB: the browser check drove the page through a fake Web MIDI (the fake Deluge in the page); Web MIDI to the real
  Deluge wasn't automated (the embedded browser refuses SysEx permission). The real Deluge was driven from Node with
  the same `lib/` code.
- USB: delugemu's USB-MIDI doesn't deliver host input with the pinned build, so the emulator check runs over DIN.
- USB: names with non-ASCII characters can't be opened or listed reliably (SysEx is 7-bit; the firmware sends raw
  code-page-437 bytes).
- USB: a write-back that fails after some files leaves those files (whole, under their real names, unused by any song
  until the song is written last). No rollback.
- USB: "Check the other songs" reads song files only, not presets in `SYNTHS/` and `KITS/`, and costs the songs'
  whole size (6.5 MB, 52 s on the desk card).
- USB: whole files read for the analysis are kept in memory for the page's lifetime.
- USB: whether the Deluge is playing is only guessed from MIDI clock; the firmware has no SysEx query for it outside
  the test-port build.
- Not tested on hardware: the output has only been checked against the load rules in code.
