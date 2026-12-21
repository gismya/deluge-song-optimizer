// A type check only: tsconfig.json sees this file, nothing runs or builds it. app.ts imports tools/fake_midi.js through
// a variable (so the site build doesn't compile it into dist/), which means tsc can't check that the module gives what
// app.ts takes it to give (its FakeMidi interface). This does: change one without the other and the type check fails.

import type { FakeMidi } from "../app.ts";
import type * as FakeMidiModule from "./fake_midi.ts";

export const fakeMidiGives = (m: typeof FakeMidiModule): FakeMidi => m;
