# fmtk (fklua-mod-toolkit) — architecture map (deep-dive report)

**Read before touching the packaging pipeline, the task provider, or project discovery.** Captured 2026-08-30 against the fork at upstream 2.1.9, before the FkLua work landed; line numbers and file inventories drift as the fork moves, so treat them as a map rather than as current fact. The "Decisions taken by the fork" section at the end is maintained.

Repo: `/Users/ymt/code/fklua-mod-toolkit` (fork of `justarandomgeek/vscode-factoriomod-debug`, npm `factoriomod-debug` v2.1.9, branch `current`, remote `github.com/Techrocket9/fklua-mod-toolkit`).

**Critical up-front finding:** as of v2.0 there is **no debug adapter in this repo**. `CHANGELOG.md:68` — "Now uses Factorio's native LuaDebugAdapter, removed legacy mod-based debugger". The extension just launches `factorio --dap`.

## 1. Repo layout

| Path | Purpose |
|---|---|
| `src/cli/` | All `fmtk` CLI subcommands (commander). `tasks.ts` (538L) holds the entire packaging/publishing engine — shared by CLI *and* indirectly by the extension (which forks the CLI). |
| `src/vscode/` | VS Code-only code: `extension.ts` (activation), `ModPackageProvider.ts` (798L — SCM tree view + task provider + `ModInfo` type + `forkScript`), `VersionSelector.ts` (792L — Factorio version picker, docs regen, LuaLS/EmmyLua config wiring), `FactorioVersion.ts`, `FSProvider.ts` (in-memory `fmtk:` FS), `Keychain.ts` (SecretStorage API key), `git.d.ts`. |
| `src/ApiDocs/` | Factorio JSON-docs → EmmyLua/LuaLS type-definition generator. |
| `src/Language/` | LSP for `factorio-changelog` + `factorio-locale` + locale-key features in Lua. `Server.ts` (runs from `fmtk lsp`), `Client.ts` (forks `dist/fmtk-cli.js lsp`). `ChangeLog.parse` / `ChangeLog.setDate` are reused by the datestamp pipeline. |
| `src/ModSettings/`, `src/ScriptDat/` | binary parsers + custom editors + webviews. |
| `src/Util/` | `BufferStream`, `BufferSplitter`, `PropertyTree`, `MapVersion`, `WebviewNonce`. |
| `src/ModManager.ts` | `mod-list.json` read/write, portal install, portal API types, `getModInfo()`. |
| `src/LuaLSAddon.ts` | Bundles `luals-addon/**/*.lua` via esbuild import-glob. |

`bin/`: wrapper scripts (`fmtk`, `.cmd`, `.ps1`) exec `node ../dist/fmtk-cli.js`; shipped in VSIX, prepended to PATH by `addBinToPath()` (`src/vscode/ModPackageProvider.ts:73`).

`build.ts` (esbuild, ESM, node22, `outdir: dist`): node platform with `splitting: true`, external `["vscode"]` → `fmtk-cli` ← `./src/cli/main.ts`, `fmtk-vscode` ← `./src/vscode/extension.ts`; browser platform → `ModSettingsWebview`, `ScriptDatWebview`. Custom plugin `FactorioModPlugin()` (`build.ts:22-70`) resolves `factoriomod:<path>` imports (zip a dir at bundle time) — currently dead code (only `src/file-imports.d.ts:5`; former consumer commented out in `src/ModManager.ts:7-12`).

**The extension never calls packaging in-process — it forks the CLI**: `forkScript()` at `src/vscode/ModPackageProvider.ts:698` forks `dist/fmtk-cli.js` with cwd/args/env, piping output into a `ModTaskPseudoterminal`. Also used by `VersionSelector.refreshDocFiles` (`VersionSelector.ts:774`) and `Language/Client.ts:23`.

## 2. CLI

Commander v15, singleton `program`. `src/cli/main.ts:6-17` imports each command module for its registration side effect (`program.command(...)` at module top level). Adding a subcommand = new file in `src/cli/` + one import line in `main.ts`.

