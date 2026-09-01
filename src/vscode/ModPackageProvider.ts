/* eslint-disable @typescript-eslint/require-await */
import * as vscode from 'vscode';
import * as path from 'path';
import * as semver from 'semver';
import { fork } from 'child_process';
import { BufferSplitter } from '../Util/BufferSplitter';
import { Keychain } from './Keychain';
import { platform, tmpdir } from 'os';
import { default as dotize } from "dotize";
import type { GitExtension, API as GitAPI } from './git';

import type { ModInfo, ModPackageScripts } from '../Project/ModInfo';
// Re-exported from where it lives now: the CLI imports `ModInfo` too, and a
// type shared by both sides does not belong in a vscode-only module.
export type { ModInfo, ModPackageScripts } from '../Project/ModInfo';
import type { ProjectKind } from '../Project/Project';
import { choosePackageBlock, fkluaDescriptor, fkluaPackageFile, luaDescriptor, packageBlockFromToml, parsePackageBlock, synthesizeInfo } from '../Project/Project';
import { parseFkluaToml } from '../Project/FkluaToml';

interface AdjustModsDefinition extends vscode.TaskDefinition {
	type: "factorio"
	command: "adjustMods"
	adjustMods: {[keys:string]:string|boolean}
	modsPath: string
	disableExtraMods?:boolean
	allowDisableBaseMod?:boolean
}

let extensionUri:vscode.Uri;
function addBinToPath(path:string) {
	if (extensionUri) {
		switch (platform()) {
			case 'win32':
				return `${path};${vscode.Uri.joinPath(extensionUri, "bin").fsPath}`;
			default:
				return `${path}:${vscode.Uri.joinPath(extensionUri, "bin").fsPath}`;
		}
	}
	return path;
}

export async function activateModPackageProvider(context:vscode.ExtensionContext) {
	if (vscode.workspace.workspaceFolders) {
		const keychain = new Keychain(context.secrets);
		context.subscriptions.push(vscode.commands.registerCommand("factorio.clearApiKey", async ()=>{
			await keychain.ClearApiKey();
		}));
		context.subscriptions.push(vscode.commands.registerCommand("factorio.setApiKey", async ()=>{
			await keychain.ReadyAPIKey(true);
		}));
		const gitExtension = vscode.extensions.getExtension<GitExtension>('vscode.git');
		if (gitExtension && !gitExtension.isActive) {
			await gitExtension.activate();
		}
		const treeDataProvider = new ModsTreeDataProvider(context, keychain, gitExtension?.exports.getAPI(1));
		context.subscriptions.push(treeDataProvider);
		const view = vscode.window.createTreeView('factoriomods', { treeDataProvider: treeDataProvider });
		context.subscriptions.push(view);
		extensionUri = context.extensionUri;
	}
}

/** The task commands `provideTasks` enumerates. `run` and `compile` are resolve-only. */
type ModTaskCommand = "build"|"bindings"|"repin"|"datestamp"|"package"|"version"|"upload"|"details"|"publish";

/**
 * Which tasks each project kind offers, in the order the view menu shows them.
 *
 * `build`, `bindings` and `repin` drive `fklua` and have nothing to do on a mod
 * written in Lua, so they are not offered there rather than being offered and
 * failing.
 */
const modTaskCommands:{[kind in ProjectKind]:readonly ModTaskCommand[]} = {
	fklua: ["build", "bindings", "repin", "datestamp", "package", "version", "upload", "details", "publish"],
	lua: ["datestamp", "package", "version", "upload", "details", "publish"],
};

class ModTaskProvider implements vscode.TaskProvider {
	private readonly context:vscode.ExtensionContext;
	private readonly modPackages: Map<string, ModPackage>;
	constructor(context:vscode.ExtensionContext, modPackages: Map<string, ModPackage>) {
		this.context = context;
		this.modPackages = modPackages;
	}

	provideTasks(token?: vscode.CancellationToken): vscode.ProviderResult<vscode.Task[]> {
		const tasks:vscode.Task[] = [];

		const latest = ModPackage.latestPackages(this.modPackages.values());
		for (const modpackage of this.modPackages.values()) {
			if (!latest.has(modpackage)) { continue; }
			for (const command of modTaskCommands[modpackage.kind]) {
				tasks.push(new vscode.Task(
					{label: `${modpackage.name}.${command}`, type: "factorio", modname: modpackage.label, command: command},
					vscode.workspace.getWorkspaceFolder(modpackage.resourceUri) || vscode.TaskScope.Workspace,
					`${modpackage.name}.${command}`,
					"factorio",
					modpackage.ExecutionFor(command),
					[]
				));
			}
		};

		return tasks;
	}

