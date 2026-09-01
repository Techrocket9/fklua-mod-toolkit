import * as fs from "fs";
import * as path from "path";

/**
 * The debug map `fklua mod` writes beside the Lua it generates.
 *
 * A guest function's identity is the one thing the generated Lua cannot carry:
 * `fk_module.lua` is one flat file of numbered locals, so a Factorio stack frame
 * in it says only which line. The map turns that line back into the guest
 * function's name, and, where the guest wasm carried DWARF, into the guest
 * source file and line the function was declared at.
 *
 * Nothing here spawns anything or knows about VS Code: it is the parsing,
 * lookup and discovery half, so the debug-adapter middleware that uses it stays
 * small enough to read and this stays testable without a running Factorio.
 *
 * Everything is DEFENSIVE by contract. The map is written by a different
 * program on its own release cadence, so an unknown field is ignored, a
 * malformed entry is dropped rather than fatal, and a version this build does
 * not understand yields nothing at all instead of a guess.
 */

/** The map format version this build understands. */
export const debugMapVersion = 1;

/** One emitted function's Lua line range and what it was in the guest. */
export interface DebugMapFunction {
	/** 1-based inclusive Lua line range of the emitted function body. */
	lua: [number, number]
	/** The guest wasm function index, where the emitter recorded one. */
	wasm?: number
	/** Human-readable guest function name, demangled where the emitter could. */
	name: string
	/**
	 * Guest source file, only when the guest wasm carried DWARF.
	 *
	 * Stored exactly as the emitter wrote it, which is an ABSOLUTE path for a
	 * TinyGo guest and a `comp_dir`-relative one for Rust. That split is not a
	 * rule fklua applies but a consequence of what each toolchain puts in its
	 * DWARF, so treat it as an observation about today's toolchains rather than
	 * something to branch on. `annotateFrameName` shortens it for display;
	 * nothing shortens it here, so a later consumer that wants to open the file
	 * still has the path the emitter meant.
	 */
	src?: string
	/** Guest source line, only when the guest wasm carried DWARF. */
	line?: number
}

/** A parsed map, with its functions sorted and non-overlapping. */
export interface DebugMap {
	/** The Lua file this map describes, e.g. `fk_module.lua`. */
	module: string
	/** Sorted ascending by `lua[0]`. */
	functions: DebugMapFunction[]
}

/**
 * The generated Lua files a map can exist for.
 *
 * `fklua mod` emits the control-stage module always and the data-stage one only
 * for a project that has a data module, so the second may legitimately never
 * appear.
 */
export const debugMapModules = ["fk_module.lua", "fk_data_module.lua"] as const;

/** The map file that belongs beside `module`: `fk_module.lua` -> `fk_module.map.json`. */
export function debugMapFileName(module:string):string {
	return module.replace(/\.lua$/, "") + ".map.json";
}

/**
 * Which generated module a debug adapter's source path names, if any.
 *
 * Factorio reports a frame's source as a real filesystem path when it can and
 * as a `__modname__/file.lua` style name when it cannot, so this splits on both
 * separators and compares only the last segment. The comparison is on the whole
 * segment: `fk_data_module.lua` is its own module and must not be mistaken for
 * a `fk_module.lua` that happens to be a suffix of it.
 */
export function debugMapModuleOf(sourcePath:string|undefined):string|undefined {
	if (!sourcePath) { return undefined; }
	const base = sourcePath.split(/[\\/]/).pop();
	if (!base) { return undefined; }
	return (debugMapModules as readonly string[]).includes(base) ? base : undefined;
}

function isFiniteInteger(value:unknown):value is number {
	return typeof value === "number" && Number.isInteger(value);
}

/**
 * One `functions` entry, or `undefined` when it is not usable.
 *
 * A range needs two integers in order and a name needs to be a non-empty
 * string; anything else is dropped, because a half-read entry would annotate a
 * frame with a lie and a dropped one only leaves the frame as it already was.
 * `wasm`, `src` and `line` are optional enrichment and a wrong-shaped one is
 * skipped without taking the entry with it.
 */
