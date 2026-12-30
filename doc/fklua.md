# FkLua projects

FkLua mode is what this toolkit does when a mod is built with [FkLua](https://github.com/Techrocket9/FkLua) instead of being written directly in Lua. This page covers how such a project is detected, what each command does to it, and what the mode expects to find.

## What an FkLua project is

An FkLua project has a `fklua.toml` manifest at its root and a guest program in Go or Rust under `guest/go/` or `guest/rust/`.

The guest compiles to WebAssembly with TinyGo or with cargo, and the `fklua` tool compiles that WebAssembly module to Lua 5.2 and assembles a Factorio mod around it. Everything in the emitted package, including its `info.json`, is generated, so none of it is edited by hand.

`fklua.toml` is the manifest of record. Its `[mod]` section carries the mod name, version, title, author, dependencies and the data include tree; its `[fklua]` section carries the Factorio API pin, the guest languages and the garbage collection mode.

## How the toolkit detects one

A directory is treated as an FkLua project when it contains `fklua.toml`.

That check runs before the `info.json` check, so a directory carrying both is handled as an FkLua project. This matters because a built package directory sits inside the project and contains a generated `info.json`, and those nested descriptors are not offered as separate mods.

The language server leaves that directory alone for the same reason. `fklua mod` copies the whole data include tree into the package verbatim, so a project that ships a `changelog.txt` or a `locale/` directory has a second copy of every one of those files under build output, and reporting them would duplicate every locale definition and every changelog diagnostic. Package directories are recognised from the mod name in `fklua.toml` at the root of the workspace folder, and a folder without that manifest is scanned exactly as it always was.

A project with no `fklua.toml` keeps the upstream behaviour unchanged: `info.json` is the descriptor and every command works as it always has. The fork adds a mode, it does not take one away.

Every `fklua` invocation runs with the project root as its working directory, because `fklua` reads `fklua.toml` from the current directory and does not search upwards.

## Where the effective settings come from

`fklua meta --json` describes a project as one JSON document: the manifest as written, the same fields after every default `fklua` applies, the package name, and where the guest and its build artifacts live.

On the build path the toolkit asks for that document once per command and treats it as authoritative. The mod identity, the garbage collection mode a guest is compiled with, the wasm the guest build produces and the name of the package that comes out are all taken from it, so there is one answer to each of those questions and `fklua` gives it.

An installed `fklua` too old to have the command says so, and the toolkit reads `fklua.toml` itself instead and derives the same values. That path is a compatibility fallback and prints a line saying it was taken. Commands that touch no build output, `fmtk version` and `fmtk datestamp`, read the manifest directly and work whether or not `fklua` is installed at all.

## Commands

`fmtk bindings` runs `fklua gen-bindings` to regenerate the guest bindings for the API version pinned in `fklua.toml`.

`fmtk repin` regenerates a vendored FkLua checkout's own bindings at this project's API pin, and then the lock file. `--check` verifies both instead of writing either. It is described under [repinning a vendored checkout](#repinning-a-vendored-checkout) below.

`fmtk build` builds the guest to WebAssembly and then runs `fklua mod`, producing the package directory `<name>_<version>/`. The garbage collection mode of that build is the one `fklua` reports for the project: `"collected"` builds with FkLua's collector, and any other value, an absent `gc` key included, builds leaking. The guest and the package have to agree on it or `fklua mod` refuses the guest, which is why the mode is asked for rather than worked out twice.

`fmtk package` builds the same way but asks for an archive (`fklua mod --zip`), producing `<name>_<version>.zip`. The archive is written by FkLua, so its contents and layout are exactly what FkLua ships.

`fmtk version` increments the `version` line inside `[mod]` in `fklua.toml`, editing that one line so comments and formatting elsewhere in the file survive, and adds a new empty section to `changelog.txt`.

`fmtk datestamp` sets the date on the current version's section of the `changelog.txt` in the data include tree.

`fmtk upload`, `fmtk details` and `fmtk publish` behave as they do for a plain Lua mod, taking the version and metadata from `fklua.toml` and the archive from `fklua`. Publishing runs end to end: git checks, datestamp, release commit and tag, package, portal upload, version increment and push.

One caution about the output directory: `fklua mod` deletes its target directory before writing it. Do not keep anything of your own inside `<name>_<version>/`.

## In VS Code

Each of these commands is also a task and a context menu entry on the mod in the "Factorio Mod Packages" panel, described under [automatic mod packaging and publishing](package.md).

`build`, `bindings` and `repin` drive `fklua`, so they appear only on an FkLua project and not on a mod written in Lua. `build` and `bindings` also sit in the row of icons on the item itself; `repin` does not, because it is run when the pin moves rather than as part of a build. Reach it from the context menu, or from the Tasks system as a `factorio` task with `"command": "repin"`.

## Repinning a vendored checkout

Most projects never need this. It applies to a project whose `[fklua] api` pin is not the API version FkLua ships as its default.

The libraries that live inside a FkLua checkout, its inter-process communication library among them, import that checkout's own generated bindings, and those are committed at FkLua's default API version. Member identifiers are dense per-version indices, so a guest linked against bindings from one description and packaged against another calls the wrong members. `fklua mod` refuses such a package at build time, naming both versions.

The way out is to vendor a FkLua checkout inside the project, point the guest at it with a `replace` directive in `guest/go/go.mod` or a `[patch]` section in the Rust workspace, and regenerate the vendored checkout's bindings at this project's own pin. That last step is `fklua gen-bindings --into <checkout>`, followed by `fklua lock`, and `fmtk repin` is those two commands.

Name the checkout in `fklua.toml`, as a path relative to the project root:

```toml
[tool.fmtk]
fklua_checkout = "vendor/FkLua"
```

The key is the toolkit's own and `fklua` never reads it. Without it `fmtk repin` explains the flow and stops.

Before running anything the command checks that the path leads to a FkLua checkout, by looking for `guest/go/fkapi` or `guest/rust/fkapi` inside it. That check earns its place: `fklua gen-bindings --into` creates the directories it writes to, so a mistyped path produces a new tree of bindings somewhere harmless and reports success.

Run `fmtk repin` after moving the pin, and after first vendoring the checkout.

`fmtk repin --check` verifies instead of writing, which is the form a continuous integration job wants: it reports whether the vendored bindings are what this project's pin produces, and whether the lock beside them is current. It is the only check that reaches the vendored copy. `fmtk bindings --check` covers this project's own bindings and says nothing about the vendored ones, and a stale vendored copy that reaches a build is caught at the end of it, by `fklua mod` refusing the guest and naming both API versions.

## Changelog, locale and other packaged files

FkLua packages two kinds of file: the ones it generates, and the ones it copies verbatim from an include tree.

The include tree is the directory named by `data` in the `[mod]` section of `fklua.toml`. Anything that has to reach the shipped mod belongs inside it, which means `changelog.txt`, `locale/`, `thumbnail.png` and `migrations/`.

FkLua has no changelog or locale handling of its own, so a `changelog.txt` at the project root is invisible to packaging. The toolkit warns when it finds one outside the data tree, because the datestamp and version commands would otherwise be editing a file that never ships.

The mod portal rejects releases containing `.exe`, `.bat`, `.ps1`, `.sh` or `.py` files. When the toolkit builds the zip for a Lua mod it leaves those out; FkLua copies the data tree verbatim, so for an FkLua project the toolkit names any it finds there and packaging continues.

## Package settings

For a plain Lua mod, packaging settings live in the `package` block of `info.json`.

An FkLua project has two places to put the same settings, and both are optional. The defaults apply without either.

### In fklua.toml, under `[tool.fmtk]`

`fklua` reserves the section `[tool]` and every section named `[tool.<something>]` for the tools that drive it. Everywhere else in `fklua.toml` an unrecognised key is an error, but that namespace is skipped without being read, so the toolkit can keep its settings in the manifest that already describes the project.

The toolkit reads three sections there: `[tool.fmtk]` for the settings themselves, `[tool.fmtk.scripts]` for the script hooks, and `[tool.fmtk.markdown]` for the portal markdown options.

```toml
[tool.fmtk]
datestamp_format = "factorioDate"
gallery = ["screenshots/*.png"]
no_git_push = true

[tool.fmtk.scripts]
compile = "make guest"

[tool.fmtk.markdown]
strip_first_header = false
base_url = "https://github.com/you/your-mod/blob/main/"
```

Values take three forms: a quoted string, a list of quoted strings, and a bare `true` or `false`. The keys are `ignore` and `gallery` (lists), `prune_gallery`, `no_git_push`, `no_git_tag`, `no_portal_upload` and `sync_portal_details` (booleans), and `readme`, `faq`, `datestamp_format` and `git_publish_branch` (strings). `[tool.fmtk.markdown]` takes `strip_first_header` (boolean) and `images`, `links`, `base_url` and `url_match` (strings). A key whose value is the wrong shape is skipped rather than guessed at.

`extra` is the one key that cannot be written here. It is a list of objects and `fklua.toml` is written in a flat subset with no way to spell one, so a project that needs `extra` keeps an `fmtk.json`.

`fklua_checkout` also lives in `[tool.fmtk]` but is not one of these settings. It names a vendored FkLua checkout rather than describing a package, so it is read from the manifest whether or not the project has an `fmtk.json`, and the choice below does not apply to it.

### In an fmtk.json sidecar

`fmtk.json` sits beside `fklua.toml` and holds the same `package` block a Lua mod would put in its `info.json`, with every key including `extra`.

When a project has both a `[tool.fmtk]` section and an `fmtk.json`, the sidecar is used in full and the manifest section is ignored, with a warning naming both. The two are never merged: merged settings would be a state neither file describes, and a key deleted from one place would go on applying from the other.

### What does not carry over

`ignore` and `extra` have no effect on an FkLua package, wherever they are written. They select files for a zip the toolkit assembles itself, and an FkLua package is assembled by `fklua mod` instead: its content is what FkLua generates plus the `[mod] data` tree, and nothing the toolkit says can add to or subtract from that. Either key is reported when packaging or publishing rather than silently doing nothing.

## Build output and version control

A build leaves three kinds of file in the project: the guest wasm at the project root for a Go guest or under `guest/rust/target/` for a Rust one, the package directory `<name>_<version>/`, and the zip `<name>_<version>.zip`. All of them are generated and none belongs in version control.

`fklua init` writes a `.gitignore` covering them when the directory does not already have one. A project started before that, or one whose `.gitignore` came from somewhere else, needs those patterns added by hand.

This matters to `fmtk publish`, which refuses to run with uncommitted changes. An unignored build artifact makes every publish after the first build look like a dirty tree.

`fklua.lock` is generated too but is meant to be committed, and the scaffolded `.gitignore` deliberately leaves it out. It records which API description the bindings were generated from, and `fmtk bindings --check` reads it.

## Settings

The `fklua` executable is found on `PATH` by default.

To point at a specific build, set `fklua.path` in the FMTK config file, or `factorio.fklua.path` in VS Code settings.

`fklua.apiDir` (`factorio.fklua.apiDir` in VS Code) sets `FKLUA_API_DIR` for the invoked tool. `fklua` resolves its bundled Factorio API descriptions relative to its own executable, so a binary copied away from its checkout needs this pointed at the `api` directory that belongs with it.

## Requirements

 * `fklua` on `PATH`, or its location given in settings. A build works with any version; one recent enough to have `fklua meta --json` also describes the project, and an older one is read through the compatibility fallback above.
 * TinyGo, for Go guests.
 * A Rust toolchain with the `wasm32-unknown-unknown` target, for Rust guests.
 * Factorio, for the debug adapter and for docs generation, as for any other mod project.

`fklua doctor` reports on each toolchain and is the quickest way to find out what is missing.

## Debugging

Factorio's native debug adapter attaches to an FkLua mod the way it does to any other mod, and works on the generated Lua.

`fklua mod` writes a debug map beside the Lua it generates, naming the guest function behind each range of generated lines. The map is written by default and ships inside the package, in both directory and zip output. Pass `--no-map` to `fklua mod` to leave it out, which is what a release build wants when packaged size matters more than the names do.

Where the packaged mod carries one, the toolkit reads it and uses it to label the session:

 * a stack frame in `fk_module.lua` or `fk_data_module.lua` shows the guest function that line is inside, together with the guest source file and line when the guest was built with debug information;
 * error and log text naming a generated line, such as `fk_module.lua:4211`, has the same name appended after the location it already printed.

Source files are shown as their last two path segments, so a frame in your own `package main` reads `main.onTick (main.go:77)` and one in a library reads `(fkgc/heap.go:44)`. The map itself names each file in full by the module it belongs to, never by its path on the machine that built the mod.

A frame's file and line are never rewritten. They keep pointing at the real place in the generated Lua, because that is where execution is, and the guest name is added alongside.

A mod packaged without a map debugs as it did before: frames keep the names Factorio gave them, and nothing is reported as missing.

### Guest source lines

Function names come from the WebAssembly name section and are always there. The source file and line beside them come from DWARF debug information, and whether the guest carries any depends on how it was built.

Go guests carry it from an ordinary TinyGo build, with nothing to configure.

Rust guests need debug information asked for in the release profile. A project scaffolded by `fklua init` gets `debug = "line-tables-only"` under `[profile.release]`, which is what produces the file and line, adds a modest amount to the WebAssembly file, and leaves the generated Lua identical. A project created before that scaffold change adds the same line to its own `[profile.release]` to get the same result. `debug = true` covers more functions, at a much larger WebAssembly file.

## Limitations

Breakpoints, stepping and variable inspection operate on the emitted `fk_module.lua`, not on Go or Rust source. There is no debugger for guest source, and by FkLua's design there is not going to be one; guest-level debugging beyond the names described above is done with FkLua's logging helpers and its Lua oracle, described in [FkLua's debugging guide](https://github.com/Techrocket9/FkLua/blob/master/docs/debugging.md).

Data-stage modules are not built automatically. A project that sets `data_module` in `[fklua]` has to build that WebAssembly module before running `fmtk build` or `fmtk package`.

## Further reading

FkLua's own documentation covers authoring the guest: [coming from Lua](https://github.com/Techrocket9/FkLua/blob/master/docs/from-lua.md), [the data stage](https://github.com/Techrocket9/FkLua/blob/master/docs/data-stage.md), [what the generated files are](https://github.com/Techrocket9/FkLua/blob/master/docs/generated-files.md) and [the limits of the Lua target](https://github.com/Techrocket9/FkLua/blob/master/docs/lua-limits.md).

For what the toolkit does with plain Lua mods, see [Automatic Mod Packaging and Publishing](package.md).