	resolveTaskExecution(task: vscode.Task, token?: vscode.CancellationToken) {
		if (task.definition.command === "adjustMods") {
			if (!task.definition.adjustMods) {
				return this.ConfigErrorTask(task.definition, "missing `adjustMods`");
			}
			if (!task.definition.modsPath) {
				return this.ConfigErrorTask(task.definition, "missing `modsPath`");
			}
			return this.AdjustModsTask(task.definition as AdjustModsDefinition);
		}

		if (!task.definition.modname) {
			return this.ConfigErrorTask(task.definition, "missing `modname`");
		}

		if (task.definition.command === "run") {
			if (!task.definition.script) {
				return this.ConfigErrorTask(task.definition, "missing `script`");
			}
		}

		const latest = ModPackage.latestPackages(this.modPackages.values());
		for (const modpackage of this.modPackages.values()) {
			if (modpackage.label === task.definition.modname && latest.has(modpackage)) {
				const mp = modpackage;
				switch (task.definition.command) {
					case "run":
						return mp.RunTask(task.definition.script, task.definition.scriptArgs);
					case "compile":
						return mp.RunTask("compile");
					case "build":
						// `fmtk build` has a Lua path too (it runs the `compile`
						// script), so a hand-written task naming it resolves for
						// either kind. It is only absent from the view's menu.
						return mp.BuildTask();
					case "bindings":
						if (mp.kind !== "fklua") {
							return this.ConfigErrorTask(task.definition,
								`\`bindings\` is an FkLua project task, and mod "${mp.name}" has no ${fkluaDescriptor}`);
						}
						return mp.BindingsTask();
					case "repin":
						if (mp.kind !== "fklua") {
							return this.ConfigErrorTask(task.definition,
								`\`repin\` is an FkLua project task, and mod "${mp.name}" has no ${fkluaDescriptor}`);
						}
						return mp.RepinTask();
					case "datestamp":
						return mp.DateStampTask();
					case "package":
						return mp.PackageTask();
					case "version":
						return mp.IncrementTask();
					case "upload":
						return mp.PostToPortalTask();
					case "details":
						return mp.DetailsTask();
					case "publish":
						return mp.PublishTask();
					default:
						return this.ConfigErrorTask(task.definition, `unknown \`command\` "${task.definition.command}"`);
				}
			}
		}
		return this.ConfigErrorTask(task.definition, `mod "${task.definition.modname}" not found`);
	}

	resolveTask(task: vscode.Task, token?: vscode.CancellationToken): vscode.ProviderResult<vscode.Task> {
		if (task.definition.type === "factorio") {
			const execution = this.resolveTaskExecution(task, token);


			return new vscode.Task(
				task.definition,
				task.scope || vscode.TaskScope.Workspace,
				task.name,
				task.source,
				execution,
				[]);
		}
		return undefined;
	}

	private ConfigErrorTask(def:vscode.TaskDefinition, error:string): vscode.CustomExecution {
		return new vscode.CustomExecution(async ()=>{
			return new ModTaskPseudoterminal(term=>{
				term.write(error+"\n");
				term.write(JSON.stringify(def, undefined, 2));
				term.close();
			});
		});
	}

	private getFMTKCLIPath() {
		return this.context.asAbsolutePath("./dist/fmtk-cli.js");
	}

	private AdjustModsTask(def:AdjustModsDefinition) {
		const args = [
			"mods", "--modsPath", def.modsPath, "adjust",
		];
		if (def.allowDisableBaseMod) {
			args.push("--allowDisableBase");
		}
		if (def.disableExtraMods) {
			args.push("--disableExtra");
		}
		for (const mod in def.adjustMods) {
			args.push(`${mod}=${def.adjustMods[mod]}`);
		}
		return new vscode.CustomExecution(async ()=>{
			return new ModTaskPseudoterminal(async term=>{
				await forkScript(term,
					this.getFMTKCLIPath(),
					args,
					process.cwd());
				term.close();
			});
		});
	}
}

interface ModDescriptor {
	info: ModInfo
	/** `[mod] data`, the FkLua include tree, when the manifest names one. */
	data?: string
}

/**
 * Read the `package` block an FkLua project keeps beside its manifest.
 *
 * Absent is the ordinary case and a half-typed sidecar must not take the tree
 * view down with it, so both are silent here: `fmtk` itself reports a broken
 * `fmtk.json` when a command actually needs it.
 */
