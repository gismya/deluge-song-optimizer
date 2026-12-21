# Deluge song optimizer

Does a song stutter on your Synthstrom Deluge, or lose notes when a lot is playing? This web page finds what makes it
heavy and makes its samples lighter, without changing how it sounds.

**Use it: <https://deluge-song-optimizer.ecnh.workers.dev>**

Early version: feedback, bugs and ideas are welcome in [issues](https://github.com/gismya/deluge-song-optimizer/issues).
Not made by Synthstrom Audible.

## What it does

1. **Open a song:** drop a zip or a folder with the song and its samples (a copy of the whole SD card works), connect
   the Deluge over USB, or press "Try an example song".
2. **Read the report:**
   - samples that won't play;
   - sample fixes the page can make (convert to 44.1 kHz, stereo to mono, 16-bit, plain WAV);
   - settings to change on the Deluge, heaviest first: unison, time-stretching, filters, voices piling up and more.

   The [help page](https://deluge-song-optimizer.ecnh.workers.dev/help) lists every check.
3. **Get the lighter song:** download a zip to copy onto the card, or write it straight to the Deluge over USB.

## Is it safe?

- Everything happens in your browser. Your song is never uploaded.
- By default nothing you have is replaced. You get a new song, `<NAME> OPT`, and new sample files next to the
  originals (`KICK_OPT_….WAV`). Your other songs, kits and synths keep using the originals.
- Replacing the original song or samples is a separate, experimental choice. It's off unless you tick it, and the
  page says what it will affect.
- **Songs made by this page haven't been loaded and played on a real Deluge yet. Back up your card first.**
- On a Mac, when you copy the zip's folders onto the card, hold Option and choose **Merge**. Never choose
  **Replace**: it deletes the card's folder and everything in it.

## Over USB

- **Browser:** Chrome, Edge or Opera on a computer. Safari has no Web MIDI. Firefox needs the add-on it offers when
  the page asks for SysEx.
- **Firmware:** community firmware 1.2 or later.
- **Writing:** stop playback first. Each file goes to a temporary name, is checked, then renamed. Reading runs at
  about 130 KB/s and writing at about 50 KB/s.

The details, and the firmware facts the USB code relies on, are in [docs/usb.md](docs/usb.md).

## Known limits

- It reads the song's settings, notes and samples, but doesn't play the song. Voice counts are estimates.
- "Check the other songs" reads song files only, not presets in `SYNTHS` and `KITS`.
- Over USB, files and folders with non-ASCII names can't be read reliably.
- A USB write that fails partway leaves the files it already finished, unused, on the card.
- An AIFF's loop points and root note aren't carried into the WAV it becomes.
- A very long sample can freeze the page for a moment while it converts.

## Feedback

[Open an issue](https://github.com/gismya/deluge-song-optimizer/issues). Please include:

- your firmware version;
- your browser;
- what you expected and what happened;
- if you can, the song, or a screenshot of the report.

## Run it locally

The page is TypeScript, built into `dist/`. You need Node 22.18 or later:

    git clone https://github.com/gismya/deluge-song-optimizer
    cd deluge-song-optimizer
    npm ci
    npm run build
    python3 -m http.server -d dist

Open <http://localhost:8000/>. Run the tests with `npm test`, the type check with `npm run typecheck` and the lint with
`npm run lint`; they run on every push too. `npm run format` formats the code. To try the USB mode without a Deluge,
`npm run build:dev` builds `dist-dev/` with a pretend Deluge in it: [docs/development.md](docs/development.md) has
the steps.

To add a check, add an entry to `lib/rules.ts` (and its id to `RuleId` in `lib/types.ts`). The report and the help
page both list the checks from there.
[docs/development.md](docs/development.md) covers the test URL, the tests, the output format, adding a check and
deploying.

## License

[GPL-3.0](LICENSE). The page was started in [gismya/deluge-generative](https://github.com/gismya/deluge-generative), a
fork of the [Deluge community firmware](https://github.com/SynthstromAudible/DelugeFirmware), and moved here with its
history.

Firmware citations (`processing/sound/sound.cpp:1926-1960`, in the code, the docs and the help page) are paths under
`src/deluge/`, and their line numbers refer to gismya/deluge-generative at [`22d54b0`][firmware], not upstream: the
fork's lines differ. `lib/firmware.ts` holds that commit, and the help page links each citation to its lines there.

[firmware]: https://github.com/gismya/deluge-generative/tree/22d54b014831cab31fd13ec4776f53a70061dec8
