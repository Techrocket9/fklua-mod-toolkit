import * as os from "os";
import * as path from "path";
import * as fsp from "fs/promises";
import { test, suite, after } from "node:test";
import assert from 'node:assert/strict';
import {
	SessionDebugMaps, annotateFrameName, debugMapFileName, debugMapModuleOf, debugMapPathFor,
	lookupDebugMap, modDirectoryFromArgs, parseDebugMap, rewriteDebugMessage, rewriteText,
	rewriteTextAll, shortenSourcePath,
} from "../src/Project/DebugMap.ts";
import type { DebugMap, DebugMapSource } from "../src/Project/DebugMap.ts";
import { DapWireSplitter, encodeDapMessage } from "../src/Util/DapWire.ts";

const tempdirs:string[] = [];
async function tempdir(prefix:string) {
	const dir = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), prefix));
	tempdirs.push(dir);
	return dir;
}
after(async ()=>{
	for (const dir of tempdirs) { await fsp.rm(dir, {recursive: true, force: true}); }
});

/** A map as the contract spells it, DWARF enrichment included. */
const fixtureMapText = JSON.stringify({
	fklua_map: 1,
	module: "fk_module.lua",
	functions: [
		{lua: [100, 199], wasm: 7, name: "main.init", src: "main.go", line: 12},
		{lua: [4211, 4390], wasm: 142, name: "main.onTick", src: "main.go", line: 87},
		{lua: [4400, 4500], wasm: 143, name: "main.helper", src: "main.go", line: 140},
	],
});

/** The guaranteed baseline: wasm name section only, no DWARF. */
const fixtureBareMapText = JSON.stringify({
	fklua_map: 1,
	module: "fk_module.lua",
	functions: [
		{lua: [4211, 4390], wasm: 142, name: "f142"},
	],
});

/**
 * A map in the shape `fklua mod` actually emits, verbatim.
 *
 * Copied from a real emission rather than written to the spec, so it carries
 * the things the spec did not promise and the as-built emitter does: a `src`
 * that is a file name alone, one that is prefixed by its crate, a TinyGo name
 * with its real `#wasmexport` spelling, a Rust `mangled` field this build has
 * never heard of, and the two entries in an order that happens not to be
 * sorted.
 */
const fixtureAsBuiltMapText = `{ "fklua_map": 1, "module": "fk_module.lua", "functions": [
  { "lua": [9929, 10997], "wasm": 44, "name": "main.onTick#wasmexport",
    "src": "main.go", "line": 77 },
  { "lua": [8072, 8648], "wasm": 54, "name": "fkgc::collect::mark_step",
    "mangled": "_RNvNtCs...", "src": "fkgc/src/collect.rs", "line": 657 } ] }`;

/**
 * The same first entry from an fklua that still wrote the build machine's path.
 *
 * Released mods carry these, so they have to go on reading.
 */
const fixtureAbsoluteMapText = `{ "fklua_map": 1, "module": "fk_module.lua", "functions": [
  { "lua": [9929, 10997], "wasm": 44, "name": "main.onTick#wasmexport",
    "src": "/abs/path/to/guest/go/main.go", "line": 77 } ] }`;

function parsed(text:string):DebugMap {
	const map = parseDebugMap(text);
	assert.ok(map, "fixture should parse");
	return map;
}

/** A `DebugMapSource` over fixed maps, so the rewriter is tested without a disk. */
function sourceOf(...maps:DebugMap[]):DebugMapSource {
	return {
		forSourcePath: (sourcePath)=>{
			const module = debugMapModuleOf(sourcePath);
			return maps.find(m=>m.module === module);
		},
		loaded: ()=>maps,
	};
}

