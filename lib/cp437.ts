// The firmware's FatFS is built with code page 437 (src/fatfs/ffconf.h: FF_CODE_PAGE 437, FF_LFN_UNICODE 0), so a
// non-ASCII file name sits in the song XML as raw CP437 bytes. The XML is read as latin1 (one char per byte); these
// map those chars to Unicode (to match zip/folder names) and back.

const HIGH =
	"ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ";

const REVERSE = new Map([...HIGH].map((c, i) => [c, String.fromCharCode(0x80 + i)]));

/** latin1 string of CP437 bytes -> Unicode string */
export function cp437ToUnicode(s: string): string {
	let out = "";
	for (const ch of s) {
		const c = ch.charCodeAt(0);
		out += c < 0x80 ? ch : HIGH[c - 0x80];
	}
	return out;
}

/** Unicode string -> latin1 string of CP437 bytes, or null if a character has no CP437 code. */
export function unicodeToCp437(s: string): string | null {
	let out = "";
	for (const ch of s) {
		if (ch.charCodeAt(0) < 0x80) out += ch;
		else {
			const c = REVERSE.get(ch);
			if (c === undefined) return null;
			out += c;
		}
	}
	return out;
}
