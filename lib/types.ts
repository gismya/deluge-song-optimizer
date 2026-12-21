// The data the modules hand each other: a song package, the scanned song, the analysis, the findings and the rules
// table, the advice groups, the check session, the planner's output and the write-back plan. Types only: nothing here
// runs. Types used inside one module live beside it.

import type { DirLine } from "./sysexfs.ts";

// ---- a song package (package.ts) ----

/** A file of a package, or one given to packageFromFiles: its path from the card root, size, and lazy bytes. */
export interface FileSource {
	name: string;
	size: number;
	read(): Promise<Uint8Array>;
}

/** A file in a package. readHead (a Deluge over USB) reads only the first n bytes. */
export interface PackageEntry extends FileSource {
	readHead?(n: number): Promise<Uint8Array>;
}

/** A zip, a dropped folder or a whole card: files keyed by their path from the card root. */
export interface FilesPackage {
	device?: undefined;
	prefix: string;
	paths: string[];
	/** The songs (SONGS/…/*.XML), sorted. */
	songs: string[];
	/** The entry at a path, matched case-insensitively as FatFS does, or null. */
	get(path: string): PackageEntry | null;
	prepare?: undefined;
	stats?: undefined;
	onBytes?: undefined;
}

/** Bytes read from the Deluge so far, and the milliseconds spent reading them. */
export interface TransferStats {
	bytes: number;
	ms: number;
}

/** A folder listed on the card. */
export interface FolderEntry {
	name: string;
	isDir: true;
}

/** A Deluge's card over USB: folders are listed when a song needs them, files read when the analysis needs them. */
export interface DevicePackage {
	device: true;
	fs: CardFs;
	prefix: "";
	readonly paths: string[];
	songs: string[];
	stats: TransferStats;
	get(path: string): PackageEntry | null;
	/** A folder's entries by lower-case name, or null if there's no such folder. Listed once, then kept. */
	listDir(dir: string): Promise<Map<string, PackageEntry | FolderEntry> | null>;
	/** Drop a folder's listing and the bytes read from files in it (after writing to it). */
	forget(dir: string): void;
	/** Calls the listener with the stats as bytes come in; returns the unsubscribe. */
	onBytes(listener: (stats: TransferStats) => void): () => void;
	/** List the folders a song's references point into, so get() can answer for them. */
	prepare(songPath: string, refsOf?: (songBytes: Uint8Array) => string[]): Promise<void>;
}

export type Package = FilesPackage | DevicePackage;

// ---- the card's file system (sysexfs.ts SysexFs is one; the tests' fakes are others) ----

/** A folder entry as the Deluge lists it (sysexfs.ts DirLine). isDir: the FAT directory attribute (0x10). */
export type DirEntry = DirLine & { isDir: boolean };

export interface Progress {
	done: number;
	total: number;
}

export interface ReadOptions {
	start?: number;
	length?: number;
	onProgress?: (p: Progress) => void;
	onOpen?: (info: { size: number }) => void;
}

/** What the package and the write-back need of the card. */
export interface CardFs {
	dir(path: string): Promise<DirEntry[]>;
	stat(path: string): Promise<DirEntry | null>;
	readFile(path: string, opts?: ReadOptions): Promise<Uint8Array>;
	writeFile(path: string, data: Uint8Array, opts?: { onProgress?: (p: Progress) => void }): Promise<void>;
	rename(from: string, to: string): Promise<void>;
	delete(path: string): Promise<void>;
}

// ---- the song XML (songxml.ts) ----

/** Where a value sits in the song text (latin1, so string indices are byte offsets). */
export interface Span {
	start: number;
	end: number;
}

export interface SpanValue extends Span {
	value: string;
}

/** An element of the light tree parseXml builds. */
export interface XmlNode {
	name: string;
	start: number;
	end: number;
	attrs: Map<string, SpanValue>;
	children: XmlNode[];
	text: SpanValue | null;
	parent: XmlNode | null;
	contentStart: number;
	contentEnd: number;
}

/** A field as an attribute or a child element's text. start -1: an element with no content to write into. */
export interface Field extends SpanValue {
	form: "attr" | "element";
}

export type PositionName = "startSamplePos" | "endSamplePos" | "startLoopPos" | "endLoopPos";

/** A sample position's value and where it sits. */
export interface Position extends Span {
	value: number;
}

export type Positions = Partial<Record<PositionName, Position>>;

