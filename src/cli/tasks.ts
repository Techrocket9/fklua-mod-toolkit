import * as fsp from 'fs/promises';
import * as crypto from "crypto";
import mime from "mime";
import { default as password_prompt } from "@inquirer/password";
import path from 'path';
import { spawn } from "child_process";
import { visit } from "unist-util-visit";
import { remark } from "remark";
import { default as dateformat, masks as dateformatmasks } from "dateformat";
import type { ModCategory, ModLicense, ModPortalImage } from "../ModManager";
import { getModInfo } from "../ModManager";
import * as ChangeLog from "../Language/ChangeLog";

import type { VFile } from "vfile";
import type { Root, Image, Link } from "mdast";
import type { ModInfo } from "../Project/ModInfo";
import type { ModProject } from "../Project/Project";
import { resolveProject } from "../Project/Project";
import { setFkluaTomlVersion } from "../Project/FkluaToml";

import { URI } from 'vscode-uri';
import { applyEdits, modify } from "jsonc-parser";
import { ZipArchive } from "archiver";
import semver from "semver";
import { readdirGlob } from 'readdir-glob';
import type * as ReaddirGlob from 'readdir-glob';

import { TextDocument } from 'vscode-languageserver-textdocument';

/**
 * The mod identity of the project in the current directory, whichever kind it
 * is. Kept for callers that only need the identity; anything that touches
 * kind-dependent files wants `resolveProject` itself.
 */
export async function getPackageinfo() {
	return (await resolveProject()).info;
}

export async function runPackageScript(scriptname:string, info:ModInfo, env?:object, args?:string[]) {
	return new Promise<number>((resolve, reject)=>{
		const script = info.package?.scripts?.[scriptname];
		if (script) {
			const proc = spawn(`${script} ${(args??[]).join(" ")}`, {
				shell: true,
				windowsHide: true,
				stdio: "inherit",
				env: Object.assign({}, process.env, {
					FACTORIO_MODNAME: info.name,
					FACTORIO_MODVERSION: info.version,
					// if windows users use wsl bash, pass our env through to there too...
					WSLENV: (process.env.WSLENV?process.env.WSLENV+":":"") + "FACTORIO_MODNAME/u:FACTORIO_MODVERSION/u:FACTORIO_MODPACKAGE/p",
				}, env),
			});
			proc.on('error', reject);
			proc.on("close", (code, signal)=>{
				if (code !== null) {
					resolve(code);
				} else {
					reject(new Error(signal?.toString()));
				}
			});
		} else {
			reject(new Error(`No script '${scriptname}'`));
		}
	});
}

/**
 * `git add -- <files>`, without a shell.
 *
 * The paths here come from the project descriptor (`[mod] data` can put the
 * changelog anywhere), so they are data, not a command fragment: spawning
 * without a shell and putting them after `--` keeps a path with a space, a
 * quote or a leading dash from being reinterpreted.
 */
export async function runPackageGitAdd(files:string[]) {
	if (files.length === 0) { return; }
	return new Promise<void>((resolve, reject)=>{
		const proc = spawn("git", ["add", "--", ...files], {
			shell: false,
			windowsHide: true,
			stdio: "inherit",
		});
		proc.on('error', reject);
		proc.on("close", (code, signal)=>{
			if (code === 0) {
				resolve();
			} else if (code !== null) {
				reject(new Error(`returned with code ${code}`));
			} else {
				reject(new Error(signal?.toString()));
			}
		});
	});
}

export async function runPackageGitCommand(command:string, stdin?:string) {
	return new Promise<void>((resolve, reject)=>{
		const proc = spawn(`git ${command}`, {
			shell: true,
			windowsHide: true,
			stdio:
				stdin !== undefined ? ["pipe", 'inherit', 'inherit'] :
				"inherit",
		});
		if (stdin !== undefined && proc.stdin) {
			proc.stdin.write(stdin);
			proc.stdin.end();
		}
		proc.on('error', reject);
		proc.on("close", (code, signal)=>{
			if (code === 0) {
				resolve();
			} else if (code !== null) {
				reject(new Error(`returned with code ${code}`));
			} else {
				reject(new Error(signal?.toString()));
			}
		});
	});
}

dateformatmasks.factorioDate = "dd. mm. yyyy";