async function readPackageBlock(descriptorUri:vscode.Uri):Promise<ModInfo["package"]|undefined> {
	try {
		const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(descriptorUri, "..", fkluaPackageFile));
		return parsePackageBlock(Buffer.from(bytes).toString("utf8"));
	} catch (error) {
		return undefined;
	}
}

/**
 * Read whichever descriptor this project is described by.
 *
 * The FkLua side has no `info.json` to read: `fklua mod` generates one into the
 * emitted package, and the manifest is the thing that exists before a build.
 * `synthesizeInfo` is the CLI's own, so the view names the same mod the CLI
 * would package.
 */
async function readDescriptor(kind:ProjectKind, uri:vscode.Uri):Promise<ModDescriptor|undefined> {
	const doc = await vscode.workspace.openTextDocument(uri);
	const text = doc.getText();
	if (!text) { return undefined; }

	if (kind === "lua") {
		return { info: JSON.parse(text) as ModInfo };
	}

	const fklua = parseFkluaToml(text);
	const info = synthesizeInfo(fklua);
	// The view sorts and groups by version through `semver.compare`, which an
	// empty string is no use to; the CLI has no such need and leaves it empty.
	info.version = info.version || "0.0.0";
	// Same two spellings and the same precedence the CLI applies, through the
	// same function, so the view never shows settings a command would not use.
	// It says so and carries on where the CLI would stop: a tree view that
	// disappeared over a duplicated setting would be the worse failure.
	const chosen = choosePackageBlock(await readPackageBlock(uri), packageBlockFromToml(fklua));
	if (chosen.warning) { console.log(`${uri.fsPath}: ${chosen.warning}`); }
	if (chosen.block) { info.package = chosen.block; }
	return { info: info, data: fklua.mod.data };
}

class ModPackage extends vscode.TreeItem {
	public readonly kind: ProjectKind;
	public readonly resourceUri: vscode.Uri;
	private modinfo: ModInfo;
	private modData?: string;
	private readonly keychain: Keychain;
	private readonly context:vscode.ExtensionContext;
	private readonly _onDidChange: (mp:ModPackage)=>void;
	private readonly gitapi?:GitAPI;
	constructor(kind: ProjectKind, resourceUri: vscode.Uri, descriptor: ModDescriptor, keychain: Keychain,
		context:vscode.ExtensionContext, _onDidChange: (mp:ModPackage)=>void, gitapi?:GitAPI) {
		super(resourceUri);
		this.kind = kind;
		this.resourceUri = resourceUri;
		this.modinfo = descriptor.info;
		this.modData = descriptor.data;
		this.keychain = keychain;
		this.context = context;
		this._onDidChange = _onDidChange;
		this.gitapi = gitapi;

		this.command = {
			title: 'Open',
			command: 'vscode.open',
			arguments: [resourceUri],
		};

		this.UpdateTreeItemFields();
	}

	/**
	 * Where this project's changelog is, if it has one.
	 *
	 * An FkLua project keeps it inside the `[mod] data` include tree, because
	 * that tree is the only place `fklua mod` copies verbatim files from and a
	 * `changelog.txt` anywhere else would never ship. Same rule as
	 * `resolveProject`, and the only place the view spells it.
	 */
	public get changelogUri(): vscode.Uri {
		return vscode.Uri.joinPath(this.resourceUri, "..", this.modData ?? ".", "changelog.txt");
	}

	public get name(): string {
		return this.modinfo.name;
	}

	public get title(): string {
		return this.modinfo.title;
	}

	public get version(): string {
		return this.modinfo.version;
	}

	public get scripts(): ModPackageScripts|undefined {
		return this.modinfo.package?.scripts;
	}


	public static sort(this:void, a:ModPackage, b:ModPackage) {
		const namecomp = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
		if (namecomp !== 0) { return namecomp * 100; }

		const vercomp = semver.compare(a.version, b.version, {"loose": true});
		if (vercomp !== 0) { return -vercomp * 10; }

		if (a.resourceUri<b.resourceUri) { return -1; }
		if (a.resourceUri>b.resourceUri) { return  1; }

		return 0;
	}

	public static latestPackages(packages:IterableIterator<ModPackage>) {
		const byModName = new Map<string, ModPackage[]>();
		for (const mp of packages) {
			if (byModName.has(mp.name)) {
				byModName.get(mp.name)!.push(mp);
			} else {
				byModName.set(mp.name, [mp]);
			}
		}
		const latest = new Set<ModPackage>();
		for (const mps of byModName.values()) {
			latest.add(mps.reduce((a, b)=>(semver.compare(a.version, b.version, {"loose": true}) < 0) ? b : a));
		}
		return latest;
	}