Commands: `mods enable/disable/install/adjust` (mods.ts, parent `--modsPath`), `settings list/get/set/unset` (settings.ts), `run <script> [args...]` (run.ts — runs `info.json#/package/scripts[name]`), `datestamp`, `version`, `package` (alias `pack`, `--outdir`), `upload <zipname> [name]`, `details --readme --faq`, `publish` (192L orchestrator), `docs [outdir]` (aliases `luals-addon`, `sumneko-3rd`), `lsp`, `scriptdat <file>`.

Config flow: `src/cli/util.ts:32-60` `getConfig<T>(section, defaults)` reads JSON at `process.env.FMTK_CONFIG` or `~/.fmtk/config.json`; keys are flat dotted (`"package.tagName"`), filtered by `${section}.` prefix, merged over defaults. The extension writes `${tmpdir}/vscode-${pid}-fmtk-config.json` per-fork (`ModPackageProvider.ts:696-708`) containing `dotize.convert({docs: ..., package: ...})` — **only `docs` and `package` sections cross the boundary**. Only consumer today: `src/cli/publish.ts:27` reads section `package` (preparingCommitMessage, movedToCommitMessage, autoCommitAuthor, tagName, tagMessage). `factorio.package.zipLocation` is translated to `--outdir ..` at `ModPackageProvider.ts:420-424` instead. API key: env `FACTORIO_UPLOAD_API_KEY` wins (`tasks.ts:231`, `Keychain.ts:10`); CLI prompts via `@inquirer/password` (`tasks.ts:237`); extension uses SecretStorage key `factorio-uploadmods`.

## 3. Packaging pipeline (all in `src/cli/tasks.ts`)

**No `ModPackage` class in the CLI** — stateless and cwd-driven; every function takes a plain `ModInfo` and reads/writes relative paths against `process.cwd()`. `ModPackage` (`src/vscode/ModPackageProvider.ts:278`) is a VS Code `TreeItem` subclass only.

Mod discovery:
- CLI: none. `getPackageinfo()` (`tasks.ts:27-34`) does `JSON.parse(await fsp.readFile("info.json", "utf8"))` vs cwd; on failure logs and `process.exit(1)`. `publish.ts:15` and `version.ts:9` read `info.json` again separately (raw text for jsonc-parser edits).
- VS Code: `ModsTreeDataProvider` ctor, `ModPackageProvider.ts:539-544`: `vscode.workspace.findFiles('**/info.json')` + `createFileSystemWatcher('**/info.json')`. `updateInfoJson` (`:612`) requires `uri.scheme === "file"`, truthy `.name`, keys `modPackages: Map<string, ModPackage>` by `uri.toString()`. `ModPackage.resourceUri` is the info.json URI; mod dir is always `Uri.joinPath(resourceUri, "..")`. `ModPackage.latestPackages()` (`:334`) groups by name, keeps semver-highest; only latest get tasks/commands.

`ModInfo` (`src/vscode/ModPackageProvider.ts:22-61`): factorio fields + FMTK `package?: {...}` block: `ignore[]`, `extra[{root,glob,ignore}]`, `gallery[]`, `prune_gallery`, `readme`, `faq`, `markdown{...}`, `datestamp_format`, `no_git_push`, `no_git_tag`, `git_publish_branch`, `no_portal_upload`, `sync_portal_details`, `scripts`. `ModPackageScripts` (`:12-20`): index signature + named `datestamp`, `prepackage`, `version`, `prepublish`, `publish`, `postpublish`. **`compile` is not declared but IS honored** (`tasks.ts:173`), also in `resolveTaskExecution` (`ModPackageProvider.ts:201-202`), absent from taskDefinitions enum — half-wired. Mirrored as JSON Schema at `schema/modinfo.json:30-183` (allOf-refs `schema/datainfo.json`).