export function changelogLabel(project:ModProject) {
	return path.relative(project.dir, project.changelogPath);
}

export async function doPackageDatestamp(project:ModProject): Promise<boolean> {
	const info = project.info;
	const label = changelogLabel(project);
	const uri = URI.file(project.changelogPath);
	let content:string|undefined;
	try {
		content = await fsp.readFile(project.changelogPath, "utf8");
	} catch (error) {}
	if (!content) {
		console.log(`No ${label}`);
	} else {
		if (project.kind === "fklua" && !project.changelogShips) {
			// FkLua ships only what the `[mod] data` include tree contains: it
			// has no changelog handling of its own.
			console.log(`WARNING: ${label} is outside the [mod] data tree and will not be packaged`);
		}
		const newDate = dateformat(new Date(), info.package?.datestamp_format ?? "isoDate");
		const doc = TextDocument.create(uri.toString(), "factorio-changelog", 1, content);
		const tree = ChangeLog.parse(doc);
		const edit = ChangeLog.setDate(tree, info.version, newDate);
		if (edit) {
			const newText = TextDocument.applyEdits(doc, [edit]);
			await fsp.writeFile(project.changelogPath, newText);
			console.log(`Changelog section ${info.version} stamped ${newDate}`);
		} else {
			console.log(`No Changelog section for ${info.version}`);
		}
	}

	if (info.package?.scripts?.datestamp) {
		const code = await runPackageScript("datestamp", info);
		if (code !== 0) {
			process.exit(code);
		}
	}
	return !!content;
}

type TreeNode = {
  [key: string]: TreeNode
};

/**
 * Converts an array of file paths into a nested dictionary tree.
 */
function buildTree(paths: string[]): TreeNode {
	const root: TreeNode = {};

	for (const path of paths) {
		// Split paths by slash and filter out any empty strings from leading/trailing slashes
		const parts = path.split('/').filter(Boolean);
		let currentLevel = root;

		for (const part of parts) {
			if (!currentLevel[part]) {
				currentLevel[part] = {};
			}
			currentLevel = currentLevel[part];
		}
	}

	return root;
}

/**
 * Recursively logs the nested tree structure to the console with box-drawing characters.
 */
function printTree(node: TreeNode, prefix: string = ''): void {
	const keys = Object.keys(node);

	keys.forEach((key, index)=>{
		const isLast = index === keys.length - 1;

		// Select the correct branch character depending on if it is the last item in the folder
		const marker = isLast ? '└── ' : '├── ';

		console.log(`${prefix}${marker}${key}`);

		// Append proper spacing for the next level down
		const nextPrefix = prefix + (isLast ? '    ' : '│   ');
		printTree(node[key], nextPrefix);
	});
}

/** Extensions the mod portal refuses. Checked on every packaging path. */
export const forbiddenExtensions = [".exe", ".bat", ".ps1", ".sh", ".py"];

/**
 * The two hooks that are due before a package is built, in order.
 *
 * Every path that produces a package runs these, whichever kind of project it
 * is and whichever tool assembles the archive: an author who hangs a build on
 * `compile` gets it run by `fmtk build`, `fmtk package` and `fmtk publish`
 * alike.
 */
export async function runPrePackageScripts(info:ModInfo) {
	for (const script of ["compile", "prepackage"] as const) {
		if (info.package?.scripts?.[script]) {
			const code = await runPackageScript(script, info);
			if (code !== 0) {
				process.exit(code);
			}
		}
	}
}

/**
 * Say what an FkLua package will and will not honour, before building it.
 *
 * `fklua mod` owns the content of the package, so the two keys that select
 * files for the zip cannot apply, and the forbidden-extension filter that
 * `doPackageZip` enforces cannot be enforced either: the `[mod] data` tree is
 * copied verbatim by FkLua and the toolkit has no say in it. Both are reported
 * rather than silently done or silently not done.
 */
