import * as fsp from 'fs/promises';
import * as path from 'path';
import type { ModInfo, ModPackageScripts } from "./ModInfo.ts";
import type { FkluaProject } from "./FkluaToml.ts";
import { parseFkluaToml } from "./FkluaToml.ts";

export type ProjectKind = "fklua"|"lua";

export const fkluaDescriptor = "fklua.toml";
export const luaDescriptor = "info.json";
/**
 * The FMTK-side companion to `fklua.toml`.
 *
 * The manifest's own `[tool.fmtk]` namespace carries the same settings and is
 * the shorter spelling, but this file is the complete one: `extra` is a list of
 * objects and the flat subset `fklua.toml` is written in cannot say that.
 */
export const fkluaPackageFile = "fmtk.json";
/** The section of `fklua.toml` the same settings may be written in instead. */
export const fkluaFmtkSection = "[tool.fmtk]";

export interface ModProject {
	/** Which descriptor this project was found by. `fklua` is the default mode. */
	kind: ProjectKind
	/** Absolute project root. */
	dir: string
	/** Absolute path of `fklua.toml` or `info.json`. */
	descriptorPath: string
	/** For `fklua`, synthesized from `[mod]` plus `[tool.fmtk]` or `fmtk.json`. */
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

/** `package` keys whose value in `[tool.fmtk]` is a string list. */
const tomlListKeys = ["ignore", "gallery"] as const;
/** `package` keys whose value in `[tool.fmtk]` is a bare `true` or `false`. */
const tomlBooleanKeys = [
	"prune_gallery", "no_git_push", "no_git_tag", "no_portal_upload", "sync_portal_details",
] as const;
/** `package` keys whose value in `[tool.fmtk]` is a quoted string. */
const tomlStringKeys = ["readme", "faq", "datestamp_format", "git_publish_branch"] as const;

/**
 * The `package` block a manifest's `[tool.fmtk]` namespace spells, if any.
 *
 * Pure, and shared with the VS Code side so the view reads the same settings
 * the CLI acts on. `extra` is deliberately absent: it is a list of objects and
 * the flat `key = value` subset `fklua.toml` is written in has no way to say
 * one, so a project that needs it keeps an `fmtk.json`.
 *
 * A key whose value is the wrong shape is skipped rather than coerced, and
 * `undefined` comes back when the namespace contributed nothing at all, which
 * is what lets a caller tell "no section" from "a section that set something".
 */
export function packageBlockFromToml(fklua:FkluaProject):ModInfo["package"]|undefined {
	const block:ModInfo["package"]&{} = {};
	let any = false;

	for (const key of tomlListKeys) {
		const value = fklua.fmtk.values[key];
		if (Array.isArray(value)) { block[key] = value; any = true; }
	}
	for (const key of tomlBooleanKeys) {
		const value = fklua.fmtk.values[key];
		if (typeof value === "boolean") { block[key] = value; any = true; }
	}
	for (const key of tomlStringKeys) {
		const value = fklua.fmtk.values[key];
		if (typeof value === "string") { block[key] = value; any = true; }
	}

	const scripts:ModPackageScripts = {};
	let anyScript = false;
	for (const key of Object.keys(fklua.fmtk.scripts)) {
		const value = fklua.fmtk.scripts[key];
		if (typeof value === "string") { scripts[key] = value; anyScript = true; }
	}
	if (anyScript) { block.scripts = scripts; any = true; }

	const markdown:(ModInfo["package"]&{})["markdown"]&{} = {};
	let anyMarkdown = false;
	const md = fklua.fmtk.markdown;
	if (typeof md["strip_first_header"] === "boolean") {
		markdown.strip_first_header = md["strip_first_header"];
		anyMarkdown = true;
	}
	if (typeof md["images"] === "string") {
		markdown.images = md["images"] as "gallery"|"url";
		anyMarkdown = true;
	}
	if (typeof md["links"] === "string") {
		markdown.links = md["links"] as "url";
		anyMarkdown = true;
	}
	if (typeof md["base_url"] === "string") { markdown.base_url = md["base_url"]; anyMarkdown = true; }
	if (typeof md["url_match"] === "string") { markdown.url_match = md["url_match"]; anyMarkdown = true; }
	if (anyMarkdown) { block.markdown = markdown; any = true; }

	return any ? block : undefined;
}

/**
 * The `[tool.fmtk]` key naming a vendored FkLua checkout.
 *
 * Spelled once, because the reader below and every message that tells an author
 * to write it have to agree on it.
 */
export const fkluaCheckoutKey = "fklua_checkout";

/**
 * The vendored FkLua checkout this project repins, if it names one.
 *
 * A path relative to the project root, and a toolkit setting rather than a
 * FkLua one: `fklua` skips `[tool.fmtk]` without reading a byte, so nothing on
 * the FkLua side knows or needs to know that this key exists. Wherever `fklua
 * meta --json` answers a question this must not be a second answer to it; a
 * checkout to write into is not a question meta is asked.
 *
 * A value of the wrong shape is skipped rather than coerced, as every other key
 * in that namespace is. Resolving the path and deciding whether it really is a
 * checkout belong to the command that uses it, which is the one that can say
 * what it looked for and where.
 *
 * `fmtk.json` has no say here and is not consulted. That sidecar carries the
 * `package` block and wins over `[tool.fmtk]` for the keys of that block only;
 * this is not one of them, so a project with both files still repins the
 * checkout its manifest names.
 */
export function fkluaCheckoutFromToml(fklua:FkluaProject):string|undefined {
	const value = fklua.fmtk.values[fkluaCheckoutKey];
	return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * FkLua's own rule for a mod name, `nameRE` in `internal/factorio`.
 *
 * It admits letters, digits, spaces, `-` and `_`, and no glob metacharacter at
 * all, which is what lets a name that matches go into a glob pattern verbatim
 * with nothing to escape.
 */
const modNameRE = /^[A-Za-z0-9][A-Za-z0-9 _-]*$/;

/**
 * A glob matching every package directory this project emits, relative to its
 * root, or `undefined` when the manifest does not name one.
 *
 * `fklua mod` writes `<name>_<version>/` at the project root and does not clean
 * up the directory a previous version left, so what a walk of the project has to
 * recognise is every version rather than the current one. The version shape is
 * spelled out rather than left as `*` so the pattern can only match a directory
 * named the way a package is: a source directory called `<name>_helpers` is not
 * swept up. There is no `**` prefix, because the package is written at the root
 * and nowhere else.
 *
 * A name FkLua itself would refuse gets `undefined` rather than a pattern built
 * out of characters that might be glob syntax. This reader is lenient by
 * design, so it will hand over whatever a half-typed manifest says.
 *
 * This is not the same fact as `fklua meta --json`'s `package.dir` and does not
 * compete with it: that names one directory for one version, and this is a
 * pattern over all of them, wanted where spawning a process is not an option.
 */
export function emittedPackageGlob(fklua:FkluaProject):string|undefined {
	const name = fklua.mod.name;
	if (!name || !modNameRE.test(name)) { return undefined; }
	return `${name}_[0-9]*.[0-9]*.[0-9]*`;
}

/**
 * Which of the two spellings of the `package` block wins, and what to say when
 * a project used both.
 *
 * `fmtk.json` wins ENTIRELY and the two are never merged: a merge would make
 * the effective settings a thing no single file states, and a key removed from
 * one place would go on applying from the other. One file is read, and the
 * other is reported so nobody wonders which was in effect.
 */
export function choosePackageBlock(fromJson:ModInfo["package"]|undefined, fromToml:ModInfo["package"]|undefined) {
	if (fromJson && fromToml) {
		return {
			block: fromJson,
			warning: `WARNING: package settings are in both ${fkluaPackageFile} and ${fkluaFmtkSection} of ${fkluaDescriptor}: ${fkluaPackageFile} is used in full and ${fkluaFmtkSection} is ignored`,
		};
	}
	return { block: fromJson ?? fromToml, warning: undefined };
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
		const chosen = choosePackageBlock(await readPackageBlock(root), packageBlockFromToml(fklua));
		if (chosen.warning) { console.log(chosen.warning); }
		if (chosen.block) { info.package = chosen.block; }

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
