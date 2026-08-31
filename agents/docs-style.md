# House style for human-facing documentation

**Read before creating or editing any document a reader outside this project will see**: `readme.md`, anything under `doc/`, findings and gaps ledgers, milestone or investigation reports, and research notes. It does not apply to `CLAUDE.md`, `agents/*.md`, `.claude/`, `todo`, prompt files, code comments, or generated files; those are working notes and keep their own voice.

The distinction matters because the two audiences want opposite things. Working notes are for the people building the project and are allowed to be dense, dated, opinionated and full of internal shorthand. Human-facing documents are for a competent developer who has never seen the repository, does not have the author's machine, and cannot ask a question. Every rule below follows from that.

This file is adapted from the same house style in the FkLua repository, so a document moving between the two projects does not change voice.

## Audience and voice

- Write for a public GitHub reader. Plain, direct, technical prose. Second person ("you") for instructions is fine.
- Describe what exists, how to use it, and what was measured. Do not narrate how the work was done, who did it, or how many attempts it took.
- No internal-monologue asides ("and that is the honest headline", "worth reading twice", "the lesson here is", "which is the whole point"). Say the thing once, well.
- Keep the precision the working notes have about numbers and conditions. A measured figure keeps its environment (engine version, hardware, date measured) when it backs a claim the reader needs.

## What must not appear

- **Local absolute paths** (`/Users/...`, `~/Library/...` presented as the reader's). Describe generically ("a local FkLua checkout", "your Factorio user directory") or link to GitHub. Sibling-checkout links like `../FkLua` become GitHub URLs: `https://github.com/Techrocket9/<Repo>` for a repo, `https://github.com/Techrocket9/<Repo>/blob/master/<path>` for a file (this repo's own trunk is `current`, so its file links use `/blob/current/<path>`).
- **Change-history narrative** ("until 2026-08-07 it did X", "since round B2", "fixed 2026-08-01", strikethrough of superseded text). State the current behaviour. `CHANGELOG.md` is the one exception: it is a change history by definition, and it keeps the rest of the rules.
- **Internal milestone and round codes** used as if the reader knows them. A ledger may keep its finding IDs as an index if it explains the scheme once at the top.
- **Test-function roll calls** ("*Enforced by TestFooBar and TestBaz*"). Developer docs may say something is covered by a test; readmes do not name test functions.
- **Instructions aimed at a future maintainer or agent** ("Read before touching X", "do not re-try this", "a later change must not forget"). Those belong in `CLAUDE.md` or `agents/`.
- **Process commentary** (which gate went red, "confirmed to fail before the fix", "approved with amendments", who was orchestrating what).
- **Attribution to AI assistants, agents, an orchestrator, "the user" or "the operator"** as actors in the work.
- **Anything a public reader must not see**: secrets, private hostnames, account or instance identifiers, and content whose licence forbids public distribution.

## Formatting rules

- **No em-dashes (`—`), anywhere.** Restructure with a period, comma, colon or parentheses.
- **No en-dashes (`–`) as separators or in ranges.** Ranges use a plain hyphen: `2-3 ms`, `81-95%`, `2018-2026`. Negative numbers use ASCII `-`, not U+2212.
- The middle dot (`·`) at most once per line, never as a general separator; prefer columns, commas or line breaks.
- No numbered eyebrow labels (`01 / Overview`, `Step 1:`, `Stage 2:`, `Phase 03`). Headings name the topic. Numbered lists for genuinely sequential steps are fine.
- No filler verbs or marketing adjectives (elevate, seamless, unleash, next-gen, revolutionize, blazing, powerful).
- No strikethrough (`~~`).
- Unicode that is fine: `×` for ratios, `≥ ≤ ≈`, superscripts such as `2³²`, `µs`, `→` inside tables and diagrams. Prefer ASCII where it reads as well.
- Every document starts with a `# Title` and one or two sentences saying what it is, and ends with a trailing newline.
- Do not hard-wrap prose. A paragraph, list item or quoted paragraph is one source line, however long; the viewer wraps it. Newlines belong between blocks, in tables, and in code fences only.

## Structure by document type

- **`readme.md`**: what it is (two or three paragraphs), the upstream credit, what it can and cannot do, requirements, repository layout and where the docs are, licence. Concise and scannable. Deep detail links out to `doc/`.
- **A `doc/` page**: what the feature is, what each command or setting does, what it expects to find, and its limits. No history.
- **Findings or gaps ledger**: explain the ID scheme once; one labelled entry per finding with what was expected, what happened, current status and how it was resolved. Reproductions only where short and still meaningful.
- **Milestone or investigation report**: lead with what was built or found and the measured result; keep design decisions and numbers; drop the gate-by-gate narrative.
- **Research note**: the question, the candidates and criteria, the method and environment, the measurements, the decision, the open questions.

## Licence and credit statements

This project is released under the MIT License (`LICENSE.txt` at the repository root). Say so plainly, link the file, and do not imply anything else anywhere.

`LICENSE.txt` is a fork's licence file and its notices are not interchangeable. It retains the upstream copyright line (justarandomgeek, Jan Mischak, Nexela) and the `Mock Debug` lineage line (Microsoft Corporation) alongside the fork's own `Copyright (c) 2026 Techrocket9`. A document must not present the fork as the sole copyright holder, and no edit may drop an existing line from that file. `ThirdPartyNotices.txt` also exists, covering DefinitelyTyped, and is likewise kept.

Credit is part of the style here, not an afterthought. A document that describes what the toolkit does for Lua mods credits the upstream [Factorio Modding Tool Kit](https://github.com/justarandomgeek/vscode-factoriomod-debug) (npm `factoriomod-debug`, marketplace `justarandomgeek.factoriomod-debug`), and a document that describes the FkLua mode credits [FkLua](https://github.com/Techrocket9/FkLua) ("Factorio, kein Lua"), both MIT. The ko-fi button in `readme.md` and `CHANGELOG.md` funds justarandomgeek; wherever it appears it must be labelled as such so no reader mistakes it for funding this fork.

## Cross-references

Link generously between the related repositories using the GitHub URL scheme above:

| Repo | URL |
|---|---|
| FkLua | `https://github.com/Techrocket9/FkLua` |
| BetterBeltBalancer | `https://github.com/Techrocket9/BetterBeltBalancer` |
| fklua-ports-samples | `https://github.com/Techrocket9/fklua-ports-samples` |
| Upstream toolkit | `https://github.com/justarandomgeek/vscode-factoriomod-debug` |

Within a repo use relative links, and confirm the target exists before committing. A public document may link to `agents/*.md` as "maintainer design notes" where a reader would want the depth, but it must stand on its own without them.

## The check before committing

Run these over every human-facing file you touched and fix every hit:

```sh
LC_ALL=en_US.UTF-8 grep -n '[—–−]' FILE          # em dash, en dash, unicode minus
grep -n '/Users/' FILE                          # local paths
grep -niE 'claude|opus|orchestrat|the user|the operator|this session' FILE
grep -n '~~' FILE                               # strikethrough
awk '{n=gsub(/·/,"·"); if(n>1) print FILENAME":"FNR}' FILE   # more than one middle dot
```

and check every relative link target exists. Documentation drift is a gate failure here as everywhere else in this repo: a human-facing document is updated in the same commit as the change it describes, and it is updated in this style.