export async function warnFkluaPackageLimits(project:ModProject) {
	const info = project.info;
	if (info.package?.ignore?.length || info.package?.extra?.length) {
		console.log(`WARNING: \`ignore\` and \`extra\` are not applied to an FkLua package; its content is what \`fklua mod\` emits plus the [mod] data tree`);
	}

	const data = project.fklua?.mod.data;
	if (!data) { return; }
	const files = await matchGlob(path.resolve(project.dir, data), {pattern: "**", nodir: true})
		.catch(()=>[] as ReaddirGlob.Match[]);
	for (const file of files) {
		if (forbiddenExtensions.some(ext=>file.relative.endsWith(ext))) {
			console.log(`WARNING: '${path.join(data, file.relative)}' has a forbidden extension and will be packaged anyway: fklua copies the [mod] data tree verbatim`);
		}
	}
}

export async function doPackageZip(info:ModInfo): Promise<ZipArchive> {
	await runPrePackageScripts(info);

	const archive = new ZipArchive({ zlib: { level: 9 }});
	const all_files:{absolute:string; relative:string}[] = [];
	const warnings:string[] = [];
	const add_file = (file:{absolute:string; relative:string})=>{
		if (forbiddenExtensions.some(ext=>file.relative.endsWith(ext))) {
			warnings.push(`WARNING: File '${file.relative}' skipped due to forbidden extension` );
			return;
		}
		archive.file(file.absolute, { name: file.relative, prefix: `${info.name}_${info.version}` });
		all_files.push(file);
	};
	const files = await matchGlob(process.cwd(), {
		pattern: "**",
		nodir: true,
		ignore: [`**/${info.name}_*.zip`].concat(info.package?.ignore||[]),
	});
	files.forEach(add_file);

	if (info.package?.extra) {
		for (const extra of info.package.extra) {
			const files = await matchGlob(extra.root, {
				pattern: extra.glob ?? "**",
				nodir: true,
				ignore: extra.ignore,
			});
			files.forEach(add_file);
		}
	}

	printTree(buildTree(all_files.map(f=>f.relative)));
	warnings.forEach(w=>console.log(w));

	return archive;
}

export interface PortalError {
	error:"InvalidApiKey"|"InvalidRequest"|"InternalError"|"Forbidden"|"Unknown"|"InvalidModRelease"|"InvalidModUpload"|"UnknownMod"
	message:string
}

let APIKey:string|undefined;
async function getAPIKey() {
	if (APIKey) { return APIKey; }

	const env = process.env["FACTORIO_UPLOAD_API_KEY"];
	if (env) {
		APIKey = env.trim();
		return APIKey;
	}

	const key = await password_prompt({
		message: "Mod Portal API Key:",
	});

	if (key) {
		APIKey = key.trim();
		return APIKey;
	}

	throw new Error("No API Key");
}

async function post_form<T extends object>(form:FormData, url:string) {
	const APIKey = await getAPIKey();

	const result = await fetch(url, {
		method: "POST",
		body: form,
		headers: new Headers({"Authorization": `Bearer ${APIKey}`}),
	});
	let response_body:string|undefined;
	if (!result.ok) {
		let message:string;
		try {
			response_body = await result.text();
			const error = JSON.parse(response_body) as PortalError;
			message = error.message;
		} catch (e) {
			message = `Unexpected non-json error response:\n${response_body}\n`;
		}
		throw new Error(message);
	}
	try {
		response_body = await result.text();
		return JSON.parse(response_body) as T;
	} catch (e) {
		throw new Error(`Unexpected non-json success response:\n${response_body}\n`);
	}

}

async function init_upload(name:string, url:string) {
	const init_form = new FormData();
	init_form.append("mod", name);

	const result = await post_form<{upload_url:string}>(init_form, url);
	return result.upload_url;
}

export async function addModRelease(name:string, packagestream:Buffer) {
	console.log(`Uploading to mod portal...`);

	const upload_url = await init_upload(name, "https://mods.factorio.com/api/v2/mods/releases/init_upload");

	const file_form = new FormData();
	file_form.append("file", new Blob([Uint8Array.from(packagestream)], {type: 'application/x-zip-compressed'}), `${name}.zip`);
	await post_form<{success:true}>(file_form, upload_url);
	console.log(`Published ${name}`);
	return;
}

export async function addModImage(name:string, image:Buffer, filename:string):Promise<ModPortalImage> {
	const upload_url = await init_upload(name, "https://mods.factorio.com/api/v2/mods/images/add");

	const image_form = new FormData();
	image_form.append("image", new Blob([Uint8Array.from(image)], {type: mime.getType(filename) ?? undefined}), filename);
	return await post_form<ModPortalImage>(image_form, upload_url);
}

