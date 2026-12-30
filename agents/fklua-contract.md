# FkLua external contract — integration reference (deep-dive report)

**Read before touching anything that invokes `fklua` or parses its files/output.** Captured 2026-08-30 against FkLua `master` at `637dba0`; it drifts as FkLua moves, so re-verify anything load-bearing against the sibling checkout before relying on it.

Read-only source: `/Users/ymt/code/FkLua` (branch `master`, HEAD `637dba0`). FkLua compiles wasm (Go/TinyGo or Rust guests) into Lua 5.2 and packages Factorio mods. NEVER modify that repo.

## 1. CLI surface

Single binary `cmd/fklua` → `bin/fklua`. Dispatch `cmd/fklua/main.go:124-206`; usage text `main.go:37-122`.

Global: no args → usage to stderr, exit 2. `-h`/`--help` anywhere → usage to stdout, exit 0. Unknown command → exit 2. Other errors → `fklua <cmd>: <err>` to stderr, exit 1. `fklua version` → `fklua 0.1.0`.

- **`fklua init <mod-name> [--lang go,rust] [--api VERSION] [--guest-module PATH] [--no-guest]`** (`cmd/fklua/project.go:22-244`): writes into the **current directory**; name is the mod identity, not a dir. Refuses if `fklua.toml` exists. Always writes `gc = "collected"`. Human-oriented stdout.
- **`fklua gen-bindings [--lang go,rust|all] [-o FILE] [--into DIR] [--check]`** (`main.go:2038-2248`): defaults lang/api from fklua.toml. `--check` = CI gate, drift → exit 1. In a mod project (no `api/` dir) censusPass prints a notice and never fails.
- **`fklua lock [--check]`** (`project.go:274-329`): writes `fklua.lock` (`api`, `api_sha256`, `bindings_sha256`, `fklua`). No manifest → error.
- **`fklua mod [IN.wasm] ...`** (`main.go:1311-1883`): see §3.
- **`fklua compile IN.wasm [-o OUT.lua] [--nan=] [--opt=] [--persist=] [--gc=]`**: no `-o` → Lua to stdout; diagnostics to stderr.
- **`fklua doctor`** (`doctor.go:56-118`): fixed-column report of go/tinygo/wasm-opt/cargo/wasm32 target/Factorio. **Exit 1 only when neither guest toolchain is complete.** Env: `FACTORIO_API_JSON`, `FKLUA_NO_GUEST_TOOLCHAIN=1`.
- **`fklua bench` / `spectest`**: require an FkLua repo checkout + `bin/lua52f`; NOT usable from a mod project.
- **`fklua docs [--lang go|rust] [--api VERSION] [-o DIR]`**: writes `<out>/api-<lang>.md`; one language per run.
- **`fklua api pull <version>|--from-install`**: network fetch from lua-api.factorio.com; files under the description's own application_version.
- **`fklua api list [--current]`**: `--current` prints **one bare line** (the default pin) — the documented machine-readable interface. The table form is explicitly NOT a data interface.
- **`fklua api diff <from> <to> [--breaking] [--json PATH]`**: `--breaking` prints BREAKING lines and `os.Exit(1)` inline when count > 0 (no json verdict).
- **`fklua api check GUEST.wasm --to <version> [--from <version>] [--json]`**: three-code exit contract: 0 = clean; 1 = impacted OR unproven; 2 = could not run. `--json` is boolean (verdict doc to stdout, human table suppressed): `{from, to, guest, verdict, complete, exit_code, surface:{...}, breaking_total, ignored, findings:[{what,kind,match,detail}]}`; findings `[]` never null. **`--from` defaults to the binary's own DefaultAPIVersion — pass it explicitly.**

Machine-parseable surfaces (complete list): `api check --json` (stdout), `api diff --json PATH` (file), `bench --json PATH` (file), `api list --current` (one line). Everything else is prose; `fklua mod`'s `wrote <path> ...` first line is documented as byte-stable (builds grep it).

## 2. `fklua.toml` schema

Hand-rolled parser (`internal/factorio/project.go:129-239`): flat `[section]` headers, `key = "value"`, `key = ["a", "b"]`, `#` comments. **Any unknown key or section is a HARD ERROR** — the toolkit cannot add its own keys/sections to fklua.toml. Loaded via `os.ReadFile("fklua.toml")` **relative to process cwd, no upward search**.

