# FkLua Mod Toolkit

Development tools for Factorio mods, shipped as the command line tool `fmtk` and a VS Code extension. This is a fork of the Factorio Modding Tool Kit that adds first-class support for [FkLua](https://github.com/Techrocket9/FkLua) projects and makes them the default mode when one is detected.

## Built on the Factorio Modding Tool Kit

This is a fork of [vscode-factoriomod-debug](https://github.com/justarandomgeek/vscode-factoriomod-debug) by justarandomgeek, published upstream as the npm package [factoriomod-debug](https://www.npmjs.com/package/factoriomod-debug) and as the VS Code extension [justarandomgeek.factoriomod-debug](https://marketplace.visualstudio.com/items?itemName=justarandomgeek.factoriomod-debug).

Everything this toolkit does for hand-written Lua mods comes from that project. It is MIT licensed, and `LICENSE.txt` here keeps the upstream copyright notice alongside the fork's own line.

The fork exists to make FkLua projects first class and is not intended to be merged back upstream. Report problems with this fork here rather than upstream.

## Built to work with FkLua

[FkLua](https://github.com/Techrocket9/FkLua) ("Factorio, kein Lua") by Techrocket9 compiles a Go or Rust guest to WebAssembly and then to Lua 5.2, and packages the result as a Factorio mod. It is MIT licensed.

## What it does

From the upstream toolkit, for any Factorio mod project:

 * Debug Adapter, using Factorio's native [LuaDebugAdapter](https://lua-api.factorio.com/latest/classes/LuaDebugAdapter.html) support for debugging and profiling
 * [JSON Validation](doc/language-json.md)
 * [Language Support for Locale and Changelog files](doc/language.md)
 * [Language Server integration for Lua](doc/language-lua.md) via [tangzx.emmylua](https://marketplace.visualstudio.com/items?itemName=tangzx.emmylua), [xuhuanzy.emmylua-luals](https://open-vsx.org/extension/xuhuanzy/emmylua-luals)
 * [Packaging and Publishing](doc/package.md)
 * [Getting LSP on text editors other than vscode](doc/lsptutorial.md)

Added by this fork, for FkLua projects:

 * detects a project by the `fklua.toml` at its root and treats it as an FkLua mod rather than a plain Lua one
 * drives the `fklua` command line tool for guest builds, binding generation and packaging
 * version and changelog automation against `fklua.toml` and the `[mod]` data tree
 * VS Code tasks and mod package view entries for the FkLua commands

See [FkLua projects](doc/fklua.md) for what the mode expects and what each command does.

## Licence

MIT. See `LICENSE.txt`, which carries the upstream copyright and the fork's, and `ThirdPartyNotices.txt`.

## Support the upstream author

The button below funds justarandomgeek, author of the Factorio Modding Tool Kit that this fork is built on. It does not fund this fork.

[<img height='36' style='border:0px;height:36px;' src='https://az743702.vo.msecnd.net/cdn/kofi2.png?v=2' border='0' alt='Buy Me a Coffee at ko-fi.com'/>](https://ko-fi.com/X8X41IE4T)
