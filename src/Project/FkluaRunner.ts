import * as fsp from 'fs/promises';
import * as path from 'path';
import { spawn } from "child_process";
import type { ModProject } from "./Project.ts";
import { getConfig } from "../cli/util.ts";

export interface FkluaConfig {
	/** The `fklua` executable. Looked up on PATH unless it is a path. */
	path?: string
	/**
	 * Passed as `FKLUA_API_DIR`.
	 *
	 * fklua resolves its API descriptions relative to its own executable, so a
	 * binary that was moved out of its checkout cannot find them and must be
	 * told where they are.
	 */
	apiDir?: string
}

export async function getFkluaConfig() {
	return getConfig<FkluaConfig>("fklua", {
		path: "fklua",
	}, true);
}

// The guest toolchains are named through env so a test can point them at a
// stub: building a real wasm needs TinyGo or a Rust wasm target installed, and
// neither belongs in this repo's test requirements. Only the tool NAME moves --
// the flag vector below is the contract with FkLua and is never overridden.
const tinygoCommand = ()=>process.env["FMTK_TINYGO"] || "tinygo";
const cargoCommand = ()=>process.env["FMTK_CARGO"] || "cargo";

async function spawnTool(command:string, args:string[], cwd:string, env?:NodeJS.ProcessEnv) {
	return new Promise<number>((resolve, reject)=>{
		const proc = spawn(command, args, {
			shell: false,
			windowsHide: true,
			stdio: "inherit",
			cwd: cwd,
			env: env ? Object.assign({}, process.env, env) : process.env,
		});
		proc.on('error', reject);
		proc.on("close", (code, signal)=>{
			if (code !== null) {
				resolve(code);
			} else {
				reject(new Error(signal?.toString()));
			}
		});
	});
}

/**
 * `spawnTool` for a tool whose standard output is the answer.
 *
 * Standard error still goes straight through: a diagnostic is for the person
 * running the command, and swallowing it to re-print it later only loses the
 * ordering.
 */
async function spawnCapture(command:string, args:string[], cwd:string, env?:NodeJS.ProcessEnv) {
	return new Promise<{code:number; stdout:string}>((resolve, reject)=>{
		const proc = spawn(command, args, {
			shell: false,
			windowsHide: true,
			stdio: ["ignore", "pipe", "inherit"],
			cwd: cwd,
			env: env ? Object.assign({}, process.env, env) : process.env,
		});
		let stdout = "";
		proc.stdout.setEncoding("utf8");
		proc.stdout.on("data", (chunk:string)=>{ stdout += chunk; });
		proc.on('error', reject);
		proc.on("close", (code, signal)=>{
			if (code !== null) {
				resolve({code: code, stdout: stdout});
			} else {
				reject(new Error(signal?.toString()));
			}
		});
	});
}

export async function runFklua(project:ModProject, args:string[], options?:{cwd?:string}) {
	const config = await getFkluaConfig();
	const code = await spawnTool(
		config.path ?? "fklua", args,
		options?.cwd ?? project.dir,
		config.apiDir ? { FKLUA_API_DIR: config.apiDir } : undefined
	).catch((error)=>{
		console.log(`Failed to run \`${config.path ?? "fklua"}\`: ${error}`);
		process.exit(1);
	});
	if (code !== 0) {
		console.log(`fklua ${args[0]} returned with code ${code}`);
		process.exit(code);
	}
	return code;
}

/**
 * One block of `fklua meta --json`'s project description.
 *
 * `manifest` and `effective` are the same field set before and after the
 * defaults `fklua mod` applies, so the two can be compared directly. Every
 * field is always present: a string the author left out is `""`, and the list
 * and map fields are empty rather than absent.
 */
export interface FkluaMetaProject {
	name: string
	version: string
	title: string
	author: string
	description: string
	factorio_version: string
	data: string
	dependencies: string[]
	api: string
	lang: string[]
	gc: string
	data_module: string
	stages: {[key:string]: string[]}
	scenarios: {[key:string]: string[]}
}

/** The Go guest layout. Paths are relative to the project root. */
export interface FkluaMetaGoGuest {
	dir: string
	wasm: string
	bindings: string
}

/** The Rust guest layout. Paths are relative to the project root. */
export interface FkluaMetaRustGuest {
	dir: string
	crate: string
	crate_dir: string
	wasm: string
	bindings: string
}

/**
 * The document `fklua meta --json` writes, which is FkLua describing its own
 * project so that a driver does not have to derive it a second time.
 *
 * The five top-level keys are always present. `guest` has one entry per
 * language in `effective.lang` and no key at all for a language this project
 * does not build.
 */
export interface FkluaMeta {
	/** The compiler version, the string `fklua version` prints. */
	fklua: string
	/** The manifest as written, with `""` where the author wrote nothing. */
	manifest: FkluaMetaProject
	/** The same fields after every default `fklua mod` applies. */
	effective: FkluaMetaProject
	/** `<name>_<version>` and the same name with `.zip`. */
	package: {
		dir: string
		zip: string
	}
	guest: {
		go?: FkluaMetaGoGuest
		rust?: FkluaMetaRustGuest
	}
}