/** What a sample reference belongs to. soundIndex: the sound's index in scan.sounds (-1 if none). */
export type RefContext = { kind: "audioClip"; name: string } | { kind: "sound"; name: string; inKit: boolean; soundIndex: number };

/** A sample reference in the song. active: the firmware loads it; wavetable: a wavetable oscillator or range. */
export interface SongRef {
	owner: string;
	attr: "filePath" | "fileName";
	/** As written in the XML: CP437 bytes as latin1 characters. */
	path: string;
	span: Span;
	form: Field["form"];
	active: boolean;
	wavetable: boolean;
	positions: Positions;
	context: RefContext;
}

/** A note as [position, length], in ticks (or samples, in the voice simulation). */
export type Note = [number, number];

export interface RowInfo {
	length: number | null;
	muted: boolean;
	notes: Note[];
}

/** A clip as the voice estimate reads it. */
export interface ClipInfo {
	section: number;
	length: number;
	rows: RowInfo[];
}

/** A delay's state: ANALOG on, and running (feedback above 0 or patched). */
export interface DelayState {
	analog: boolean;
	on: boolean;
}

/** What keeps a filter running on every voice, or null when it's off. */
export type FilterUse = "set" | "morph" | "cable" | "expression" | "drive" | null;

/** envelope1's longest decay and release and most sustain, as param values, or null if not set. */
export interface Envelope {
	decay: number | null;
	sustain: number | null;
	release: number | null;
}

/** A synth or kit row, as scanSong reads it. */
export interface Sound {
	name: string;
	node: XmlNode;
	inKit: boolean;
	kitNode: XmlNode | null;
	kitName: string | null;
	polyphonic: string;
	mode: string;
	voicePriority: number;
	maxVoices: number | null;
	lpfMode: string;
	modFXType: string;
	dx7EngineMode: string | null;
	oscTypes: string[];
	unison: number;
	unisonSpread: number;
	/** The noise oscillator is up (any value above 0, automation included). */
	noise: boolean;
	arp: boolean;
	arpNotes: { ratchets: boolean; chords: boolean };
	delay: DelayState;
	filters: { lpf: FilterUse; hpf: FilterUse };
	release: number | null;
	env: Envelope;
	pitchMovers: string[];
	clips: ClipInfo[];
	timeStretch: boolean;
	loopModes: (string | null)[];
}

export interface AudioClipInfo {
	name: string;
	node: XmlNode;
	path: string;
	pitchSpeedIndependent: boolean;
	section: number;
	length: number;
	start: number;
	end: number | null;
	transpose: number;
	cents: number;
	delay: DelayState;
}

/** Something that runs an analog delay; sound: its index in scan.sounds, for a sound. */
export interface AnalogDelay {
	name: string;
	sound?: number;
}

/** scanSong's result (a text without a song element has none of these). samplesPerTick: null without a tempo. */
export interface SongScan {
	firmwareVersion: string | null;
	samplesPerTick: number | null;
	refs: SongRef[];
	sounds: Sound[];
	audioClips: AudioClipInfo[];
	reverbSenders: string[];
	analogDelays: AnalogDelay[];
}

// ---- audio files (audio.ts) ----

export type Container = "wav" | "aiff" | "aifc";

export interface ChunkInfo {
	id: string;
	offset: number;
	size: number;
}

export interface Loop {
	start: number;
	end: number;
}

/** A WAV smpl chunk: its bytes, its unity note and its loops. */
export interface Smpl {
	unityNote: number;
	raw: Uint8Array;
	loops: Loop[];
}

/** parseAudio's result. container null: not a WAV or AIFF. dataOffset -1: no data chunk seen. */
export interface AudioInfo {
	size: number;
	container: Container | null;
	formatTag: number | null;
	extensible: boolean;
	subFormat?: number | null;
	float: boolean;
	channels: number;
	rate: number;
	bits: number;
	frames: number;
	dataOffset: number;
	dataBytes: number;
	chunks: ChunkInfo[];
	dataLast: boolean;
	smpl: Smpl | null;
	inst: Uint8Array | null;
	/** A Serum wavetable's cycle length (clm chunk). */
	clm: number | null;
	commSize: number | null;
	bigEndian: boolean;
}

export type LoadProblemCode =
	| "empty"
	| "tooBig"
	| "aifc"
	| "notAudio"
	| "noFmt"
	| "extensible"
	| "format"
	| "comm18"
	| "bits"
	| "channels"
	| "rate"
	| "noData";

