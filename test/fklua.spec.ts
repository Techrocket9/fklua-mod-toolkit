import * as os from "os";
import * as path from "path";
import * as fsp from "fs/promises";
import { test, suite, after } from "node:test";
import assert from 'node:assert/strict';
import { forkTest, forkTestFails } from "./util.ts";
import { parseFkluaToml, setFkluaTomlVersion } from "../src/Project/FkluaToml.ts";
import { readdirGlob } from "readdir-glob";
import { emittedPackageGlob, fkluaCheckoutFromToml, packageBlockFromToml, resolveProject } from "../src/Project/Project.ts";
import { doFkluaGuestBuild, rustCrateName, rustGuestArtifact } from "../src/Project/FkluaRunner.ts";

const fmtk = path.join(import.meta.dirname, '../dist/fmtk-cli.js');

const tempdirs:string[] = [];
async function tempdir(prefix:string) {
	// realpath because macOS's tmpdir is a symlink and the forked CLI reports
	// its cwd resolved: path assertions would not line up otherwise.
	const dir = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), prefix));
	tempdirs.push(dir);
	return dir;
}

const fixtureToml =
`# A comment that must survive a version bump.
[mod]
name = "testmod"
version = "1.2.3"
title = "Test Mod"
# the include tree that ships the changelog
data = "data"
dependencies = ["base >= 2.0.0", "? other-mod"]

[fklua]
api = "2.0.77"
lang = ["go"]
gc = "collected"
`;

const fixtureToolSection =
`
[tool.fmtk]
datestamp_format = "factorioDate"
readme = "docs/readme.md"
git_publish_branch = "release"
ignore = ["*.md", "notes/**"]
gallery = ["screenshots/*.png"]
no_git_push = true
prune_gallery = false

[tool.fmtk.scripts]
compile = "echo compiling"
prepackage = "echo packing"

[tool.fmtk.markdown]
strip_first_header = false
images = "url"
links = "url"
base_url = "https://example.invalid/"
url_match = "^https:"
`;

const fixtureChangelog =
`---------------------------------------------------------------------------------------------------
Version: 1.2.3
Date: ????
  Changes:
    - initial
`;

async function makeProject(options?:{toml?:string; fmtkjson?:object; changelog?:string|null; datadir?:string}) {
	const dir = await tempdir("fmtk-fklua-");
	await fsp.writeFile(path.join(dir, "fklua.toml"), options?.toml ?? fixtureToml);
	await fsp.mkdir(path.join(dir, "guest", "go"), {recursive: true});
	const datadir = options?.datadir ?? "data";
	if (options?.changelog !== null) {
		await fsp.mkdir(path.join(dir, datadir), {recursive: true});
		await fsp.writeFile(path.join(dir, datadir, "changelog.txt"), options?.changelog ?? fixtureChangelog);
	}
	if (options?.fmtkjson) {
		await fsp.writeFile(path.join(dir, "fmtk.json"), JSON.stringify(options.fmtkjson, undefined, 2));
	}
	return dir;
}

// The stub answers `meta --json` the way the real one does, from the fixture
// manifest in its own working directory: an absent `gc` key reads as leaking,
// which is fklua's rule and not the toolkit's. FMTK_TEST_META_GC overrides that
// so a test can make meta and the manifest DISAGREE, and FMTK_TEST_META_UNKNOWN
// makes it behave like an fklua from before the command existed.
const fkluaStub =
`#!/bin/sh
{ echo "TOOL:fklua"; for a in "$@"; do echo "$a"; done; echo "END"; } >> "$FMTK_TEST_LOG"
if [ "$1" = "meta" ]; then
	if [ "$FMTK_TEST_META_UNKNOWN" = "1" ]; then
		echo 'unknown command "meta"' >&2
		exit 2
	fi
	gc="$FMTK_TEST_META_GC"
	if [ -z "$gc" ]; then
		gc=$(sed -n 's/^[[:space:]]*gc[[:space:]]*=[[:space:]]*"\\([^"]*\\)".*$/\\1/p' fklua.toml | head -1)
	fi
	if [ -z "$gc" ]; then gc="leaking"; fi
	n="$FMTK_TEST_MODNAME"
	v="$FMTK_TEST_MODVERSION"
	f='"description":"","factorio_version":"2.0","data":"","dependencies":[],"api":"2.0.77","lang":["go"],"data_module":"","stages":{},"scenarios":{}'
	cat <<EOF
{
"fklua": "0.1.0",
"manifest": {"name":"$n","version":"$v","title":"$n","author":"","gc":"$gc",$f},
"effective": {"name":"$n","version":"$v","title":"$n","author":"unknown","gc":"$gc",$f},
"package": {"dir":"\${n}_\${v}","zip":"\${n}_\${v}.zip"},
"guest": {"go":{"dir":"guest/go","wasm":"$n.wasm","bindings":"guest/go/fkapi/fkapi.go"}}
}
EOF
	exit 0
fi
out="."
zip=0
prev=""
for a in "$@"; do
	if [ "$prev" = "-o" ]; then out="$a"; fi
	if [ "$a" = "--zip" ]; then zip=1; fi
	prev="$a"
done
if [ "$1" = "mod" ]; then
	pkg="\${FMTK_TEST_MODNAME}_\${FMTK_TEST_MODVERSION}"
	mkdir -p "$out/$pkg"
	echo '{"name":"stub"}' > "$out/$pkg/info.json"
	if [ "$zip" = "1" ]; then echo "stub-zip" > "$out/$pkg.zip"; fi
fi
exit 0
`;