Operations:
- **Datestamp** — `doPackageDatestamp(info)` `tasks.ts:93-122`. Reads `changelog.txt` from cwd; absent → log + return false. `dateformat(new Date(), info.package?.datestamp_format ?? "isoDate")` (custom mask `factorioDate = "dd. mm. yyyy"` at `:91`), `ChangeLog.parse` → `ChangeLog.setDate(tree, info.version, newDate)` → write. Runs `scripts.datestamp`. Return value = changelog existed (publish uses it to decide `git add changelog.txt`).
- **Package/zip** — `doPackageZip(info): Promise<ZipArchive>` `tasks.ts:172-220`. 1) `scripts.compile` then `scripts.prepackage` (each `process.exit(code)` on nonzero). 2) `new ZipArchive({zlib:{level:9}})` (archiver v8). 3) `matchGlob(process.cwd(), {pattern:"**", nodir:true, ignore:[`**/${info.name}_*.zip`, ...info.package.ignore]})` (readdir-glob; dotfiles excluded by default `**` semantics). 4) `package.extra[]` roots globbed and added. 5) each file `archive.file(abs, {name: rel, prefix: `${info.name}_${info.version}`})` → zip layout = single top folder `modname_version/`. 6) `forbiddenExtensions = [".exe",".bat",".ps1",".sh",".py"]` (`:170`) skipped with warning. 7) prints ASCII tree. Returns un-finalized archive. `src/cli/package.ts:12` writes `${name}_${version}.zip` under `--outdir` (default cwd); `publish.ts:116-124` buffers in memory.
- **Version** — `doPackageVersion(info, json)` `tasks.ts:511-539`. `semver.inc(info.version,'patch',{loose:true})`; text-preserving jsonc-parser `modify`/`applyEdits` on `info.json`; prepends `Version: x` stanza to `changelog.txt` (CRLF-aware); runs `scripts.version`.
- **Upload** — `addModRelease(name, buffer)` `tasks.ts:286-296`. v2 API init_upload + multipart. Bearer auth (`post_form`, `:249`).
- **Details** — `doPackageDetails(info, options?)` `tasks.ts:464-509`. Portal details edit + gallery upload (SHA-1 dedup) + remark markdown processing of `readme.md`/`faq.md` (`processMarkdown`, `:377`).

Publish orchestration `src/cli/publish.ts:12-193`, exact order: read info.json (raw text kept) → `getConfig("package")` → `git status --porcelain` (HasChanges aborts; no repo → git steps skipped) → branch gate vs `git_publish_branch` (null=any, undefined→`git config init.defaultBranch`, string=must match; deliberate `//@ts-expect-error fallthrough` at `:68`) → `scripts.prepublish` → datestamp → `git add changelog.txt` + commit (`--author "<autoCommitAuthor>" --allow-empty -F -` with preparingCommitMessage, `$VERSION`/`$MODNAME` substituted) → `git tag -a <tagName> -F -` unless no_git_tag → zip to memory Buffer → `scripts.publish` → unless no_portal_upload: addModRelease + doPackageDetails if sync_portal_details → `scripts.postpublish` with `FACTORIO_MODPACKAGE=<tmpfile.zip>` → version increment → `git add info.json` (+changelog) + commit movedToCommitMessage → unless no_git_push: resolve upstream (`branch.<b>.pushRemote ?? remote.pushDefault ?? branch.<b>.remote`) → `git push <remote> <branch> <tag>`.

Helpers: `runPackageGitCommand(cmd, stdin?)` `tasks.ts:65-89` — `spawn("git " + cmd, {shell:true})`, stdio inherit, message via stdin. `runPackageScript(name, info, env?, args?)` `tasks.ts:36-63` — `spawn(script + args, {shell:true, stdio:"inherit"})` with env `FACTORIO_MODNAME`, `FACTORIO_MODVERSION`, WSLENV passthrough.

Baked-in assumptions: `info.json` in cwd is the only descriptor; mod dir == cwd; `changelog.txt`/`readme.md`/`faq.md` siblings; zips named `${name}_${version}.zip` self-excluded by glob (not .gitignore — toolkit never reads .gitignore); `zipLocation: "inside"` default puts zip next to info.json; archive is a verbatim mirror of the working directory — **no staging/output directory concept**.