/**
 * Ask fklua to describe this project, or find out that it cannot.
 *
 * THIS IS THE AUTHORITY on everything it reports. The toolkit derives the same
 * facts from `fklua.toml` itself, and a second implementation of a rule is a
 * second chance to be wrong: an absent `[fklua] gc` means LEAKING and the
 * derivation guessed otherwise for a while, which is the reason this command
 * exists. Where the two disagree, this wins.
 *
 * `undefined` means the installed fklua predates the command (exit 2, "unknown
 * command"), and the caller falls back to its own derivation. Any other failure
 * stops the run: fklua has already said why on standard error, and a build that
 * carried on would fail later and less clearly.
 */
export async function fkluaMeta(project:ModProject):Promise<FkluaMeta|undefined> {
	const config = await getFkluaConfig();
	const command = config.path ?? "fklua";
	const result = await spawnCapture(
		command, ["meta", "--json"],
		project.dir,
		config.apiDir ? { FKLUA_API_DIR: config.apiDir } : undefined
	).catch((error)=>{
		console.log(`Failed to run \`${command}\`: ${error}`);
		process.exit(1);
	});

	// Exit 2 is fklua's code for a command it does not have. Everything this
	// would have answered has a built-in derivation to fall back on.
	if (result.code === 2) {
		console.log(`This \`${command}\` has no \`meta\` command; reading fklua.toml directly instead`);
		return undefined;
	}
	if (result.code !== 0) {
		console.log(`\`${command} meta --json\` returned with code ${result.code}: the message above is fklua's`);
		process.exit(1);
	}
	try {
		return JSON.parse(result.stdout) as FkluaMeta;
	} catch (error) {
		console.log(`\`${command} meta --json\` did not write a JSON document: ${error}`);
		process.exit(1);
	}
}

/**
 * The mod name as a cargo package name.
 *
 * Replicates `guestModulePath` in FkLua's `cmd/fklua/scaffold.go`: lowercase
 * ASCII letters, digits, `-` and `_` survive, uppercase folds down, everything
 * else becomes `-`; the result is trimmed of `-`, defaults to `guest` when
 * empty, and gains a `-guest` suffix.
 */
export function rustCrateName(modName:string) {
	let out = "";
	for (const ch of modName) {
		if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch === '-' || ch === '_') {
			out += ch;
		} else if (ch >= 'A' && ch <= 'Z') {
			out += ch.toLowerCase();
		} else {
			out += "-";
		}
	}
	out = out.replace(/^-+/, "").replace(/-+$/, "");
	if (out === "") { out = "guest"; }
	return `${out}-guest`;
}

/**
 * The wasm a cargo build of the scaffolded Rust guest produces.
 *
 * A cdylib is named after the `[lib]` name with DASHES MAPPED TO UNDERSCORES
 * and not after the package (`RustGuestArtifact`, `cmd/fklua/scaffold.go`).
 */
export function rustGuestArtifact(modName:string) {
	return `${rustCrateName(modName).replace(/-/g, "_")}.wasm`;
}

async function requireGuestDir(dir:string, lang:string) {
	const ok = await fsp.stat(dir).then((s)=>s.isDirectory(), ()=>false);
	if (!ok) {
		console.log(`No ${lang} guest at ${dir}. \`fklua init --lang ${lang}\` scaffolds one.`);
		process.exit(1);
	}
}

/**
 * Build the guest wasm module this project's `[fklua] lang` calls for, and
 * return its absolute path.
 *
 * Every flag here is load-bearing and comes from FkLua (`internal/guest`):
 * `-target=wasm-unknown` is the only feature set FkLua can compile,
 * `-scheduler=none` because a Factorio tick cannot block, `-opt=2` because
 * TinyGo's default optimises for size, and the gc flag must agree with the mode
 * the package is built in or `fklua mod` refuses the guest at package time.
 *
 * `wasmDir` overrides where the artifact is written. Without it each language
 * keeps its own convention, which is what `fklua init`'s own instructions and
 * cargo respectively produce.
 *
 * `meta` is `fklua meta --json` for this project and is authoritative wherever
 * it speaks. Every derivation it replaces is kept below, marked, for the
 * installed fklua that is too old to answer.
 */