/** Why the Deluge won't load a file. */
export interface LoadProblem {
	code: LoadProblemCode;
	message: string;
}

/** How a stereo file becomes mono: one side, or both mixed. */
export type MonoMode = "LEFT" | "RIGHT" | "MIX";

/** How a stereo file's channels relate (mono.ts classifyStereo). */
export interface StereoClass {
	auto: MonoMode;
	identical: boolean;
	nearMono: boolean;
	diffDb: number;
	safe: boolean;
}

// ---- the analysis (analyze.ts) ----

/** A reference with the package file it resolves to (null: missing). viaFallback: found in the collect-media folder. */
export interface ResolvedRef extends SongRef {
	resolved: string | null;
	viaFallback: boolean;
}

/** A sample the song uses, by its package path. stereo: null unless it's a decodable stereo file. */
export interface AnalysisFile {
	path: string;
	refs: ResolvedRef[];
	/** The names of the sounds and audio clips that use it. */
	users: Set<string>;
	wavetable: boolean;
	size: number;
	info: AudioInfo;
	problems: LoadProblem[];
	decodable: boolean;
	stereo: StereoClass | null;
}

/** One song of a package, analysed. onCard: the package is the Deluge's card (over USB). */
export interface Analysis {
	songPath: string;
	songText: string;
	scan: SongScan;
	refs: ResolvedRef[];
	files: Map<string, AnalysisFile>;
	sounds: Sound[];
	audioClips: AudioClipInfo[];
	reverbSenders: string[];
	analogDelays: AnalogDelay[];
	onCard: boolean;
}

/** Which other songs use the analysis's files: file path -> song paths. */
export type OtherUsers = Map<string, Set<string>>;

/** analyze()'s progress: a file's header or its whole audio being read, then the end (file null). */
export type AnalyzeProgress =
	| { phase: "header" | "audio"; done: number; total: number; file: string; bytesTotal: number }
	| { phase?: undefined; done: number; total: number; file: null; bytesTotal?: undefined };

// ---- what a sound does in the song (load.ts) ----

/**
 * What keeps a sound's voices going after its note, and whether it's long enough to pile voices up: the release after
 * a note-off, the decay (SUSTAIN 0: note-offs are ignored), or the sample (a one-shot plays to its end).
 */
export interface Tail {
	kind: "release" | "decay" | "sample";
	long: boolean;
}

/** How a sound's voices start and end. cap: MAX VOICES (Infinity: no cap). */
export interface VoiceModel {
	duration(noteSamples: number): number;
	rule: "poly" | "mono" | "legato" | "auto";
	cap: number;
}

/** One sound's record (soundRecords): avg and peak are its voices over its busiest clip, null without a tempo. */
export interface SoundRecord {
	index: number;
	name: string;
	plays: boolean;
	hasNotes: boolean;
	tail: Tail;
	avg: number | null;
	peak: number | null;
	arp: boolean;
	stereoFiles: string[];
	model: VoiceModel;
}

/** An audio clip in the voice estimate: one voice. */
export interface AudioClipVoices {
	name: string;
	audioClip: true;
	avg: number;
	peak: number;
	plays: true;
	arp: false;
}

/** The clips launched together: each sound or audio track with its busiest clip in it. */
export interface Section {
	section: number;
	avg: number;
	peak: number;
	sounds: Map<number | string, { name: string; avg: number; peak: number }>;
}

export interface VoiceEstimate {
	sounds: (SoundRecord | AudioClipVoices)[];
	sections: Section[];
	busiest: Section | null;
}

// ---- the rules and their findings (rules.ts) ----

export type RuleKind = "error" | "fix" | "advice";

/** The rules table's ids (rules.ts RULES; a test checks the two match), so a comparison with one is checked. */
export type RuleId =
	| "E-missing"
	| "E-unloadable"
	| "F-rate"
	| "F-mono-safe"
	| "F-mono-side"
	| "F-mono-stereo"
	| "F-bits"
	| "F-format"
	| "A-timestretch"
	| "A-clip-stretch"
	| "A-unison"
	| "A-poly"
	| "A-arp-notes"
	| "A-pitch-moves"
	| "A-delay"
	| "A-dx7"
	| "A-grain"
	| "A-drive"
	| "A-filters"
	| "A-reverb"
	| "A-many-sounds"
	| "A-unused-rows"
	| "A-priority"
	| "A-shared";

export type Saving = "CPU" | "RAM" | "SD";

export interface LearnMore {
	label: string;
	url: string;
}

