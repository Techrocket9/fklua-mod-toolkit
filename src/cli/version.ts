import { program } from 'commander';
import { resolveProject } from "../Project/Project";
import { doPackageVersion } from "./tasks";

program.command("version")
	.description("Increment the mod version")
	.action(async ()=>{
		await doPackageVersion(await resolveProject());
	});