await suite("Debug map parsing", async ()=>{
	await test("reads the contract's document", ()=>{
		const map = parsed(fixtureMapText);
		assert.equal(map.module, "fk_module.lua");
		assert.equal(map.functions.length, 3);
		assert.deepEqual(map.functions[1], {lua: [4211, 4390], wasm: 142, name: "main.onTick", src: "main.go", line: 87});
	});

	await test("ignores unknown fields at every level", ()=>{
		const map = parsed(JSON.stringify({
			fklua_map: 1,
			module: "fk_module.lua",
			generator: "fklua 0.2.0",
			functions: [{lua: [1, 9], name: "a", mangled: "_ZN1aE", flags: ["cold"]}],
		}));
		assert.equal(map.functions.length, 1);
		assert.equal(map.functions[0].name, "a");
	});

	await test("refuses a version it does not understand", ()=>{
		assert.equal(parseDebugMap(JSON.stringify({fklua_map: 2, module: "fk_module.lua", functions: []})), undefined);
		assert.equal(parseDebugMap(JSON.stringify({fklua_map: "1", module: "fk_module.lua", functions: []})), undefined);
		assert.equal(parseDebugMap(JSON.stringify({module: "fk_module.lua", functions: []})), undefined);
	});

	await test("refuses anything that is not a map document", ()=>{
		assert.equal(parseDebugMap("not json at all"), undefined);
		assert.equal(parseDebugMap(""), undefined);
		assert.equal(parseDebugMap("[]"), undefined);
		assert.equal(parseDebugMap("null"), undefined);
		assert.equal(parseDebugMap("17"), undefined);
	});

	await test("takes the module name from the file it was read from when absent", ()=>{
		const map = parseDebugMap(JSON.stringify({fklua_map: 1, functions: []}), "fk_data_module.lua");
		assert.equal(map?.module, "fk_data_module.lua");
		assert.equal(parseDebugMap(JSON.stringify({fklua_map: 1, functions: []})), undefined);
	});

	await test("drops unusable entries and keeps the rest", ()=>{
		const map = parsed(JSON.stringify({
			fklua_map: 1,
			module: "fk_module.lua",
			functions: [
				{lua: [10, 20], name: "good"},
				{lua: [30], name: "short range"},
				{lua: ["40", 50], name: "not numbers"},
				{lua: [70, 60], name: "backwards"},
				{lua: [80, 90]},
				{lua: [95, 99], name: ""},
				"not an object",
				null,
				{lua: [200, 210], name: "also good", src: 5, line: "x", wasm: "y"},
			],
		}));
		assert.deepEqual(map.functions.map(f=>f.name), ["good", "also good"]);
		assert.equal(map.functions[1].src, undefined);
		assert.equal(map.functions[1].line, undefined);
		assert.equal(map.functions[1].wasm, undefined);
	});

	await test("survives a functions list that is not a list", ()=>{
		assert.deepEqual(parsed(JSON.stringify({fklua_map: 1, module: "fk_module.lua"})).functions, []);
		assert.deepEqual(parsed(JSON.stringify({fklua_map: 1, module: "fk_module.lua", functions: {}})).functions, []);
	});

	await test("sorts, so the binary search cannot be silently wrong", ()=>{
		const map = parsed(JSON.stringify({
			fklua_map: 1,
			module: "fk_module.lua",
			functions: [{lua: [50, 60], name: "b"}, {lua: [10, 20], name: "a"}, {lua: [90, 99], name: "c"}],
		}));
		assert.deepEqual(map.functions.map(f=>f.name), ["a", "b", "c"]);
	});

	await test("reads a document in the shape the emitter really writes", ()=>{
		const map = parsed(fixtureAsBuiltMapText);
		assert.equal(map.module, "fk_module.lua");
		assert.deepEqual(map.functions.map(f=>f.name),
			["fkgc::collect::mark_step", "main.onTick#wasmexport"], "re-sorted by lua[0]");
		assert.deepEqual(map.functions[1],
			{lua: [9929, 10997], wasm: 44, name: "main.onTick#wasmexport", src: "main.go", line: 77});
	});

	await test("keeps the emitter's src exactly", ()=>{
		const map = parsed(fixtureAsBuiltMapText);
		// Shortening is a display concern. What the map holds says which module
		// the file is in, so it is stored untouched.
		assert.equal(map.functions[1].src, "main.go");
		assert.equal(map.functions[0].src, "fkgc/src/collect.rs");
	});

	await test("still reads a map whose src is absolute", ()=>{
		const map = parsed(fixtureAbsoluteMapText);
		assert.equal(map.functions[0].src, "/abs/path/to/guest/go/main.go");
		assert.equal(annotateFrameName(map.functions[0]), "main.onTick#wasmexport (go/main.go:77)");
	});

	await test("a mangled name is dropped rather than carried", ()=>{
		const map = parsed(fixtureAsBuiltMapText);
		const rust = map.functions[0];
		assert.equal(rust.name, "fkgc::collect::mark_step");
		assert.deepEqual(Object.keys(rust).sort(), ["line", "lua", "name", "src", "wasm"],
			"the emitter's raw name-section string is not a field this build carries");
		assert.equal(annotateFrameName(rust), "fkgc::collect::mark_step (src/collect.rs:657)",
			"and the demangled name is what a reader sees");
	});
});