	private async gitLabel() {
		const repo = this.gitapi?.getRepository(this.resourceUri);
		if (repo) {
			const log = await repo.log({});
			let i = 0;
			for (; i < log.length; i++) {
				const entry = log[i];
				if ("refNames" in entry) {
					const refNames = entry.refNames as string[];
					const hasTag = refNames.some(s=>s.match(/^tag:/));
					if (hasTag) {
						return `+${i}`;
					}
				}
			}
		}

		return undefined;
	}

	/**
	 * @param descriptor A descriptor already read for this uri, to save reading
	 * it a second time. Omit it to re-read from disk.
	 */
	public async ReloadInfo(descriptor?:ModDescriptor) {
		const current = descriptor ?? await readDescriptor(this.kind, this.resourceUri);
		if (current) {
			this.modinfo = current.info;
			this.modData = current.data;
		}

		const gitLabel = await this.gitLabel();
		this.UpdateTreeItemFields(gitLabel);
		this._onDidChange(this);
	}

	private UpdateTreeItemFields(gitLabel?:string) {
		this.label = this.name;
		this.description = gitLabel ? `${this.version} (${gitLabel})` : this.version;
		this.tooltip = this.title;
	}

	private getFMTKCLIPath() {
		return this.context.asAbsolutePath("./dist/fmtk-cli.js");
	}

	/** The `fmtk <args>` task shape: fork the CLI in the mod directory, then reload. */
	private ForkTask(args:string[]) {
		return new vscode.CustomExecution(async ()=>{
			return new ModTaskPseudoterminal(async term=>{
				await forkScript(term,
					this.getFMTKCLIPath(),
					args,
					vscode.Uri.joinPath(this.resourceUri, "..").fsPath);
				await this.ReloadInfo();
				term.close();
			});
		});
	}

	/** Dispatch for the enumerated tasks, so `provideTasks` stays a list. */
	public ExecutionFor(command:ModTaskCommand): vscode.CustomExecution {
		switch (command) {
			case "build":
				return this.BuildTask();
			case "bindings":
				return this.BindingsTask();
			case "repin":
				return this.RepinTask();
			case "datestamp":
				return this.DateStampTask();
			case "package":
				return this.PackageTask();
			case "version":
				return this.IncrementTask();
			case "upload":
				return this.PostToPortalTask();
			case "details":
				return this.DetailsTask();
			case "publish":
				return this.PublishTask();
		}
	}

	public RunTask(script:string, scriptArgs?:string[]) {
		return this.ForkTask(["run", script, ...(scriptArgs??[])]);
	}

	public BuildTask() {
		return this.ForkTask(["build"]);
	}

	public BindingsTask() {
		return this.ForkTask(["bindings"]);
	}

	public RepinTask() {
		return this.ForkTask(["repin"]);
	}

	public DateStampTask() {
		return this.ForkTask(["datestamp"]);
	}

	public PackageTask() {
		const args = [
			"package",
		];
		const config = vscode.workspace.getConfiguration(undefined, this.resourceUri);
		if (config.get<string>("factorio.package.zipLocation", "inside") === "outside") {
			args.push("--outdir");
			args.push("..");
		}
		return this.ForkTask(args);
	}

	public IncrementTask() {
		return this.ForkTask(["version"]);
	}

	public PostToPortalTask(): vscode.CustomExecution {
		return new vscode.CustomExecution(async ()=>{
			return new ModTaskPseudoterminal(async term=>{
				await this.ReloadInfo();
				const config = vscode.workspace.getConfiguration(undefined, this.resourceUri);
				let packagebase = path.dirname(this.resourceUri.path);
				switch (config.get<string>("factorio.package.zipLocation", "inside")) {
					case "outside":
						packagebase = path.dirname(packagebase);
						break;
					case "inside":
					default:
						break;
				}
				const moddir = this.resourceUri.with({path: packagebase});
				const direntries = await vscode.workspace.fs.readDirectory(moddir);
				const packages = direntries.filter(([name, type])=>{
					return type === vscode.FileType.File && name.startsWith(this.name) && name.match(/_\d+\.\d+\.\d+\.zip$/);
				}).map(([name, type])=>{ return name; }).sort().reverse();
				const packagename = await vscode.window.showQuickPick(packages, { placeHolder: "Select Package to upload" });
				if (!packagename) {
					term.close();
					return;
				}
				const packagepath = path.join(moddir.fsPath, packagename);
				const APIKeyReady = await this.keychain.ReadyAPIKey();
				if (APIKeyReady) {
					await forkScript(term,
						this.getFMTKCLIPath(),
						["upload", packagepath, this.name ],
						vscode.Uri.joinPath(this.resourceUri, "..").fsPath,
						(APIKeyReady.from!=="env")?{ FACTORIO_UPLOAD_API_KEY: APIKeyReady.key }:undefined);
				}
				await this.ReloadInfo();
				term.close();
			});
		});
	}