| Section.key | Type | Required | Default / notes |
|---|---|---|---|
| `mod.name` | string | yes | must match `^[A-Za-z0-9][A-Za-z0-9 _-]*$` at package time |
| `mod.version` | string | at package time | init writes `0.1.0`; must match `^\d{1,5}\.\d{1,5}\.\d{1,5}$` |
| `mod.title` | string | no | falls back to name |
| `mod.author` | string | no | falls back to `"unknown"` |
| `mod.description` | string | no | omitted from info.json if empty |
| `mod.factorio_version` | string | no | default `majorMinor(DefaultAPIVersion)` = `"2.1"` (`"2.0"` before FkLua `cc50c87`); ENGINE series claim, not the pin |
| `mod.data` | string (dir) | no | include tree; appended to `--include` list |
| `mod.dependencies` | list | no | init writes `["base >= 2.0.0"]`; verbatim, never parsed |
| `fklua.api` | string | yes | the API pin |
| `fklua.lang` | list | no | default `["go"]`; values `go`, `rust` |
| `fklua.gc` | string | no | `"collected"` / `"leaking"`; init always writes `"collected"` |
| `fklua.data_module` | string (.wasm path) | no | second wasm module |
| `[stages]` settings/data/data_updates/data_final_fixes | list | no | unknown key → parse error |
| `[scenarios]` <any-name> | list | no | author-chosen keys |

Precedence everywhere: manifest is the default, flag is the override. `fklua.lock` keys: `api`, `api_sha256`, `bindings_sha256`, `fklua`; generated, never hand-edited.

## 3. `fklua mod` output contract

- Directory `<name>_<version>/` under `-o DIR` (default `"."`). **`WriteDir` does `os.RemoveAll` on the target first** (`mod.go:451-476`) — never park files in it.
- `--zip` → `<outdir>/<name>_<version>.zip`, entries prefixed `<name>_<version>/`, sorted, byte-reproducible; creates parent dirs. Directory and zip carry identical bytes (same `Files()` map).
- Files emitted: `info.json` (MarshalIndent from fklua.toml [mod] + flags), `control.lua` (verbatim runtime), `fk_module.lua` (compiled chunk), `fk_abi.lua`, `fk_api_gen.lua` (pruned tables), plus with a data module: `fk_data.lua`, `fk_data_module.lua`, and stage hooks `settings.lua`/`data.lua`/`data-updates.lua`/`data-final-fixes.lua` (one per exported hook), and `scenarios/<name>/control.lua` per `[scenarios]` key. Control trio only with a control guest; data pair only with a data module; `fk_abi.lua` when either.
- info.json fields: `name, version, title, author, factorio_version, description?, dependencies?`. Validated at package time (name regex, version regex, non-empty title/author). `--dependency` REPLACES `[mod] dependencies` (never appends); `--dependency ""` = empty list.
- **No changelog or locale handling in FkLua at all.** Files reach the package only via `[mod] data` dir or `--include DIR` (`Package.Include`, `mod.go:187-225`, copies every file verbatim; collision with a generated file = package-time error). So changelog.txt / locale/ / thumbnail.png must live inside the include tree to ship. `migrations/*.lua` at include-tree top level are counted and printed as an audit line.
- stdout first line (byte-stable): `wrote <path> (<n> bytes of Lua, NaN mode: <m>, -opt=<n>, --persist=<p>, --gc=<g>)`; data-only variant differs deliberately. Also `API <version>: N members, pruned from M`, and `wired <export> -> <hook>` lines.

## 4. Project layout after `fklua init`

Go (default):
```
./fklua.toml                    user-owned
./guest/go/go.mod               scaffolded once; user-owned
./guest/go/gc.go                user-owned BUT must keep the fkgc import
./guest/go/main.go              user-owned
./guest/go/fkapi/fkapi.go       GENERATED by gen-bindings; never edit
./fklua.lock                    GENERATED by lock
./<name>_<version>/ or .zip     GENERATED by mod; disposable
```
`guest/go` is hard-coded (`GoBindingsPath = "guest/go/fkapi/fkapi.go"`, `main.go:1981`; `fklua lock` hashes that exact path).

Rust: `guest/rust/` cargo workspace (members `fkapi` + `<name>-guest`); `guest/rust/<name>-guest/src/lib.rs` user-owned; `guest/rust/fkapi/*` generated. Crate naming: `rustCrateName = sanitized-lowercase(name) + "-guest"`; artifact = crate name with dashes→underscores + `.wasm` (`scaffold.go:471, 494-496`). Workspace lists `fkapi` before it exists — `gen-bindings` creates it.

