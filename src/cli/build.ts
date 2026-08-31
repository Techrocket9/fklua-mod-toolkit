import { program } from 'commander';
import { resolveProject } from "../Project/Project";
import { doFkluaMod } from "../Project/FkluaRunner";
import { runPackageScript, runPrePackageScripts } from "./tasks";

program.command("build")
	.description("Build the mod package directory")
	.option("--outdir <outdir>", "", "")
	.action(async (options)=>{
		const project = await resolveProject();

		if (project.kind === "fklua") {
			// This command produces the package, in directory form: both hooks a
			// package is entitled to are due, exactly as they are for `package`.
			await runPrePackageScripts(project.info);
			const dir = await doFkluaMod(project, {zip: false, outdir: options.outdir || undefined});
			console.log(`Built ${dir}`);
			return;
		}

		if (project.info.package?.scripts?.compile) {
			process.exit(await runPackageScript("compile", project.info));
		}
		console.log("nothing to build for a Lua mod (define package.scripts.compile in info.json)");
	});