const tinygoStub =
`#!/bin/sh
{ echo "TOOL:tinygo"; for a in "$@"; do echo "$a"; done; echo "END"; } >> "$FMTK_TEST_LOG"
prev=""
for a in "$@"; do
	if [ "$prev" = "-o" ]; then mkdir -p "$(dirname "$a")"; : > "$a"; fi
	prev="$a"
done
exit 0
`;

async function makeStubs() {
	const bin = await tempdir("fmtk-stubbin-");
	await fsp.writeFile(path.join(bin, "fklua"), fkluaStub, {mode: 0o755});
	await fsp.writeFile(path.join(bin, "tinygo"), tinygoStub, {mode: 0o755});
	return { bin: bin, log: path.join(bin, "calls.log") };
}

function stubEnv(stubs:{bin:string; log:string}, name:string, version:string, meta?:{gc?:string; unknown?:boolean}) {
	return Object.assign({}, process.env, {
		FMTK_TEST_META_GC: meta?.gc ?? "",
		FMTK_TEST_META_UNKNOWN: meta?.unknown ? "1" : "",
		PATH: `${stubs.bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
		// point FMTK_CONFIG at a file that does not exist, so a developer's own
		// ~/.fmtk/config.json cannot reach into these runs
		FMTK_CONFIG: path.join(stubs.bin, "no-such-config.json"),
		FMTK_TINYGO: path.join(stubs.bin, "tinygo"),
		FMTK_TEST_LOG: stubs.log,
		FMTK_TEST_MODNAME: name,
		FMTK_TEST_MODVERSION: version,
	});
}

function parseLog(text:string) {
	const calls:{tool:string; args:string[]}[] = [];
	let current:{tool:string; args:string[]}|undefined;
	for (const line of text.split("\n")) {
		if (line.startsWith("TOOL:")) {
			current = {tool: line.substring("TOOL:".length), args: []};
		} else if (line === "END") {
			if (current) { calls.push(current); }
			current = undefined;
		} else if (current) {
			current.args.push(line);
		}
	}
	return calls;
}

await suite('FkLua projects', { concurrency: false }, async ()=>{
	after(async ()=>{
		for (const dir of tempdirs) {
			await fsp.rm(dir, {recursive: true, force: true});
		}
	});

	await suite('fklua.toml', async ()=>{
		await test('sections, strings and lists', ()=>{
			const p = parseFkluaToml(fixtureToml);
			assert.equal(p.mod.name, "testmod");
			assert.equal(p.mod.version, "1.2.3");
			assert.equal(p.mod.title, "Test Mod");
			assert.equal(p.mod.data, "data");
			assert.deepEqual(p.mod.dependencies, ["base >= 2.0.0", "? other-mod"]);
			assert.equal(p.fklua.api, "2.0.77");
			assert.deepEqual(p.fklua.lang, ["go"]);
			assert.equal(p.fklua.gc, "collected");
		});

		await test('comments and blank lines are not values', ()=>{
			const p = parseFkluaToml([
				"",
				"# [mod]",
				"[mod]",
				"   name = \"spaced\"   ",
				"# version = \"9.9.9\"",
				"version=\"0.0.1\"",
				"",
			].join("\n"));
			assert.equal(p.mod.name, "spaced");
			assert.equal(p.mod.version, "0.0.1");
		});

		await test('unknown keys and sections are ignored, not errors', ()=>{
			// fklua rejects these outright; the toolkit must not, or it breaks
			// the day FkLua grows a key this build has never heard of.
			const p = parseFkluaToml([
				"[mod]",
				"name = \"testmod\"",
				"future_key = \"whatever\"",
				"future_list = [\"a\", \"b\"]",
				"[future_section]",
				"anything = \"goes\"",
				"[fklua]",
				"api = \"2.0.77\"",
			].join("\n"));
			assert.equal(p.mod.name, "testmod");
			assert.equal(p.fklua.api, "2.0.77");
		});

		await test('stages and scenarios are kept verbatim', ()=>{
			const p = parseFkluaToml([
				"[stages]",
				"data = [\"proto\"]",
				"settings = []",
				"[scenarios]",
				"freeplay = [\"scen\"]",
			].join("\n"));
			assert.deepEqual(p.stages, {data: ["proto"], settings: []});
			assert.deepEqual(p.scenarios, {freeplay: ["scen"]});
		});

		await test('[tool.fmtk] takes strings, lists and bare booleans', ()=>{
			const p = parseFkluaToml(fixtureToml + fixtureToolSection);
			// the sections fklua reads are untouched by the namespace beside them
			assert.equal(p.mod.name, "testmod");
			assert.equal(p.fklua.gc, "collected");

			assert.equal(p.fmtk.values["datestamp_format"], "factorioDate");
			assert.deepEqual(p.fmtk.values["ignore"], ["*.md", "notes/**"]);
			assert.equal(p.fmtk.values["no_git_push"], true);
			assert.equal(p.fmtk.values["prune_gallery"], false);
			assert.equal(p.fmtk.scripts["compile"], "echo compiling");
			assert.equal(p.fmtk.markdown["strip_first_header"], false);
			assert.equal(p.fmtk.markdown["images"], "url");
		});

		await test('no [tool.fmtk] is no package block at all', ()=>{
			const p = parseFkluaToml(fixtureToml);
			assert.deepEqual(p.fmtk, {values: {}, scripts: {}, markdown: {}});
			assert.equal(packageBlockFromToml(p), undefined);
		});

		await test('packageBlockFromToml maps every key it can express', ()=>{
			const block = packageBlockFromToml(parseFkluaToml(fixtureToml + fixtureToolSection));
			assert.deepEqual(block, {
				ignore: ["*.md", "notes/**"],
				gallery: ["screenshots/*.png"],
				prune_gallery: false,
				no_git_push: true,
				readme: "docs/readme.md",
				datestamp_format: "factorioDate",
				git_publish_branch: "release",
				scripts: {compile: "echo compiling", prepackage: "echo packing"},
				markdown: {
					strip_first_header: false,
					images: "url",
					links: "url",
					base_url: "https://example.invalid/",
					url_match: "^https:",
				},
			});
		});

		await test('a [tool.fmtk] key of the wrong shape is skipped, not coerced', ()=>{
			const block = packageBlockFromToml(parseFkluaToml([
				"[tool.fmtk]",
				`no_git_push = "yes"`,
				`ignore = "*.md"`,
				`readme = ["a", "b"]`,
				`no_git_tag = true`,
			].join("\n")));
			assert.deepEqual(block, {no_git_tag: true});
		});

		await test('fklua_checkout is read from [tool.fmtk] and nowhere else', ()=>{
			assert.equal(fkluaCheckoutFromToml(parseFkluaToml(fixtureToml + fixtureToolSection)), undefined);
			assert.equal(fkluaCheckoutFromToml(parseFkluaToml(
				`${fixtureToml}\n[tool.fmtk]\nfklua_checkout = "vendor/FkLua"\n`)), "vendor/FkLua");
			// the same rule the package keys follow: a value of the wrong shape
			// is skipped rather than guessed at, and an empty one names nothing
			assert.equal(fkluaCheckoutFromToml(parseFkluaToml(
				`[tool.fmtk]\nfklua_checkout = ["vendor/FkLua"]\n`)), undefined);
			assert.equal(fkluaCheckoutFromToml(parseFkluaToml(
				`[tool.fmtk]\nfklua_checkout = ""\n`)), undefined);
			// and it is the toolkit's key, so fklua's own sections never carry it
			assert.equal(fkluaCheckoutFromToml(parseFkluaToml(
				`[fklua]\nfklua_checkout = "vendor/FkLua"\n`)), undefined);
		});

		await test('setFkluaTomlVersion changes one line and no other byte', ()=>{
			const source = fixtureToml + "\n[stages]\ndata = [\"proto\"]\n";
			const result = setFkluaTomlVersion(source, "1.2.4");
			assert.equal(result, source.replace(`version = "1.2.3"`, `version = "1.2.4"`));
			assert.ok(result.includes("# A comment that must survive a version bump."));
			assert.ok(result.includes("# the include tree that ships the changelog"));
			assert.equal(parseFkluaToml(result).mod.version, "1.2.4");
		});

		await test('setFkluaTomlVersion ignores a version key in another section', ()=>{
			const source = [
				"[fklua]",
				"api = \"2.0.77\"",
				"version = \"9.9.9\"",
				"",
				"[mod]",
				"name = \"testmod\"",
				"\tversion   =    \"1.2.3\"",
				"",
			].join("\n");
			const result = setFkluaTomlVersion(source, "1.2.4");
			assert.ok(result.includes("version = \"9.9.9\""));
			// indentation and spacing around `=` are the author's
			assert.ok(result.includes("\tversion   =    \"1.2.4\""));
		});

		await test('setFkluaTomlVersion preserves a trailing comment', ()=>{
			const source = [
				"[mod]",
				"name = \"testmod\"",
				"version = \"1.2.3\"  # bumped by fmtk",
				"",
			].join("\n");
			assert.equal(setFkluaTomlVersion(source, "1.2.4"), [
				"[mod]",
				"name = \"testmod\"",
				"version = \"1.2.4\"  # bumped by fmtk",
				"",
			].join("\n"));
		});

		await test('setFkluaTomlVersion says so when there is no line to edit', ()=>{
			assert.throws(()=>setFkluaTomlVersion("[mod]\nname = \"testmod\"\n", "1.2.4"),
				/version/);
		});
	});

	await suite('resolveProject', async ()=>{
		await test('fklua.toml wins over a present info.json', async ()=>{
			const dir = await makeProject();
			// the emitted package leaves an info.json behind; it is not the
			// descriptor for this project
			await fsp.writeFile(path.join(dir, "info.json"), JSON.stringify({name: "wrong", version: "0.0.1"}));
			const project = await resolveProject(dir);
			assert.equal(project.kind, "fklua");
			assert.equal(project.descriptorPath, path.join(dir, "fklua.toml"));
			assert.equal(project.info.name, "testmod");
			assert.equal(project.info.version, "1.2.3");
			assert.equal(project.changelogPath, path.join(dir, "data", "changelog.txt"));
			assert.equal(project.changelogShips, true);
		});

		await test('info.json alone is a lua project', async ()=>{
			const dir = await tempdir("fmtk-lua-");
			await fsp.writeFile(path.join(dir, "info.json"), JSON.stringify({name: "luamod", version: "0.0.1"}));
			const project = await resolveProject(dir);
			assert.equal(project.kind, "lua");
			assert.equal(project.info.name, "luamod");
			assert.equal(project.changelogPath, path.join(dir, "changelog.txt"));
		});

		await test('ModInfo synthesis mirrors fklua defaults', async ()=>{
			const dir = await makeProject({toml: [
				"[mod]",
				"name = \"minimal\"",
				"version = \"0.1.0\"",
				"[fklua]",
				"api = \"2.0.77\"",
				"",
			].join("\n"), changelog: null});
			const project = await resolveProject(dir);
			assert.equal(project.info.title, "minimal");
			assert.equal(project.info.author, "unknown");
			assert.equal(project.info.factorio_version, "2.0");
			assert.equal(project.info.description, undefined);
			assert.equal(project.info.dependencies, undefined);
			// no `[mod] data`, so a changelog here would never be packaged
			assert.equal(project.changelogPath, path.join(dir, "changelog.txt"));
			assert.equal(project.changelogShips, false);
		});

		await test('fmtk.json becomes the package block', async ()=>{
			const dir = await makeProject({fmtkjson: {
				datestamp_format: "factorioDate",
				no_git_push: true,
				scripts: {compile: "echo compiling"},
			}});
			const project = await resolveProject(dir);
			assert.equal(project.info.package?.datestamp_format, "factorioDate");
			assert.equal(project.info.package?.no_git_push, true);
			assert.equal(project.info.package?.scripts?.compile, "echo compiling");
		});

		await test('[tool.fmtk] becomes the package block with no sidecar', async ()=>{
			const dir = await makeProject({toml: fixtureToml + fixtureToolSection});
			const project = await resolveProject(dir);
			assert.equal(project.info.package?.datestamp_format, "factorioDate");
			assert.equal(project.info.package?.no_git_push, true);
			assert.equal(project.info.package?.scripts?.compile, "echo compiling");
			assert.equal(project.info.package?.markdown?.base_url, "https://example.invalid/");
		});

		await test('fmtk.json wins outright over [tool.fmtk]', async ()=>{
			// No merging: the sidecar is used in full, so a key only the
			// manifest sets does not leak through.
			const dir = await makeProject({
				toml: fixtureToml + fixtureToolSection,
				fmtkjson: {datestamp_format: "isoDate"},
			});
			const project = await resolveProject(dir);
			assert.equal(project.info.package?.datestamp_format, "isoDate");
			assert.equal(project.info.package?.no_git_push, undefined);
			assert.equal(project.info.package?.scripts, undefined);
		});

		await test('fmtk.json is ignored for a lua project', async ()=>{
			const dir = await tempdir("fmtk-lua-");
			await fsp.writeFile(path.join(dir, "info.json"), JSON.stringify({name: "luamod", version: "0.0.1"}));
			await fsp.writeFile(path.join(dir, "fmtk.json"), JSON.stringify({no_git_push: true}));
			const project = await resolveProject(dir);
			assert.equal(project.info.package, undefined);
		});
	});

	await suite('emitted package glob', async ()=>{
		// The language server's workspace scan feeds this to readdir-glob as a
		// `skip` pattern, so what it does under a real walk is the whole claim:
		// asserting the string would say nothing about which directories are
		// actually left out. The walk here uses `**` rather than the server's own
		// patterns, because the skip is the thing under test.
		async function walk(dir:string, skip:string[]) {
			const found:string[] = [];
			const globber = readdirGlob(dir, {pattern: "**", skip: skip});
			globber.on('match', (match:{relative:string})=>{ found.push(match.relative); });
			await new Promise<void>((resolve, reject)=>{
				globber.on('error', reject);
				globber.on('end', ()=>resolve());
			});
			return found.map((f)=>f.split(path.sep).join("/")).sort();
		}

		await test('skips every package directory and nothing beside them', async ()=>{
			const dir = await tempdir("fmtk-scan-");
			const dirs = [
				// what `fklua mod` writes, this version and one it left behind
				"testmod_1.2.3", "testmod_1.2.10",
				// source directories that start the same way
				"testmod_helpers", "testmod-data", "data",
				// a second project below the root, which this does not cover
				path.join("sub", "testmod_1.2.3"),
			];
			for (const d of dirs) {
				await fsp.mkdir(path.join(dir, d), {recursive: true});
				await fsp.writeFile(path.join(dir, d, "changelog.txt"), "");
			}

			const glob = emittedPackageGlob(parseFkluaToml(fixtureToml));
			assert.equal(glob, "testmod_[0-9]*.[0-9]*.[0-9]*");
			assert.deepEqual(await walk(dir, [glob]), [
				"data", "data/changelog.txt",
				"sub", "sub/testmod_1.2.3", "sub/testmod_1.2.3/changelog.txt",
				"testmod-data", "testmod-data/changelog.txt",
				"testmod_helpers", "testmod_helpers/changelog.txt",
			]);
			// and with nothing skipped both package directories are walked, which
			// is what says the assertion above is about the pattern rather than
			// about the fixture
			const unskipped = await walk(dir, []);
			assert.ok(unskipped.includes("testmod_1.2.3/changelog.txt"), unskipped.join(" "));
			assert.ok(unskipped.includes("testmod_1.2.10/changelog.txt"), unskipped.join(" "));
		});

		await test('a name fklua would refuse produces no pattern', ()=>{
			// the reader is lenient, so it hands over whatever a half-typed
			// manifest says; a glob built from `*` would match anything
			assert.equal(emittedPackageGlob(parseFkluaToml("[mod]\nversion = \"1.0.0\"\n")), undefined);
			assert.equal(emittedPackageGlob(parseFkluaToml("[mod]\nname = \"\"\n")), undefined);
			assert.equal(emittedPackageGlob(parseFkluaToml("[mod]\nname = \"*\"\n")), undefined);
			assert.equal(emittedPackageGlob(parseFkluaToml("[mod]\nname = \"we[i]rd\"\n")), undefined);
			// a space is legal in a mod name and needs no escaping
			assert.equal(emittedPackageGlob(parseFkluaToml("[mod]\nname = \"Two Words\"\n")),
				"Two Words_[0-9]*.[0-9]*.[0-9]*");
		});
	});

	await suite('rust guest naming', async ()=>{
		// FkLua's guestModulePath/RustGuestArtifact, cmd/fklua/scaffold.go
		await test('crate name sanitises the mod name', ()=>{
			assert.equal(rustCrateName("testmod"), "testmod-guest");
			assert.equal(rustCrateName("Better Belt Balancer"), "better-belt-balancer-guest");
			assert.equal(rustCrateName("_under_score-1"), "_under_score-1-guest");
			assert.equal(rustCrateName("--trimmed--"), "trimmed-guest");
			assert.equal(rustCrateName("!!!"), "guest-guest");
		});

		await test('artifact maps dashes to underscores', ()=>{
			assert.equal(rustGuestArtifact("testmod"), "testmod_guest.wasm");
			assert.equal(rustGuestArtifact("Better Belt Balancer"), "better_belt_balancer_guest.wasm");
		});
	});

	await suite('guest build output location', { concurrency: false }, async ()=>{
		// In-process rather than through the CLI: `wasmDir` has one caller
		// (publish, into a scratch directory) whose other half needs a mod
		// portal, and the location of the artifact is the whole point of it.
		async function buildWith(wasmDir?:string) {
			const dir = await makeProject();
			const stubs = await makeStubs();
			const project = await resolveProject(dir);
			const before = {
				tinygo: process.env["FMTK_TINYGO"],
				log: process.env["FMTK_TEST_LOG"],
			};
			process.env["FMTK_TINYGO"] = path.join(stubs.bin, "tinygo");
			process.env["FMTK_TEST_LOG"] = stubs.log;
			try {
				const wasm = await doFkluaGuestBuild(project, wasmDir ? {wasmDir: wasmDir} : undefined);
				return {dir: dir, wasm: wasm, calls: parseLog(await fsp.readFile(stubs.log, "utf8"))};
			} finally {
				if (before.tinygo === undefined) { delete process.env["FMTK_TINYGO"]; } else { process.env["FMTK_TINYGO"] = before.tinygo; }
				if (before.log === undefined) { delete process.env["FMTK_TEST_LOG"]; } else { process.env["FMTK_TEST_LOG"] = before.log; }
			}
		}

		await test('defaults to the project root', async ()=>{
			const built = await buildWith();
			assert.equal(built.wasm, path.join(built.dir, "testmod.wasm"));
			assert.deepEqual(built.calls[0].args.slice(-3), ["-o", path.join(built.dir, "testmod.wasm"), "."]);
			await fsp.access(built.wasm);
		});

		await test('wasmDir reaches the tinygo -o path', async ()=>{
			const elsewhere = await tempdir("fmtk-wasmdir-");
			const built = await buildWith(elsewhere);
			assert.equal(built.wasm, path.join(elsewhere, "testmod.wasm"));
			assert.deepEqual(built.calls[0].args.slice(-3), ["-o", path.join(elsewhere, "testmod.wasm"), "."]);
			await fsp.access(built.wasm);
			// and nothing landed in the project
			await assert.rejects(fsp.access(path.join(built.dir, "testmod.wasm")));
		});
	});

	await suite('CLI', { concurrency: false }, async ()=>{
		await test('datestamp stamps the changelog in the data tree', async ()=>{
			const dir = await makeProject();
			const result = await forkTest(fmtk, ["datestamp"], {cwd: dir});
			assert.match(result.stdout.toString("utf8"), /Changelog section 1\.2\.3 stamped/);
			const changelog = await fsp.readFile(path.join(dir, "data", "changelog.txt"), "utf8");
			assert.ok(!changelog.includes("Date: ????"), changelog);
			assert.match(changelog, /Date: \d{4}-\d{2}-\d{2}/);
		});

		await test('datestamp warns when the changelog would not be packaged', async ()=>{
			const dir = await makeProject({
				toml: fixtureToml.replace("data = \"data\"\n", ""),
				datadir: ".",
			});
			const result = await forkTest(fmtk, ["datestamp"], {cwd: dir});
			assert.match(result.stdout.toString("utf8"), /WARNING: changelog\.txt is outside the \[mod\] data tree/);
		});

		await test('datestamp says which of the two package blocks it used', async ()=>{
			const dir = await makeProject({
				toml: fixtureToml + fixtureToolSection,
				fmtkjson: {datestamp_format: "factorioDate"},
			});
			const result = await forkTest(fmtk, ["datestamp"], {cwd: dir});
			assert.match(result.stdout.toString("utf8"),
				/WARNING: package settings are in both fmtk\.json and \[tool\.fmtk\] of fklua\.toml/);
			// and it is the sidecar's format that was applied
			const changelog = await fsp.readFile(path.join(dir, "data", "changelog.txt"), "utf8");
			assert.match(changelog, /Date: \d{2}\. \d{2}\. \d{4}/);
		});

		await test('version bumps fklua.toml and prepends a changelog stanza', async ()=>{
			const dir = await makeProject();
			await forkTest(fmtk, ["version"], {cwd: dir});

			const toml = await fsp.readFile(path.join(dir, "fklua.toml"), "utf8");
			assert.equal(toml, fixtureToml.replace(`version = "1.2.3"`, `version = "1.2.4"`));

			const changelog = await fsp.readFile(path.join(dir, "data", "changelog.txt"), "utf8");
			assert.ok(changelog.startsWith("-".repeat(99)), changelog);
			assert.match(changelog, /Version: 1\.2\.4\nDate: \?\?\?\?\n {2}Changes:\n/);
			assert.ok(changelog.includes("Version: 1.2.3"), changelog);
		});

		await test('version refuses a version it cannot increment', async ()=>{
			const toml = fixtureToml.replace(`version = "1.2.3"`, `version = "not-a-version"`);
			const dir = await makeProject({toml: toml});
			const result = await forkTestFails(fmtk, ["version"], {cwd: dir});
			assert.equal(result.code, 1);
			assert.match(result.stdout.toString("utf8"), /not-a-version/);
			assert.match(result.stdout.toString("utf8"), /fklua\.toml/);
			// nothing was written before it gave up
			assert.equal(await fsp.readFile(path.join(dir, "fklua.toml"), "utf8"), toml);
			assert.equal(await fsp.readFile(path.join(dir, "data", "changelog.txt"), "utf8"), fixtureChangelog);
		});

		await test('version refuses a manifest with no version line', async ()=>{
			const toml = fixtureToml.replace(`version = "1.2.3"\n`, "");
			const dir = await makeProject({toml: toml});
			const result = await forkTestFails(fmtk, ["version"], {cwd: dir});
			assert.equal(result.code, 1);
			assert.match(result.stdout.toString("utf8"), /fklua\.toml/);
			assert.equal(await fsp.readFile(path.join(dir, "fklua.toml"), "utf8"), toml);
			assert.equal(await fsp.readFile(path.join(dir, "data", "changelog.txt"), "utf8"), fixtureChangelog);
		});

		await test('build runs the guest toolchain then `fklua mod`', async ()=>{
			const dir = await makeProject();
			const stubs = await makeStubs();
			await forkTest(fmtk, ["build"], {cwd: dir, env: stubEnv(stubs, "testmod", "1.2.3")});

			const calls = parseLog(await fsp.readFile(stubs.log, "utf8"));
			// `meta` first and once: the build path asks fklua to describe the
			// project before it derives anything from the manifest itself.
			assert.deepEqual(calls.map(c=>c.tool), ["fklua", "tinygo", "fklua"]);
			assert.deepEqual(calls[0].args, ["meta", "--json"]);
			assert.deepEqual(calls[1].args, [
				"build",
				"-target=wasm-unknown",
				"-scheduler=none",
				"-gc=custom",
				"-opt=2",
				"-o", path.join(dir, "testmod.wasm"),
				".",
			]);
			assert.deepEqual(calls[2].args, ["mod", path.join(dir, "testmod.wasm")]);
		});

		await test('build honours `gc = "leaking"`', async ()=>{
			const dir = await makeProject({toml: fixtureToml.replace(`gc = "collected"`, `gc = "leaking"`)});
			const stubs = await makeStubs();
			await forkTest(fmtk, ["build"], {cwd: dir, env: stubEnv(stubs, "testmod", "1.2.3")});

			const calls = parseLog(await fsp.readFile(stubs.log, "utf8"));
			assert.ok(calls[1].args.includes("-gc=leaking"), calls[1].args.join(" "));
		});

		await test('build leaks when the manifest has no gc key', async ()=>{
			// fklua's runMod starts from GCLeaking and only leaves it for a
			// non-empty key, so an absent one is not a request to collect.
			const dir = await makeProject({toml: fixtureToml.replace(`gc = "collected"\n`, "")});
			const stubs = await makeStubs();
			await forkTest(fmtk, ["build"], {cwd: dir, env: stubEnv(stubs, "testmod", "1.2.3")});

			const calls = parseLog(await fsp.readFile(stubs.log, "utf8"));
			assert.ok(calls[1].args.includes("-gc=leaking"), calls[1].args.join(" "));
		});

		await test('`fklua meta` outranks the manifest on gc', async ()=>{
			// The manifest says collected and meta says leaking. meta is fklua
			// answering about its own rules, so it is the one the build follows:
			// this is the disagreement the command was added to settle.
			const dir = await makeProject();
			const stubs = await makeStubs();
			await forkTest(fmtk, ["build"],
				{cwd: dir, env: stubEnv(stubs, "testmod", "1.2.3", {gc: "leaking"})});

			const calls = parseLog(await fsp.readFile(stubs.log, "utf8"));
			assert.deepEqual(calls[0].args, ["meta", "--json"]);
			assert.ok(calls[1].args.includes("-gc=leaking"), calls[1].args.join(" "));
			assert.ok(!calls[1].args.includes("-gc=custom"), calls[1].args.join(" "));
		});

		await test('build falls back when this fklua has no `meta`', async ()=>{
			// An fklua from before the command exits 2 on it, and the built-in
			// derivation takes over: the manifest says collected, so this build
			// collects, and the package is still produced.
			const dir = await makeProject();
			const stubs = await makeStubs();
			await forkTest(fmtk, ["build"],
				{cwd: dir, env: stubEnv(stubs, "testmod", "1.2.3", {unknown: true})});

			const calls = parseLog(await fsp.readFile(stubs.log, "utf8"));
			assert.deepEqual(calls.map(c=>c.tool), ["fklua", "tinygo", "fklua"]);
			assert.ok(calls[1].args.includes("-gc=custom"), calls[1].args.join(" "));
			assert.deepEqual(calls[2].args, ["mod", path.join(dir, "testmod.wasm")]);
			// and the package the fallback named is the one that was written
			await fsp.access(path.join(dir, "testmod_1.2.3", "info.json"));
		});

		await test('build runs the compile and prepackage hooks', async ()=>{
			// The hooks leave marks on disk rather than on stdout: each runs in
			// its own process, and what order their writes reach this test's
			// pipe in is not something the assertion should depend on.
			const dir = await makeProject({fmtkjson: {scripts: {
				compile: "echo ran > hook-compile",
				prepackage: "echo ran > hook-prepackage",
			}}});
			const stubs = await makeStubs();
			await forkTest(fmtk, ["build"], {cwd: dir, env: stubEnv(stubs, "testmod", "1.2.3")});

			await fsp.access(path.join(dir, "hook-compile"));
			await fsp.access(path.join(dir, "hook-prepackage"));
		});

		await test('package asks fklua for a zip', async ()=>{
			const dir = await makeProject();
			const stubs = await makeStubs();
			const result = await forkTest(fmtk, ["package"], {cwd: dir, env: stubEnv(stubs, "testmod", "1.2.3")});

			const calls = parseLog(await fsp.readFile(stubs.log, "utf8"));
			assert.deepEqual(calls.map(c=>c.tool), ["fklua", "tinygo", "fklua"]);
			assert.deepEqual(calls[0].args, ["meta", "--json"]);
			assert.deepEqual(calls[2].args, ["mod", path.join(dir, "testmod.wasm"), "--zip", "-o", "."]);
			assert.match(result.stdout.toString("utf8"),
				new RegExp(`Built .*testmod_1\\.2\\.3\\.zip`));
			await fsp.access(path.join(dir, "testmod_1.2.3.zip"));
			// the guest wasm keeps its conventional place unless asked otherwise
			await fsp.access(path.join(dir, "testmod.wasm"));
		});

		await test('package says ignore and extra do not apply here', async ()=>{
			const dir = await makeProject({fmtkjson: {ignore: ["*.md"], extra: [{root: "elsewhere"}]}});
			const stubs = await makeStubs();
			const result = await forkTest(fmtk, ["package"], {cwd: dir, env: stubEnv(stubs, "testmod", "1.2.3")});
			assert.match(result.stdout.toString("utf8"),
				/WARNING: `ignore` and `extra` are not applied to an FkLua package/);
		});

		await test('package names a forbidden extension in the data tree', async ()=>{
			const dir = await makeProject();
			await fsp.writeFile(path.join(dir, "data", "helper.sh"), "#!/bin/sh\n");
			const stubs = await makeStubs();
			const result = await forkTest(fmtk, ["package"], {cwd: dir, env: stubEnv(stubs, "testmod", "1.2.3")});
			assert.match(result.stdout.toString("utf8"), /helper\.sh' has a forbidden extension/);
		});

		await test('bindings generates then locks', async ()=>{
			const dir = await makeProject();
			const stubs = await makeStubs();
			await forkTest(fmtk, ["bindings", "--check"], {cwd: dir, env: stubEnv(stubs, "testmod", "1.2.3")});

			const calls = parseLog(await fsp.readFile(stubs.log, "utf8"));
			assert.deepEqual(calls, [
				{tool: "fklua", args: ["gen-bindings", "--check"]},
				{tool: "fklua", args: ["lock", "--check"]},
			]);
		});

		// The `fklua_checkout` value, and the fake checkout it points at. Both
		// binding directories, because that is what a real checkout has however
		// few languages the project that vendored it builds.
		const checkoutRel = path.join("vendor", "FkLua");
		const repinToml = `${fixtureToml}\n[tool.fmtk]\nfklua_checkout = "vendor/FkLua"\n`;
		async function makeCheckout(dir:string) {
			for (const lang of ["go", "rust"]) {
				await fsp.mkdir(path.join(dir, checkoutRel, "guest", lang, "fkapi"), {recursive: true});
			}
		}

		await test('repin regenerates the vendored bindings then locks', async ()=>{
			const dir = await makeProject({toml: repinToml});
			await makeCheckout(dir);
			const stubs = await makeStubs();
			await forkTest(fmtk, ["repin"], {cwd: dir, env: stubEnv(stubs, "testmod", "1.2.3")});

			const calls = parseLog(await fsp.readFile(stubs.log, "utf8"));
			// the checkout is named absolutely: fklua runs with the project root
			// as its working directory, and a path relative to that would be a
			// second thing to get right
			assert.deepEqual(calls, [
				{tool: "fklua", args: ["gen-bindings", "--into", path.join(dir, checkoutRel)]},
				{tool: "fklua", args: ["lock"]},
			]);
		});

		await test('repin --check checks both invocations', async ()=>{
			// Both, because either one alone leaves half the question open: the
			// generation says whether the vendored bindings are what this pin
			// produces, the lock says whether this project's own tree matches
			// what was recorded beside them.
			const dir = await makeProject({toml: repinToml});
			await makeCheckout(dir);
			const stubs = await makeStubs();
			await forkTest(fmtk, ["repin", "--check"], {cwd: dir, env: stubEnv(stubs, "testmod", "1.2.3")});

			const calls = parseLog(await fsp.readFile(stubs.log, "utf8"));
			assert.deepEqual(calls, [
				{tool: "fklua", args: ["gen-bindings", "--into", path.join(dir, checkoutRel), "--check"]},
				{tool: "fklua", args: ["lock", "--check"]},
			]);
		});

		await test('repin with no checkout named runs nothing', async ()=>{
			const dir = await makeProject();
			const stubs = await makeStubs();
			const result = await forkTestFails(fmtk, ["repin"], {cwd: dir, env: stubEnv(stubs, "testmod", "1.2.3")});
			assert.equal(result.code, 1);
			// the mark is the absence of the stub's log: nothing was invoked, so
			// nothing wrote one
			await assert.rejects(fsp.access(stubs.log));
		});

		await test('repin refuses a path that is not a checkout', async ()=>{
			// the directory exists and holds no bindings, which is the shape a
			// mistyped path has -- and `gen-bindings --into` would create one
			// there and report success
			const dir = await makeProject({toml: repinToml});
			await fsp.mkdir(path.join(dir, checkoutRel), {recursive: true});
			const stubs = await makeStubs();
			const result = await forkTestFails(fmtk, ["repin"], {cwd: dir, env: stubEnv(stubs, "testmod", "1.2.3")});
			assert.equal(result.code, 1);
			await assert.rejects(fsp.access(stubs.log));
		});
	});
});
