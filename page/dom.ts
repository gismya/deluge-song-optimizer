// The page's DOM helpers: its elements by id ($ and the PageElements map), h() to make elements, and what every step
// uses to show where it is: the status line, the progress bars and their detail line, goTo() and the error wording.

// The page's elements by id: index.html has each of these, but the ones the report makes (renderReport), which may be
// missing and so are `| null` (test/page.test.ts checks both against index.html). The one place the page tells the type
// checker what an element is.
interface PageElements {
	"advice-intro": HTMLElement | null;
	advice: HTMLElement | null;
	"another-song": HTMLButtonElement;
	"apply-detail": HTMLElement;
	"apply-left": HTMLElement;
	"apply-note": HTMLElement;
	"apply-progress": HTMLProgressElement;
	"apply-row": HTMLElement;
	"apply-status": HTMLElement;
	apply: HTMLButtonElement;
	"change-source": HTMLButtonElement;
	"confirm-files": HTMLElement;
	"confirm-go": HTMLButtonElement;
	"confirm-intro": HTMLElement;
	"confirm-playing": HTMLElement;
	"confirm-total": HTMLElement;
	"confirm-write": HTMLDialogElement;
	"device-done": HTMLElement;
	"device-files": HTMLElement;
	"device-history": HTMLElement;
	"device-originals": HTMLElement;
	"device-result": HTMLElement;
	"device-song": HTMLElement;
	"device-stale": HTMLElement;
	download: HTMLAnchorElement;
	drop: HTMLElement;
	fixes: HTMLFieldSetElement | null;
	"h-report-song": HTMLElement;
	measure: HTMLElement;
	notes: HTMLElement;
	"open-choices": HTMLElement;
	"others-result": HTMLElement | null;
	pads: HTMLElement | null;
	"pick-device": HTMLButtonElement;
	"pick-folder-btn": HTMLButtonElement;
	"pick-folder": HTMLInputElement;
	"pick-zip-btn": HTMLButtonElement;
	"pick-zip": HTMLInputElement;
	"port-go": HTMLButtonElement;
	"port-in": HTMLSelectElement;
	"port-out": HTMLSelectElement;
	"port-pick": HTMLElement;
	"progress-detail": HTMLElement;
	progress: HTMLProgressElement;
	"replace-options": HTMLDetailsElement;
	"replace-samples": HTMLInputElement;
	"replace-song-name": HTMLElement;
	"replace-song": HTMLInputElement;
	"replace-warnings": HTMLElement;
	report: HTMLElement;
	restart: HTMLButtonElement;
	"result-song": HTMLElement;
	"result-stale": HTMLElement;
	result: HTMLElement;
	"sample-size": HTMLElement | null;
	"sample-table": HTMLElement | null;
	"song-go": HTMLButtonElement;
	"song-label": HTMLElement;
	"song-pick": HTMLElement;
	"song-select": HTMLSelectElement;
	"source-bar": HTMLElement;
	"source-kind": HTMLElement;
	"source-name": HTMLElement;
	status: HTMLElement;
	"step-apply": HTMLElement;
	"step-open": HTMLElement;
	"step-report": HTMLElement;
	"try-example": HTMLButtonElement;
	"usb-tip": HTMLElement;
	verdict: HTMLElement | null;
	"write-device": HTMLButtonElement;
	"zip-new-only": HTMLElement;
}
export const $ = <K extends keyof PageElements>(id: K): PageElements[K] => document.getElementById(id) as PageElements[K];

export type Child = Node | string | number | null | undefined | false | Child[];
/** A prop: an attribute, a property (open, checked, a meter's numbers...), or an on* listener. Null and false: left out. */
type Prop<E> = string | number | boolean | null | undefined | ((ev: Event & { currentTarget: E }) => unknown);

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, Prop<HTMLElementTagNameMap[K]>> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(props)) {
		if (v == null || v === false) continue;
		if (k === "class") el.className = String(v);
		// the listener goes on el itself, so its event's currentTarget is el
		else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v as EventListener);
		else if (k in el && typeof v !== "string") Reflect.set(el, k, v);
		else el.setAttribute(k, String(v));
	}
	appendAll(el, children);
	return el;
}

/** Append the children, nested arrays flattened, null and false left out. */
function appendAll(el: Element, children: Child[]): void {
	for (const c of children) {
		if (Array.isArray(c)) appendAll(el, c);
		else if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
	}
}

// What was thrown: its message, as the page words errors (undefined for something without one).
export const messageOf = (e: unknown): unknown => (typeof e === "object" && e !== null && "message" in e ? e.message : undefined);
export const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export function status(text: string, isError = false): void {
	$("status").textContent = text;
	$("status").classList.toggle("error", isError);
}

export function progress(el: HTMLProgressElement, p: { done: number; total: number } | null): void {
	el.hidden = !p;
	if (p) {
		el.max = Math.max(1, p.total);
		el.value = p.done;
	}
}

/** Bring a step into view and put the focus on its heading, so keyboard and screen reader users land there too. */
export function goTo(sectionId: "step-report" | "step-apply"): void {
	const s = $(sectionId);
	s.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
	s.querySelector("h2")?.focus({ preventScroll: true });
}

// The live status region gets one line per phase; the running numbers go to #progress-detail, which isn't announced.
export const detail = (text: string) => ($("progress-detail").textContent = text);
