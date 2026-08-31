import { program } from 'commander';
import { resolveProject } from "../Project/Project";
import { runFklua } from "../Project/FkluaRunner";

program.command("bindings")
	.description("Regenerate the FkLua guest bindings and lock file")
	.option("--check", "Verify the checked-in bindings and lock are current")
	.action(async (options)=>{
		const project = await resolveProject();
		if (project.kind !== "fklua") {
			console.log("`fmtk bindings` is for FkLua projects: no fklua.toml here");
			process.exit(1);
		}

		const check:string[] = options.check ? ["--check"] : [];
		// Both, in this order: the lock hashes the generated tree, so checking
		// it against bindings that were never regenerated proves nothing.
		await runFklua(project, ["gen-bindings", ...check]);
		await runFklua(project, ["lock", ...check]);
	});
