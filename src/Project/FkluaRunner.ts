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
 * TinyGo's default optimises for size, and the gc flag must agree with the
 * manifest or `fklua mod` refuses the guest at package time.
 *
 * `wasmDir` overrides where the artifact is written. Without it each language
 * keeps its own convention, which is what `fklua init`'s own instructions and
 * cargo respectively produce.
 */
export async function doFkluaGuestBuild(project:ModProject, options?:{wasmDir?:string}):Promise<string> {
	const info = project.info;
	const lang = project.fklua?.fklua.lang?.[0] ?? "go";
	// FkLua's runMod starts from `luagen.GCLeaking` and only moves off it when
	// the manifest key is non-empty, so an absent key means leaking here too.
	const collected = project.fklua?.fklua.gc === "collected";

	switch (lang) {
		case "go": {
			const guestDir = path.join(project.dir, "guest", "go");
			await requireGuestDir(guestDir, "go");
			const wasm = path.join(options?.wasmDir ?? project.dir, `${info.name}.wasm`);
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
			const guestDir = path.join(project.dir, "guest", "rust");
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
			const artifact = rustGuestArtifact(info.name);
			const built = path.join(guestDir, "target", "wasm32-unknown-unknown", "release", artifact);
			if (!options?.wasmDir) { return built; }
			// cargo decides where it writes; a caller that asked for the artifact
			// elsewhere gets a copy rather than a rearranged target directory.
			const wasm = path.join(options.wasmDir, artifact);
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
 */
export async function doFkluaMod(project:ModProject, options:{zip?:boolean; outdir?:string; wasmDir?:string}) {
	const wasm = await doFkluaGuestBuild(project, {wasmDir: options.wasmDir});
	const args = ["mod", wasm];
	if (options.zip) { args.push("--zip"); }
	if (options.outdir) { args.push("-o", options.outdir); }
	await runFklua(project, args);

	const info = project.info;
	const outdir = path.resolve(project.dir, options.outdir ?? ".");
	const name = `${info.name}_${info.version}`;
	return path.join(outdir, options.zip ? `${name}.zip` : name);
}
