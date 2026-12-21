# Over USB

With the Deluge plugged in by USB, the page reads the song and its samples straight off the SD card, and "Write to
the Deluge…" puts the optimized song and samples back on it. No card swapping.

- **Browsers:** Chrome, Edge and Opera on a computer (Web MIDI with SysEx; the browser asks for the permission).
  Safari has no Web MIDI. Firefox needs the site-permission add-on it offers when a page asks for SysEx. The page
  says which, when it can't connect. Web MIDI needs a secure context: `http://localhost` or https.
- **Ports:** it picks the ports named like "Deluge" that are both an input and an output, "Port 3" first, and pings
  each. If none answers (other names on Windows) it shows a picker for the input and output.
- **Firmware:** any community firmware with the SysEx file API (`storage/smsysex.cpp`, 1.2 on).
- **What it reads:** it lists `SONGS/` (and subfolders), then only the folders the song's references point into. It
  reads each sample's first 4 KiB first: format, rate, bits and channels decide most findings. It reads 64 KiB, then
  the whole file, if the data chunk isn't there yet. Whole files are read only where the audio matters: stereo files,
  to compare their channels, and the files it converts. Unchanged samples are never read. The status line shows
  bytes, speed and time left.
- **Other songs:** "Check the other songs" reads every other song file (the page says how much first). It adds an
  advice finding for each converted sample another song uses: those songs keep the original. It reads song files
  only, not presets in `SYNTHS/` and `KITS/`, and costs the songs' whole size (6.5 MB, 52 s on the desk card).
- **Writing back:**
  - A confirmation lists every file it will write and asks you to stop playback first. The firmware has no way to
    tell over SysEx whether it's playing; if the Deluge sends MIDI clock, the page warns that it seems to be playing.
  - Each file is written as `<name>.TMP`, checked for its size, then renamed to its real name. On an error the temp
    file is deleted and the write stops.
  - A name that exists is never written over:
    - the planner picks free names from the card's own listing (`<NAME> OPT2.XML`, ...);
    - the write checks again before each file;
    - the firmware's rename never replaces.
  - A converted file already on the card with the same bytes is used, not written again. Samples go first and the
    song last.
  - The experimental "replace the originals" writes a replacement to a temp file and checks its size. It then renames
    the original to `<name>.OLD`, renames the new file in and deletes the original. A failed rename puts the original
    back.
  - After a replacing write, the page waits until the song is checked again.
  - A write-back that fails after some files leaves those files whole, under their real names. No song uses them until
    the song, written last, is there. There's no rollback.

## The code

- `lib/sysex.ts` is the protocol as bytes: framing, 7-bit packing, the request and reply JSON, the firmware's limits
  and the FatFS result codes.
- `lib/sysexfs.ts` is the protocol client, over an injected transport (`send(bytes)` plus a message callback; no
  DOM, no Web MIDI).
- `packageFromDevice` in `lib/package.ts` is the package, and `lib/writeback.ts` the write-back.
- `test/fake_deluge.ts` is a fake card that handles the messages as `smsysex.cpp` does.

## Protocol facts the client relies on