await suite("Debug map lookup", async ()=>{
	const map = parsed(fixtureMapText);

	await test("finds the function a line is inside", ()=>{
		assert.equal(lookupDebugMap(map, 4211)?.name, "main.onTick");
		assert.equal(lookupDebugMap(map, 4300)?.name, "main.onTick");
		assert.equal(lookupDebugMap(map, 4390)?.name, "main.onTick");
		assert.equal(lookupDebugMap(map, 100)?.name, "main.init");
		assert.equal(lookupDebugMap(map, 4500)?.name, "main.helper");
	});

	await test("a line in no function is in no function", ()=>{
		assert.equal(lookupDebugMap(map, 1), undefined);
		assert.equal(lookupDebugMap(map, 200), undefined);
		assert.equal(lookupDebugMap(map, 4391), undefined);
		assert.equal(lookupDebugMap(map, 99999), undefined);
	});

	await test("nothing to look in, nothing found", ()=>{
		assert.equal(lookupDebugMap(undefined, 4211), undefined);
		assert.equal(lookupDebugMap(parsed(JSON.stringify({fklua_map: 1, module: "fk_module.lua", functions: []})), 1), undefined);
		assert.equal(lookupDebugMap(map, NaN), undefined);
	});
});

await suite("Debug map frame names", async ()=>{
	await test("spells the guest location when the build carried one", ()=>{
		assert.equal(annotateFrameName({lua: [1, 2], name: "main.onTick", src: "main.go", line: 87}), "main.onTick (main.go:87)");
		assert.equal(annotateFrameName({lua: [1, 2], name: "main.onTick", src: "main.go"}), "main.onTick (main.go)");
		assert.equal(annotateFrameName({lua: [1, 2], name: "f142"}), "f142");
		assert.equal(annotateFrameName({lua: [1, 2], name: "f142", line: 87}), "f142");
	});

	await test("shortens a path to its last two segments and no further", ()=>{
		// A module-qualified name, in each language and from a versioned cache.
		assert.equal(shortenSourcePath("github.com/Techrocket9/fklua/guest/go/fkgc/heap.go"), "fkgc/heap.go");
		assert.equal(shortenSourcePath("example.com/lib@v1.2.3/lib.go"), "lib@v1.2.3/lib.go");
		assert.equal(shortenSourcePath("tinygo/src/runtime/hashmap.go"), "runtime/hashmap.go");
		assert.equal(shortenSourcePath("fkgc/src/collect.rs"), "src/collect.rs");
		// A file fklua could not attribute to a module.
		assert.equal(shortenSourcePath(".../odd.c"), ".../odd.c");
		// A map from an older fklua: absolute.
		assert.equal(shortenSourcePath("/abs/path/to/demo-mod/guest/go/main.go"), "go/main.go");
		assert.equal(shortenSourcePath("guest/go/main.go"), "go/main.go");
		// Already two segments, so untouched.
		// An anchor rule cutting below `src/` would strip this to `collect.rs`.
		assert.equal(shortenSourcePath("src/collect.rs"), "src/collect.rs");
		assert.equal(shortenSourcePath("main.go"), "main.go");
		// Bounded: depth beyond two segments never reaches a frame name.
		assert.equal(shortenSourcePath("a/b/c/d/e/f.go"), "e/f.go");
		// A cargo registry path has two `src/` components; last-two needs no tiebreak.
		assert.equal(shortenSourcePath("/home/u/.cargo/registry/src/index.crates.io-6f17/foo-1.2.0/src/lib.rs"), "src/lib.rs");
		// Windows separators are recognised and the original spelling is kept.
		assert.equal(shortenSourcePath("C:\\work\\proj\\guest\\go\\main.go"), "go\\main.go");
		assert.equal(shortenSourcePath(""), "");
	});

	await test("shortens the display without touching what the map holds", ()=>{
		const entry = {lua: [1, 2] as [number, number], name: "main.onTick#wasmexport", src: "/abs/path/to/guest/go/main.go", line: 77};
		assert.equal(annotateFrameName(entry), "main.onTick#wasmexport (go/main.go:77)");
		assert.equal(entry.src, "/abs/path/to/guest/go/main.go", "the entry is not mutated");
		assert.equal(annotateFrameName({lua: [1, 2], name: "main.init", src: "/abs/path/to/guest/go/main.go"}),
			"main.init (go/main.go)", "no line, same shortening");
	});

	await test("renders a synthetic name exactly as the emitter spelled it", ()=>{
		assert.equal(annotateFrameName({lua: [1, 2], name: "func[17]"}), "func[17]");
		assert.equal(annotateFrameName({lua: [1, 2], name: "func[17]", src: "/abs/guest/go/main.go", line: 4}),
			"func[17] (go/main.go:4)");
	});

	await test("recognises the generated modules by whole name", ()=>{
		assert.equal(debugMapModuleOf("/mods/m_1.0.0/fk_module.lua"), "fk_module.lua");
		assert.equal(debugMapModuleOf("C:\\mods\\m_1.0.0\\fk_data_module.lua"), "fk_data_module.lua");
		assert.equal(debugMapModuleOf("__mymod__/fk_module.lua"), "fk_module.lua");
		assert.equal(debugMapModuleOf("/mods/m_1.0.0/control.lua"), undefined);
		assert.equal(debugMapModuleOf("/mods/m_1.0.0/not_fk_module.lua"), undefined);
		assert.equal(debugMapModuleOf(undefined), undefined);
	});

	await test("names the map beside the module", ()=>{
		assert.equal(debugMapFileName("fk_module.lua"), "fk_module.map.json");
		assert.equal(debugMapFileName("fk_data_module.lua"), "fk_data_module.map.json");
		assert.equal(debugMapPathFor(path.join("/mods", "m_1.0.0", "fk_module.lua")), path.join("/mods", "m_1.0.0", "fk_module.map.json"));
		assert.equal(debugMapPathFor("/mods/m_1.0.0/control.lua"), undefined);
	});
});