/** A file's conversion, built by its ticked fixes' apply(op) (planner.ts fileOps). */
export interface FileOp {
	rate?: number;
	mono?: MonoMode;
	bits?: number;
	format?: boolean;
	fixes: FixFinding[];
}

/** What a rule's detect() knows beside the analysis: which other songs use its files (null until read), and the table
 * runRules runs. */
export interface RuleContext {
	otherUsers: OtherUsers | null;
	rules: readonly Rule[];
}

/** What an error rule finds. technical: the firmware's reason. */
export interface ErrorDetected {
	file?: string;
	message: string;
	technical?: string;
}

/** What a fix rule finds: a checkbox for one file. label: the short text by the box. */
export interface FixDetected {
	file: string;
	label: string;
	message: string;
	saves: Saving[];
	/** How it changes the sound, or false. */
	changesSound: string | false;
	/** It makes a sample play that doesn't. */
	restores?: boolean;
	defaultOn: boolean;
	/** Add the change to the file's conversion. */
	apply(op: FileOp): void;
}

/** What an advice rule finds: a setting to change on the Deluge. */
export interface AdviceDetected {
	message: string;
	/** What it's about, as the card lists it (a sound, a kit, a clip, a file). */
	subject?: string | null;
	/** The index of the sound it's about (analysis.sounds), if it's about one. */
	sound?: number | null;
	detail?: string | null;
	file?: string;
	/** The fix rule whose ticked fix on `file` takes care of it alone. */
	solvedBy?: RuleId | null;
	/** The stereo files the sound plays (A-unison). */
	stereoFiles?: string[];
	/** Its place in the card (A-filters sorts by it). */
	rank?: number;
}

interface DetectedByKind {
	error: ErrorDetected;
	fix: FixDetected;
	advice: AdviceDetected;
}

/** The fields runRules gives every finding, before the detected ones (which may override them). */
export interface FindingHead<K extends RuleKind> {
	id: string;
	rule: RuleId;
	kind: K;
	title: string;
	gist: string;
	why: string | null;
	cite: string;
	learnMore: LearnMore | null;
	defaultOn: boolean;
	changesSound: string | false;
	saves: Saving[];
}

export type ErrorFinding = FindingHead<"error"> & ErrorDetected;
export type FixFinding = FindingHead<"fix"> & FixDetected;
export type AdviceFinding = FindingHead<"advice"> & AdviceDetected;
export type Finding = ErrorFinding | FixFinding | AdviceFinding;

interface RuleBase<K extends RuleKind> {
	id: RuleId;
	kind: K;
	title: string;
	/** Its one line on the help page, a dozen words. */
	gist: string;
	/** What makes it fire, in plain words. */
	when: string;
	why?: string;
	/** Where in the firmware it comes from (src/deluge/…). */
	cite: string;
	learnMore?: LearnMore;
	/** earlier: the findings of the rules above it in the table. */
	detect(analysis: Analysis, earlier: Finding[], context: RuleContext): DetectedByKind[K][];
}

export interface ErrorRule extends RuleBase<"error"> {
	ticked?: never;
	mono?: never;
	heavy?: never;
}

export interface FixRule extends RuleBase<"fix"> {
	/** Whether its box starts ticked. */
	ticked: boolean;
	/** It makes a stereo file mono, so a sound playing the file no longer does twice the work (report.ts stillStereo). */
	mono?: true;
	heavy?: never;
}

export interface AdviceRule extends RuleBase<"advice"> {
	ticked?: never;
	mono?: never;
	/** Heavy enough that voice priority matters (A-priority reacts to it). */
	heavy?: boolean;
}

/** An entry of the RULES table. */
export type Rule = ErrorRule | FixRule | AdviceRule;

// ---- the advice cards (report.ts) ----

export interface AdviceItem {
	readonly finding: AdviceFinding;
	/** The title of its solvedBy fix when that's ticked for its file (it takes care of it), else null. */
	readonly solvedByFix: string | null;
	/** A stereo file it plays has no ticked mono fix. */
	readonly stillStereo: boolean;
}

/** One card: an advice rule's findings. silent: findings left out because their sound doesn't play. */
export interface AdviceGroup {
	readonly rule: RuleId;
	readonly title: string;
	readonly gist: string;
	readonly why: string | null;
	readonly learnMore: LearnMore | null;
	readonly items: readonly AdviceItem[];
	readonly silent: number;
	readonly solved: boolean;
}

// ---- the planner (planner.ts) ----