export async function editModImages(name:string, images:string[]):Promise<ModPortalImage[]> {
	const form = new FormData();
	form.append("mod", name);
	form.append("images", images.join(","));

	const result = await post_form<{success:true; images:ModPortalImage[]}>(
		form,
		"https://mods.factorio.com/api/v2/mods/images/edit"
	);

	return result.images;
}

export interface ModPortalDetailsEdit {
	deprecated?: boolean
	source_url?: string
	category?: ModCategory
	license?: ModLicense

	homepage?: string
	title?: string
	summary?: string

	description?: string // readme.md or arg
	faq?: string // faq.md or arg

}

export async function editModDetails(name:string, details:ModPortalDetailsEdit) {
	const form = new FormData();
	form.append("mod", name);
	if (details.homepage !== undefined) { form.append("homepage", details.homepage); }
	if (details.title !== undefined) { form.append("title", details.title); }
	if (details.summary !== undefined) { form.append("summary", details.summary); }
	if (details.description !== undefined) { form.append("description", details.description); }
	if (details.faq !== undefined) { form.append("faq", details.faq); }

	await post_form(form, "https://mods.factorio.com/api/v2/mods/edit_details").then(()=>{
		console.log(`Details updated`);
	}).catch((x)=>{
		console.log(`Details update failed: ${x}`);
	});
}

async function addGalleryImage(
	filename:string,
	modname:string,
	images:ModPortalImage[],
	usedImageIDs:Set<string>,
):Promise<ModPortalImage|undefined> {
	const image = await fsp.readFile(filename).catch(()=>undefined);
	if (!image) {
		// can't upload a file we can't read...
		return;
	}

	const id = crypto.createHash("sha1").update(image).digest("hex");
	usedImageIDs.add(id);

	const known = images.find(i=>i.id===id);
	if (known) {
		// it's already in the gallery, just use it!
		return known;
	}

	// otherwise upload it, and add it to our known list...
	const newImage = await addModImage(modname, image, path.basename(filename));
	images.push(newImage);
	return newImage;
}