await suite("Debug map text rewriting", async ()=>{
	const map = parsed(fixtureMapText);
	const bare = parsed(fixtureBareMapText);

	await test("annotates a generated line it can resolve", ()=>{
		assert.equal(
			rewriteText(map, "fk_module.lua:4211: attempt to index a nil value"),
			"fk_module.lua:4211 [main.onTick (main.go:87)]: attempt to index a nil value");
	});

	await test("annotates with the bare name when the build had no DWARF", ()=>{
		assert.equal(rewriteText(bare, "at fk_module.lua:4300"), "at fk_module.lua:4300 [f142]");
	});

	await test("leaves the real location in place and unresolvable lines alone", ()=>{
		assert.equal(rewriteText(map, "fk_module.lua:9"), "fk_module.lua:9");
		assert.equal(rewriteText(map, "fk_module.lua"), "fk_module.lua");
	});

	await test("does not read fk_data_module.lua as fk_module.lua", ()=>{
		assert.equal(rewriteText(map, "fk_data_module.lua:4211"), "fk_data_module.lua:4211");
		assert.equal(rewriteText(map, "xfk_module.lua:4211"), "xfk_module.lua:4211");
	});

	await test("matches through a path prefix and every occurrence", ()=>{
		assert.equal(
			rewriteText(map, "__mymod__/fk_module.lua:4211 called from fk_module.lua:150"),
			"__mymod__/fk_module.lua:4211 [main.onTick (main.go:87)] called from fk_module.lua:150 [main.init (main.go:12)]");
	});

	await test("nothing to rewrite with is a no-op", ()=>{
		assert.equal(rewriteText(undefined, "fk_module.lua:4211"), "fk_module.lua:4211");
		assert.equal(rewriteText(map, ""), "");
		assert.equal(rewriteTextAll([], "fk_module.lua:4211"), "fk_module.lua:4211");
	});

	await test("annotates with the same shortened path a frame name gets", ()=>{
		const asBuilt = parsed(fixtureAsBuiltMapText);
		assert.equal(
			rewriteText(asBuilt, "fk_module.lua:10000: attempt to index a nil value"),
			"fk_module.lua:10000 [main.onTick#wasmexport (main.go:77)]: attempt to index a nil value");
		assert.equal(
			rewriteText(asBuilt, "at fk_module.lua:8100"),
			"at fk_module.lua:8100 [fkgc::collect::mark_step (src/collect.rs:657)]",
			"the crate goes and the directory stays");
		assert.equal(
			rewriteText(parsed(fixtureAbsoluteMapText), "at fk_module.lua:10000"),
			"at fk_module.lua:10000 [main.onTick#wasmexport (go/main.go:77)]",
			"and so does an older map's absolute path");
	});

	await test("a synthetic name annotates text unchanged, brackets and all", ()=>{
		const synthetic = parsed(JSON.stringify({
			fklua_map: 1,
			module: "fk_module.lua",
			functions: [{lua: [100, 200], wasm: 17, name: "func[17]"}],
		}));
		assert.equal(rewriteText(synthetic, "fk_module.lua:150"), "fk_module.lua:150 [func[17]]");
	});

	await test("each map gets its own module", ()=>{
		const data = parsed(JSON.stringify({
			fklua_map: 1,
			module: "fk_data_module.lua",
			functions: [{lua: [1, 50], name: "data.build"}],
		}));
		assert.equal(
			rewriteTextAll([map, data], "fk_module.lua:4211 and fk_data_module.lua:20"),
			"fk_module.lua:4211 [main.onTick (main.go:87)] and fk_data_module.lua:20 [data.build]");
	});
});