/** What convertFile writes. */
export interface OutputFormat {
	channels: number;
	rate: number;
	bits: number;
	frames: number;
}

export interface ConvertResult {
	data: Uint8Array;
	oldFrames: number;
	newFrames: number;
	resampled: boolean;
	summary: string;
}

/** A file of the optimized package. existing: the package already holds these exact bytes. replaces: the original it
 * overwrites (the experimental replace options). */
export interface OutputEntry {
	name: string;
	data: Uint8Array;
	kind: "song" | "converted" | "sample" | "notes";
	existing: boolean;
	replaces?: string;
}

/** A sample the optimized song uses differently: converted, replaced, or its path written out in full. */
export interface Change {
	from: string;
	to: string;
	summary: string;
	/** The titles of the fixes that changed it. */
	fixes: string[];
	existing?: boolean;
	replaced?: boolean;
}

export interface Optimized {
	songName: string;
	changes: Change[];
	notes: string;
	entries: OutputEntry[];
}

/** buildOptimized's progress per file; file null at the end. */
export type BuildProgress = { done: number; total: number; file: string } | { done: number; total: number; file: null };

export interface ReplaceOptions {
	replaceSong: boolean;
	replaceSamples: boolean;
}

export interface BuildOptions extends Partial<ReplaceOptions> {
	onProgress?: (p: BuildProgress) => void;
	yieldEvery?: () => Promise<unknown>;
	/** false: leave out the unchanged samples (and don't read them). */
	includeUnchanged?: boolean;
	/** Lower-case paths to treat as taken (names this page zipped or wrote before). */
	reserved?: ReadonlySet<string>;
}

// ---- the check session (session.ts) ----

/** What's still wrong once the ticked fixes are applied. */
export interface LeftOver {
	missing: number;
	/** Can't play, and no fix makes it. */
	stuck: number;
	/** Can't play unless its fix is ticked. */
	unticked: number;
}

/** A file the ticked fixes convert: its size now and once converted (bigger, for a rate raised to 44.1 kHz). */
export interface ConvertedFile {
	readonly path: string;
	readonly before: number;
	readonly after: number;
}

/**
 * What follows from the choice of fixes (session.ts summary). restored: the files the ticked fixes make play.
 * converted: the other files they convert. before, after: the samples' total size now and once converted.
 * changesSound: how the ticked fixes change the sound, once each; soundChanging: how many of them do. shared: the
 * files other songs use too ("Other songs use these samples too"), null until the other songs are read.
 */
export interface SessionSummary {
	readonly ticked: readonly FixFinding[];
	readonly restored: readonly string[];
	readonly converted: readonly ConvertedFile[];
	readonly changesSound: readonly string[];
	readonly soundChanging: number;
	readonly before: number;
	readonly after: number;
	readonly errors: readonly ErrorFinding[];
	readonly left: Readonly<LeftOver>;
	readonly advice: readonly AdviceGroup[];
	readonly shared: readonly string[] | null;
}

/** What the replace options would do. otherSongs: null until the other songs are read. */
export interface ReplaceEffects {
	readonly samples: readonly string[];
	readonly resampled: readonly string[];
	readonly soundChanged: readonly string[];
	readonly otherSongs: readonly string[] | null;
}

/** One checked song: its findings and the musician's choice of fixes (session.ts). What it returns is its own. */
export interface CheckSession {
	readonly pkg: Package;
	readonly analysis: Analysis;
	readonly findings: readonly Finding[];
	readonly fixes: readonly FixFinding[];
	readonly replace: ReplaceOptions;
	isTicked(id: string): boolean;
	isImplied(id: string): boolean;
	tick(id: string, on: boolean): void;
	setReplace(choice?: Partial<ReplaceOptions>): void;
	setOtherUsers(map: OtherUsers): void;
	key(): string;
	summary(): SessionSummary;
	sizeOf(path: string): number;
	songName(): string;
	replaceEffects(): ReplaceEffects;
	build(opts?: BuildOptions): Promise<Optimized>;
}

// ---- writing back over USB (writeback.ts) ----

export interface PlannedFile {
	path: string;
	data: Uint8Array;
	/** It replaces the file of that name on the card. */
	replace?: boolean;
}

/** What a write-back writes, and the converted files already on the card. */
export interface WritePlan {
	files: PlannedFile[];
	reused: string[];
	songName: string;
}

export interface WriteProgress {
	file: string;
	index: number;
	count: number;
	done: number;
	total: number;
}