function parseFunction(raw:unknown):DebugMapFunction|undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) { return undefined; }
	const entry = raw as Record<string, unknown>;

	const lua = entry["lua"];
	if (!Array.isArray(lua) || lua.length < 2) { return undefined; }
	const first = lua[0] as unknown;
	const last = lua[1] as unknown;
	if (!isFiniteInteger(first) || !isFiniteInteger(last)) { return undefined; }
	if (first > last) { return undefined; }

	const name = entry["name"];
	if (typeof name !== "string" || name === "") { return undefined; }

	const parsed:DebugMapFunction = { lua: [first, last], name: name };
	if (isFiniteInteger(entry["wasm"])) { parsed.wasm = entry["wasm"]; }
	if (typeof entry["src"] === "string" && entry["src"] !== "") { parsed.src = entry["src"]; }
	if (isFiniteInteger(entry["line"])) { parsed.line = entry["line"]; }
	return parsed;
}

/**
 * A map from the bytes of a `*.map.json`, or `undefined`.
 *
 * `undefined` covers every way this can fail and they are all normal: no map
 * was emitted, the file is from a newer format this build cannot read, or it is
 * not JSON at all. A caller that got nothing back leaves frames alone, which is
 * exactly the behaviour of a toolkit build that predates maps entirely.
 *
 * `defaultModule` names the module when the document does not, since the reader
 * always knows which file it opened and the field is only a cross-check.
 *
 * The result is sorted by `lua[0]` even though the format says it already is:
 * the lookup below is a binary search and an unsorted input would make it
 * silently wrong rather than loudly broken.
 */
export function parseDebugMap(text:string, defaultModule?:string):DebugMap|undefined {
	let raw:unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return undefined;
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) { return undefined; }
	const doc = raw as Record<string, unknown>;

	if (doc["fklua_map"] !== debugMapVersion) { return undefined; }

	const module = typeof doc["module"] === "string" && doc["module"] !== "" ?
		doc["module"] : defaultModule;
	if (!module) { return undefined; }

	const rawFunctions = doc["functions"];
	const functions:DebugMapFunction[] = [];
	if (Array.isArray(rawFunctions)) {
		for (const rawFunction of rawFunctions as unknown[]) {
			const parsed = parseFunction(rawFunction);
			if (parsed) { functions.push(parsed); }
		}
	}
	functions.sort((a, b)=>a.lua[0]-b.lua[0]);

	return { module: module, functions: functions };
}

/**
 * The function covering `line`, by binary search, or `undefined`.
 *
 * Ranges are non-overlapping, so the candidate is the last one that starts at
 * or before the line; it is a hit only if the line is also inside its end. A
 * line between two functions belongs to neither and gets nothing.
 */
export function lookupDebugMap(map:DebugMap|undefined, line:number):DebugMapFunction|undefined {
	if (!map || !Number.isFinite(line)) { return undefined; }
	const functions = map.functions;
	let low = 0;
	let high = functions.length-1;
	let found:DebugMapFunction|undefined;
	while (low <= high) {
		const mid = Math.floor((low+high)/2);
		if (functions[mid].lua[0] <= line) {
			found = functions[mid];
			low = mid+1;
		} else {
			high = mid-1;
		}
	}
	return found && line <= found.lua[1] ? found : undefined;
}

/**
 * A source path trimmed to its last two segments, for DISPLAY only.
 *
 * A TinyGo guest's `src` arrives absolute, so the honest path is routinely
 * something like `/private/tmp/build-1234/demo-mod/guest/go/main.go`. That is
 * unreadable in a call-stack column, where the name has to compete with every
 * other frame for a narrow strip of the screen.
 *
 * Last two segments rather than an anchor rule ("cut below `guest/` or `src/`")
 * for three reasons. It is BOUNDED: a frame name does not grow with how deep
 * the author nested a package, which is the property a fixed-width column
 * needs. It is TOOLCHAIN-NEUTRAL: `guest/go` is a scaffold convention rather
 * than a rule fklua imposes, `--guest-module` can put a guest anywhere, and a
 * path may contain the anchor twice (a cargo registry path has two `src/`
 * components) so an anchor rule needs a first-or-last tiebreak that is a bug
 * waiting to be found. And it never makes the SHORT case worse: Rust's
 * `comp_dir`-relative `src/collect.rs` is already two segments and comes back
 * untouched, where cutting below `src/` would strip it to `collect.rs` and lose
 * the directory that made it meaningful.
 *
 * Both separators are recognised and the original is preserved, since the path
 * is whatever the guest toolchain recorded rather than something built here.
 */
