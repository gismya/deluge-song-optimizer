// What lib/ uses beyond the language (es2024): APIs the browser and Node both have, declared as far as lib/ uses them.
// tsconfig.lib.json type-checks lib/ with these and nothing else, so lib/ can't use the DOM (or Node) without the type
// check saying so; the page (app.ts, page/, help.ts) is where the DOM is. Only that check sees this file.

declare function setTimeout(handler: (...args: never[]) => unknown, ms?: number): unknown;
declare function clearTimeout(id: unknown): void;
declare const performance: { now(): number };
declare const console: { warn(...data: unknown[]): void };

declare class TextEncoder {
	encode(input?: string): Uint8Array<ArrayBuffer>;
}
declare class TextDecoder {
	decode(input?: Uint8Array): string;
}

// inflating a zip entry (zip.ts): new Blob([bytes]).stream().pipeThrough(new DecompressionStream(...)), then a Response
interface ReadableStream<R> {
	pipeThrough<T>(transform: { writable: WritableStream<R>; readable: ReadableStream<T> }): ReadableStream<T>;
}
interface WritableStream<W> {
	getWriter(): { write(chunk: W): Promise<void> };
}
declare class Blob {
	constructor(parts: Uint8Array[]);
	stream(): ReadableStream<Uint8Array>;
}
declare class DecompressionStream {
	constructor(format: "deflate" | "deflate-raw" | "gzip");
	readonly readable: ReadableStream<Uint8Array>;
	readonly writable: WritableStream<Uint8Array>;
}
declare class Response {
	constructor(body: ReadableStream<Uint8Array>);
	arrayBuffer(): Promise<ArrayBuffer>;
}