Wasm conventions (fklua imposes nothing): Go → `<project-root>/<name>.wasm`; Rust → `guest/rust/target/wasm32-unknown-unknown/release/<name>_guest.wasm`.

Build commands (every flag load-bearing; canonical lists `guest/go/fk/fk.go:59-90` and `internal/guest/build.go:31-57`):
- Go collected: `cd guest/go && tinygo build -target=wasm-unknown -scheduler=none -gc=custom -opt=2 -o ../../<name>.wasm .`  (leaking: `-gc=leaking`). `-gc=custom` needs the fkgc import in gc.go; missing → cryptic `missing core function "runtime.free"`. `-opt=0` fails to build under `-scheduler=none`.
- Rust: `cd guest/rust && cargo build --release --target wasm32-unknown-unknown --features fk/fkgc` (fkgc feature = the collector, on the command line, never in the guest Cargo.toml). Generally needs `RUSTFLAGS="-C target-feature=-multivalue,-reference-types"` (`internal/guest/rust.go:58`). Scaffolded release profile: panic=abort, opt-level="s", lto=true, codegen-units=1.
- Data module: built like a control guest but always leaking GC.

## 5. Versioning

Mod version lives in exactly one place: `[mod] version` in fklua.toml. A bump = edit that line, re-run `fklua mod`. Old output dirs are not cleaned up. No changelog machinery in fklua. A toolkit bump must touch: (1) the `version = "..."` line inside `[mod]` (preserve comments — don't rewrite the file wholesale), (2) `changelog.txt` inside the `[mod] data` include tree, (3) nothing else.

API pin: `DefaultAPIVersion = "2.1.28"` (`internal/factorio/api.go:439`; it is Factorio's stable release and moves with it, `2.0.77` until FkLua `cc50c87`); per-project `[fklua] api`; per-invocation `--api`. Descriptions committed under `api/<version>/`. Pin stamp: generated bindings export `fk_api_pin_<mangled>`; `fklua mod` REFUSES a guest whose stamp ≠ the pin being packaged. ABI signature mismatch = stderr warning only. `--factorio-version X.Y` is the separate engine-claim axis. `buildID` folds the pin into the save-compat stamp — a pin move invalidates guest heaps in existing saves.

## 6. Debugging story

`docs/debugging.md`: "There is no debugger for a running FkLua mod, and there is not going to be one." What exists: `fk.Log`, `fk.Print`, `fk.LastError()`, `Value.Dump` (not parseable back), `fklog` line builder, and the Lua oracle `bin/lua52f` (drive a packaged mod with stubbed game globals — driver script at `docs/debugging.md:57-79`; stubs need `valid = true` and `object_name`). **No source map, no line table, no name mapping from generated Lua back to Go/Rust** (`docs/lua-limits.md:22-24`). Generated `fk_module.lua` header is three fixed comment lines. Compile-time diagnostics name guest functions from the wasm name section (stderr only). Named load failures a toolkit could pattern-match (`debugging.md:87-93`): pin mismatch (package-time refusal naming both versions), stale wasm (stderr digest warning), engine mismatch (`Incompatible Factorio version (current: 2.1, required: 2.0)` at game start).

## 7. Verification hooks

`docs/verifying.md` (generic, usable from any mod project): private userdir (sed config.ini `write-data=`), copy mod into `verify/mods/`, write mod-list.json, `factorio -c <config> --mod-directory verify/mods --create verify/map.zip --disable-audio`, then `--benchmark verify/map.zip --benchmark-ticks 1200 --benchmark-runs 2`; grep create/run logs; two runs printing the same `checksum:` = determinism gate. `--benchmark` never saves; headless `--create` has no player.

`scripts/run-*.sh` are all FkLua-repo-internal. **`scripts/lib-engine.sh` is the reusable piece** (sourced): `factorio_version_triple()` (`"$FACTORIO" --version | head -1`), `factorio_series()`, `stamp_series DIR`, `version_lt`. Every in-game gate packages with `--factorio-version "$(factorio_series)"` — derive the engine series from the binary, never from the pin.

## 8. Conventions worth replicating (from FkLua CLAUDE.md + agents/docs-style.md)

- Golden files / generated artifacts regenerate in the same commit; the diff is the review artifact.
- Rebase, never merge; linear history; `git merge --ff-only` as the guard.
- Documentation drift is a gate failure, not a follow-up; update CLAUDE.md in the same commit.
- Human-facing docs follow the house style (agents/docs-style.md): public-GitHub-reader audience; no local paths, no change-history narrative, no internal codes, no test roll calls, no agent/orchestrator attribution, no em/en dashes; one source line per paragraph; prescribed structures per doc type; grep check before committing:
  ```sh
  LC_ALL=en_US.UTF-8 grep -n '[—–−]' FILE
  grep -n '/Users/' FILE
  grep -niE 'claude|opus|orchestrat|the user|the operator|this session' FILE
  grep -n '~~' FILE
  awk '{n=gsub(/·/,"·"); if(n>1) print FILENAME":"FNR}' FILE
  ```
- A gate that cannot fail is worse than no gate; a skipped gate reads exactly like a pass.
- A mirror checked in one direction drifts in the other; two places spelling one fact is the most-repeated failure shape.
- A human-facing table is not a data interface (parse only the documented machine surfaces).
- CLAUDE.md maintenance: keep current in the same commit; when too large, split topics into `agents/<topic>.md` with an index entry ("Read before X" style); create agents/ files on demand only.
- "Where things live" lists the packages that exist; an entry that is empty or absent is a bug in the file.

## 9. Identity / licensing

MIT, `Copyright (c) 2026 Techrocket9`. Repo `https://github.com/Techrocket9/FkLua`. Go module `github.com/Techrocket9/fklua`; guest module `github.com/Techrocket9/fklua/guest/go`. Full name: **Factorio, kein Lua** ("FkLua for short"). Related repos: BetterBeltBalancer, fklua-ports-samples (both github.com/Techrocket9). Suggested credit line: `Built to work with [FkLua](https://github.com/Techrocket9/FkLua) ("Factorio, kein Lua") by Techrocket9, MIT-licensed.`

## 10. Integrator surprises

1. **cwd contract**: `mod`/`compile`/`gen-bindings`/`lock` read fklua.toml from process cwd, no upward search; absent manifest is NOT an error (silent fallback to flags/defaults). The toolkit must run fklua with cwd = project root.
2. **`apiDir()` resolves relative to the executable** (`$FKLUA_API_DIR` → `<exeroot>/api` for `<exeroot>/bin/fklua` → `./api`). A relocated binary fails to find descriptions; **set `FKLUA_API_DIR` explicitly** when driving a non-standard install.
3. `-o` defaults to `"."`; `WriteDir` RemoveAlls the target package dir.
4. Zip and dir output are the same bytes; zip entries sorted.
5. `bench`/`spectest` need the FkLua checkout; `spectest --update-passrate` writes into it.
6. `--guest-module PATH` probed three ways per language; passing the checkout root works; Go verifies the candidate go.mod module path.
7. TinyGo pin (0.41.1) is docs-only, never enforced; only absence errors.
8. wasm features: TinyGo `-target=wasm-unknown` only; Rust needs `-multivalue,-reference-types`; `memory.init` unsupported (partial bulk-memory).
9. Data-stage second module: `--data-module`/`[fklua] data_module`; data module refused if it imports outside {fkdata, env} or exports `fk_api_pin_*`; always `--persist=none -gc=leaking`; `--gc`/`--persist`/`--fuel` FLAGS refused for data-only packaging (manifest keys fine).
10. Control guest optional: data-only mods legal (`no input module` only when neither).
11. `--persist` modes: mod default `table` (guest memory IS `storage.fk_mem`, CRC'd), also `packed`/`auto`/`none`; `auto` resolved in runMod and printed.
12. `--gc=collected` is a checked precondition (requires fk_gc_step/fk_gc_dirty_base/fk_gc_dirty_cap exports).
13. buildID = sha256(domain ‖ sha256(module) ‖ pin) — pin move breaks saves.
14. `gen-bindings --check` census notice in a mod project is NOT a failure.
15. `api diff --breaking` exits 1 inline, no JSON verdict; only `api check` has the 3-code contract.
16. `--dependency` = replacement semantics.
17. `--lang` accepts space and `=`; paths/names take space (`-o`, `--api`, `--guest-module`, `--name`); compile modes take `=` (`--opt=`, `--gc=`, `--persist=`, `--nan=`, `--fuel=`).
18. Engine axis ≠ pin axis: derive `--factorio-version` from `factorio --version | head -1` when launching the game (Steam Betas branch moves often).
19. Factorio locks its user directory; headless runs need a private write-data config.ini passed with `-c`.
20. The `wrote` stdout line is a stable greppable interface.

---

## Update captured 2026-08-30, FkLua master `e47a54d`

Three commits land three surfaces the toolkit now consumes: `8475e71` (the `[tool]` namespace), `4633c53` (`fklua meta --json`), `e47a54d` (`fklua init` scaffolds a `.gitignore`). Everything below was verified live against `bin/fklua` from that tree, not read off the diff. `docs/generated-files.md` "The project, machine-readable: fklua meta" is the FkLua-side page.

### `fklua meta --json` -- a SIXTH machine surface

The list in §1 was complete at `637dba0` and is not any more. Add: **`fklua meta --json` (stdout, one JSON document)**. It is the only one that describes the whole project rather than one verdict, and it is now the authority on the build path -- §2's table and the toolkit's own `FkluaToml.ts` are the spawn-free MIRROR for the view and the fallback for an older binary, not the source of truth.

Exit contract, verified:

| Invocation | Result |
|---|---|
| `fklua meta --json` in a project | exit 0, one JSON doc on stdout, nothing on stderr |
| `fklua meta` (no `--json`) | exit 1, refuses: "--json is required: this command is a DATA INTERFACE" |
| `fklua meta --json` with no `fklua.toml` | exit 1, "no fklua.toml here, and this command describes a project rather than guessing one" (NOT the silent flag fallback every sibling command does) |
| malformed manifest | exit 1, fklua's own parse error verbatim (`fklua meta: fklua.toml: line 3: unknown key "bogus_key" in [mod]`) |
| an fklua from before the command | exit **2**, `unknown command "meta"` (the ordinary unknown-command path) |

Five always-present top-level keys: `fklua` (version string), `manifest`, `effective`, `package` {`dir`, `zip`}, `guest`.

`manifest` and `effective` carry the identical field set (`name version title author description factorio_version data dependencies api lang gc data_module stages scenarios`), so they diff directly. Absent string keys are `""` (notably `gc: ""`); `dependencies`/`lang` are always arrays and `stages`/`scenarios` always objects, empty not null.

`effective` defaults, which are `runMod`'s own: `title`→name, `author`→`"unknown"`, `lang`→`["go"]`, **`gc` absent→`"leaking"`**, `factorio_version`→the default pin's `major.minor`.

Two nuances worth writing down because both are traps:

1. **`effective.factorio_version` reports the DEFAULT pin's series, not the project's pin.** `[fklua] api` never reaches that field, so a project pinned at 2.0.77 with no `[mod] factorio_version` key reports `2.1` (measured at FkLua `7c0a32c`). The engine-claim axis and the pin axis stay separate (§5, integrator surprise 18), and this field is the engine axis.
2. **`manifest.lang` is NORMALIZED, not raw.** `ParseProject` fills an absent `lang` with `["go"]` before `meta` can see it, so `manifest.lang` reports `["go"]` for a file with no `lang` line. Every other `manifest` field is as written. The lost fact is only whether the author typed it; `manifest.gc` genuinely does distinguish "leaking by default" from "leaking on purpose".

`guest` has one key per language in `effective.lang` and NO key for a language the project does not build. Every path is relative to the project root, forward slashes, and every one is built from the scaffold's own constants, so this is the place to read them from rather than re-spelling `guest/go` anywhere. Verified shapes:

```
"guest": {"go": {"dir":"guest/go", "wasm":"<name>.wasm", "bindings":"guest/go/fkapi/fkapi.go"}}
"guest": {"rust": {"dir":"guest/rust", "crate":"<name>-guest",
                   "crate_dir":"guest/rust/<name>-guest",
                   "wasm":"guest/rust/target/wasm32-unknown-unknown/release/<name>_guest.wasm",
                   "bindings":"guest/rust/fkapi/src/api.rs"}}
```

`[tool]` sections never appear in the output.

### The `[tool]` namespace -- the one hole in the hard-error rule

§2's "any unknown key or section is a HARD ERROR" now has exactly one named exception. A section named **`tool`**, or any section whose name starts with **`tool.`** (the dot is load-bearing), is skipped WHOLESALE from its header to the next section header. Not just unknown keys: scalars, lists, and lines that are not `key = value` at all, so a tool may keep richer TOML in there than the flat subset fklua reads.

Still hard errors, by FkLua's own tests: unknown keys in `[mod]`/`[fklua]`/`[stages]`, unknown sections generally, and the near misses `[tools]`, `[toolbox]`, `[tooling]`.

Caveat FkLua names itself: the reader is LINE-BASED, so a line inside a tool section that itself looks like `[section]` ends the tool section like it would anywhere else.

`Project.TOML()` is untouched and never writes one, and `fklua init` does not advertise the namespace. **This is why `fmtk.json` is no longer the only place the toolkit can keep settings**, and CLAUDE.md's fact (2) about the manifest being closed to us is superseded for `[tool.fmtk]` specifically. `extra` still cannot go there: it is a list of objects and the subset cannot spell one.

### `fklua init` scaffolds a `.gitignore`

Written only when the directory has none; an existing one is a NOTICE, not a refusal. Every pattern is anchored with a leading `/`. Contents, verified for a `--lang go,rust` project named `mymod`:

```
# comment header explaining the anchoring and why fklua.lock is absent
/mymod.wasm                  # Go guest, where the tinygo -o line puts it
/guest/rust/target/          # Rust only, from the rustGuestDir constant
/mymod_*/                    # package dir; glob on the version
/mymod_*.zip                 # package zip
```

`fklua.lock` is deliberately NOT ignored and the generated file says so in its own comment: it records which API description the bindings came from and `lock --check` reads it. A name with interior spaces is concatenated literally (`/demo two.wasm`), which is correct because `nameRE` forbids glob metacharacters.

The publish-side consequence is the one that bit us: an untracked `<name>.wasm` at the project root makes every `fmtk publish` after a build see a dirty tree.

## Update captured 2026-08-30 (later the same day), FkLua master `da0ae69`

Two more commits, both message/validation surface only — no packaging bytes change:

- `8483a01` — the engine-series stdout line's FALLBACK attribution is reworded: when neither `--factorio-version` nor the manifest sets the series, `fklua mod` now prints `info.json declares Factorio 2.0 (from fklua's default 2.0.77 pin's series)` (spelled out of `DefaultAPIVersion`). The VALUE is unchanged (still the default pin's series, never the project pin's — see effective.factorio_version above); only the attribution moved. The byte-stable `wrote` first line is untouched. FkLua CLAUDE.md's Open questions now carries "should the default derive from the RESOLVED pin's series instead" — a pending operator decision that WOULD ripple into this contract if taken.
- `da0ae69` — `factorio_version` is now shape-validated at package time: `Package.Validate` refuses anything not matching `^\d{1,5}\.\d{1,5}$` (two dot-separated numbers, the engine SERIES), on both the manifest-key and `--factorio-version` paths, with a remedy naming the series to write (`"2.0.77"` → `"2.0"`). §2's row above ("verbatim") and §5 are superseded to this extent. `fklua meta` deliberately still reports `[mod]` values AS WRITTEN and validates none of them (it interprets only `gc`/`lang`); a manifest `fklua mod` would refuse can still produce a clean meta document — the toolkit's build path hits the refusal at the `fklua mod` step with fklua's own words.

## Tier A debug map, AS BUILT

**As-built at FkLua master `ac0ebcc`, verified live 2026-08-31 against the emitter source and a real emitted map.** This supersedes the "spec agreed" draft that stood here: the spec's open questions are all answered, and where the shipped emitter differs from the draft, what follows is the shipped behaviour. The whole feature is one FkLua commit (`ac0ebcc`, `internal/debugmap/`); `docs/generated-files.md` "The debug map" is the FkLua-side page.

### Artifact and flag

`fklua mod` writes `fk_module.map.json` beside `fk_module.lua`, and `fk_data_module.map.json` beside `fk_data_module.lua` when a data module is packaged. Constants `MapFile` / `DataMapFile` in `internal/factorio/mod.go`.

- **Default ON.** `noMap := false` in `runModWith`; the opt-out is **`--no-map`**, a bare boolean `mod`-only flag with no `=` form. **There is NO `fklua.toml` key for it** -- the toolkit cannot read the author's intent from the manifest, only from its own invocation.
- **Both output shapes.** The flag is not checked per writer: the map enters through `Package.Files()`, which `WriteDir` and `WriteZip` both call, so directory and `--zip` carry identical bytes as they do for every other file. `--zip` reproducibility holds.
- **Data-stage maps ship**, on the same flag, and the data map is gated independently of whether there is a control module, so a data-only mod gets one.
- **Byte-deterministic**: `json.MarshalIndent(m, "", "  ")` plus a trailing newline. Field order is struct declaration order and no Go map enters the document.
- `fklua compile` never writes a map at all, and discards spans deliberately.

### Shape

```json
{ "fklua_map": 1, "module": "fk_module.lua", "functions": [
  { "lua": [9929, 10997], "wasm": 44, "name": "main.onTick#wasmexport",
    "src": "main.go", "line": 77 },
  { "lua": [8072, 8648], "wasm": 54, "name": "fkgc::collect::mark_step",
    "mangled": "_RNvNtCs...", "src": "fkgc/src/collect.rs", "line": 657 } ] }
```

| Key | Always present? | Notes |
|---|---|---|
| `fklua_map` | yes | `1` |
| `module` | yes | never omitted, so the toolkit's filename fallback is belt-and-braces |
| `functions` | yes | `make([]Func, 0, ...)`, so `[]` and never `null` |
| `lua` | yes | 1-based inclusive, and **already offset into the packaged file** (`ChunkLineOffset` 5 / `DataChunkLineOffset` 6 are added by fklua). The toolkit must NOT apply an offset of its own. |
| `wasm` | **yes** | NOT omitempty: `"wasm": 0` is emitted. The toolkit treating it as optional is merely more defensive than needed. |
| `name` | yes | demangled where the demangler could |
| `mangled` | no (omitempty) | see below |
| `src` | no (omitempty) | |
| `line` | no (omitempty) | |

**Ranges start at the function's `-- name (sig)` banner comment line** and end at the line carrying its closing `end`. The span opens before `emitFunc` writes anything and the banner is the first thing it writes. So a frame anywhere in a function's Lua text, banner included, resolves.

**One entry per DEFINED (non-import) wasm function**, no filtering. Note that includes functions fklua could not compile: the banner is emitted before the unsupported check, so an unsupported function appears with a short range around its `unsupported(...)` stub. That is arguably right (it is still a callable defined function) but it is not what "one entry per function the guest defines" suggests.

**Sorted** by `lua[0]` via an explicit `sort.SliceStable`, described in FkLua's own comment as a guarantee rather than a transformation. **Disjoint** is a structural property of the emitter (a forward-only cursor over monotonically increasing buffer lengths) that is TESTED but never asserted at build time. The toolkit re-sorting on read stays justified: it costs nothing and the alternative failure is a silently wrong binary search.

### Names

- **Synthetic names are `func[N]`, not the draft's `f142`.** Single format string in `internal/wasm/wasm.go`; `N` is the CANONICAL index (imports counted first), matching the `wasm` field. It is the decoder's pre-existing spelling, inherited rather than invented by the map.
- TinyGo names keep their real spellings, `#wasmexport` suffix and all: `main.onTick#wasmexport`.
- **`mangled` is the raw name-section string, present ONLY when demangling produced something different.** Absence is therefore AMBIGUOUS: it means either "never mangled" or "the demangler bailed" (impl paths, trait defs, back-references all bail and return the raw symbol with no `mangled`). Roughly 8 such on the Rust scaffold. The toolkit ignores the field entirely, which is the right call: it is a fallback spelling for a name the toolkit already has a better version of.

### Source paths

**`src` NAMES a file and never carries a path from the build machine, as of FkLua `2658baf` (2026-12-29).** The map ships in the mod, so the absolute TinyGo paths it used to hold published the author's account name and folder layout. The spelling is `go build -trimpath`'s; the full table is in FkLua's `docs/generated-files.md`:

- `main.go`: the guest's own `package main`, by file name alone.
- `example.com/my-mod/guest/plan/plan.go`, `example.com/lib@v1.2.3/lib.go`, `strconv/itoa.go`: any other Go package, by import path, with the version when it came from the module cache.
- `tinygo/src/runtime/hashmap.go`, `tinygo/lib/...`: TinyGo's own tree.
- `my-guest/src/lib.rs`, `fkgc/src/collect.rs`, `itoa@1.0.11/src/lib.rs`, `library/core/src/option.rs`: a Rust workspace member, a path dependency by crate name, a registry or git crate with its version, the standard library.
- `.../odd.c`: a file nothing in the wasm attributes to a module.

Three consequences for us. **It cannot be opened as it stands**: opening one means mapping the module back to a directory, and for `package main` that directory is the guest dir `fklua meta --json` reports. **`fklua_map` did not move**, so the version says nothing about which spelling a map holds. **Maps in mods released before the change still hold absolute paths** for TinyGo guests, so both have to go on reading, and any handling of `src` works off the string alone rather than off the toolchain.

**`src` and `line` travel together or not at all** in the as-built emitter, guarded by one condition on both. The toolkit's `name (src)` rendering for a `src` with no `line` is therefore unreachable against this emitter; it stays as defence, not as a case anyone will see.

### Rust scaffold profile

`fklua init` now scaffolds `debug = "line-tables-only"` into `[profile.release]`, alongside the pre-existing `opt-level = "s"`, `lto = true`, `panic = "abort"`, `codegen-units = 1`. That line is what gives a Rust guest file and line at all; positions come from a `SeekPC` line-table fallback rather than from `DW_AT_decl_file`, which is why line tables alone suffice.

Measured by FkLua on the scaffolded guest: 24,599 bytes to 82,959 (3.37x) for `line-tables-only`, 531,423 (21.6x) for `debug = true`, **emitted Lua byte-identical in both cases**. `debug = true` is documented as the fuller-coverage option. A project created before this scaffold change adds the line to its own `[profile.release]`.

### The stdout line

```
  debug map: fk_module.map.json (43 function(s), 41 with source lines)
```

Two-space indent, comma-joined across both maps when there are two, suppressed entirely under `--no-map` or on a JSON-encode failure (which warns to stderr instead). `"function(s)"` is literal, with no singular handling.

**This line is NOT byte-stable and is NOT a machine surface** -- unlike the `wrote` first line, which this commit leaves untouched. It is also **not immediately after `wrote`**: the `info.json declares Factorio ...`, `included N file(s)` and `data module ...` lines can all print between them. Parse the `wrote` line and only the `wrote` line, per §1's machine-surface list, which this feature does not extend.

### What the toolkit does with it

`src/Project/DebugMap.ts` parses, `src/vscode/DebugProxy.ts` sits on the DAP wire. A frame in `fk_module.lua` at line N gets its NAME replaced by `name (src:line)`, or `name` with no DWARF; the frame's source and line are never touched. The same annotation is appended after every `fk_module.lua:N` the middleware sees in `output` events and in failed-response text.

### The toolkit's own decisions, and how they held up

All EIGHT defensive behaviours the toolkit chose where the spec left latitude **remain valid as built**. None had to be reversed:

1. **Absent map is silent and normal.** One failed open, cached, no message. Still right: `--no-map` exists, so an author can legitimately ship without one.
2. **A missing `module` key falls back to the filename.** Never exercised now (`module` is not omitempty) but harmless.
3. **`fklua_map` must be exactly `1`.** Still the forward hook; FkLua's docs tell consumers to ignore unknown fields and name this field as the v2 lever.
4. **A malformed `functions` entry is dropped, not fatal.**
5. **The list is re-sorted on read.** Justified above: FkLua guarantees sorted, but disjointness is untested-at-runtime structure and a silently wrong binary search is the worse failure.
6. **`src` without `line` renders as `name (src)`.** Unreachable against this emitter; kept as defence.
7. **`fk_data_module.lua` is its own module**, matched on the whole filename.
8. **The original `fk_module.lua:N` stays in rewritten text**, with the annotation appended.

Unknown fields being ignored was already true and is what makes `mangled` a non-event: it parses, it is dropped, and it never reaches a frame name.

**A ninth decision, added on reconciliation.** `src` is rendered as its **last two path segments** (`shortenSourcePath`), because a full one, an import path today and an absolute TinyGo path in older maps, is unreadable in a call-stack column. Last-two rather than an anchor rule ("cut below `guest/` or `src/`") because it is bounded regardless of package depth, because it needs no first-or-last tiebreak on a path containing the anchor twice (a cargo registry path has two `src/` components), because `guest/go` is a scaffold convention rather than something fklua imposes, and above all because it never degrades the short case: a bare `main.go` or a two-segment `src/collect.rs` survives untouched, where cutting below `src/` would strip it to `collect.rs`. **Shortening is display-only.** `annotateFrameName` is the single place a `src` is rendered, which is what makes frame names and rewritten text agree by construction; the parsed entry keeps the emitter's path verbatim, so nothing the map knows is destroyed.

**Nothing open against FkLua.** The draft's four open questions (flag name and default, data-stage maps in v1, demangled name versus a mangled field, which toolchains and profiles produce `src`/`line`) are all answered above.
