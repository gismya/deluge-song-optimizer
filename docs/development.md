# Development

Firmware citations here and in the code (`sound.cpp:1926-1960`) are paths under `src/deluge/` in
gismya/deluge-generative at [`22d54b0`][firmware], the fork the page started in: its line numbers differ from
upstream's. A bare file name is in the folder of the path cited before it. `lib/firmware.ts` holds the commit; the help
page links each rule's `cite` there (`citeParts`).

## Run it

The code is TypeScript (strict). The browser gets it compiled: `npm run build` writes the site to `dist/`, which you
serve (ES modules don't load over `file://`):

    npm ci
    npm run build
    python3 -m http.server -d dist

Open <http://localhost:8000/>. Build again after a change. Node runs the `.ts` files as they are (type stripping, Node
22.18 or later), so the tests and the tools in `tools/` need no build.

- `npm run typecheck`: tsc over everything, the tests and tools included (`tsconfig.json`), then `lib/` on its own
  without the DOM or Node (`tsconfig.lib.json`): `lib-env.d.ts` declares the few APIs `lib/` uses that the browser and
  Node both have (timers, `TextEncoder`, the zip inflater's streams), so "`lib/` has no DOM" is checked.
- `npm test`: the tests (`node --test`).
- `npm run build`: `tools/build_site.ts` empties `dist/`, compiles `app.ts`, `page/`, `help.ts` and the `lib/`
  modules they import (`tsconfig.build.json`, no Node types), and copies `index.html`, `help.html`, `style.css`,
  `fonts/`, `images/` and `_headers` next to them. A new file the pages load as it is goes in its `STATIC` list.
- `npm run build:dev`: the same into `dist-dev/`, plus the fake Deluge (below).
- `npm run format`: [Biome](https://biomejs.dev) formats the code, the CSS, JSON and YAML in place, as `biome.jsonc`
  says: tabs, 200 columns, double quotes, semicolons, trailing commas. The markdown is wrapped by hand at 120 columns.
  `.editorconfig` tells editors the same.
- `npm run lint`: checks the formatting and Biome's recommended lint rules, and changes nothing. `biome.jsonc` says
  why each rule it turns off is off. The reformat is one commit, listed in `.git-blame-ignore-revs`: run
  `git config blame.ignoreRevsFile .git-blame-ignore-revs` once and `git blame` skips it (GitHub does by itself).

Relative imports name the `.ts` file (`./lib/zip.ts`); tsc rewrites them to `.js` for the browser. Only erasable syntax
works under type stripping (no enums, namespaces or parameter properties), and types come in with `import type`.
The data the modules hand each other is typed in `lib/types.ts`: the package and the card's file system, the scanned
song, the analysis, each sound's record, the rules table and its findings, the advice groups, the planner's output and
the session's summary. A type that only one module and its callers use lives in that module: the check session
(`CheckSession`) in `lib/session.ts`, the build options in `lib/planner.ts`, the write plan in `lib/writeback.ts`,
`analyze()`'s progress in `lib/analyze.ts`, the voice estimate in `lib/load.ts`. The SysEx messages are typed in
`lib/sysex.ts` (`FR.NO_FILE` is the literal 4; a name that isn't a FatFS result is a type error). `RuleId` lists the rules table's ids, so a comparison like `f.rule === "F-format"` is checked.

`noUncheckedIndexedAccess` is on: reading `a[i]` or `map[key]` may give `undefined`. The byte, sample and character
loops (packing, CRC, decoding, resampling, the XML scanner) say `a[i]!` where the loop bounds keep `i` in range;
elsewhere the code destructures, iterates with `entries()`, uses `.at()` or checks. The tests use `must()` and
`first(items, n)` from `test/helpers.ts`, which assert and narrow.

"Try an example song" opens `DEMO`, a made-up song with generated samples, built in the browser (`lib/example.ts`).
It trips every check except "Many sounds" and "Other songs use these samples too".

## The page

`index.html` loads `app.js`. `app.ts` is only the entry: it puts the fake Deluge in when the URL asks for it (below),
then loads `page/main.ts`. It loads it with `await import()`, so no listener goes on before the fake is in (a module
waits for its imports, but not for a sibling's top-level await). The page is in `page/`, and each file says at the top
what it owns:

- `dom.ts`: the elements by id (`$` and `PageElements`; `test/page.test.ts` checks the map against `index.html`),
  `h()` to make elements, and the status line, the progress bars, `goTo()` and `messageOf()`.
- `transfer.ts`: how fast a transfer runs and the "1.2 of 4.5 MB, 190 KB/s, about 17 s left" line.
- `state.ts`: all of the page's state, in one object, `state`: what's open, the session, the Deluge, what step 3 has
  made, the reserved song names, busy, and the rest. No other file keeps state. Also what follows from it: `opened()`,
  `checked()`, `currentResult()`, `words()` (the texts from `lib/verdict.ts`), `replaceChoice()` and `reset()`.
- `samples.ts`, `advice.ts`: step 2's sample table and numbers, and the settings cards with their voice counts and
  "Check it on the Deluge".
- `pads.ts`: step 2's pad grid, a row per sample, eight at a time with arrows to scroll, the checkbox that leaves out
  the samples with no fixes, and each sample's colour (`hueOf()`).
- `apply.ts`: step 3 as it shows (`renderApply`, the replace options), `setBusy`, and `optimize()`, the build with
  progress that the zip and the write both use.
- `report.ts`: step 2: `renderReport`, the verdict, the fix boxes, the problems, "Check the other songs", and
  `choiceChanged()`, which redraws what a change of fixes moves.
- `check.ts`: `checkSong()` with its race guard (`state.checkRun`), and the song picker.
- `open.ts`: step 1: zip, folder, drop and the example song, `loadPackage()`, and the bar that shows what's open.
- `usb.ts`: connecting over Web MIDI: the ports, the port picker and the MIDI clock watch.
- `download.ts`: the zip in step 3.
- `write.ts`: the USB write sequence, all of it (confirm, write, refresh the listing, record the name and the result,
  the error message). It's kept in one file so it can move into `lib/` (issue #1).
- `main.ts`: loads the parts (each adds its own listeners when it loads) and adds the few listeners no part owns.

The imports go one way: `dom` and `transfer` at the bottom, then `state`, then `samples`, `advice`, `pads` and `apply`,
then `report`, then `check` (which `open` imports, which `usb` imports), `download` and `write`, and `main` at the top.
No file imports one above it. `test/page.test.ts` fails on an import cycle, type imports included, and on a `lib/` file
that imports the page.

`style.css` is dark only. Its fonts (Barlow and Barlow Condensed, under the SIL Open Font License) are in `fonts/`, so
the page loads nothing from other sites.

## The library

`lib/` is everything but the page, and has no DOM. Each file says at the top what it owns. The imports among its files
have no cycle either (the same test).

- `types.ts`: the data the modules hand each other (above).
- `package.ts`: a song package from a zip, a folder or the card over USB. `zip.ts` reads and writes zips, `cp437.ts`
  maps the card's CP437 names.
- `xml.ts`: the XML reader, tolerant as the firmware's is, and the in-place edits (`spliceText`). `songxml.ts`: the
  song scan (`scanSong`: the references, the sounds and their clips and notes, the effects), read from its tree.
  `params.ts`: the firmware's param value formats (`paramValues`, `PARAM_MIN`).
- `audio.ts`: WAV and AIFF parsing, decoding and writing. `mono.ts`, `resample.ts` and `rescale.ts`: stereo to mono,
  resampling, and the sample positions a resampled file moves.
- `analyze.ts`: one song, analysed. `load.ts`: what each sound does in the song (its record) and the voice estimate.
- `rules.ts`: the rules table, and `firmware.ts` the firmware commit its cites refer to. `report.ts`: the advice
  cards. `session.ts`: the check session.
- `verdict.ts` and `words.ts`: what the page tells the musician.
- `planner.ts`: the optimized package. `writeback.ts`: writing it to the card over USB. `sysex.ts`: the SysEx file
  protocol's bytes (framing, packing, the requests and replies, the firmware's limits and FatFS codes). `sysexfs.ts`:
  the client that talks it (session, message ids, timeouts and retries, requests in flight, chunking).
- `example.ts` and `wavgen.ts`: the example song and the WAV and AIFF files it's made of.

## The test URL: `?fake-deluge=<zip>`

    npm run build:dev
    node tools/make_test_package.ts dist-dev/test_package.zip --small
    python3 -m http.server -d dist-dev
    # open http://localhost:8000/?fake-deluge=test_package.zip

This puts a pretend Deluge behind "Connect to the Deluge", with a card that holds the zip's files
(`tools/fake_midi.ts` over `test/fake_deluge.ts`), so the USB mode can be tried without hardware. Make the test package
again after each `npm run build:dev`: the build empties `dist-dev/`, the zip included.

- The page fetches the zip relative to itself and swaps Web MIDI for the fake before anything else runs. Any zip laid
  out like a card works.
- The fake answers as `smsysex.cpp` does, with its limits (4 open files, 1024-byte messages), paced at about the real
  Deluge's 130 KB/s.
- Writes go to the fake card in memory. `fakeDeluge.snapshot()` in the console shows it, and a reload starts again
  from the zip.
- It never sends MIDI clock.
- Only the dev build has the fake: `dist/` has no `tools/` or `test/`, so on the site the flag only logs a warning.
  `app.ts` imports `tools/fake_midi.js` through a variable, so tsc doesn't compile it into `dist/`.

The test package (`tools/make_test_package.ts`; `--small` makes LONG.WAV 200k frames) holds the firmware-saved
`test/fixtures/kit_song.XML` with generated WAVs, and the example song.

## Tests

    npm test

The tests cover pure logic only (`lib/` has no DOM), and GitHub Actions runs them on every push and pull request, on
Node 22 and 24: the type check, the lint, the tests, `npm run build` and `npm run build:dev` (the dev build compiles
the fake Deluge without Node types, so a Node import there breaks only that build). A build whose type check fails writes
nothing (`noEmitOnError`).
`test/sysexfs.test.ts` and `test/device.test.ts` cover the USB mode against the fake Deluge:

- packing and framing;
- chunked reads and writes;
- the open-file limit;
- lost replies;
- write-then-rename, and cleanup on an error;
- replacing originals;
- the whole flow (the card gains exactly the new song and `_OPT_` files).

### Against real firmware

These run from a checkout of [gismya/deluge-generative](https://github.com/gismya/deluge-generative) with this repo at
`contrib/song_optimizer`, and use its emulator, its `./dbt` and its USB scripts. They start `node tools/device_run.ts`,
so the Node there needs type stripping (22.18 or later):

    # delugemu (a ./dbt build release; takes an emulator slot). Over the DIN port: with the pinned delugemu
    # (nightly-20261102-23d1e74) the firmware's USB-MIDI output reaches the host but nothing sent to it arrives, so
    # --link usb gets no reply. DIN SysEx goes to the same file handler (io/midi/midi_engine.cpp:677-682).
    python3 contrib/song_optimizer/tools/emu_usb_check.py --firmware $PWD/build/Release/deluge.elf --work /tmp/sopt-emu
    # the Deluge on the desk (shared lock; writes only SONGS/OPTIMIZER_TEST*.XML and SAMPLES/OPTIMIZER_TEST/, then
    # deletes them)
    ./dbt exec "python3 contrib/song_optimizer/tools/midi_socket_bridge.py -- node contrib/song_optimizer/tools/device_run.ts --socket {sock} --seed --cleanup --measure-read"

## Adding a check

Each check is one entry in the `RULES` table in `lib/rules.ts`. `lib/types.ts` types the fields (`Rule`, a union by
`kind`; what `detect` returns is `ErrorDetected`, `FixDetected` or `AdviceDetected`), so `npm run typecheck` says when
an entry or a finding misses one, and the comment at the top of `lib/rules.ts` says what the types can't:

- `id`, `kind` (`error`, `fix` or `advice`) and `title`. The id goes in `RuleId` in `lib/types.ts` too (a test checks
  the two match);
- `gist`, a dozen words, and `when`, what makes it fire;
- `ticked`, for fixes: whether the box starts ticked; `mono`, for a fix that makes a stereo file mono (the unison card
  stops saying the sound does twice the work);
- `heavy`, for advice: the setting is heavy enough that voice priority matters ("Voice priority" fires on it);
- `why`, `cite` (where in the firmware the rule comes from: `file:lines` under `src/deluge/`, which the help page
  links; a bare file name takes the folder of a path before it, one of the same name first) and `learnMore`, a Deluge
  Community docs page that says more than the card does;
- `detect(analysis, earlier, context)`, which returns the findings. `earlier` holds the findings of the rules above it;
  `context.otherUsers` says which other songs use the song's files, once "Check the other songs" has read them
  (`runRules(analysis, {otherUsers})`), and is null until then; `context.rules` is the table being run.

Where the entry sits is its order: errors, then fixes, then advice heaviest first. The page's advice cards and
`help.html` list the checks in the table's order, so put an advice rule where its weight is. A rule marked `heavy`
goes above "Voice priority", which reads its findings (a test checks).

`test/rules.test.ts` pins the table down, so a new rule changes it too: the advice ids in their order ("the rules table
lists errors, then fixes, then advice heaviest first"), the heavy ids ("every heavy check sits above voice priority")
and the `RuleId` list ("RuleId is exactly the rules table's ids").

A fix finding adds `apply(op)`. An advice finding about one sound names it, `sound: i`, and one a fix takes care of
alone names that fix's rule, `solvedBy` (its ticked fix on the finding's `file`). The report and `help.html` both
render from this table, and a test checks every rule has its help fields. Make the example song (`lib/example.ts`)
trip a new rule.

`lib/report.ts` turns the findings, the sound records and the ticked fixes into the advice cards the page shows:
`adviceGroups(findings, records, selected, rules)` gives one group per check in table order, each case with the ticked
fix that takes care of it (`solvedByFix`, its title) or null and whether a stereo file it plays still has no ticked
`mono` fix, the solved groups last, and how many findings it left out because their sound doesn't play.
`page/advice.ts` only renders it.

`lib/verdict.ts` words what the page tells the musician about the choice: `pageText(state)` takes the session's
summary, fixes, replace choice and effects and next song name, whether the package is the card, and what step 3 has
made (the page keeps that: the zip, the writes, which one has the current choice, a write that replaced originals), and
gives the verdict (headline, bullets with their tone, the button), the fixes' and settings' intro lines, step 3's note
(a replace option's note wins over the plain one, and a write that replaced originals wins over both), the replace
warnings and "Still to sort out". `fileSizeText` is a fix box's size line. It owns what the words claim: a file is
lighter when it comes out smaller (a sample raised to 44.1 kHz grows: it's "easier for the Deluge to play"), a size
that changes by `SAME_SIZE` (5%) or less is "about the same" for a file and not worth a bullet for the total, and
`AUDIO_RAM` is the sample memory. `test/verdict.test.ts` is a table per text; the page only makes the elements.
`lib/words.ts` has the wording helpers both use (`size`, `plural`, `joinAnd`, `songTitle`).

## The check session

`lib/session.ts` holds one checked song: `checkSession(pkg, analysis, {reserved, rules})` runs the rules and owns the
choice of fixes, and everything that follows from that choice comes from it. The page keeps no copy of these rules: it
renders from the session and hands it each change.

- The choice: `isTicked(id)`, `tick(id, on)`, the replace options (`replace`, `setReplace`). The boxes start as the
  rules say. A format fix comes with any other ticked fix on its file (`isImplied(id)`: the converter always writes a
  standard WAV), and can't be unticked while that fix is ticked.
- `setOtherUsers(map)` (after "Check the other songs") runs the rules again with it and keeps the choice: a fix still
  there keeps its tick, and a fix that only now appears starts as the rules say.
- What follows from the choice, worked out once per change (of the choice or the other songs) and kept until the
  next: `summary()` gives the ticked fixes, the files they make play and the others they convert (each with its size
  before and after: bigger, for a rate raised to 44.1 kHz), the sound changes (each text once, and how many ticked
  fixes change the sound), the sizes before and after, the errors, what's left over, the advice groups and the files
  other songs use too (`shared`, null until they're read). `sizeOf(path)` and `replaceEffects()` (which
  originals the replace options overwrite, which of those get a new rate or sound, and the other songs that use them)
  come from the planner's own rules. `key()` changes exactly when the choice does, so the page can tell whether a zip
  or a write was made with the current choice.
- `songName()` is worked out on each call: it depends on the page's reserved names and the card's listing, which change
  under the session (after a write, the next name is past the song just written).
- `build(opts)` runs `buildOptimized` with the choice.
- What the session returns is its own, typed readonly: the page reads it and doesn't change it.

The planner exports the decisions the session needs, and uses them itself: `newSongName` (`<NAME> OPT.XML`, then
`OPT2`..., past every song the package holds and the names in `reserved`), `opFor` and `outputFormat` (what a file is
converted to), `convertedSize` (the size it's written at) and `replacesOriginal` (a WAV keeps its name with "Replace the
original samples"; an AIFF doesn't). `reserved` is the page's: the song names it zipped or wrote over USB, for the
whole card, so the session reads the live set. The USB write sequence (write, refresh the listing, record the name, a
stale result) stays in the page, in `page/write.ts` alone (it is to move into `lib/`: issue #1).

`analyze` sets `analysis.onCard` (the package is the card, over USB), which "Missing sample" words its message by.
Nothing else adds to an analysis once it's made.

The settings come from the sound and from each clip that plays it: a synth clip's `soundParams`, a kit row's `noteRow`
`soundParams`. That includes automation in either of the firmware's param forms (`0x` + value + nodes on 1.3, `1:` +
value + offsets on 1.4; `paramValues` in `lib/params.ts`). A rule takes the setting's heaviest value. A synth's
arpeggiator is read from its clips, where the firmware keeps it.

What a sound does in the song has one answer, its record: `soundRecords(analysis)[i]` in `lib/load.ts`, for
`analysis.sounds[i]` (`recordOf(analysis, sound)` for one sound). Read it instead of working it out from the clips
again:

- `plays`: a clip plays a note of it. A muted row plays nothing ([`model/note/note_row.cpp:2153`][note_row-cpp-2153]).
- `hasNotes`: some row has notes, muted rows too. Only a row without notes can go without losing anything.
- `tail`: what keeps its voices going after a note, `{kind: "release" | "decay" | "sample", long}`: the release after
  the note-off; the decay with SUSTAIN at 0, which ignores note-offs (or the sample's end, if a sample that stops there
  is shorter); or the sample, for one-shot samples (REPEAT ONCE in a subtractive sound without noise and without the
  arpeggiator), which ignore note-offs and play to their end (`allowNoteTails`,
  [`sound.cpp:1926-1960`][sound-cpp-1926-1960]). `long`: half a second or more (a release knob at the middle or above).
- `avg`, `peak`: its voices over its busiest clip (`null` without a tempo).
- `stereoFiles`: the stereo files it plays. Match files to a sound by its index, not its name: names repeat across
  kits.

The page reads the same record. It leaves a finding about a sound that doesn't play out of the advice cards and counts
it ("Left out: 2 sounds that no clip plays"; `leftOut` in `lib/rules.ts`, used by `lib/report.ts` and "Voice
priority"), so a rule that names `sound` leaves `plays` to it: checking it in the rule would drop the finding from that
count.

## What the output is

- Converted files get new names next to the originals, named after their content: `KICK_OPT_1A2B3C4D.WAV`, the
  CRC-32 of the converted file. The page sees only the package, not the card, so an `_OPT` file already on the card
  can only share the name if it holds the same audio.
- The song is written as a new song (`SONGS/<NAME> OPT.XML`) with every reference repointed. A reference found only
  through the collect-media folder (`SONGS/<song>/…`) is written out in full, since the new song name breaks that
  fallback.
- A zip from files holds the new song, every sample it uses and `OPTIMIZED.txt`. A zip from the Deluge holds only the
  new files, since the rest is on the card already.
- Other songs and presets keep the originals: a resampled file under the old name would break their sample positions.
- Experimental, off by default and a choice per song: "Replace the original song" writes the song under its own name.
  "Replace the original samples" keeps each converted WAV's name; an AIFF still gets a new `.wav` name. A replaced,
  resampled sample has its points moved in this song only.
- The song XML is never re-serialized. The XML reader (`lib/xml.ts`) records each value's byte span and the planner
  splices new values in (`spliceText`), so every other byte stays as the firmware wrote it: raw `&`, CP437 names, element or
  attribute form, several top-level elements.
- Every written WAV is format tag 1, 16-bit (24 if the depth wasn't reduced), 1-2 channels. It has `fmt `, then
  `smpl`/`inst` (kept), then `data` last: a chunk after `data` costs a cluster read at load
  ([`audio_file.cpp:64-71`][audio_file-cpp-64-71]).
- Wavetables (a wavetable osc, or a `clm ` chunk) are never touched ([`audio_file.cpp:107-119`][audio_file-cpp-107-119]).
- There's no "convert to 32-bit": it's never cheaper. 32-bit takes twice the RAM and SD reading of 16-bit, and float
  costs a pass on every load.

## Hosting

The page is a Cloudflare Worker with static assets only: there's no Worker code, so nothing runs server-side.

- `wrangler.jsonc` names it and serves `dist/`, which holds only the built site.
- `_headers` sets a strict Content-Security-Policy plus `Permissions-Policy: midi=(self)`.
- `images/`: the favicon (`favicon.svg`, a pad grid in the page's pad colours), the same full-bleed at 180 px
  (`apple-touch-icon.png`), and the link preview (`og-image.png`, 1200x630: a card with the title beside the example
  song's report, screenshotted in Chrome). The pages' `og:` and `twitter:` tags point at it by its absolute URL on
  the site, so a preview shows what's deployed.

HTTPS is what lets Web MIDI with SysEx work. To publish (after `npx wrangler login` to the account), build, then deploy:

    npm run build && npx wrangler deploy

## Not done yet

- No peak SD read-rate estimate for the song.
- No trimming past the zone end, no dedupe of identical files, no baking of transpose.
- Work runs on the main thread, yielding between files.
- A zip is held in memory whole; whole-card folder drops read every file lazily.
- Files read whole for the analysis over USB are kept in memory for the page's lifetime.
- Folder input and drag-and-drop weren't exercised by browser automation (the zip input was).
- Web MIDI to the real Deluge wasn't automated: the embedded browser refuses SysEx permission. The browser check
  drove the page through the fake Deluge, and the real Deluge was driven from Node with the same `lib/` code.
- delugemu's USB-MIDI doesn't deliver host input with the pinned build, so the emulator check runs over DIN.
- The songs this writes have been checked against the firmware's load rules in code and on 91 real songs, but not
  loaded and played on a Deluge yet.

[firmware]: https://github.com/gismya/deluge-generative/tree/22d54b014831cab31fd13ec4776f53a70061dec8
[note_row-cpp-2153]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/model/note/note_row.cpp#L2153
[sound-cpp-1926-1960]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/processing/sound/sound.cpp#L1926-L1960
[audio_file-cpp-64-71]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/storage/audio/audio_file.cpp#L64-L71
[audio_file-cpp-107-119]: https://github.com/gismya/deluge-generative/blob/22d54b014831cab31fd13ec4776f53a70061dec8/src/deluge/storage/audio/audio_file.cpp#L107-L119
