# FkLua projects

FkLua mode is what this toolkit does when a mod is built with [FkLua](https://github.com/Techrocket9/FkLua) instead of being written directly in Lua. This page covers how such a project is detected, what each command does to it, and what the mode expects to find.

## What an FkLua project is

An FkLua project has a `fklua.toml` manifest at its root and a guest program in Go or Rust under `guest/go/` or `guest/rust/`.

The guest compiles to WebAssembly with TinyGo or with cargo, and the `fklua` tool compiles that WebAssembly module to Lua 5.2 and assembles a Factorio mod around it. Everything in the emitted package, including its `info.json`, is generated, so none of it is edited by hand.

`fklua.toml` is the manifest of record. Its `[mod]` section carries the mod name, version, title, author, dependencies and the data include tree; its `[fklua]` section carries the Factorio API pin, the guest languages and the garbage collection mode.

## How the toolkit detects one

A directory is treated as an FkLua project when it contains `fklua.toml`.

That check runs before the `info.json` check, so a directory carrying both is handled as an FkLua project. This matters because a built package directory sits inside the project and contains a generated `info.json`, and those nested descriptors are not offered as separate mods.

A project with no `fklua.toml` keeps the upstream behaviour unchanged: `info.json` is the descriptor and every command works as it always has. The fork adds a mode, it does not take one away.

Every `fklua` invocation runs with the project root as its working directory, because `fklua` reads `fklua.toml` from the current directory and does not search upwards.

## Commands

`fmtk bindings` runs `fklua gen-bindings` to regenerate the guest bindings for the API version pinned in `fklua.toml`.

`fmtk build` builds the guest to WebAssembly and then runs `fklua mod`, producing the package directory `<name>_<version>/`. The garbage collection mode of that build comes from `gc` in the `[fklua]` section: `"collected"` builds with FkLua's collector, and any other value, an absent key included, builds leaking. That is the same rule `fklua` applies, and the two have to agree or `fklua mod` refuses the guest.

`fmtk package` builds the same way but asks for an archive (`fklua mod --zip`), producing `<name>_<version>.zip`. The archive is written by FkLua, so its contents and layout are exactly what FkLua ships.

`fmtk version` increments the `version` line inside `[mod]` in `fklua.toml`, editing that one line so comments and formatting elsewhere in the file survive, and adds a new empty section to `changelog.txt`.

`fmtk datestamp` sets the date on the current version's section of the `changelog.txt` in the data include tree.

`fmtk upload`, `fmtk details` and `fmtk publish` behave as they do for a plain Lua mod, taking the version and metadata from `fklua.toml` and the archive from `fklua`. Publishing runs end to end: git checks, datestamp, release commit and tag, package, portal upload, version increment and push.

One caution about the output directory: `fklua mod` deletes its target directory before writing it. Do not keep anything of your own inside `<name>_<version>/`.

## Changelog, locale and other packaged files

FkLua packages two kinds of file: the ones it generates, and the ones it copies verbatim from an include tree.

The include tree is the directory named by `data` in the `[mod]` section of `fklua.toml`. Anything that has to reach the shipped mod belongs inside it, which means `changelog.txt`, `locale/`, `thumbnail.png` and `migrations/`.

FkLua has no changelog or locale handling of its own, so a `changelog.txt` at the project root is invisible to packaging. The toolkit warns when it finds one outside the data tree, because the datestamp and version commands would otherwise be editing a file that never ships.

The mod portal rejects releases containing `.exe`, `.bat`, `.ps1`, `.sh` or `.py` files. When the toolkit builds the zip for a Lua mod it leaves those out; FkLua copies the data tree verbatim, so for an FkLua project the toolkit names any it finds there and packaging continues.

## Package settings in fmtk.json

For a plain Lua mod, packaging settings live in the `package` block of `info.json`.

`fklua.toml` cannot host them. Its parser rejects any key or section it does not recognise, so toolkit settings written into it would stop `fklua` from loading the project at all.

An FkLua project therefore puts that block in an optional `fmtk.json` beside `fklua.toml`, with the same shape and these keys: `gallery`, `prune_gallery`, `readme`, `faq`, `markdown`, `scripts`, `datestamp_format`, the git options (`no_git_push`, `no_git_tag`, `git_publish_branch`) and the portal options (`no_portal_upload`, `sync_portal_details`).

`ignore` and `extra` are the two keys that do not carry over. They select files for a zip the toolkit assembles itself, and an FkLua package is assembled by `fklua mod` instead: its content is what FkLua generates plus the `[mod] data` tree, and nothing the toolkit says can add to or subtract from that. Either key in an `fmtk.json` is reported when packaging or publishing rather than silently doing nothing.

The file is optional, and the defaults apply without it.

## Settings

The `fklua` executable is found on `PATH` by default.

To point at a specific build, set `fklua.path` in the FMTK config file, or `factorio.fklua.path` in VS Code settings.

`fklua.apiDir` (`factorio.fklua.apiDir` in VS Code) sets `FKLUA_API_DIR` for the invoked tool. `fklua` resolves its bundled Factorio API descriptions relative to its own executable, so a binary copied away from its checkout needs this pointed at the `api` directory that belongs with it.

## Requirements

 * `fklua` on `PATH`, or its location given in settings.
 * TinyGo, for Go guests.
 * A Rust toolchain with the `wasm32-unknown-unknown` target, for Rust guests.
 * Factorio, for the debug adapter and for docs generation, as for any other mod project.

`fklua doctor` reports on each toolchain and is the quickest way to find out what is missing.

## Limitations

There is no debugger for guest source, and by FkLua's design there is not going to be one. Nothing maps the generated Lua back to Go or Rust lines, so guest-level debugging is done with FkLua's logging helpers and its Lua oracle, described in [FkLua's debugging guide](https://github.com/Techrocket9/FkLua/blob/master/docs/debugging.md).

Factorio's native debug adapter still attaches and still works, on the generated Lua. Breakpoints and stepping operate on the emitted `fk_module.lua` rather than on the guest.

Data-stage modules are not built automatically. A project that sets `data_module` in `[fklua]` has to build that WebAssembly module before running `fmtk build` or `fmtk package`.

## Further reading

FkLua's own documentation covers authoring the guest: [coming from Lua](https://github.com/Techrocket9/FkLua/blob/master/docs/from-lua.md), [the data stage](https://github.com/Techrocket9/FkLua/blob/master/docs/data-stage.md), [what the generated files are](https://github.com/Techrocket9/FkLua/blob/master/docs/generated-files.md) and [the limits of the Lua target](https://github.com/Techrocket9/FkLua/blob/master/docs/lua-limits.md).

For what the toolkit does with plain Lua mods, see [Automatic Mod Packaging and Publishing](package.md).
