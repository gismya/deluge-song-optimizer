// The page's entry (index.html loads app.js): puts the dev build's fake Deluge in when asked, then loads the page
// (page/main.ts), whose parts are in page/. All the logic is in lib/ (no DOM there).

/** What tools/fake_midi.ts exports (tools/fake_midi_check.ts checks it does). */
export interface FakeMidi {
	installFakeMidi(zipUrl: string): Promise<void>;
}

// Dev only (see tools/fake_midi.ts): ?fake-deluge=<zip> stands a fake Deluge in for Web MIDI. The module is only in the
// dev build (npm run build:dev); its path is a variable so the site build doesn't compile it into dist/, which also
// means the type check can't follow it: the import is taken to give what fake_midi.ts exports.
const fakeZip = new URLSearchParams(location.search).get("fake-deluge");
const fakeMidiModule = "./tools/fake_midi.js";
if (fakeZip)
	await (import(fakeMidiModule) as Promise<FakeMidi>)
		.then((m) => m.installFakeMidi(fakeZip))
		.catch((e) => console.warn("fake-deluge unavailable:", e));

// After the fake: the page's listeners go on as page/ loads, so none runs before Web MIDI is swapped. (A static import
// would load page/ first: a module waits for its imports, not for its siblings' top-level await.)
await import("./page/main.ts");
