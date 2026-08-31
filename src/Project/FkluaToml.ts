// A reader for the TOML subset `fklua.toml` is written in.
//
// FkLua hand-rolls its own reader (`internal/factorio/project.go` ParseProject)
// rather than depending on a TOML library, and the accepted forms are exactly:
// flat `[section]` headers, `key = "value"`, `key = ["a", "b"]`, `#` comments
// and blank lines. This reader accepts the same forms.
//
// IT DIVERGES FROM FKLUA IN ONE DIRECTION ON PURPOSE: fklua treats an unknown
// key or section as a hard error, because a typo'd key silently doing nothing
// is how a pin stops pinning. The toolkit must NOT do that -- fklua is the
// authority on its own manifest and validates it strictly on every command, so
// a toolkit that also rejected unknown keys would break the day FkLua grows a
// key this build has never heard of. Everything unrecognised is ignored here.

export interface FkluaModSection {
	name?: string
	version?: string
	title?: string
	author?: string
	description?: string
	factorio_version?: string
	data?: string
	dependencies?: string[]
}

export interface FkluaToolSection {
	api?: string
	lang?: string[]
	gc?: string
	data_module?: string
}

export interface FkluaProject {
	mod: FkluaModSection
	fklua: FkluaToolSection
	/** `[stages]` verbatim: stage key -> require list. */
	stages: {[key:string]: string[]}
	/** `[scenarios]` verbatim: author-chosen name -> require list. */
	scenarios: {[key:string]: string[]}
}

// fklua does `strings.Trim(val, "\"")`, which strips every leading and trailing
// quote and performs no escape processing at all. We match that, and then undo
// a `\"` because a value that meant to carry a quote has no other spelling.
function parseString(value:string) {
	let out = value.replace(/^"+/, "").replace(/"+$/, "");
	if (out.includes(`\\"`)) {
		out = out.replace(/\\"/g, `"`);
	}
	return out;
}

// fklua's parseTOMLList: strip the brackets, split on commas, trim each part of
// whitespace then of quotes, and drop empties.
function parseList(value:string) {
	const inner = value.replace(/^\[/, "").replace(/\]$/, "");
	const out:string[] = [];
	for (const part of inner.split(",")) {
		const item = parseString(part.trim());
		if (item !== "") {
			out.push(item);
		}
	}
	return out;
}

export function parseFkluaToml(text:string):FkluaProject {
	const project:FkluaProject = {
		mod: {},
		fklua: {},
		stages: {},
		scenarios: {},
	};

	let section = "";
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (line === "" || line.startsWith("#")) { continue; }
		if (line.startsWith("[") && line.endsWith("]")) {
			section = line.substring(1, line.length-1).trim();
			continue;
		}
		const split = line.indexOf("=");
		// A line that is not `key = value` is malformed and fklua will say so;
		// the toolkit just has nothing to learn from it.
		if (split < 0) { continue; }
		const key = line.substring(0, split).trim();
		const value = line.substring(split+1).trim();

		if (value.startsWith("[")) {
			const items = parseList(value);
			switch (section) {
				case "fklua":
					if (key === "lang") { project.fklua.lang = items; }
					break;
				case "mod":
					if (key === "dependencies") { project.mod.dependencies = items; }
					break;
				case "stages":
					project.stages[key] = items;
					break;
				case "scenarios":
					project.scenarios[key] = items;
					break;
			}
			continue;
		}

		const str = parseString(value);
		switch (section) {
			case "mod":
				switch (key) {
					case "name": project.mod.name = str; break;
					case "version": project.mod.version = str; break;
					case "title": project.mod.title = str; break;
					case "author": project.mod.author = str; break;
					case "description": project.mod.description = str; break;
					case "factorio_version": project.mod.factorio_version = str; break;
					case "data": project.mod.data = str; break;
				}
				break;
			case "fklua":
				switch (key) {
					case "api": project.fklua.api = str; break;
					case "gc": project.fklua.gc = str; break;
					case "data_module": project.fklua.data_module = str; break;
				}
				break;
		}
	}

	return project;
}

/**
 * Rewrite the `version = "..."` line inside `[mod]`, and nothing else.
 *
 * A version bump must not rewrite the manifest wholesale: comments, key order
 * and spacing in `fklua.toml` are the author's, and `fklua init` writes a file
 * that is mostly comments. Every byte outside that one value is preserved,
 * including a trailing comment on the version line itself: the value is the
 * only thing this replaces.
 */
export function setFkluaTomlVersion(text:string, newVersion:string):string {
	const lines = text.split("\n");
	let section = "";
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].trim();
		if (line === "" || line.startsWith("#")) { continue; }
		if (line.startsWith("[") && line.endsWith("]")) {
			section = line.substring(1, line.length-1).trim();
			continue;
		}
		if (section !== "mod") { continue; }
		// group 1 is everything up to the value, group 2 the value (a quoted
		// string, or a bare run that stops before a `#`), group 3 whatever
		// trailing whitespace and comment followed it, group 4 a CR.
		const match = lines[i].match(/^(\s*version\s*=\s*)("(?:[^"\\]|\\.)*"|[^#\r\n]*?)(\s*(?:#.*)?)(\r?)$/);
		if (match) {
			lines[i] = `${match[1]}"${newVersion}"${match[3]}${match[4]}`;
			return lines.join("\n");
		}
	}
	throw new Error(`No \`version = "..."\` line in the [mod] section of fklua.toml`);
}