## 4. VS Code integration

Activation: `onDebug`, `onCommand:workbench.action.tasks.runTask`, `workspaceContains:` for `**/changelog.txt`, `**/info.json`, `**/control.lua`, `**/mod-list.json`, `**/mod-settings.dat`. **`fklua.toml` must be added** or the extension won't activate in a pure-FkLua workspace.

`activate()` `src/vscode/extension.ts:13-46`: FSProvider → FactorioVersionSelector → FactorioDebugProvider → LanguageClient → activateModPackageProvider → editors. `activateModPackageProvider` `ModPackageProvider.ts:85-104`: gated on workspaceFolders; Keychain; clearApiKey/setApiKey; vscode.git `getAPI(1)`; `ModsTreeDataProvider`; `createTreeView('factoriomods', ...)`.

Task provider `ModTaskProvider` (`ModPackageProvider.ts:106-276`), registered at `:563` for type `"factorio"`:
- `provideTasks()` `:114-171` — per latest package pushes exactly 6 hardcoded tasks: `datestamp`, `package`, `version`, `upload`, `details`, `publish`. Definition `{label:"<name>.<cmd>", type:"factorio", modname, command}`. `run`/`adjustMods` are resolve-only.
- `resolveTask()` `:223-237` → `resolveTaskExecution()` `:173-221` — special-cases `adjustMods`, requires `modname`, requires `script` for `run`, linear-searches modPackages, switches on command → `RunTask | (compile) | DateStampTask | PackageTask | IncrementTask | PostToPortalTask | DetailsTask | PublishTask`. Unknown → `ConfigErrorTask` (`:239`).
- Execution: always `vscode.CustomExecution` → `ModTaskPseudoterminal` (`:766`) → `forkScript(...)` → `ReloadInfo()` → close. Arg vectors: RunTask `:390` `["run", script, ...args]`; DateStampTask `:403` `["datestamp"]`; PackageTask `:416` `["package"]` (+`["--outdir",".."]` if zipLocation "outside"); IncrementTask `:437` `["version"]`; PostToPortalTask `:450` (interactive zip QuickPick, filter `name.startsWith(this.name) && /_\d+\.\d+\.\d+\.zip$/`, then `["upload", path, name]` + key); DetailsTask `:489`; PublishTask `:506`. cwd always `Uri.joinPath(this.resourceUri, "..").fsPath`.
- `taskDefinitions` in package.json: type `factorio`, required `["command"]`, command enum `datestamp|package|version|upload|details|publish|run|adjustMods`, properties `modname`, `script`, `scriptArgs`, `adjustMods`, `modsPath`, `disableExtraMods`, `allowDisableBaseMod`. **New task commands must be added both there and in `resolveTaskExecution`** (and `provideTasks` if enumerated).

SCM view `factoriomods`, `ModsTreeDataProvider` (`:523-689`): discovery per above; `gitapi.onDidOpenRepository` (`:547`) rehooks commit/checkout → ReloadInfo; `gitLabel()` (`:350`) counts commits since last tag → `"1.2.3 (+4)"`. `getChildren` (`:644`): latest at top, older versions as children (`contextValue "older"`); latest get `contextValue = "latest"` + `"haschangelog"` if `stat(../changelog.txt)` — **menu `when` clauses regex-match these** (`viewItem =~ /latest/`). Context array built at `ModPackageProvider.ts:652-658` — add `"fklua"` there and gate FkLua-only commands on `viewItem =~ /fklua/`.

Commands: 15 in contributes. Seven (openchangelog/datestamp/package/version/upload/details/publish) hidden from palette, shown in view/item/context; impls (`:565-605`) fetchTasks + find + executeTask; `openchangelog` directly opens `../changelog.txt`. Others: VersionSelector.ts:63-66 (selectVersion, checkConfig, disablePrototypeCache, disableMouseAutoCapture), extension.ts:73/84 (startProfile/stopProfile), ModPackageProvider.ts:88/91 (clearApiKey/setApiKey).