export function shortenSourcePath(src:string):string {
	const last = Math.max(src.lastIndexOf("/"), src.lastIndexOf("\\"));
	if (last < 1) { return src; }
	const head = src.slice(0, last);
	const before = Math.max(head.lastIndexOf("/"), head.lastIndexOf("\\"));
	return before < 0 ? src : src.slice(before+1);
}

/**
 * How a matched function is spelled in a stack frame or in output text.
 *
 * `name (src:line)` with DWARF, `name (src)` when the emitter knew the file but
 * not the line, and the bare name otherwise. The name alone is the guaranteed
 * baseline: the wasm name section is always present in a scaffolded build,
 * while DWARF depends on the toolchain and the build profile.
 *
 * The one and only place a `src` is rendered, which is why shortening it here
 * covers stack frames and rewritten text both, and why the entry itself keeps
 * the emitter's path untouched.
 */
export function annotateFrameName(entry:DebugMapFunction):string {
	const src = entry.src === undefined ? undefined : shortenSourcePath(entry.src);
	if (src && entry.line !== undefined) { return `${entry.name} (${src}:${entry.line})`; }
	if (src) { return `${entry.name} (${src})`; }
	return entry.name;
}

function escapeForRegExp(text:string):string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * `text` with every resolvable `<module>:<line>` given the guest function it is in.
 *
 * Best effort and non-destructive: a match whose line falls in no range is left
 * exactly as it was, and the original `fk_module.lua:4211` always stays in
 * place with ` [name (src:line)]` appended after it, so a reader can still see
 * the real Lua location an error was reported at.
 *
 * The left-hand guard keeps `fk_data_module.lua:12` from being read as a
 * `fk_module.lua` hit; a path separator before the name is fine, a name
 * character is not.
 */
export function rewriteText(map:DebugMap|undefined, text:string):string {
	if (!map || map.functions.length === 0 || !text) { return text; }
	const pattern = new RegExp(`(?<![A-Za-z0-9_])${escapeForRegExp(map.module)}:(\\d+)`, "g");
	return text.replace(pattern, (match, digits:string)=>{
		const entry = lookupDebugMap(map, Number(digits));
		return entry ? `${match} [${annotateFrameName(entry)}]` : match;
	});
}

/** `rewriteText` over every map a session has loaded. */
export function rewriteTextAll(maps:Iterable<DebugMap>, text:string):string {
	let result = text;
	for (const map of maps) { result = rewriteText(map, result); }
	return result;
}

/**
 * The map file that would describe the module a source path names.
 *
 * `fklua mod` writes the map beside the Lua inside the emitted package, so the
 * directory containing the frame's file is the directory to look in. A source
 * path Factorio reported as a `__modname__/...` name rather than a real path
 * yields a path that will simply not exist, which is the same non-answer as a
 * mod that shipped no map.
 */
export function debugMapPathFor(sourcePath:string):string|undefined {
	const module = debugMapModuleOf(sourcePath);
	if (!module) { return undefined; }
	return path.join(path.dirname(sourcePath), debugMapFileName(module));
}

/**
 * Where the message rewriter gets its maps.
 *
 * An interface rather than a dictionary because the real implementation loads
 * lazily off disk the first time a frame names a file, and caches the absence
 * as firmly as the presence. A test hands over a fixture instead.
 */
export interface DebugMapSource {
	/** The map for the module this debug-adapter source path names, if any. */
	forSourcePath(sourcePath:string|undefined):DebugMap|undefined
	/** Every map loaded so far, for text that names a module but no directory. */
	loaded():Iterable<DebugMap>
}

/**
 * The maps one debug session has found, found once and remembered.
 *
 * Absence is the ordinary case and costs one failed open, remembered as firmly
 * as a hit: a plain Lua mod, a mod built by an older `fklua`, and a mod with no
 * data module all reach this and none of them is a problem worth a message.
 * Nothing here throws; a session that can read no maps behaves exactly like the
 * toolkit did before there were any.
 */
export class SessionDebugMaps implements DebugMapSource {
	/** Absolute map path -> the map, or `null` for "looked, nothing there". */
	private readonly byPath = new Map<string, DebugMap|null>();

	private load(file:string, module:string):DebugMap|undefined {
		const cached = this.byPath.get(file);
		if (cached !== undefined) { return cached ?? undefined; }
		let map:DebugMap|null = null;
		try {
			map = parseDebugMap(fs.readFileSync(file, "utf8"), module) ?? null;
		} catch (error) {
			map = null;
		}
		this.byPath.set(file, map);
		return map ?? undefined;
	}