	public DetailsTask() {
		return new vscode.CustomExecution(async ()=>{
			return new ModTaskPseudoterminal(async term=>{
				const APIKeyReady = await this.keychain.ReadyAPIKey();
				if (APIKeyReady) {
					await forkScript(term,
						this.getFMTKCLIPath(),
						["details"],
						vscode.Uri.joinPath(this.resourceUri, "..").fsPath,
						(APIKeyReady.from!=="env")?{ FACTORIO_UPLOAD_API_KEY: APIKeyReady.key }:undefined);
				}
				await this.ReloadInfo();
				term.close();
			});
		});
	}

	public PublishTask(): vscode.CustomExecution {
		return new vscode.CustomExecution(async ()=>{
			return new ModTaskPseudoterminal(async term=>{
				const APIKeyReady = await this.keychain.ReadyAPIKey();
				if (APIKeyReady) {
					await forkScript(term,
						this.getFMTKCLIPath(),
						["publish"],
						vscode.Uri.joinPath(this.resourceUri, "..").fsPath,
						(APIKeyReady.from!=="env")?{ FACTORIO_UPLOAD_API_KEY: APIKeyReady.key }:undefined);
				}
				await this.ReloadInfo();
				term.close();
			});
		});
	}
}
class ModsTreeDataProvider implements vscode.TreeDataProvider<vscode.TreeItem>, vscode.Disposable {
	private readonly context:vscode.ExtensionContext;
	private readonly keychain:Keychain;
	private readonly gitapi?:GitAPI;

	private readonly _onDidChangeTreeData: vscode.EventEmitter<vscode.TreeItem | undefined> = new vscode.EventEmitter<vscode.TreeItem | undefined>();
	readonly onDidChangeTreeData: vscode.Event<vscode.TreeItem | undefined> = this._onDidChangeTreeData.event;

	private readonly modPackages: Map<string, ModPackage>;
	/** Directories holding an `fklua.toml`, as `Uri.toString()`. See `isEmittedByFklua`. */
	private readonly fkluaDirs = new Set<string>();
	private readonly subscriptions:{dispose():void}[] = [this._onDidChangeTreeData];