async function processMarkdown(
	filename:string,
	modname:string,
	images:ModPortalImage[],
	usedImageIDs:Set<string>,
	options:(ModInfo["package"]&{})["markdown"]
):Promise<string|undefined> {
	const process_date = new Date().toISOString();
	const file = await fsp.readFile(filename, "utf8").catch(()=>undefined);
	if (!file) { return; }

	const url_match = new RegExp(options?.url_match ?? /^((http(s?)|data):|#)/);
	let base_url = options?.base_url;
	if (base_url && !base_url.endsWith("/")) {
		base_url += "/";
	}

	const result = await remark().use(function () {
		return async function(tree:Root, file:VFile) {

			if (options?.strip_first_header ?? true) {
				// remove first token if it's a Header-1
				const first = tree.children[0];
				if (first.type === "heading" && first.depth === 1) {
					tree.children.splice(0, 1);
				}
			}

			// sync local images to portal
			const imageNodes = new Map<string, Image[]>();
			visit(tree, "image", (node:Image)=>{
				const nodes = imageNodes.get(node.url);
				if (nodes) {
					nodes.push(node);
				} else {
					imageNodes.set(node.url, [node]);
				}
			});
			for (const [url, nodes] of imageNodes) {
				if (url.match(url_match)) { continue; }

				switch (options?.images) {
					case "gallery":
					default:
						const image = await addGalleryImage(path.resolve(file.cwd, url), modname, images, usedImageIDs);
						if (!image) { continue; }
						nodes.forEach(node=>{ node.url = image.url; });
						break;
					case "url":
						if (!base_url) { continue; }
						const new_url = base_url+url;
						nodes.forEach(node=>{ node.url = new_url; });
						break;
				}
			}

			// rewrite local links to base_url
			if (base_url) {
				visit(tree, "link", (node:Link)=>{
					if (node.url.match(url_match)) { return; }

					// special tag to force new text every time for testing
					if (node.url === "$process_date") {
						node.url = process_date;
						return;
					}
					node.url = base_url+node.url;
				});
			}
		};
	}).process(file);

	return String(result);
}

async function matchGlob(base_path:string, options:ReaddirGlob.Options) {
	return new Promise<ReaddirGlob.Match[]>((resolve, reject)=>{
		const files: ReaddirGlob.Match[] = [];
		const globber = readdirGlob(base_path, options);
		globber.on('match', (match:{ relative:string; absolute:string })=>{
			files.push(match);
		});
		globber.on('error', (err)=>reject(err));
		globber.on('end', ()=>resolve(files));
	});
}

export async function doPackageDetails(info:ModInfo, options?:{
	readme?: string
	faq?: string
}) {
	const details:ModPortalDetailsEdit = {
		title: info.title,
		homepage: info.homepage,
		summary: info.description,
	};

	const { images } = await getModInfo(info.name, true);
	const usedImageIDs = new Set<string>();

	const gallery = info.package?.gallery;
	if (gallery) {
		for (const glob of gallery) {
			const files = await matchGlob(process.cwd(), {pattern: glob, nodir: true});
			await Promise.all(files.map((f)=>f.absolute).sort().map(async (f)=>addGalleryImage(f, info.name, images, usedImageIDs)));
		}
	}

	const readme = await processMarkdown(
		options?.readme ?? info.package?.readme ?? "readme.md",
		info.name, images, usedImageIDs, info?.package?.markdown);
	if (readme) { details.description = readme; }
	const faq = await processMarkdown(
		options?.faq ?? info.package?.faq ?? "faq.md",
		info.name, images, usedImageIDs, info?.package?.markdown);
	if (faq) { details.faq = faq; }

	// keep existing images by default unless `gallery` is specified
	// then prune by default to keep synced
	if (info.package?.gallery) {
		if (info.package.prune_gallery===false) {
			for (const image of images) {
				usedImageIDs.add(image.id);
			}
		}

		console.log(`Sorting gallery ...`);
		await editModImages(info.name, Array.from(usedImageIDs));
	}

	console.log(`Updating details ...`);
	await editModDetails(info.name, details);
}

/**
 * The version this project would move to, or `undefined` if it has none to
 * move from.
 *
 * Split out so a command that is about to do irreversible work (publish tags
 * and uploads before it bumps) can find out up front rather than at the end.
 */
export function nextPackageVersion(project:ModProject) {
	return semver.inc(project.info.version, 'patch', {"loose": true}) ?? undefined;
}

/** Report an unusable version and stop. Nothing has been written at this point. */
export function reportUnincrementableVersion(project:ModProject):never {
	const descriptor = path.relative(project.dir, project.descriptorPath) || project.descriptorPath;
	console.log(`Cannot increment version '${project.info.version}' from ${descriptor}: not a version this can add to`);
	process.exit(1);
}

export async function doPackageVersion(project:ModProject) {
	const info = project.info;
	const newversion = nextPackageVersion(project);
	if (!newversion) {
		reportUnincrementableVersion(project);
	}
	if (project.kind === "fklua") {
		// The version lives in exactly one line of fklua.toml, and the rest of
		// that file is the author's comments and ordering: edit the line, not
		// the file.
		const toml = await fsp.readFile(project.descriptorPath, "utf8");
		await fsp.writeFile(project.descriptorPath, setFkluaTomlVersion(toml, newversion), "utf8");
	} else {
		const text = await fsp.readFile(project.descriptorPath, "utf8");
		const edits = modify(text, ["version"], newversion, {});
		await fsp.writeFile(project.descriptorPath, applyEdits(text, edits));
	}
	info.version = newversion;

	await fsp.readFile(project.changelogPath, "utf8")
		.catch(()=>undefined)
		.then(async (changelog)=>{
			if (changelog) {
				const useCR = changelog.indexOf("\r\n")!==-1;
				const n = useCR ? "\r\n" : "\n";
				await fsp.writeFile(project.changelogPath,
					`---------------------------------------------------------------------------------------------------${n}` +
					`Version: ${newversion}${n}` +
					`Date: ????${n}` +
					`  Changes:${n}` +
					changelog);
			}
		});

	if (info.package?.scripts?.version) {
		const code = await runPackageScript("version", info);
		if (code !== 0) {
			process.exit(code);
		}
	}
	return info;
}