	forSourcePath(sourcePath:string|undefined):DebugMap|undefined {
		if (!sourcePath) { return undefined; }
		const module = debugMapModuleOf(sourcePath);
		if (!module) { return undefined; }
		const file = debugMapPathFor(sourcePath);
		return file ? this.load(file, module) : undefined;
	}

	loaded():DebugMap[] {
		const maps:DebugMap[] = [];
		for (const map of this.byPath.values()) {
			if (map) { maps.push(map); }
		}
		return maps;
	}

	/**
	 * Look for maps under a mod directory, before any frame has named a file.
	 *
	 * The lazy path needs a stack frame to work from, and error output arrives
	 * long before the first one; a mod directory is known from the launch
	 * configuration at session start, so this walks its top level once and
	 * loads whatever is there. Two mods that both ship a map are both loaded:
	 * a frame resolves against its own mod's, and output text, which names no
	 * directory, is offered to each in turn.
	 */
	scan(modDirectory:string):void {
		let entries:fs.Dirent[];
		try {
			entries = fs.readdirSync(modDirectory, {withFileTypes: true});
		} catch (error) {
			return;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) { continue; }
			for (const module of debugMapModules) {
				this.load(path.join(modDirectory, entry.name, debugMapFileName(module)), module);
			}
		}
	}
}

/**
 * The mod directory a resolved launch configuration points Factorio at.
 *
 * `resolveDebugConfigurationWithSubstitutedVariables` injects `--mod-directory`
 * when the workspace has exactly one `mod-list.json` and it is not the default
 * one, and an author may have written the pair by hand; either way this is
 * where a mod that was just packaged is sitting.
 */
export function modDirectoryFromArgs(factorioArgs:unknown):string|undefined {
	if (!Array.isArray(factorioArgs)) { return undefined; }
	const args = factorioArgs as unknown[];
	const at = args.lastIndexOf("--mod-directory");
	if (at < 0 || at+1 >= args.length) { return undefined; }
	const dir = args[at+1];
	return typeof dir === "string" && dir !== "" ? dir : undefined;
}

/** The minimum of a DAP message this rewriter looks at. */
interface DapMessage {
	type?:string
	command?:string
	event?:string
	success?:boolean
	message?:string
	body?:Record<string, unknown>
}

interface DapStackFrame {
	name?:string
	line?:number
	source?:{path?:string; name?:string}
}

/**
 * Enrich one message from the debug adapter, in place.
 *
 * Everything this does is additive to what Factorio said: a stack frame keeps
 * its source and its line, and only the human-readable name it shows in the
 * call stack is replaced by the guest function that line is inside. The frame
 * still points at the real Lua location, because that is where execution
 * actually is and a debugger that lies about that is worse than one that says
 * less.
 *
 * A message this does not recognise, or one whose module has no map, comes back
 * untouched. The caller forwards it either way and in the order it arrived.
 */
export function rewriteDebugMessage(message:unknown, maps:DebugMapSource):void {
	if (typeof message !== "object" || message === null) { return; }
	const msg = message as DapMessage;

	if (msg.type === "response" && msg.command === "stackTrace" && msg.success !== false) {
		const frames = msg.body?.["stackFrames"];
		if (Array.isArray(frames)) {
			for (const raw of frames as DapStackFrame[]) {
				if (typeof raw !== "object" || raw === null) { continue; }
				const sourcePath = raw.source?.path ?? raw.source?.name;
				const entry = lookupDebugMap(maps.forSourcePath(sourcePath), raw.line ?? NaN);
				if (entry) { raw.name = annotateFrameName(entry); }
			}
		}
		return;
	}

	if (msg.type === "event" && msg.event === "output") {
		const output = msg.body?.["output"];
		if (typeof output === "string") {
			msg.body!["output"] = rewriteTextAll(maps.loaded(), output);
		}
		return;
	}

	// A failed request carries its explanation in two places, both of which can
	// name a generated line; both are cheap to reach and neither is structural.
	if (msg.type === "response" && msg.success === false) {
		if (typeof msg.message === "string") {
			msg.message = rewriteTextAll(maps.loaded(), msg.message);
		}
		const error = msg.body?.["error"] as {format?:string}|undefined;
		if (error && typeof error.format === "string") {
			error.format = rewriteTextAll(maps.loaded(), error.format);
		}
	}
}
