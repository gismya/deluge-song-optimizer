// The firmware's param values as the song XML writes them: "0x" + hex with automation nodes (1.3), "1:" + the clip
// value and its nodes' offsets (1.4 on), or a plain decimal (paramValues), and a param's minimum (PARAM_MIN). The song
// scan (songxml.ts) reads every param through these; the voice model (load.ts) compares with PARAM_MIN.

const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;
const int32 = (hex: string): number => parseInt(hex, 16) | 0;

/**
 * A param string's values: [the value, then each automation node's value], or null. The firmware writes:
 * - "0x" + 8 hex digits, then 16 per automation node: its value (8) and position (8) (modulation/automation/
 *   auto_param.cpp:2050-2077, 1.3);
 * - "1:" + the clip value (8 hex digits, or "w" + 16), then per node its position (8 hex digits) and its offset from
 *   the clip value, encoded the same way (writeLayeredToFile, 1.4 on: in upstream's
 *   modulation/automation/auto_param_storage.cpp, which the fork doesn't have);
 * - a plain decimal (old files, and a few settings).
 * So a value is automated when there's more than one; a ":" alone doesn't say so.
 */
export function paramValues(s: string | null | undefined): [number, ...number[]] | null {
	if (s == null) return null;
	const v = String(s).trim();
	if (/^0x[0-9a-f]{9,}$/i.test(v)) {
		const out: [number, ...number[]] = [int32(v.slice(2, 10))];
		for (let i = 10; i + 16 <= v.length; i += 16) out.push(int32(v.slice(i, i + 8)));
		return out;
	}
	if (/^0x[0-9a-f]+$/i.test(v)) return [int32(v.slice(2))];
	if (v.startsWith("1:")) {
		let i = 2;
		const read = () => {
			if (v[i] === "w") {
				const n = Number(BigInt.asIntN(64, BigInt(`0x${v.slice(i + 1, i + 17)}`)));
				i += 17;
				return n;
			}
			const n = int32(v.slice(i, i + 8));
			i += 8;
			return n;
		};
		if (!/^[0-9a-f]{8}|^w[0-9a-f]{16}/i.test(v.slice(2))) return null;
		const clip = read();
		const clamp = (n: number) => Math.min(INT32_MAX, Math.max(INT32_MIN, n));
		const out: [number, ...number[]] = [clamp(clip)];
		while (i + 16 <= v.length) {
			i += 8; // the node's position
			out.push(clamp(clip + read()));
		}
		return out;
	}
	if (/^[0-9A-F]{8}$/.test(v)) return [int32(v)];
	if (/^-?\d+$/.test(v)) return [parseInt(v, 10)];
	return null;
}

/** A param's value (the one it sits at without automation), or null. */
export const paramValue = (s: string | null | undefined): number | null => paramValues(s)?.[0] ?? null;

/** A param at its minimum: the lowest 32-bit value. */
export const PARAM_MIN = -2147483648;