export async function doFkluaGuestBuild(project:ModProject, options?:{wasmDir?:string; meta?:FkluaMeta}):Promise<string> {
	const info = project.info;
	const meta = options?.meta;
	// COMPAT FALLBACK below each `??`: `fklua meta` is the authority on the
	// language and on the gc mode, and answers both from the same code `fklua
	// mod` runs. FkLua's runMod starts from `luagen.GCLeaking` and only moves
	// off it when the manifest key is non-empty, so an absent key means leaking
	// here too.
	const lang = meta?.effective.lang?.[0] ?? project.fklua?.fklua.lang?.[0] ?? "go";
	const collected = meta ?
		meta.effective.gc === "collected" :
		project.fklua?.fklua.gc === "collected";

	switch (lang) {
		case "go": {
			// COMPAT FALLBACK: meta names the guest directory and the
			// conventional artifact, both from the constants `fklua init` and
			// `fklua lock` use. `wasmDir` still moves where the artifact is
			// WRITTEN: meta says what it is called, not where a caller that must
			// not touch the project tree has to put it.
			const guestDir = path.resolve(project.dir, meta?.guest.go?.dir ?? path.join("guest", "go"));
			await requireGuestDir(guestDir, "go");
			const artifact = meta?.guest.go?.wasm ?? `${info.name}.wasm`;
			const wasm = options?.wasmDir ?
				path.join(options.wasmDir, path.basename(artifact)) :
				path.resolve(project.dir, artifact);
			const args = [
				"build",
				"-target=wasm-unknown",
				"-scheduler=none",
				`-gc=${collected ? "custom" : "leaking"}`,
				"-opt=2",
				"-o", wasm,
				".",
			];
			const code = await spawnTool(tinygoCommand(), args, guestDir);
			if (code !== 0) {
				console.log(`tinygo build returned with code ${code}`);
				process.exit(code);
			}
			return wasm;
		}

		case "rust": {
			// COMPAT FALLBACK: meta names this directory too.
			const guestDir = path.resolve(project.dir, meta?.guest.rust?.dir ?? path.join("guest", "rust"));
			await requireGuestDir(guestDir, "rust");
			const args = ["build", "--release", "--target", "wasm32-unknown-unknown"];
			// `fk/fkgc` is the whole of the Rust collector -- no import, no gc
			// flag -- and it is passed here rather than declared in the guest's
			// Cargo.toml because cargo's v2 resolver unifies features across a
			// workspace build.
			if (collected) { args.push("--features", "fk/fkgc"); }
			const rustflags = "-C target-feature=-multivalue,-reference-types";
			const existing = process.env["RUSTFLAGS"];
			const code = await spawnTool(cargoCommand(), args, guestDir, {
				RUSTFLAGS: existing ? `${existing} ${rustflags}` : rustflags,
			});
			if (code !== 0) {
				console.log(`cargo build returned with code ${code}`);
				process.exit(code);
			}
			// COMPAT FALLBACK: meta names the artifact a release build writes,
			// with the cdylib's dash-to-underscore mangling already applied.
			const built = meta?.guest.rust ?
				path.resolve(project.dir, meta.guest.rust.wasm) :
				path.join(guestDir, "target", "wasm32-unknown-unknown", "release", rustGuestArtifact(info.name));
			if (!options?.wasmDir) { return built; }
			// cargo decides where it writes; a caller that asked for the artifact
			// elsewhere gets a copy rather than a rearranged target directory.
			const wasm = path.join(options.wasmDir, path.basename(built));
			await fsp.mkdir(options.wasmDir, {recursive: true});
			await fsp.copyFile(built, wasm);
			return wasm;
		}

		default:
			console.log(`Unknown \`[fklua] lang\` '${lang}': expected 'go' or 'rust'`);
			process.exit(1);
	}
}

/**
 * Build the guest and hand it to `fklua mod`, returning the artifact path.
 *
 * A `[fklua] data_module` is NOT built here. It is a second wasm whose source
 * layout FkLua imposes nothing on -- there is no `guest/<lang>` convention for
 * it and no way to guess one -- so building it is the author's job (a
 * `package.scripts.compile` hook is the place) and `fklua mod` reports it
 * clearly when the file is missing.
 *
 * `wasmDir` moves the guest artifact off its conventional location, for the
 * callers that must not write anything into the project tree.
 *
 * This is the top of the build path, and the one place `fklua meta` is asked:
 * a command spawns it once here and the answer is threaded down, rather than
 * every derivation spawning its own.
 */
export async function doFkluaMod(project:ModProject, options:{zip?:boolean; outdir?:string; wasmDir?:string}) {
	const meta = await fkluaMeta(project);
	const wasm = await doFkluaGuestBuild(project, {wasmDir: options.wasmDir, meta: meta});
	const args = ["mod", wasm];
	if (options.zip) { args.push("--zip"); }
	if (options.outdir) { args.push("-o", options.outdir); }
	await runFklua(project, args);

	const info = project.info;
	const outdir = path.resolve(project.dir, options.outdir ?? ".");
	// COMPAT FALLBACK: meta spells the package name with `fklua mod`'s own
	// `Package.DirName`, so it is the authority on what was just written.
	const dir = meta?.package.dir ?? `${info.name}_${info.version}`;
	const zip = meta?.package.zip ?? `${dir}.zip`;
	return path.join(outdir, options.zip ? zip : dir);
}