From the firmware, not from other clients. The paths are under `src/deluge/` in gismya/deluge-generative at
[`22d54b0`](https://github.com/gismya/deluge-generative/tree/22d54b014831cab31fd13ec4776f53a70061dec8) (its line
numbers differ from upstream's), and each links to its lines there:

- A request is `F0 00 21 7B 01 04 <id> <JSON> [00 <7-bit packed data>] F7`, the reply the same with `05`
  ([`io/midi/midi_engine.cpp:868`][midi_engine-cpp-868], [`storage/smsysex.cpp:123-128`][smsysex-cpp-123-128]). The
  session reply alone comes as `04` with id 0 ([`smsysex.cpp:116-121`][smsysex-cpp-116-121], [`745`][smsysex-cpp-745]).
- A request over 1024 bytes, F0 to F7, overflows the receive buffer and is dropped without a reply
  ([`io/midi/midi_device.h:161`][midi_device-h-161], [`midi_engine.cpp:783-787`][midi_engine-cpp-783-787]). A read
  returns at most 1024 bytes ([`smsysex.cpp:524`][smsysex-cpp-524]).
- At most 4 files are open; a fifth open silently closes the least recently used one
  ([`smsysex.cpp:97-114`][smsysex-cpp-97-114]), whose fid then answers `FR_NOT_ENABLED` (12). A failed open still takes
  a slot and a fid.
- A write block that doesn't unpack to exactly `size` bytes is written as 0 bytes with `err 0`
  ([`smsysex.cpp:635`][smsysex-cpp-635], [`util/pack.c:41`][pack-c-41]): the client checks every reply's size.
- `open` with `write: 1` is `FA_CREATE_ALWAYS`: it truncates an existing file ([`smsysex.cpp:146`][smsysex-cpp-146]).
  `rename` is `f_rename`, which fails with `FR_EXIST` rather than replace.
- `delete`, `mkdir` and `rename` with an empty path get no reply at all ([`smsysex.cpp:325`][smsysex-cpp-325],
  [`363`][smsysex-cpp-363], [`406`][smsysex-cpp-406]).
- Names travel as raw code-page-437 bytes in the JSON, unescaped ([`storage/JSONSerializer.cpp`][JSONSerializer-cpp]). A
  byte over 0x7F can't go in a SysEx message, so a non-ASCII name can't be opened, and a folder that holds one lists
  badly.
- Requests are handled one at a time, in order, only while the card is idle
  ([`smsysex.cpp:781-787`][smsysex-cpp-781-787]). The client keeps 2 reads or 2 writes in flight, matches each reply by
  id and by fid and address (an id is reused after 7), and retries a lost reply. A retried `open` closes the handle the
  lost try opened before writing anything: closing it later would write its empty directory entry over the file.
- The Deluge's USB send ring holds 1024 USB-MIDI packets of 3 bytes and drops what doesn't fit
  ([`io/midi/midi_device_manager.h:42`][midi_device_manager-h-42],
  [`midi_device_manager.cpp:692-695`][midi_device_manager-cpp-692-695]). A 1024-byte read reply is 1242 bytes: 2 fit,
  while 4 in flight lost replies on the desk Deluge every few hundred requests. A reply that arrives with less data than
  its `size` is treated as lost and retried.
- Writes go in 512-byte blocks. On the desk Deluge a 757-byte USB write once came out a byte short (cause unknown;
  `USB_BLOCKS` in `scripts/generative/deluge_files.py` in gismya/deluge-generative); 833 would still fit the buffer.
- Whether the Deluge is playing is only guessed from MIDI clock: the firmware has no SysEx query for it outside the
  test-port build.

[midi_engine-cpp-868]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/io/midi/midi_engine.cpp#L868
[smsysex-cpp-123-128]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/storage/smsysex.cpp#L123-L128
[smsysex-cpp-116-121]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/storage/smsysex.cpp#L116-L121
[smsysex-cpp-745]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/storage/smsysex.cpp#L745
[midi_device-h-161]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/io/midi/midi_device.h#L161
[midi_engine-cpp-783-787]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/io/midi/midi_engine.cpp#L783-L787
[smsysex-cpp-524]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/storage/smsysex.cpp#L524
[smsysex-cpp-97-114]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/storage/smsysex.cpp#L97-L114
[smsysex-cpp-635]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/storage/smsysex.cpp#L635
[pack-c-41]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/util/pack.c#L41
[smsysex-cpp-146]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/storage/smsysex.cpp#L146
[smsysex-cpp-325]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/storage/smsysex.cpp#L325
[smsysex-cpp-363]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/storage/smsysex.cpp#L363
[smsysex-cpp-406]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/storage/smsysex.cpp#L406
[JSONSerializer-cpp]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/storage/JSONSerializer.cpp
[smsysex-cpp-781-787]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/storage/smsysex.cpp#L781-L787
[midi_device_manager-h-42]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/io/midi/midi_device_manager.h#L42
[midi_device_manager-cpp-692-695]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/io/midi/midi_device_manager.cpp#L692-L695

## Measured

On the desk Deluge, over USB from macOS. It ran `tools/device_run.ts` through `tools/midi_socket_bridge.py`, on a
Release build of the `generative` branch of gismya/deluge-generative, with the test package's song under
`SONGS/OPTIMIZER_TEST.XML`:

| what | bytes | time | rate |
| --- | --- | --- | --- |
| list `SONGS/` (92 songs, subfolders) | | 0.2 s | |
| analyze: song + 5 headers + 4 stereo files whole | 518 KB of 831 KB | 4.1 s | 127 KB/s |
| read one file whole (LONG.WAV) | 400 KB | 3.0 s | 135 KB/s |
| write 6 files (`writeFile` only) | 898 KB | 18.3 s | 49 KB/s |
| write back 4 files (temp name, size check, rename) | 274 KB | 10.4 s | 26 KB/s |
| "Check the other songs": 91 songs | 6.5 MB | 52 s | 125 KB/s |

There were no lost replies in that run (0 retries in 9897 requests). Reads run at about 130 KB/s, not the 200 KB/s
hoped for, and writes at about 50 KB/s. The overhead for each file drags the write-back's rate down on small files: a
listing to pick the temp name and to check its size, then open, close and rename.
