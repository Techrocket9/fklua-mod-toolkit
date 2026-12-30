# CLAUDE.md — working context for the FkLua Mod Toolkit

This repo is a fork of [justarandomgeek/vscode-factoriomod-debug](https://github.com/justarandomgeek/vscode-factoriomod-debug) ("Factorio Modding Tool Kit", npm `factoriomod-debug`, marketplace `justarandomgeek.factoriomod-debug`), MIT, forked at upstream 2.1.9. The fork exists to make **FkLua projects a first-class citizen and the default mode**: a directory with a `fklua.toml` is an FkLua project and is driven through the `fklua` CLI, while a directory with only an `info.json` keeps working exactly as it did upstream. It ships as `fmtk` (npm/CLI) and as the `techrocket9.fklua-mod-toolkit` VS Code extension. **The fork is not expected to be upstreamed**, so divergence is fine, but the credit obligations are not optional: `LICENSE.txt` keeps the upstream copyright lines alongside the fork's, `readme.md` names and links the upstream project and its npm/marketplace listings, and the ko-fi button stays and is labelled as funding justarandomgeek rather than this fork.

---

## Critical rules

- **Plan/orchestrate yourself, but use Opus 5 agents for deep dives and implementation.** Hold the plan, the gates and the acceptance judgement in the top-level context; hand the reading, the searching and the code writing to subagents on Opus 5, with a brief that names the files they own and the files they must not touch. Two agents writing into one area is the failure this convention prevents.
- **`FkLua` (the sibling checkout) is READ-ONLY from this project.** Other agents work in that repo, and a write from here lands under their feet. Read it freely as the reference for the contract; if something on the FkLua side genuinely needs to change (a missing machine surface, a manifest key the toolkit needs), write the change up as a proposal and clear it with the operator before anything over there is touched.
- **Documentation drift is a gate failure, not a follow-up.** `CLAUDE.md`, `readme.md` and `doc/` are updated in the same commit as the change they describe. A command whose behaviour changed and whose page did not is an unfinished change.
- **Rebase, never merge.** Trunk is `current` — upstream's convention, kept so upstream history stays comparable. History is linear and `git merge --ff-only` is the guard: if it refuses, the branch was not rebased first.
- **Human-facing documents follow the house style in [`agents/docs-style.md`](agents/docs-style.md).** `readme.md`, everything under `doc/`, and anything else a GitHub reader sees: no local paths, no change-history narrative, no agent or process attribution, no em-dashes or en-dashes anywhere. Run its grep check before committing. This file and `agents/` are working notes and are exempt.
- **A skipped gate reads exactly like a pass.** Never let a test silently skip because its fixture is missing. `test/docs.spec.ts` needs the `test/factorio` symlinks and every CLI spec needs `dist/` built; a run that quietly reports fewer tests than the baseline below is a red run, not a green one. If a gate cannot fail, it is not a gate.
- **Two places spelling one fact drift, so on the build path there is only one.** `fklua meta --json` is FkLua describing its own project, and `fkluaMeta()` in `src/Project/FkluaRunner.ts` calls it once per command at the top of `doFkluaMod` and threads the answer down. Where meta speaks it **wins**: the gc mode, the guest wasm paths, the package dir and zip names. `src/Project/FkluaToml.ts` stays, in two roles and no others: the **spawn-free mirror** the VS Code view reads (a tree view must not fork a binary to draw a label, and `resolveProject` must keep working with no `fklua` installed at all), and the **compat fallback** for an fklua too old to have `meta` (exit 2). Every fallback site is marked `COMPAT FALLBACK` in a comment naming meta as the authority; do not delete one, and do not add a derivation that meta already answers. That parser is **lenient** on purpose: it reads the keys the toolkit needs and ignores everything else, so a new section or key on the FkLua side never breaks the toolkit. (FkLua's own parser is the strict one; it hard-errors on anything unknown, with `[tool]` as its single exception.) When FkLua's manifest surface moves, the three places to check are `FkluaToml.ts`, the `FkluaMeta` type in `FkluaRunner.ts`, and `doc/fklua.md`.
- **Parse only FkLua's machine surfaces.** Those are exactly: `fklua meta --json` (stdout, one document describing the whole project), `fklua api list --current` (one bare line), `fklua api check --json` (stdout verdict document), `fklua api diff --json PATH` (file), `fklua bench --json PATH` (file), and the byte-stable first `wrote <path> (...)` line of `fklua mod`. Everything else FkLua prints is prose for a person; a human-facing table is not a data interface, and scraping one is a bug waiting for the next release.
- **Upstream compatibility is a gate.** Plain-Lua mod projects (`info.json`, no `fklua.toml`) must keep working through every command and every VS Code surface. The fork adds a mode; it does not remove one. A change that makes the FkLua path better by making the `info.json` path worse is rejected.

---

## Baseline and gates

Established 2026-08-30 on this machine. A run that differs from this is a regression until proven otherwise.

| Gate | Command | Baseline |
|---|---|---|
| Build | `npm install && npm run esbuild` | Clean. Runs `npx patch-package` first. `dist/` must be built before any test run: every CLI spec forks `dist/fmtk-cli.js`. |
| Types | `npm run typecheck` | **Exactly 2 pre-existing upstream errors**, both TS6133 unused: `src/ApiDocs/ProtoDocsGenerator.ts:13` (`settingsdump`) and `src/vscode/VersionSelector.ts:44` (`fsprovider`). Do not add a third; do not "fix" these in an unrelated commit. |
| Lint | `npm run lint` | **Exactly 4 pre-existing upstream errors**: `src/cli/publish.ts:65` and `:82` (`prefer-promise-reject-errors`), and `test/util.ts:33` (`prefer-promise-reject-errors` plus `no-unnecessary-type-assertion`). The `publish.ts` line numbers move whenever that file does; re-check them rather than trusting them. Do not add a fifth. ESLint enforces tabs, `import type`, `()=>` with no spaces, multiline interfaces with no member delimiters. |
| Tests | `npm test` | 201 tests: **198 pass, 1 fail, 2 skipped**. The failure is `CLI Mod Settings > list`, a pre-existing environmental output truncation, not ours. That truncation is a property of the fork-and-read test harness, so a new test must not assert on stdout a child of the CLI wrote; have it leave a mark on disk instead. |

`test/factorio/doc-html` and `test/factorio/data` are gitignored symlinks into the local Factorio install, needed by `test/docs.spec.ts`. On a fresh checkout, recreate them (macOS Steam paths shown; adjust for the platform):

```sh
ln -s "$HOME/Library/Application Support/Steam/steamapps/common/Factorio/factorio.app/Contents/data" test/factorio/data
ln -s "$HOME/Library/Application Support/Steam/steamapps/common/Factorio/factorio.app/Contents/doc-html" test/factorio/doc-html
```

Node >= 22.7.0; the VS Code engine is `^1.120.0` and `test/meta.spec.ts` asserts it matches `@types/vscode`.

---

## Where things live

| Path | Purpose |
|---|---|
| `src/cli/` | Every `fmtk` subcommand (commander; one file per command, registered by a side-effect import in `main.ts`). `tasks.ts` is the whole packaging/publishing engine, stateless and cwd-driven. |
| `src/Project/` | **Fork addition.** Project discovery and the kind abstraction: `resolveProject()`, the lenient `fklua.toml` reader, `fmtk.json` loading, the `fklua` invocation helpers, and `DebugMap.ts` (the Tier A debug map: parse, lookup, annotate, discovery). |
| `src/vscode/` | VS Code only. `extension.ts` (activation, debug provider), `DebugProxy.ts` (the DAP middleware), `ModPackageProvider.ts` (SCM tree view, task provider, `ModInfo`, `forkScript`), `VersionSelector.ts` (version picker, docs regeneration, LuaLS/EmmyLua wiring), `FSProvider.ts`, `Keychain.ts`. |
| `src/ApiDocs/` | Factorio JSON docs to EmmyLua/LuaLS type-definition generator. |
| `src/Language/` | LSP server and client for `factorio-changelog` and `factorio-locale`. `ChangeLog.parse` / `ChangeLog.setDate` are reused by the datestamp pipeline. The server's workspace scan skips an FkLua project's emitted package directories, through `emittedPackageGlob`; it may not spawn `fklua`, so it derives that from the manifest. |
| `src/ModSettings/`, `src/ScriptDat/` | Binary format parsers, custom editors and webviews. |
| `src/Util/` | `BufferStream`, `BufferSplitter`, `PropertyTree`, `MapVersion`, `WebviewNonce`, `DapWire` (Debug Adapter Protocol stdio framing). |
| `src/ModManager.ts` | `mod-list.json` read/write, portal install and portal API types. |
| `schema/` | JSON schemas contributed for `info.json` and friends. `modinfo.json` mirrors the `ModInfo` type. |
| `luals-addon/`, `language/`, `images/` | Shipped assets: the Lua library addon bundle, TextMate grammars, icons. |
| `doc/` | Human-facing pages linked from `readme.md`. `doc/fklua.md` is the FkLua-mode page. |
| `test/` | `c8 node --test ./test/*.spec.ts`, native TS stripping. All CLI specs fork the built bundle. |
| `agents/` | Working notes; see the index below. |
| `build.ts` | esbuild config. Two node bundles (`fmtk-cli` from `src/cli/main.ts`, `fmtk-vscode` from `src/vscode/extension.ts`) plus two browser webview bundles. |

New CLI commands added by the fork: `build` (guest build then `fklua mod`), `bindings` (`fklua gen-bindings`) and `repin` (`fklua gen-bindings --into <checkout>`, for a project that vendors a FkLua checkout because its pin is not FkLua's default). The existing `datestamp`, `version`, `package`, `details`, `upload` and `publish` become kind-aware rather than gaining siblings.

**A `[tool.fmtk]` key is the toolkit's to add and `fklua meta` never answers for one.** `fklua_checkout` is the first: it names a vendored checkout, which is a fact about how this working copy is laid out rather than about the project FkLua compiles, so meta has no opinion to outrank and there is no COMPAT FALLBACK to mark. Read it through `fkluaCheckoutFromToml` in `src/Project/Project.ts`, beside `packageBlockFromToml`; the reader in `FkluaToml.ts` stays key-agnostic on purpose, and deciding what a key means belongs in `Project.ts`. Note that `fmtk.json` wins over `[tool.fmtk]` for the `package` block ONLY: a key that is not part of that block is read from the manifest either way, and a future one has to say which of the two it is.

**The fork boundary.** The extension never packages in process: `forkScript()` in `ModPackageProvider.ts` forks `dist/fmtk-cli.js` with a cwd, an argv and a generated per-fork config file. Three config sections cross that boundary: `docs`, `package` and `fklua`, all three named in the `dotize.convert` call in `forkScript`. **A new config section the CLI must see has to be added to that call as well as read by `getConfig`** — `fklua.path` and `fklua.apiDir` were that case, and are wired through both. Everything else is one-way: the CLI knows nothing about VS Code.

A trap worth naming once: `ModInfo` is declared in `src/vscode/ModPackageProvider.ts` but imported by CLI modules and by `build.ts`. It is not a VS Code type. Anything the project abstraction needs belongs in `src/Project/`, not in that file.

---

## The FkLua contract

[`agents/fklua-contract.md`](agents/fklua-contract.md) is **required reading before touching anything that invokes `fklua`, parses its output, or reads `fklua.toml`.** Four facts from it are load-bearing enough to repeat here: (1) `fklua` reads `fklua.toml` from its **process working directory** and never searches upwards, and an absent manifest is not an error but a silent fallback to defaults, so every invocation must set cwd to the project root (`fklua meta --json` is the one command that errors instead, deliberately); (2) `fklua.toml`'s parser **hard-errors on any unknown key or section**, with exactly one exception: the reserved `[tool]` / `[tool.<name>]` namespace is skipped wholesale, which is where the toolkit's `[tool.fmtk]` settings live. The `fmtk.json` sidecar remains, because `extra` is a list of objects and the flat subset cannot spell one, and when both exist **`fmtk.json` wins entirely and is never merged**; (3) an absent `[fklua] gc` key means **leaking**, never collected, however new the manifest looks, which is the disagreement `fklua meta` was added to settle; (4) `fklua mod` **`RemoveAll`s its output directory** before writing it, so nothing of ours may be parked inside `<name>_<version>/` and the packaging flow must treat that directory as disposable.

---

## Guest names in the debugger (Tier A)

**There is no debug adapter in this repo and there still isn't one.** Factorio's native adapter does the debugging; what changed is that `createDebugAdapterDescriptor` in `src/vscode/extension.ts` now returns a `DebugAdapterInlineImplementation` around `FactorioDebugAdapter` (`src/vscode/DebugProxy.ts`) instead of a `DebugAdapterExecutable`. That class spawns **the same process, args, env and cwd the old code built** — the `.lock` busy-wait still runs before it, and `factorio.debug.shim` still wraps the child exactly as before — and forwards every message verbatim and in order, except that a stack frame in `fk_module.lua`/`fk_data_module.lua` gets its **name** replaced with the guest function, and `output` events and failed-response text get the same name appended after each `fk_module.lua:N`. **A frame's source and line are never touched.** Tier A enriches names; it does not move locations, and a change that makes it move one is not Tier A.

The map format and everything the toolkit had to decide where the spec left latitude are in [`agents/fklua-contract.md`](agents/fklua-contract.md)'s dated Tier A section. Three things to keep straight when touching this:

- **`src/Project/DebugMap.ts` imports no `vscode` and `src/Util/DapWire.ts` imports nothing at all**, which is the only reason the framing and the rewriting are testable (`test/debugmap.spec.ts`). Anything new that has to be tested goes in those two, not in `DebugProxy.ts`.
- **Discovery is lazy plus one eager scan, and absence costs one failed open with no message.** A frame naming `fk_module.lua` looks for `fk_module.map.json` in that file's directory; at session start the resolved `--mod-directory` (as `modDirectoryFromArgs` reads it back out of `factorioArgs`) is scanned one level deep, because error output arrives long before the first stack frame does. Non-FkLua mods and older `fklua` builds reach both paths and neither is a problem worth reporting.
- **The contract is now AS-BUILT-RECONCILED against FkLua master `ac0ebcc` (2026-08-31), not written to a spec.** `fklua mod` emits maps by default, opt-out `--no-map`; the reconciliation confirmed all eight of the toolkit's defensive choices and reversed none, and added a ninth (`src` is displayed as its last two path segments, because a full one is too long for a call-stack column). **`src` names a file and does not locate one since FkLua `2658baf` (2026-12-29)**: it is `main.go` or a module-qualified path, never a path on the build machine, so nothing may try to open it as it stands; maps in mods released before that still hold absolute TinyGo paths and must go on parsing. Three as-built details bite if forgotten: synthetics are `func[N]` and not `f142`, `lua` ranges are already offset into the packaged file so the toolkit must add no offset of its own, and the `debug map:` stdout line is prose rather than a machine surface. Details in the contract's Tier A section.

**Tier D (record/replay debugging) is the intended follow-up**, not Tier B: the design draft lives in FkLua's `agents/drafts/`, and it is where guest-level debugging actually gets solved.

**Tier B (source-level breakpoints against a composed line map) is "maybe someday".** The map format's `fklua_map` version field is the hook: a v2 carrying per-line tables is what would make it possible, and the parser already refuses a version it does not know rather than half-reading one.

---

## Maintaining this file

Keep it current in the same commit as the change. When a convention changes or a baseline number moves, it moves here too.

When this file grows unmanageably large, split a coherent topic into `agents/<topic>.md` and leave an index entry below pointing at it. Create `agents/` files on demand only: an empty stub reads as authoritative when it is not.

### Index of `agents/`

| File | Covers |
|---|---|
| [`agents/docs-style.md`](agents/docs-style.md) | **Read before creating or editing any human-facing document** (`readme.md`, `doc/`, reports). The public-audience house style, what must not appear, the licence and credit wording, and the grep check to run before committing |
| [`agents/fklua-contract.md`](agents/fklua-contract.md) | **Read before touching anything that invokes `fklua` or parses its files/output.** The CLI surface, the `fklua.toml` schema, the `fklua mod` output contract, project layout and guest build commands, versioning, and the integrator surprises |
| [`agents/integration.md`](agents/integration.md) | **Read before touching the packaging pipeline, the task provider, or project discovery.** The upstream architecture map, the seams the fork uses, and the decisions the fork has taken |
