import { test, suite } from "node:test";
import assert from 'node:assert/strict';
import {default as packagejson} from "../package.json" with { type: "json" };

await suite('meta', async ()=>{
	await test('vscode engine and types versions should match', ()=>{
		assert.equal(packagejson.engines.vscode, packagejson.devDependencies["@types/vscode"]);
	});

	// A command in the tree view's context menu needs three separate pieces of
	// contribution, and VS Code reports none of them missing: an entry in
	// `commands` for its title and icon, an entry in `commandPalette` hiding it
	// (every one of these takes a tree item argument, so none is usable from the
	// palette), and the menu entry itself. A half-wired command is a menu row
	// that does nothing, or a palette row that throws on an undefined argument.
	await test('every view menu command is declared and hidden from the palette', ()=>{
		const declared = new Set(packagejson.contributes.commands.map(c=>c.command));
		const hidden = new Set(packagejson.contributes.menus.commandPalette
			.filter(m=>m.when === "false")
			.map(m=>m.command));
		for (const item of packagejson.contributes.menus["view/item/context"]) {
			assert.ok(declared.has(item.command), `${item.command} has no \`commands\` entry`);
			assert.ok(hidden.has(item.command), `${item.command} is not hidden from the command palette`);
		}
	});

	// The ordinals order the menu, and inserting a command means renumbering
	// every entry below it. Two entries claiming one ordinal is what a missed
	// renumber looks like, and the menu still draws.
	await test('each view menu ordinal is claimed once', ()=>{
		const claimed = new Map<string, string>();
		for (const item of packagejson.contributes.menus["view/item/context"]) {
			const prev = claimed.get(item.group);
			assert.ok(prev === undefined, `${item.group} is claimed by both ${prev} and ${item.command}`);
			claimed.set(item.group, item.command);
		}
	});

	// `build`, `bindings` and `repin` drive `fklua` and have nothing to do on a
	// mod written in Lua: the task provider answers one with a configuration
	// error. The `when` clause is what keeps them from being offered there at
	// all, so it is part of the contribution rather than a detail of it.
	await test('the fklua-only commands are offered only on an fklua item', ()=>{
		const fkluaOnly = ["factorio.build", "factorio.bindings", "factorio.repin"];
		const entries = packagejson.contributes.menus["view/item/context"]
			.filter(m=>fkluaOnly.includes(m.command));
		for (const command of fkluaOnly) {
			assert.ok(entries.some(e=>e.command === command), `${command} has no view menu entry`);
		}
		for (const item of entries) {
			assert.match(item.when, /viewItem =~ \/fklua\//, `${item.command} in ${item.group}`);
		}
	});
});