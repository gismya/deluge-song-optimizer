// How a transfer is going, for the status lines over USB: how fast (rateOf, phaseMeter), how long (secs) and the
// "1.2 of 4.5 MB, 190 KB/s, about 17 s left" line (transferText).

import { size } from "../lib/words.ts";
import type { TransferStats } from "../lib/types.ts";

export const secs = (s: number): string => (s < 1 ? "under a second" : s < 90 ? `about ${Math.round(s)} s` : `about ${Math.round(s / 60)} min`);
export const rateOf = (stats: TransferStats): number | null => (stats.ms > 200 ? (stats.bytes / stats.ms) * 1000 : null);

/** "1.2 of 4.5 MB, 190 KB/s, about 17 s left" for a transfer that has moved done of total bytes. */
export function transferText(done: number, total: number, rate: number | null): string {
	const parts = [`${size(done)} of ${size(total)}`];
	if (rate) parts.push(`${size(rate)}/s`, `${secs(Math.max(0, total - done) / rate)} left`);
	return parts.join(", ");
}

/** Bytes per second since a phase began; null until there's enough to go on. */
export function phaseMeter() {
	let b0 = 0;
	let t0 = 0;
	return {
		start: (bytes: number) => ((b0 = bytes), (t0 = performance.now())),
		rate: (bytes: number) => {
			const ms = performance.now() - t0;
			return ms > 500 && bytes > b0 ? ((bytes - b0) / ms) * 1000 : null;
		},
		since: (bytes: number) => bytes - b0,
	};
}