	constructor(context:vscode.ExtensionContext, keychain:Keychain, gitapi?:GitAPI) {
		this.context = context;
		this.keychain = keychain;
		this.gitapi = gitapi;
		this.modPackages = new Map<string, ModPackage>();
		void this.scanWorkspace();

		const tomlWatcher = vscode.workspace.createFileSystemWatcher(`**/${fkluaDescriptor}`);
		this.subscriptions.push(tomlWatcher.onDidChange((uri)=>this.watchedDescriptor(uri)));
		this.subscriptions.push(tomlWatcher.onDidCreate((uri)=>this.watchedDescriptor(uri)));
		this.subscriptions.push(tomlWatcher.onDidDelete((uri)=>this.removeDescriptor(uri)));
		this.subscriptions.push(tomlWatcher);

		const infoWatcher = vscode.workspace.createFileSystemWatcher(`**/${luaDescriptor}`);
		this.subscriptions.push(infoWatcher.onDidChange((uri)=>this.watchedDescriptor(uri)));
		this.subscriptions.push(infoWatcher.onDidCreate((uri)=>this.watchedDescriptor(uri)));
		this.subscriptions.push(infoWatcher.onDidDelete((uri)=>this.removeDescriptor(uri)));
		this.subscriptions.push(infoWatcher);

		if (gitapi) {
			this.subscriptions.push(gitapi.onDidOpenRepository(async (repo)=>{
				for (const modscript of this.modPackages.values()) {
					const modrepo = gitapi.getRepository(modscript.resourceUri);
					if (repo.rootUri.toString() === modrepo?.rootUri?.toString()) {
						await modscript.ReloadInfo();
						this.subscriptions.push(repo.onDidCommit(async ()=>{
							await modscript.ReloadInfo();
						}));
						this.subscriptions.push(repo.onDidCheckout(async ()=>{
							await modscript.ReloadInfo();
						}));
					}
				}
			}));
		}

		this.subscriptions.push(vscode.tasks.registerTaskProvider("factorio", new ModTaskProvider(this.context, this.modPackages)));

		this.subscriptions.push(
			vscode.commands.registerCommand("factorio.openchangelog",
				async (mp:ModPackage)=>vscode.window.showTextDocument(mp.changelogUri)
			));

		this.subscriptions.push(
			vscode.commands.registerCommand("factorio.build", async (mp:ModPackage)=>{
				const buildtask = (await vscode.tasks.fetchTasks({type: "factorio"})).find(t=>t.definition.command === "build" && t.definition.modname === mp.label)!;
				await vscode.tasks.executeTask(buildtask);
			}));

		this.subscriptions.push(
			vscode.commands.registerCommand("factorio.bindings", async (mp:ModPackage)=>{
				const bindingstask = (await vscode.tasks.fetchTasks({type: "factorio"})).find(t=>t.definition.command === "bindings" && t.definition.modname === mp.label)!;
				await vscode.tasks.executeTask(bindingstask);
			}));

		this.subscriptions.push(
			vscode.commands.registerCommand("factorio.repin", async (mp:ModPackage)=>{
				const repintask = (await vscode.tasks.fetchTasks({type: "factorio"})).find(t=>t.definition.command === "repin" && t.definition.modname === mp.label)!;
				await vscode.tasks.executeTask(repintask);
			}));

		this.subscriptions.push(
			vscode.commands.registerCommand("factorio.datestamp", async (mp:ModPackage)=>{
				const datestamptask = (await vscode.tasks.fetchTasks({type: "factorio"})).find(t=>t.definition.command === "datestamp" && t.definition.modname === mp.label)!;
				await vscode.tasks.executeTask(datestamptask);
			}));

		this.subscriptions.push(
			vscode.commands.registerCommand("factorio.package", async (mp:ModPackage)=>{
				const packagetask = (await vscode.tasks.fetchTasks({type: "factorio"})).find(t=>t.definition.command === "package" && t.definition.modname === mp.label)!;
				await vscode.tasks.executeTask(packagetask);
			}));

		this.subscriptions.push(
			vscode.commands.registerCommand("factorio.version", async (mp:ModPackage)=>{
				const versiontask = (await vscode.tasks.fetchTasks({type: "factorio"})).find(t=>t.definition.command === "version" && t.definition.modname === mp.label)!;
				await vscode.tasks.executeTask(versiontask);
			}));

		this.subscriptions.push(
			vscode.commands.registerCommand("factorio.upload", async (mp:ModPackage)=>{
				const uploadtask = (await vscode.tasks.fetchTasks({type: "factorio"})).find(t=>t.definition.command === "upload" && t.definition.modname === mp.label)!;
				await vscode.tasks.executeTask(uploadtask);
			}));

		this.subscriptions.push(
			vscode.commands.registerCommand("factorio.details", async (mp:ModPackage)=>{
				const detailstask = (await vscode.tasks.fetchTasks({type: "factorio"})).find(t=>t.definition.command === "details" && t.definition.modname === mp.label)!;
				await vscode.tasks.executeTask(detailstask);
			}));

		this.subscriptions.push(
			vscode.commands.registerCommand("factorio.publish", async (mp:ModPackage)=>{
				const publishtask = (await vscode.tasks.fetchTasks({type: "factorio"})).find(t=>t.definition.command === "publish" && t.definition.modname === mp.label)!;
				await vscode.tasks.executeTask(publishtask);

			}));
	}

	dispose() {
		this.subscriptions.forEach(d=>d.dispose());
	}

	/**
	 * A watcher event, with nowhere for a rejection to go: an unparseable
	 * descriptor is an ordinary state to be in halfway through an edit and must
	 * not surface as an unhandled rejection.
	 */
	private watchedDescriptor(uri: vscode.Uri) {
		return this.updateDescriptor(uri).catch(
			(error)=>console.log(`Failed to read ${uri.fsPath}: ${error}`));
	}

	/**
	 * Manifests before descriptors, so the suppression below has something to
	 * suppress against on the first pass rather than registering the phantoms
	 * and evicting them a moment later. The two searches run together; only the
	 * processing order matters.
	 */
	private async scanWorkspace() {
		const [manifests, descriptors] = await Promise.all([
			vscode.workspace.findFiles(`**/${fkluaDescriptor}`),
			vscode.workspace.findFiles(`**/${luaDescriptor}`),
		]);
		for (const uri of [...manifests, ...descriptors]) {
			// One unparseable descriptor must not end the scan and leave the
			// rest of the workspace undiscovered.
			await this.watchedDescriptor(uri);
		}
	}