## 5. Debug adapter

None in repo. `contributes.debuggers[0]` `{type:"factorio", program:"factorio", args:["--dap"]}`. `FactorioDebugProvider` (`src/vscode/extension.ts:48-161`): `resolveDebugConfigurationWithSubstitutedVariables` (`:96`) — requires active version, auto `--mod-directory`, merges `factorio.debug.env`, forces SteamAppId; `createDebugAdapterDescriptor` (`:123`) — busy-waits deleting `.lock`, returns `DebugAdapterExecutable(factorioPath, ["--dap"])` or wraps in `factorio.debug.shim`. Source mapping happens inside Factorio's C++; no interception point in this codebase. To map generated Lua → Go/Rust: DAP middleware at `createDebugAdapterDescriptor` (return `DebugAdapterInlineImplementation`/`DebugAdapterServer` proxy rewriting setBreakpoints/stackTrace). `todo:6` lists "disassembler/sourcemap" as an aspiration.

## 6. Docs generation

`fmtk docs [outdir]` (`src/cli/docs.ts`): `--docs`/`--protos` local JSON or `--online [version]` from `https://lua-api.factorio.com/<v>/{runtime,prototype}-api.json`; `GenerateDocs()` emits EmmyLua/LuaLS stubs + copies `luals-addon/factorio/**`. Extension calls via forkScript in `VersionSelector.refreshDocFiles` (`VersionSelector.ts:756-791`) into storageUri, then rewrites `.luarc.json` (EmmyLua, `:611-672`) or LuaLS settings (`:675-753`). `fmtk lsp` (`src/Language/Server.ts:14`): LSP for changelog/locale/locale-keys-in-lua; globs `**/locale/*/*.cfg` and `**/changelog.txt`.

## 7. Tests

`npm test` = `c8 node --test ./test/*.spec.ts` (node native TS stripping). **All CLI specs fork the built bundle `../dist/fmtk-cli.js`** (`test/util.ts:20` `forkTest`) — `npm run esbuild` must run first. No VS Code integration tests. Specs: lsp.spec.ts (changelog/locale diagnostics, code actions, setDate), settings.spec.ts, scriptdat.spec.ts, mods.spec.ts, docs.spec.ts (needs `test/factorio` symlink to real install), meta.spec.ts (engines.vscode === @types/vscode). **Zero tests for the packaging pipeline** — no fixtures. CI: no GitHub Actions; Radicle CI (`.radicle/ambient.yaml`).

## 8. Seams for FkLua (assessment)

