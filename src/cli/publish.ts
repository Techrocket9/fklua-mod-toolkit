import * as os from "os";
import * as fsp from 'fs/promises';
import * as crypto from "crypto";
import path from 'path';
import { exec } from "child_process";
import { program } from 'commander';
import { resolveProject } from "../Project/Project";
import { doFkluaMod } from "../Project/FkluaRunner";
import { getConfig } from "./util";

import { runPackageScript, doPackageDatestamp, addModRelease, doPackageVersion, doPackageZip, runPackageGitCommand, runPackageGitAdd, doPackageDetails, changelogLabel, runPrePackageScripts, warnFkluaPackageLimits, nextPackageVersion, reportUnincrementableVersion } from "./tasks";

program.command("publish")
	.description("Package and publish a mod to the mod portal")
	.action(async ()=>{
		const project = await resolveProject();
		const info = project.info;

		// The version bump is the last step of a publish, and by then the tag is
		// cut and the release is on the portal. A version this cannot increment
		// has to stop the run here, while stopping still costs nothing.
		if (!nextPackageVersion(project)) {
			reportUnincrementableVersion(project);
		}

		console.log(`Publishing: ${process.cwd()} ${info.version}`);

		//when launched from vscode, transfer config over, otherwise defaults
		const config:{
			preparingCommitMessage:string
			movedToCommitMessage:string
			autoCommitAuthor:string
			tagName: string
			tagMessage?: string
		} = await getConfig("package", {
			preparingCommitMessage: "preparing release of version $VERSION",
			movedToCommitMessage: "moved to version $VERSION",
			autoCommitAuthor: "compilatron <compilatron@justarandomgeek.com>",
			tagName: "$VERSION",
			tagMessage: undefined,
		});

		const repoStatus = await new Promise((resolve)=>{
			exec("git status --porcelain", (error, stdout, stderr)=>{
				if (error && error.code !== 0) {
					resolve(undefined); // no repo
				}
				if (stdout) {
					resolve("HasChanges");
				}
				resolve("OK");
			});
		});

		let branchname:string;
		if (repoStatus) {
			// throw if uncommitted changes
			if (repoStatus==="HasChanges") {
				console.log("Cannot Publish with uncommitted changes");
				return;
			}
			branchname = await new Promise((resolve, reject)=>{
				exec("git branch --show-current", (error, stdout)=>{
					if (error && error.code !== 0) {
						reject(error);
					}
					resolve(stdout.trim());
				});
			});
			let expectedBranch = info.package?.git_publish_branch;
			switch (expectedBranch) {
				case null:
					// null -> no check
					break;

				//@ts-expect-error fallthrough
				case undefined:
					// undefined -> check equal to `git config init.defaultBranch`
					expectedBranch = await new Promise((resolve, reject)=>{
						exec("git config init.defaultBranch", (error, stdout)=>{
							if (error && error.code !== 0) {
								reject(error);
							}
							resolve(stdout.trim());
						});
					});
				default:
					// string -> check equal to
					// throw if not on publish branch
					if (expectedBranch !== branchname) {
						console.log(`Cannot Publish on branch other than '${expectedBranch}', currently on '${branchname}'`);
						process.exit(1);
					}
					break;
			}
		} else {
			console.log("No git repo found, skipping git subtasks...");
		}

		if (info.package?.scripts?.prepublish) {
			const code = await runPackageScript("prepublish", info);
			if (code !== 0) {
				process.exit(code);
			}
		}

		const haschangelog = await doPackageDatestamp(project);
		// The two files a publish rewrites, as git sees them from the project
		// root: the changelog (wherever this kind of project keeps it) and the
		// descriptor that carries the version.
		const changelogfile = changelogLabel(project);
		const descriptorfile = path.basename(project.descriptorPath);

		let tagname:string|undefined;
		if (repoStatus) {
			if (haschangelog) { await runPackageGitAdd([changelogfile]); }
			await runPackageGitCommand(
				`commit --author "${ config.autoCommitAuthor }" --allow-empty -F -`,
				config.preparingCommitMessage.replace(/\$VERSION/g, info.version).replace(/\$MODNAME/g, info.name));

			if (!info.package?.no_git_tag) {
				tagname = config.tagName.replace(/\$VERSION/g, info.version).replace(/\$MODNAME/g, info.name);
				const tagmessage = config.tagMessage?.replace(/\$VERSION/g, info.version).replace(/\$MODNAME/g, info.name);
				await runPackageGitCommand(`tag -a ${tagname} -F -`, tagmessage ?? "");
			}
		}

		// build zip with <factorio.package>
		let zipbuffer:Buffer;
		if (project.kind === "fklua") {
			// `fklua mod --zip` only writes files, so the zip is built into a
			// scratch directory and read back. Both build artifacts, the guest
			// wasm and the zip, are redirected there: the publish commit is
			// already made and anything landing in the project tree would show
			// up as an uncommitted change.
			const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "fmtk-publish-"));
			try {
				await warnFkluaPackageLimits(project);
				await runPrePackageScripts(info);
				zipbuffer = await fsp.readFile(
					await doFkluaMod(project, {zip: true, outdir: scratch, wasmDir: scratch}));
			} finally {
				await fsp.rm(scratch, {recursive: true, force: true});
			}
		} else {
			zipbuffer = await new Promise<Buffer>((resolve, reject)=>{
				void doPackageZip(info).then((zip)=>{
					const chunks:Buffer[] = [];
					zip.on('data', (chunk)=>chunks.push(Buffer.from(chunk)));
					zip.on('error', (err)=>reject(err));
					zip.on('end', ()=>resolve(Buffer.concat(chunks)));
					void zip.finalize();
				});
			});
		}

		if (info.package?.scripts?.publish) {
			const code = await runPackageScript("publish", info);
			if (code !== 0) {
				process.exit(code);
			}
		}

		if (!info.package?.no_portal_upload) {
			await addModRelease(info.name, zipbuffer);
			if (info.package?.sync_portal_details) {
				await doPackageDetails(info);
			}
		}

		if (info.package?.scripts?.postpublish) {
			const packagepath = path.join(os.tmpdir(), `${crypto.randomBytes(16).toString('base64url')}.zip`);
			await fsp.writeFile(packagepath, zipbuffer);
			const code = await runPackageScript("postpublish", info, {
				FACTORIO_MODPACKAGE: packagepath,
			});
			await fsp.unlink(packagepath);
			if (code !== 0) {
				process.exit(code);
			}
		}

		const newinfo = await doPackageVersion(project);
		if (repoStatus) {
			await runPackageGitAdd(haschangelog ? [descriptorfile, changelogfile] : [descriptorfile]);
			await runPackageGitCommand(
				`commit --author "${ config.autoCommitAuthor }" -F -`,
				config.movedToCommitMessage.replace(/\$VERSION/g, newinfo.version).replace(/\$MODNAME/g, newinfo.name));

			if (!info.package?.no_git_push) {
				const pushDefault:string|undefined = await new Promise((resolve)=>{
					exec(`git config remote.pushDefault`, (error, stdout)=>{
						if (error && error.code !== 0) {
							resolve(undefined);
						}
						resolve(stdout.trim());
					});
				});
				const branchRemote:string|undefined = await new Promise((resolve)=>{
					exec(`git config branch.${branchname}.remote`, (error, stdout)=>{
						if (error && error.code !== 0) {
							resolve(undefined);
						}
						resolve(stdout.trim());
					});
				});
				const branchPushRemote:string|undefined = await new Promise((resolve)=>{
					exec(`git config branch.${branchname}.pushRemote`, (error, stdout)=>{
						if (error && error.code !== 0) {
							resolve(undefined);
						}
						resolve(stdout.trim());
					});
				});
				const upstream = branchPushRemote ?? pushDefault ?? branchRemote;
				if (upstream) {
					await runPackageGitCommand(`push ${upstream} ${branchname!} ${tagname ?? ""}`);
				} else {
					console.log(`no remote set as upstream on ${branchname!}`);
				}
			}
		}
	});