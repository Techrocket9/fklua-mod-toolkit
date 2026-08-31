import { createWriteStream } from "fs";
import { program } from 'commander';
import { URI, Utils } from 'vscode-uri';
import { resolveProject } from "../Project/Project";
import { doFkluaMod } from "../Project/FkluaRunner";
import { doPackageZip, runPrePackageScripts, warnFkluaPackageLimits } from "./tasks";

program.command("package")
	.alias("pack")
	.description("Build a zip package")
	.option("--outdir <outdir>", "", "")
	.action(async (options)=>{
		const project = await resolveProject();
		const info = project.info;

		if (project.kind === "fklua") {
			// No archiver here: `fklua mod --zip` writes the zip, and its
			// contents are the emitted package rather than a mirror of the
			// working directory. The two script hooks still fire, in the same
			// order and for the same reasons as in doPackageZip.
			await warnFkluaPackageLimits(project);
			await runPrePackageScripts(info);
			const zip = await doFkluaMod(project, {zip: true, outdir: options.outdir || "."});
			console.log(`Built ${zip}`);
			return;
		}

		const zipuri = Utils.resolvePath(URI.file(project.dir), options.outdir, `${info.name}_${info.version}.zip`);
		const zipoutput = createWriteStream(zipuri.fsPath);
		const zip = await doPackageZip(info);
		zip.pipe(zipoutput);
		await zip.finalize();
		console.log(`Built ${info.name}_${info.version}.zip ${zip.pointer()} bytes`);
	});