await suite("DAP wire framing", async ()=>{
	function collect(chunks:Buffer[]) {
		const messages:unknown[] = [];
		const texts:string[] = [];
		const splitter = new DapWireSplitter({
			message: (m)=>messages.push(m),
			text: (t)=>texts.push(t),
		});
		for (const chunk of chunks) { splitter.push(chunk); }
		return {splitter, messages, texts};
	}

	const request = {seq: 1, type: "request", command: "stackTrace", arguments: {threadId: 1}};
	const response = {seq: 2, type: "response", request_seq: 1, success: true, command: "stackTrace", body: {}};

	await test("round trips one message", ()=>{
		const {messages, texts} = collect([encodeDapMessage(request)]);
		assert.deepEqual(messages, [request]);
		assert.deepEqual(texts, []);
	});

	await test("two messages in one chunk stay two messages in order", ()=>{
		const {messages} = collect([Buffer.concat([encodeDapMessage(request), encodeDapMessage(response)])]);
		assert.deepEqual(messages, [request, response]);
	});

	await test("a byte at a time is the same as all at once", ()=>{
		const bytes = Buffer.concat([encodeDapMessage(request), encodeDapMessage(response)]);
		const {messages} = collect(Array.from(bytes, b=>Buffer.from([b])));
		assert.deepEqual(messages, [request, response]);
	});

	await test("splits at every awkward boundary give the same messages", ()=>{
		const bytes = Buffer.concat([encodeDapMessage(request), encodeDapMessage(response)]);
		for (let at = 1; at < bytes.length; at++) {
			const {messages, texts} = collect([bytes.subarray(0, at), bytes.subarray(at)]);
			assert.deepEqual(messages, [request, response], `split at ${at}`);
			assert.deepEqual(texts, [], `split at ${at} produced text`);
		}
	});

	await test("counts bytes, not characters", ()=>{
		const wide = {seq: 3, type: "event", event: "output", body: {output: "\u00e5\u00e4\u00f6 \u2192 \u{1f600}"}};
		const framed = encodeDapMessage(wide);
		assert.match(framed.toString("ascii", 0, 20), /^Content-Length: \d+/);
		const {messages} = collect([framed]);
		assert.deepEqual(messages, [wide]);
	});

	await test("a lowercase header is still a header", ()=>{
		const body = Buffer.from(JSON.stringify(request), "utf8");
		const framed = Buffer.concat([Buffer.from(`content-length: ${body.length}\r\n\r\n`, "ascii"), body]);
		const {messages} = collect([framed]);
		assert.deepEqual(messages, [request]);
	});

	await test("noise before a header is text, not a lost message", ()=>{
		const framed = encodeDapMessage(request);
		const {messages, texts} = collect([Buffer.concat([Buffer.from("Loading mods...\n", "utf8"), framed])]);
		assert.deepEqual(messages, [request]);
		assert.deepEqual(texts, ["Loading mods...\n"]);
	});

	await test("noise split inside the header marker is not mistaken for one", ()=>{
		const framed = encodeDapMessage(request);
		const {messages, texts} = collect([Buffer.from("Conte", "utf8"), Buffer.from("nt is loading\n", "utf8"), framed]);
		assert.deepEqual(messages, [request]);
		assert.equal(texts.join(""), "Content is loading\n");
	});

	await test("a body that is not JSON is reported rather than dropped", ()=>{
		const body = Buffer.from("{not json", "utf8");
		const framed = Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
		const {messages, texts} = collect([framed]);
		assert.deepEqual(messages, []);
		assert.deepEqual(texts, ["{not json"]);
	});

	await test("a header with no usable length is skipped, not looped on", ()=>{
		const framed = encodeDapMessage(request);
		const {messages} = collect([Buffer.concat([Buffer.from("Content-Length: abc\r\n\r\n", "ascii"), framed])]);
		assert.deepEqual(messages, [request]);
	});

	await test("end flushes trailing noise and abandons a truncated body", ()=>{
		const framed = encodeDapMessage(request);
		const cut = collect([framed.subarray(0, framed.length-3)]);
		cut.splitter.end();
		assert.deepEqual(cut.messages, []);
		assert.deepEqual(cut.texts, []);

		const trailing = collect([Buffer.from("bye", "utf8")]);
		trailing.splitter.end();
		assert.equal(trailing.texts.join(""), "bye");
	});

	await test("multibyte noise split mid-character is not mangled", ()=>{
		const bytes = Buffer.from("caf\u00e9\n", "utf8");
		const {splitter, texts} = collect([bytes.subarray(0, 4), bytes.subarray(4)]);
		splitter.end();
		assert.equal(texts.join(""), "caf\u00e9\n");
	});
});

