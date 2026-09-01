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
| `mod.factorio_version` | string | no | default `majorMinor(DefaultAPIVersion)` = `"2.0"`; ENGINE series claim, not the pin |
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

API pin: `DefaultAPIVersion = "2.0.77"` (`internal/factorio/api.go:438`); per-project `[fklua] api`; per-invocation `--api`. Descriptions committed under `api/<version>/`. Pin stamp: generated bindings export `fk_api_pin_<mangled>`; `fklua mod` REFUSES a guest whose stamp ≠ the pin being packaged. ABI signature mismatch = stderr warning only. `--factorio-version X.Y` is the separate engine-claim axis. `buildID` folds the pin into the save-compat stamp — a pin move invalidates guest heaps in existing saves.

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

1. **`effective.factorio_version` reports the DEFAULT pin's series, not the project's pin.** `[fklua] api` never reaches that field, so a project pinned at a 2.1.x description with no `[mod] factorio_version` key still reports `2.0`. The engine-claim axis and the pin axis stay separate (§5, integrator surprise 18), and this field is the engine axis.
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

## Tier A debug map, spec agreed 2026-08-31

**Spec agreed 2026-08-31, FkLua implementation in flight — reconcile against FkLua's as-built report before trusting details.** The toolkit-side consumer is written and tested against this text plus hand-written fixtures, not against a real `fklua` emission, because no released `fklua` writes a map yet. Where FkLua ships something different, FkLua wins and this section follows.

**Artifact.** `fklua mod` emits `fk_module.map.json` beside `fk_module.lua` INSIDE the emitted package directory/zip; `fk_data_module.map.json` likewise when a data module is packaged. Recommended default is always emit with an opt-out flag, but the final call and the flag name are FkLua's. Emission must be deterministic (stable key order, stable bytes) so `--zip` reproducibility holds. **Control-only for v1 is an acceptable outcome** and the toolkit copes with either.

**Format.**

```json
{
  "fklua_map": 1,
  "module": "fk_module.lua",
  "functions": [
    {"lua": [4211, 4390], "wasm": 142, "name": "main.onTick", "src": "main.go", "line": 87}
  ]
}
```

- `functions` sorted ascending by `lua[0]`; `lua` is a 1-based inclusive Lua line range of an emitted function body; ranges non-overlapping.
- `wasm` is the wasm function index. `name` is best effort from the wasm name section, demangled for Rust, with a stable synthetic name (`f142`) when the section has nothing.
- `src`/`line` are OPTIONAL enrichment from DWARF `DW_TAG_subprogram` `decl_file`/`decl_line`. Name-section-only entries are the guaranteed baseline. **Whether the Rust scaffold's release profile needs `debug = true` to carry DWARF is FkLua's to verify and document.**
- Consumers MUST ignore unknown fields. A v2 may add per-line tables for source-level stepping; the version field is the hook.

**What the toolkit does with it.** `src/Project/DebugMap.ts` parses, `src/vscode/DebugProxy.ts` sits on the DAP wire. A frame in `fk_module.lua` at line N gets its NAME replaced by `name (src:line)`, or `name` with no DWARF; the frame's source and line are never touched. The same annotation is appended after every `fk_module.lua:N` the middleware sees in `output` events and in failed-response text.

**Where the toolkit had to choose, because the spec left latitude.** Each of these is a place FkLua's as-built report may contradict, and the toolkit follows if it does.

- **Absent map is silent and normal.** One failed open, cached, no message. A default-on emission and a flagged one are indistinguishable from here, so nothing depends on which FkLua picked.
- **A missing `module` key falls back to the filename the map was read from.** The reader always knows which file it opened.
- **`fklua_map` must be exactly `1`.** Anything else, including `"1"` and an absent key, yields no map rather than a guess, so a v2 emitter cannot be half-read by this build.
- **A malformed `functions` entry is dropped, not fatal.** A bad range or a missing name loses one function's name; it does not lose the map.
- **The list is re-sorted on read** even though the format says it is sorted, because the lookup is a binary search and an unsorted input would be silently wrong.
- **`src` without `line` renders as `name (src)`.** The spec does not say the two always travel together.
- **`fk_data_module.lua` is treated as its own module with its own map**, matched on the whole filename so it is never read as a suffix-match of `fk_module.lua`.
- **The original `fk_module.lua:N` stays in rewritten text** with ` [name (src:line)]` appended after it, rather than being replaced. The real Lua location is the one a person needs to open a file at.

**Open against FkLua:** the flag name and whether emission is default-on; whether data-stage maps ship in v1; whether `name` for Rust arrives demangled or with a separate mangled field; which toolchains and profiles actually produce `src`/`line`.
