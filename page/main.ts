// The page, wired: loads every part (each adds its own listeners as it loads) and adds the listeners no part owns:
// the replace options, "Check another song" and "Start over". app.ts loads this once the dev fake Deluge is in.

import "./open.ts";
import "./usb.ts";
import "./check.ts";
import "./download.ts";
import "./write.ts";
import { $, reducedMotion } from "./dom.ts";
import { replaceChoice, state } from "./state.ts";
import { choiceChanged } from "./report.ts";

for (const id of ["replace-song", "replace-samples"] as const)
	$(id).addEventListener("change", () => {
		if (!state.session) return;
		state.session.setReplace(replaceChoice());
		choiceChanged();
	});

$("another-song").addEventListener("click", () => {
	$("step-open").scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
	$("song-select").focus({ preventScroll: true });
});

$("restart").addEventListener("click", () => {
	$("change-source").click();
	window.scrollTo({ top: 0 });
});
