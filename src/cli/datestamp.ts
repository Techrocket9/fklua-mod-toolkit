import { program } from 'commander';
import { resolveProject } from "../Project/Project";
import { doPackageDatestamp } from "./tasks";

program.command("datestamp")
	.description("Datestamp the current changelog section")
	.action(async ()=>{
		await doPackageDatestamp(await resolveProject());
	});
