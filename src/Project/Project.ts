import * as fsp from 'fs/promises';
import * as path from 'path';
import type { ModInfo } from "./ModInfo.ts";
import type { FkluaProject } from "./FkluaToml.ts";
import { parseFkluaToml } from "./FkluaToml.ts";

export type ProjectKind = "fklua"|"lua";

export const fkluaDescriptor = "fklua.toml";
export const luaDescriptor = "info.json";
/**
 * The FMTK-side companion to `fklua.toml`.
 *
 * A separate file rather than a `[fmtk]` section, because fklua rejects any
 * key or section it does not know: the toolkit cannot put its own settings in
 * the manifest without breaking every fklua command.
 */
export const fkluaPackageFile = "fmtk.json";

export interface ModProject {
	/** Which descriptor this project was found by. `fklua` is the default mode. */
	kind: ProjectKind
	/** Absolute project root. */
	dir: string
	/** Absolute path of `fklua.toml` or `info.json`. */
	descriptorPath: string
	/** For `fklua`, synthesized from `[mod]` plus `fmtk.json`. */
	info: ModInfo
	/** Absolute; where `fmtk datestamp`/`fmtk version` read and write. */
	changelogPath: string
	/** Whether `fklua mod` will actually package that changelog. */
	changelogShips: boolean
	fklua?: FkluaProject
}

async function exists(file:string) {
	return fsp.stat(file).then(()=>true, ()=>false);
}

/**
 * The `fmtk.json` sidecar's content, from its bytes.
 *
 * Pure, and shared with the VS Code side, which reads those bytes through
 * `vscode.workspace.fs` instead. An empty file is the same as no file; broken
 * JSON throws, and each caller decides how loud that is.
 */
export function parsePackageBlock(text:string):ModInfo["package"]|undefined {
	if (text.trim() === "") { return undefined; }
	return JSON.parse(text) as ModInfo["package"];
}

async function readPackageBlock(dir:string):Promise<ModInfo["package"]|undefined> {
	const file = path.join(dir, fkluaPackageFile);
	let text:string;
	try {
		text = await fsp.readFile(file, "utf8");
	} catch (error) {
		return undefined;
	}
	try {
		return parsePackageBlock(text);
	} catch (error) {
		console.log(`Failed to read ${fkluaPackageFile}: ${error}`);
		process.exit(1);
	}
}

/**
 * Synthesize the `info.json` `fklua mod` would emit from this manifest.
 *
 * The defaults mirror fklua's own (`cmd/fklua/main.go` runMod): title falls
 * back to the name, author to "unknown", factorio_version to the major.minor
 * of its default API pin. Getting these wrong would make `fmtk` report a
 * different mod identity than the one that ships.
 */
export function synthesizeInfo(fklua:FkluaProject):ModInfo {
	const mod = fklua.mod;
	const info = {
		name: mod.name ?? "",
		version: mod.version ?? "",
		factorio_version: mod.factorio_version || "2.0",
		title: mod.title || mod.name || "",
		author: mod.author || "unknown",
	} as ModInfo;
	if (mod.description) { info.description = mod.description; }
	if (mod.dependencies) { info.dependencies = mod.dependencies; }
	return info;
}

export async function resolveProject(dir:string = process.cwd()):Promise<ModProject> {
	const root = path.resolve(dir);

	const tomlPath = path.join(root, fkluaDescriptor);
	if (await exists(tomlPath)) {
		let fklua:FkluaProject;
		try {
			fklua = parseFkluaToml(await fsp.readFile(tomlPath, "utf8"));
		} catch (error) {
			console.log(`Failed to read ${fkluaDescriptor}: ${error}`);
			process.exit(1);
		}
		const info = synthesizeInfo(fklua);
		const packageBlock = await readPackageBlock(root);
		if (packageBlock) { info.package = packageBlock; }

		// The changelog only reaches the zip if it is inside the `[mod] data`
		// include tree -- FkLua has no changelog handling of its own and copies
		// only what that tree (or `--include`) contains.
		const data = fklua.mod.data;
		return {
			kind: "fklua",
			dir: root,
			descriptorPath: tomlPath,
			info: info,
			changelogPath: data ?
				path.join(root, data, "changelog.txt") :
				path.join(root, "changelog.txt"),
			changelogShips: !!data,
			fklua: fklua,
		};
	}

	const jsonPath = path.join(root, luaDescriptor);
	if (await exists(jsonPath)) {
		let info:ModInfo;
		try {
			info = JSON.parse(await fsp.readFile(jsonPath, "utf8")) as ModInfo;
		} catch (error) {
			console.log(`Failed to read ${luaDescriptor}: ${error}`);
			process.exit(1);
		}
		return {
			kind: "lua",
			dir: root,
			descriptorPath: jsonPath,
			info: info,
			changelogPath: path.join(root, "changelog.txt"),
			changelogShips: true,
		};
	}

	console.log(`No mod found in ${root}: expected ${fkluaDescriptor} (FkLua) or ${luaDescriptor} (Lua)`);
	process.exit(1);
}