	private static kindOf(uri: vscode.Uri):ProjectKind {
		return path.posix.basename(uri.path) === fkluaDescriptor ? "fklua" : "lua";
	}

	/**
	 * Whether this `info.json` is one `fklua mod` wrote.
	 *
	 * The emitted package sits inside the project as `<name>_<version>/` and
	 * carries a generated `info.json`; a build left under any other directory of
	 * an FkLua project is the same story. Neither is a second mod, so an
	 * `info.json` with an `fklua.toml` above it -- its own directory included,
	 * where `resolveProject` also lets the manifest win -- is not registered.
	 */
	private isEmittedByFklua(uri: vscode.Uri) {
		const target = uri.toString();
		for (const dir of this.fkluaDirs) {
			if (target.startsWith(`${dir}/`)) { return true; }
		}
		return false;
	}

	private async updateDescriptor(uri: vscode.Uri) {
		const key = uri.toString();
		if (uri.scheme !== "file") {
			this.modPackages.delete(key);
			this._onDidChangeTreeData.fire(undefined);
			return;
		}

		const kind = ModsTreeDataProvider.kindOf(uri);
		if (kind === "lua" && this.isEmittedByFklua(uri)) {
			this.modPackages.delete(key);
			this._onDidChangeTreeData.fire(undefined);
			return;
		}

		// Read first, claim after. A manifest is edited a keystroke at a time,
		// and half of one parses to nothing: claiming its directory on the way
		// past would mask every `info.json` under it on the strength of a file
		// that may never become a project.
		const descriptor = await readDescriptor(kind, uri);
		const existing = this.modPackages.get(key);

		if (kind === "fklua" && (descriptor?.info.name || existing)) {
			const dir = vscode.Uri.joinPath(uri, "..").toString();
			if (!this.fkluaDirs.has(dir)) {
				this.fkluaDirs.add(dir);
				// A manifest can appear after a build has already been indexed.
				for (const [other, pack] of [...this.modPackages]) {
					if (pack.kind === "lua" && other.startsWith(`${dir}/`)) {
						this.modPackages.delete(other);
					}
				}
			}
		}

		if (descriptor?.info.name) {
			if (existing) {
				await existing.ReloadInfo(descriptor);
			} else {
				const pack = new ModPackage(kind, uri, descriptor, this.keychain, this.context, (mp)=>{ this._onDidChangeTreeData.fire(mp); }, this.gitapi);
				this.modPackages.set(key, pack);
				await pack.ReloadInfo(descriptor);
			}
		} else if (!(kind === "fklua" && existing)) {
			// A manifest that stops reading mid-edit keeps the package it already
			// had; only one that never had one is dropped.
			this.modPackages.delete(key);
		}
		this._onDidChangeTreeData.fire(undefined);
	}

	private async removeDescriptor(uri: vscode.Uri) {
		this.modPackages.delete(uri.toString());
		if (ModsTreeDataProvider.kindOf(uri) === "fklua") {
			const dir = vscode.Uri.joinPath(uri, "..");
			if (this.fkluaDirs.delete(dir.toString())) {
				// Whatever that manifest was masking is a mod in its own right
				// again -- unless a manifest deeper down still masks it.
				const infos = await vscode.workspace.findFiles(new vscode.RelativePattern(dir, `**/${luaDescriptor}`));
				for (const info of infos) {
					await this.watchedDescriptor(info);
				}
			}
		}
		this._onDidChangeTreeData.fire(undefined);
	}
	getTreeItem(element: vscode.TreeItem): vscode.TreeItem | Thenable<vscode.TreeItem> {
		return element;
	}
	async getChildren(element?: vscode.TreeItem): Promise<vscode.TreeItem[]> {
		if (!element) {
			const items: vscode.TreeItem[] = [];
			if (this.modPackages) {
				const latest = ModPackage.latestPackages(this.modPackages.values());
				for (const modscript of this.modPackages.values()) {
					if (latest.has(modscript)) {
						items.push(modscript);
						const context = ["latest"];
						if (modscript.kind === "fklua") { context.push("fklua"); }
						try {
							await vscode.workspace.fs.stat(modscript.changelogUri);
							context.push("haschangelog");
						} catch (error) {}

						modscript.contextValue = context.join(" ");
						modscript.collapsibleState = (()=>{
							for (const other of this.modPackages.values()) {
								if (modscript.label === other.label && !latest.has(other)) {
									return vscode.TreeItemCollapsibleState.Collapsed;
								}
							}
							return vscode.TreeItemCollapsibleState.None;
						})();
					}
				}
			}
			return (items as ModPackage[]).sort(ModPackage.sort);
		} else if (element instanceof ModPackage) {
			const items: vscode.TreeItem[] = [];
			if (this.modPackages) {
				const latest = ModPackage.latestPackages(this.modPackages.values());
				if (latest.has(element)) {
					this.modPackages.forEach((modscript, uri)=>{
						if (modscript.label === element.label && !latest.has(modscript)) {
							items.push(modscript);
							modscript.contextValue = "older";
						}
					});
				}
			}
			return (items as ModPackage[]).sort(ModPackage.sort);
		} else {
			return [];
		}
	}
}