- **Seam A — CLI: `getPackageinfo()` at `src/cli/tasks.ts:27`** — the chokepoint for datestamp/package/details/run. Widen to `resolveProject(cwd): {kind, dir, infoPath, info}`. Bypassers to fix in lockstep: `publish.ts:15`, `version.ts:9`, and `doPackageVersion` writes `"info.json"` literally at `tasks.ts:514` (jsonc-parser won't do TOML — need a parallel TOML edit path).
- **Seam B — VS Code: `ModsTreeDataProvider` ctor `ModPackageProvider.ts:539-544`** — add `**/fklua.toml` discovery + watcher; branch in `updateInfoJson` (`:612`) on basename. `Uri.joinPath(resourceUri, "..")` still works. Activation events need fklua.toml. `ModPackage` needs name/version from TOML: parse in TS (no TOML dep today) or shell out (no fklua meta command exists → parse in TS). `ReloadInfo` is called on every watcher tick — keep it cheap.
- **Pre-package build hook**: `scripts.compile` + `prepackage` already run at top of `doPackageZip` (`tasks.ts:173-185`); keep firing. Recommended: kind-dispatched build before them or replacing archiver.
- **Zip-root problem**: `doPackageZip` globs cwd and prefixes `${name}_${version}`. For FkLua the thing to ship is the emitted package dir. Options: chdir; parameterize root (`matchGlob(root, ...)` at `:198` — minimal correct change); or delegate to `fklua mod --zip` entirely.
- **New CLI subcommands**: trivial (new file + import in main.ts).
- **Task provider growth**: three places per new command: package.json taskDefinitions enum, `resolveTaskExecution` switch, `provideTasks` (if enumerated) + a `ModPackage.XxxTask()` method following the CustomExecution template. `provideTasks` hardcodes six push blocks — refactor to data-driven per-kind list.
- **What will fight you**: `info.json` literal in 8 places (`tasks.ts:29,514`, `publish.ts:15,154`, `version.ts:9`, `ModManager.ts:192`, globs `ModPackageProvider.ts:539,540`); `changelog.txt` literals (`tasks.ts:94,97,108,517,523`; `publish.ts:103,155`; `ModPackageProvider.ts:567,654`; `Language/Server.ts:37,63`; `Language/Client.ts:43`); cwd-as-project-root everywhere; `git add info.json` at `publish.ts:154`; no .gitignore awareness (FkLua project root would ship target/, *.wasm, sources unless root redirected); forbiddenExtensions silently drops scripts; semver 3-part assumptions (`/_\d+\.\d+\.\d+\.zip$/` at `ModPackageProvider.ts:467`); **phantom duplicates: `**/info.json` will discover the emitted package's info.json under an FkLua root → suppress nested info.json under detected FkLua roots**; only `docs`+`package` config sections reach the CLI (`ModPackageProvider.ts:702-704`) — new sections must be added to that dotize call; `ModInfo` lives in `src/vscode/` but is imported by CLI (`tasks.ts:16`, `publish.ts:7`, `version.ts:3`, `ModManager.ts:4`, `build.ts:17`) — a Project abstraction belongs in a neutral module; no packaging tests exist; `compile` task command half-wired.

## 9. Licensing / credit

- `LICENSE.txt` — MIT. `Copyright (c) justarandomgeek, Jan Mischak, Nexela` / `based on 'Mock Debug' Copyright (c) Microsoft Corporation`. **Retain file and line; add a line rather than replacing.**
- `ThirdPartyNotices.txt` — Microsoft boilerplate covering DefinitelyTyped; vestigial; keep.
- `readme.md` — names toolkit, links npm `factoriomod-debug` + marketplace `justarandomgeek.factoriomod-debug`, ko-fi button funding upstream. Fork should rewrite identity paragraph + links and relabel/remove ko-fi. `CHANGELOG.md:3` carries the ko-fi image too.
- package.json identity to change: `name`, `displayName`, `publisher`, `author`, `description`, `repository.url`, `bugs.url`, `icon`, `bin` names. Keep: `license`, `engines`, `categories`, `factorio.*` config keys, `factorio` task/debug types, contributes ids.
- Hardcoded upstream identity: `src/vscode/VersionSelector.ts:239`, `:288`, `:738` — matches on `"justarandomgeek.factoriomod-debug"` for stale-LuaLS-link cleanup (match both old and new ids after rename); default `factorio.package.autoCommitAuthor` compilatron (package.json + fallback `src/cli/publish.ts:30`); `release.sh:3` `npm login justarandomgeek`; `luals-addon/factorio/README.md` + `changelog.md` ship in the generated bundle with upstream attribution.

## 10. Build / dev

Node >=22.7.0, vscode engine ^1.120.0 (asserted by meta.spec). Build `npm run esbuild` (runs `npx patch-package` first — `patches/mdast-util-to-markdown+2.1.2.patch` disables `&`-escaping); watch; `npm run typecheck` (tsc noEmit); `npm run lint` (eslint, config eslint.config.ts); `npm test` (needs dist/ built). tsconfig: `verbatimModuleSyntax`, `erasableSyntaxOnly` (no TS enums/parameter properties), `isolatedModules`, `moduleResolution: Bundler`, `allowImportingTsExtensions`. ESLint enforces **tabs**, multiline interfaces with no member delimiters, `()=>` no spaces, `import type`. `.vscode/launch.json` compound "Extension" with preLaunchTask npm: watch; forked tasks attach on port 34200.

## Session baseline (established 2026-08-30)

- `npm install && npm run esbuild` — clean.
- `npm run typecheck` — exactly 2 pre-existing errors (TS6133 unused: `src/ApiDocs/ProtoDocsGenerator.ts:13` `settingsdump`, `src/vscode/VersionSelector.ts:44` `fsprovider`). Do not add more.
- `npm test` — 92 tests: 89 pass, 1 fail (`CLI Mod Settings > list` — pre-existing environmental truncation of output, not ours), 2 skipped. `test/factorio/{doc-html,data}` symlinked to the local Steam Factorio install (gitignored).

## Decisions taken by the fork

These are settled. Revisit one only with a reason, and update this list and `doc/fklua.md` in the same commit.

- **`resolveProject()` is the single chokepoint, replacing `getPackageinfo()`.** It returns the project kind, the root directory, the descriptor path and the parsed descriptor. Everything that used to read `info.json` from cwd goes through it, including the three bypassers the map above names (`publish.ts`, `version.ts`, and `doPackageVersion`'s literal `"info.json"` write). One resolver means one place where a new project kind is taught, and no command can disagree with another about what the project is.
- **The FkLua kind is checked before `info.json`.** A `fklua.toml` at the root wins, which is what makes FkLua the default mode. It also disposes of the phantom-duplicate problem: the emitted `<name>_<version>/` directory contains a generated `info.json`, and nested descriptors under a detected FkLua root are not offered as separate mods.
- **Packaging an FkLua project delegates to `fklua mod --zip`.** No archiver, no glob, no staging directory of ours. FkLua already knows exactly what belongs in the mod and produces a sorted, byte-reproducible zip whose contents match the directory form; reimplementing that here would be a second place spelling one fact. It also sidesteps upstream's zip-root problem, its `forbiddenExtensions` filter and its lack of `.gitignore` awareness, none of which are right for a project root holding `target/`, `guest/` and `*.wasm`.
- **The version of record is `version` inside `[mod]` in `fklua.toml`, edited line-surgically.** Not rewritten wholesale: the manifest is hand-authored and carries comments and ordering that a serialize-and-write round trip would destroy. `jsonc-parser` handles the `info.json` case and has no TOML equivalent, so the FkLua path gets its own single-line edit.
- **The changelog lives in the `[mod]` data include tree.** That is the only place FkLua copies non-generated files from, so a `changelog.txt` anywhere else never ships. Datestamp and version operate on the copy inside the tree, and the toolkit warns when it finds one outside it rather than silently editing a file with no effect.
- **Toolkit package settings live in an `fmtk.json` sidecar.** `fklua.toml`'s parser hard-errors on any unknown key or section, so the `package` block cannot go there without breaking `fklua` itself. `fmtk.json` beside `fklua.toml` carries the same shape as `info.json#/package`, and is optional.
- **`src/Project/FkluaToml.ts` is a lenient TypeScript parser over FkLua's TOML subset.** It reads the keys the toolkit needs and ignores everything else, deliberately inverting FkLua's strictness so that a new section on the FkLua side is invisible here rather than fatal. Shelling out was rejected: there is no `fklua meta` command, and the VS Code watcher calls the reader on every tick, where a process spawn is not affordable.
- **`FMTK_TINYGO` and `FMTK_CARGO` override the guest build executables.** Tests point them at stubs, which is what makes the build path testable at all without a toolchain installed; the packaging pipeline inherited zero tests from upstream and these seams are how that changes.
- **Guest build commands are replicated from FkLua's canonical lists,** flag for flag, and every flag is load-bearing (`-target=wasm-unknown -scheduler=none -gc=custom -opt=2` for TinyGo; `--target wasm32-unknown-unknown --features fk/fkgc` plus the `-multivalue,-reference-types` `RUSTFLAGS` for cargo). This is a mirror, and mirrors drift: `agents/fklua-contract.md` names the source files it was copied from, and a TinyGo or cargo invocation that has to be "fixed" here is a signal to re-read them rather than to improvise.
