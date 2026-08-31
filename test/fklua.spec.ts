import * as os from "os";
import * as path from "path";
import * as fsp from "fs/promises";
import { test, suite, after } from "node:test";
import assert from 'node:assert/strict';
import { forkTest, forkTestFails } from "./util.ts";
import { parseFkluaToml, setFkluaTomlVersion } from "../src/Project/FkluaToml.ts";
import { resolveProject } from "../src/Project/Project.ts";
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

const fkluaStub =
`#!/bin/sh
{ echo "TOOL:fklua"; for a in "$@"; do echo "$a"; done; echo "END"; } >> "$FMTK_TEST_LOG"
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

function stubEnv(stubs:{bin:string; log:string}, name:string, version:string) {
	return Object.assign({}, process.env, {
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

		await test('fmtk.json is ignored for a lua project', async ()=>{
			const dir = await tempdir("fmtk-lua-");
			await fsp.writeFile(path.join(dir, "info.json"), JSON.stringify({name: "luamod", version: "0.0.1"}));
			await fsp.writeFile(path.join(dir, "fmtk.json"), JSON.stringify({no_git_push: true}));
			const project = await resolveProject(dir);
			assert.equal(project.info.package, undefined);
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
			assert.deepEqual(calls.map(c=>c.tool), ["tinygo", "fklua"]);
			assert.deepEqual(calls[0].args, [
				"build",
				"-target=wasm-unknown",
				"-scheduler=none",
				"-gc=custom",
				"-opt=2",
				"-o", path.join(dir, "testmod.wasm"),
				".",
			]);
			assert.deepEqual(calls[1].args, ["mod", path.join(dir, "testmod.wasm")]);
		});

		await test('build honours `gc = "leaking"`', async ()=>{
			const dir = await makeProject({toml: fixtureToml.replace(`gc = "collected"`, `gc = "leaking"`)});
			const stubs = await makeStubs();
			await forkTest(fmtk, ["build"], {cwd: dir, env: stubEnv(stubs, "testmod", "1.2.3")});

			const calls = parseLog(await fsp.readFile(stubs.log, "utf8"));
			assert.ok(calls[0].args.includes("-gc=leaking"), calls[0].args.join(" "));
		});

		await test('build leaks when the manifest has no gc key', async ()=>{
			// fklua's runMod starts from GCLeaking and only leaves it for a
			// non-empty key, so an absent one is not a request to collect.
			const dir = await makeProject({toml: fixtureToml.replace(`gc = "collected"\n`, "")});
			const stubs = await makeStubs();
			await forkTest(fmtk, ["build"], {cwd: dir, env: stubEnv(stubs, "testmod", "1.2.3")});

			const calls = parseLog(await fsp.readFile(stubs.log, "utf8"));
			assert.ok(calls[0].args.includes("-gc=leaking"), calls[0].args.join(" "));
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
			assert.deepEqual(calls.map(c=>c.tool), ["tinygo", "fklua"]);
			assert.deepEqual(calls[1].args, ["mod", path.join(dir, "testmod.wasm"), "--zip", "-o", "."]);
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
	});
});