interface ModTaskTerminal {
	write(data:string):void
	close():void
}

const fmtk_config_file = vscode.Uri.file(path.join(tmpdir(), `vscode-${process.pid}-fmtk-config.json`));

export async function forkScript(term:ModTaskTerminal, module:string, args:string[], cwd:string, env?:NodeJS.ProcessEnv, stdin?:string): Promise<number> {
	const config = vscode.workspace.getConfiguration("factorio");

	await vscode.workspace.fs.writeFile(fmtk_config_file, Buffer.from(JSON.stringify(dotize.convert({
		docs: await config.get("docs"),
		package: await config.get("package"),
		fklua: await config.get("fklua"),
	}))));

	const scriptenv = Object.assign({}, process.env, env, {
		FMTK_CONFIG: fmtk_config_file.fsPath,
	});


	let execArgv = process.execArgv;
	for (const opt of config.get("tasks.execArgvOptions", [])) {
		switch (opt) {
			case "clear":
				execArgv = [];
				break;
			case "stripjsflags":
				execArgv = execArgv.filter(e=>!e.match(/^--js-flags/));
				break;
			case "stripinspect":
				execArgv = execArgv.filter(e=>!e.match(/^--inspect/));
				break;
		}
	}
	execArgv = [ ...execArgv, ...config.get("tasks.execArgvExtra", [])];

	scriptenv.Path = addBinToPath(scriptenv.Path??"");

	return new Promise((resolve, reject)=>{
		const scriptProc = fork(module, args, {
			cwd: cwd,
			execArgv: execArgv,
			env: scriptenv,
			stdio: "pipe",
		});

		const stdout = new BufferSplitter(scriptProc.stdout!, Buffer.from("\n"));
		stdout.on("segment", (chunk:Buffer)=>{
			term.write(chunk.toString()+"\r\n");
		});
		const stderr = new BufferSplitter(scriptProc.stderr!, Buffer.from("\n"));
		stderr.on("segment", (chunk:Buffer)=>{
			if (chunk.toString().match(/^Debugger listening/)) {
				console.log(chunk.toString());
			}
			term.write(chunk.toString()+"\r\n");
		});

		scriptProc.on("error", (error)=>{
			term.write(`${error.message}\r\n`);
		});

		scriptProc.on("exit", (code, signal)=>{
			vscode.workspace.fs.delete(fmtk_config_file);
			resolve(code ?? -1);
		});

		if (stdin) {
			scriptProc.stdin!.write(stdin);
		}
		scriptProc.stdin!.end();
	});

}

class ModTaskPseudoterminal implements vscode.Pseudoterminal {
	private readonly writeEmitter = new vscode.EventEmitter<string>();
	onDidWrite: vscode.Event<string> = this.writeEmitter.event;
	private readonly closeEmitter = new vscode.EventEmitter<void>();
	onDidClose?: vscode.Event<void> = this.closeEmitter.event;
	private readonly tokensource = new vscode.CancellationTokenSource();

	private readonly runner:(term:ModTaskTerminal, token?:vscode.CancellationToken)=>void|Promise<void>;

	constructor(runner:(term:ModTaskTerminal, token?:vscode.CancellationToken)=>void|Promise<void>) {
		this.runner = runner;
	}

	open(initialDimensions: vscode.TerminalDimensions | undefined) {
		const writeEmitter = this.writeEmitter;
		const closeEmitter = this.closeEmitter;
		const result = this.runner({
			write: (data)=>writeEmitter.fire(data.replace(/\r?\n/g, "\r\n")),
			close: ()=>closeEmitter.fire(),
		}, this.tokensource.token);
		if (result) {
			void result.finally(()=>{
				closeEmitter.fire();
			});
		} else {
			closeEmitter.fire();
		}
	}

	close(): void {
		this.tokensource.cancel();
	}
}