await suite("DAP message rewriting", async ()=>{
	const maps = sourceOf(parsed(fixtureMapText));
	const bareMaps = sourceOf(parsed(fixtureBareMapText));

	function stackTrace() {
		return {
			seq: 5, type: "response", request_seq: 4, success: true, command: "stackTrace",
			body: {
				stackFrames: [
					{id: 1, name: "?", line: 4300, column: 1, source: {name: "fk_module.lua", path: "/mods/m_1.0.0/fk_module.lua"}},
					{id: 2, name: "on_tick handler", line: 12, column: 1, source: {name: "control.lua", path: "/mods/m_1.0.0/control.lua"}},
					{id: 3, name: "?", line: 7, column: 1, source: {name: "fk_module.lua", path: "/mods/m_1.0.0/fk_module.lua"}},
				],
				totalFrames: 3,
			},
		};
	}

	await test("names the guest function and moves nothing", ()=>{
		const message = stackTrace();
		rewriteDebugMessage(message, maps);
		const frames = message.body.stackFrames;
		assert.equal(frames[0].name, "main.onTick (main.go:87)");
		assert.equal(frames[0].line, 4300);
		assert.equal(frames[0].source.path, "/mods/m_1.0.0/fk_module.lua");
		assert.equal(frames[1].name, "on_tick handler", "a frame in another file is untouched");
		assert.equal(frames[2].name, "?", "a generated line in no function is untouched");
	});

	await test("uses the bare name when the guest carried no DWARF", ()=>{
		const message = stackTrace();
		rewriteDebugMessage(message, bareMaps);
		assert.equal(message.body.stackFrames[0].name, "f142");
	});

	await test("a guest path reaches the frame name shortened", ()=>{
		const message = {
			seq: 13, type: "response", request_seq: 4, success: true, command: "stackTrace",
			body: {stackFrames: [
				{id: 1, name: "?", line: 10000, source: {name: "fk_module.lua", path: "/mods/m_1.0.0/fk_module.lua"}},
				{id: 2, name: "?", line: 8100, source: {name: "fk_module.lua", path: "/mods/m_1.0.0/fk_module.lua"}},
			]},
		};
		rewriteDebugMessage(message, sourceOf(parsed(fixtureAsBuiltMapText)));
		assert.equal(message.body.stackFrames[0].name, "main.onTick#wasmexport (main.go:77)");
		assert.equal(message.body.stackFrames[1].name, "fkgc::collect::mark_step (src/collect.rs:657)");
		assert.equal(message.body.stackFrames[0].line, 10000, "the location is still untouched");
	});

	await test("no map for the module is no change", ()=>{
		const message = stackTrace();
		rewriteDebugMessage(message, sourceOf());
		assert.deepEqual(message, stackTrace());
	});

	await test("a source with only a name still resolves", ()=>{
		const message = {
			seq: 6, type: "response", request_seq: 4, success: true, command: "stackTrace",
			body: {stackFrames: [{id: 1, name: "?", line: 4300, source: {name: "fk_module.lua"}}]},
		};
		rewriteDebugMessage(message, maps);
		assert.equal(message.body.stackFrames[0].name, "main.onTick (main.go:87)");
	});

	await test("other traffic is left exactly as it was", ()=>{
		for (const message of [
			{seq: 7, type: "response", request_seq: 6, success: true, command: "scopes", body: {scopes: [{name: "fk_module.lua:4211"}]}},
			{seq: 8, type: "event", event: "stopped", body: {reason: "breakpoint", threadId: 1}},
			{seq: 9, type: "request", command: "next", arguments: {threadId: 1}},
		]) {
			const before = JSON.parse(JSON.stringify(message)) as unknown;
			rewriteDebugMessage(message, maps);
			assert.deepEqual(message, before);
		}
	});

	await test("output events are annotated", ()=>{
		const message = {
			seq: 10, type: "event", event: "output",
			body: {category: "stderr", output: "error: fk_module.lua:4211: bad argument\n"},
		};
		rewriteDebugMessage(message, maps);
		assert.equal(message.body.output, "error: fk_module.lua:4211 [main.onTick (main.go:87)]: bad argument\n");
	});

	await test("an output event with no text is not disturbed", ()=>{
		const message = {seq: 11, type: "event", event: "output", body: {category: "stdout"}};
		rewriteDebugMessage(message, maps);
		assert.deepEqual(message, {seq: 11, type: "event", event: "output", body: {category: "stdout"}});
	});

	await test("a failed response explains itself with guest names", ()=>{
		const message = {
			seq: 12, type: "response", request_seq: 11, success: false, command: "evaluate",
			message: "fk_module.lua:4300: attempt to call a nil value",
			body: {error: {id: 1, format: "at fk_module.lua:150"}},
		};
		rewriteDebugMessage(message, maps);
		assert.equal(message.message, "fk_module.lua:4300 [main.onTick (main.go:87)]: attempt to call a nil value");
		assert.equal(message.body.error.format, "at fk_module.lua:150 [main.init (main.go:12)]");
	});

	await test("nothing that is not a message", ()=>{
		rewriteDebugMessage(undefined, maps);
		rewriteDebugMessage("stackTrace", maps);
		rewriteDebugMessage(null, maps);
	});
});

