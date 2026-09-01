import * as fsp from 'fs/promises';
import * as path from 'path';
import { program } from 'commander';
import { fkluaCheckoutFromToml, fkluaCheckoutKey, fkluaDescriptor, fkluaFmtkSection, resolveProject } from "../Project/Project";
import { runFklua } from "../Project/FkluaRunner";

/**
 * The directories `fklua gen-bindings --into DIR` writes its committed bindings
 * under, relative to the checkout root.
 *
 * FkLua joins its own `GoBindingsPath` and `RustBindingsPath` onto the `--into`
 * directory and then `MkdirAll`s the result, so a mistyped path does not fail:
 * it creates `guest/go/fkapi/` under whatever it was given and reports success.
 * That is what this list is for. A checkout has both, whatever languages the
 * project that vendored it builds, so finding either one is enough to say the
 * path leads to a checkout rather than to a new directory about to be invented.
 */
const bindingDirs = [
	path.join("guest", "go", "fkapi"),
	path.join("guest", "rust", "fkapi"),
];

async function isDirectory(dir:string) {
	return fsp.stat(dir).then((s)=>s.isDirectory(), ()=>false);
}

program.command("repin")
	.description("Regenerate a vendored FkLua checkout's bindings at this project's API pin")
	.option("--check", "Verify the vendored bindings and lock are current")
	.action(async (options)=>{
		const project = await resolveProject();
		if (project.kind !== "fklua") {
			console.log("`fmtk repin` is for FkLua projects: no fklua.toml here");
			process.exit(1);
		}

		const named = project.fklua && fkluaCheckoutFromToml(project.fklua);
		if (!named) {
			// The flow itself, not just the missing key: an author meets this
			// command because a package refusal sent them here, and the refusal
			// names two API versions rather than explaining why a checkout is
			// involved at all.
			console.log([
				`No \`${fkluaCheckoutKey}\` in ${fkluaFmtkSection} of ${fkluaDescriptor}.`,
				``,
				`The libraries inside a FkLua checkout import that checkout's own generated`,
				`bindings, which are committed at FkLua's default API version. A project pinned`,
				`to any other version vendors a checkout, points its guest at the vendored copy`,
				`with a go.mod \`replace\` or a cargo \`[patch]\`, and regenerates those bindings`,
				`at its own pin. \`fmtk repin\` is that last step.`,
				``,
				`Name the checkout in ${fkluaDescriptor}, as a path relative to the project root:`,
				``,
				`    ${fkluaFmtkSection}`,
				`    ${fkluaCheckoutKey} = "vendor/FkLua"`,
			].join("\n"));
			process.exit(1);
		}

		const checkout = path.resolve(project.dir, named);
		const found = await Promise.all(bindingDirs.map((dir)=>isDirectory(path.join(checkout, dir))));
		if (!found.some((ok)=>ok)) {
			console.log([
				`\`${fkluaCheckoutKey} = "${named}"\` resolves to ${checkout}`,
				`which does not look like a FkLua checkout: neither ${bindingDirs[0]} nor`,
				`${bindingDirs[1]} is a directory there.`,
			].join("\n"));
			process.exit(1);
		}

		const check:string[] = options.check ? ["--check"] : [];
		// The repin, then the lock. `--into` writes the vendored checkout's
		// committed bindings and touches nothing in this project; the lock
		// records this project's pin, the hash of the API description behind it
		// and the hash of this project's own bindings, so it is written after
		// every generation step rather than before one. Under `--check` neither
		// writes, and the order still holds for the same reason: checking a lock
		// against bindings that were never regenerated proves nothing.
		//
		// `--check` is the only thing that hashes the vendored copy before
		// package time. Without it a stale copy is found by `fklua mod` refusing
		// the guest, naming both API versions, which is the refusal this command
		// exists to answer.
		await runFklua(project, ["gen-bindings", "--into", checkout, ...check]);
		await runFklua(project, ["lock", ...check]);
	});