await suite("Debug map discovery", async ()=>{
	await test("finds the mod directory the launch configuration injected", ()=>{
		assert.equal(modDirectoryFromArgs(["--mod-directory", "/w/mods"]), "/w/mods");
		assert.equal(modDirectoryFromArgs(["--disable-audio", "--mod-directory", "/w/mods", "--x"]), "/w/mods");
		assert.equal(modDirectoryFromArgs(["--mod-directory"]), undefined);
		assert.equal(modDirectoryFromArgs([]), undefined);
		assert.equal(modDirectoryFromArgs(undefined), undefined);
		assert.equal(modDirectoryFromArgs("--mod-directory /w/mods"), undefined);
	});

	await test("loads a map beside the module a frame named, once", async ()=>{
		const dir = await tempdir("fmtk-map-");
		const moddir = path.join(dir, "testmod_1.2.3");
		await fsp.mkdir(moddir);
		await fsp.writeFile(path.join(moddir, "fk_module.map.json"), fixtureMapText);

		const maps = new SessionDebugMaps();
		const source = path.join(moddir, "fk_module.lua");
		assert.equal(maps.forSourcePath(source)?.module, "fk_module.lua");
		assert.equal(maps.loaded().length, 1);

		// Removing the file does not un-find it: one read, remembered.
		await fsp.rm(path.join(moddir, "fk_module.map.json"));
		assert.equal(maps.forSourcePath(source)?.functions.length, 3);
	});

	await test("an absent map is remembered as absent", async ()=>{
		const dir = await tempdir("fmtk-map-");
		const maps = new SessionDebugMaps();
		assert.equal(maps.forSourcePath(path.join(dir, "fk_module.lua")), undefined);
		assert.deepEqual(maps.loaded(), []);
		assert.equal(maps.forSourcePath(path.join(dir, "control.lua")), undefined);
		assert.equal(maps.forSourcePath(undefined), undefined);
	});

	await test("scans a mod directory before any frame arrives", async ()=>{
		const dir = await tempdir("fmtk-map-");
		await fsp.mkdir(path.join(dir, "withmap_1.0.0"));
		await fsp.writeFile(path.join(dir, "withmap_1.0.0", "fk_module.map.json"), fixtureMapText);
		await fsp.writeFile(path.join(dir, "withmap_1.0.0", "fk_data_module.map.json"),
			JSON.stringify({fklua_map: 1, functions: [{lua: [1, 50], name: "data.build"}]}));
		await fsp.mkdir(path.join(dir, "plainmod_1.0.0"));
		await fsp.writeFile(path.join(dir, "plainmod_1.0.0", "control.lua"), "-- nothing here");
		await fsp.writeFile(path.join(dir, "mod-list.json"), "{}");

		const maps = new SessionDebugMaps();
		maps.scan(dir);
		assert.deepEqual(maps.loaded().map(m=>m.module).sort(), ["fk_data_module.lua", "fk_module.lua"]);
		assert.equal(rewriteTextAll(maps.loaded(), "fk_data_module.lua:20"), "fk_data_module.lua:20 [data.build]");
	});

	await test("a mod directory that is not there is not a problem", ()=>{
		const maps = new SessionDebugMaps();
		maps.scan(path.join(os.tmpdir(), "fmtk-no-such-mod-directory"));
		assert.deepEqual(maps.loaded(), []);
	});

	await test("a map that is not readable as one is skipped", async ()=>{
		const dir = await tempdir("fmtk-map-");
		await fsp.mkdir(path.join(dir, "broken_1.0.0"));
		await fsp.writeFile(path.join(dir, "broken_1.0.0", "fk_module.map.json"), "{ truncated");
		await fsp.mkdir(path.join(dir, "future_1.0.0"));
		await fsp.writeFile(path.join(dir, "future_1.0.0", "fk_module.map.json"),
			JSON.stringify({fklua_map: 2, module: "fk_module.lua", functions: []}));

		const maps = new SessionDebugMaps();
		maps.scan(dir);
		assert.deepEqual(maps.loaded(), []);
	});
});
