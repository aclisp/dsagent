# Standalone dscode

Production build entry point for macOS arm64, Linux x86_64, and the Windows 11 x64 preview. The executable includes Bun and requires no Node.js, Bun, or node_modules installation.
See [ADR-0003](../docs/decisions/0003-standalone-cli.md) for product scope. The build script explicitly rejects other platforms. Releases use native AOT targets; only Linux and Windows JIT builds use Bun's x64 baseline targets.

## Build and validate

The build machine needs Node.js **26.x**, pnpm **12.x**, the project dependencies, and Bun **1.5.0**; macOS builds also use the system `codesign`:

```sh
pnpm install --frozen-lockfile
pnpm build:standalone
pnpm check:standalone
```

On macOS arm64, `pnpm build:standalone` builds **all three** targets. Linux x86_64 and Windows x64 build only their native target by default; the macOS artifact requires macOS `codesign`.

Each successful compilation reports Bun warnings and counts known and unexpected warnings separately. Warnings do not fail the build. Review unexpected diagnostics before adding a code, file suffix, source snippet, and rationale to `standalone/diagnostics.mjs`. Remove obsolete entries when upgrading dependencies.

To build just one target on this Mac:

```sh
pnpm build:standalone --target linux-x64
pnpm build:standalone --target darwin-arm64
pnpm build:standalone --target windows-x64
```

`pnpm check:standalone` performs the default build above, then runs the acceptance suite **only for the host platform**. Cross-compilation does not validate execution on the target OS. To test the Mac-built Linux artifact, copy its output directory to a Linux host with this repository's test dependencies and run:

```sh
node standalone/test/verify.mjs /absolute/path/to/copied/linux-x64
```

### Native AOT release builds

Local builds and `pnpm check:standalone` default to JIT. To reproduce a release build with Bun's experimental ahead-of-time compiler (without `trim`), build and validate on the target machine:

```sh
pnpm build:standalone --aot
# Use linux-x64 or windows-x64 instead on those hosts.
node standalone/test/verify.mjs dist/standalone/aot/darwin-arm64
```

`--aot` builds only the host platform, even on macOS. An explicit `--target` must match the host. Regular CI saves Linux and Windows AOT builds as `standalone-aot-<platform>` artifacts.

### Bundled tools and build inputs

Cross-compilation downloads and caches the target Bun runtime from the npm registry. On networks where `registry.npmjs.org` is unreachable, point `BUN_COMPILE_TARGET_TARBALL_URL` at a mirror of `@oven/bun-<target>` (for example npmmirror) and build the matching target explicitly with `--target`.

The build also embeds pinned `fd` 10.5.2 and `rg` 15.2.0 binaries for the target platform, with their license notices. Downloads occur on the build host and are checked against SHA-256 hashes in `tools-build.mjs`. For offline builds, set `DSCODE_TOOL_ARCHIVES` to an absolute directory containing the original release archives named in that module (`.tar.gz`, or Windows MSVC `.zip`); the same checksums apply. Linux tools use the musl builds. Cross-building Windows on macOS/Linux requires `unzip`; native Windows builds use the system `tar.exe`.

On the first session, missing bundled tools are extracted to `~/.dscode/bin/fd` and `~/.dscode/bin/rg` (Windows: `fd.exe` and `rg.exe`; configurable through `DSCODE_HOME`). Pi's completion/search tools and DSCode's child-process PATH use this same directory. No tool download occurs at runtime, including in print/RPC mode. Ordinary startup only checks whether both paths exist: it does not read binary contents or receipts, hash tools, or acquire the installation lock when both are present. Preparation is shared with pi's subsequent tool requests within the process.

To upgrade existing managed tools from a new executable, run:

```sh
dscode --update-bundled-tools
# To target a custom home:
DSCODE_HOME=/path/to/home dscode --update-bundled-tools
```

This standalone-only command accepts no other arguments, reports each tool's result, and exits without starting a session or contacting a model. It installs missing tools and atomically upgrades binaries whose current SHA-256 matches a valid DSCode installation receipt when the embedded version is newer. Unrecognized or modified binaries, directories, and symlinks are preserved; older executables never downgrade tools. License notices and hash-addressed receipts accompany installed binaries. A process lock coordinates extraction and explicit upgrades, with abandoned-lock recovery. Interrupted upgrades can be retried by running the command again.

Run the extraction and upgrade checks with `node --test standalone/test/tools-install.test.mjs`. The compiled acceptance suite verifies that ordinary startup preserves older managed tools and that the explicit command upgrades them offline, and also exercises pi's `find`/`grep` tools and `exec_command` with an isolated home and restricted PATH.

### Artifacts

Artifacts are written to `dist/standalone/<platform>/` for JIT or `dist/standalone/aot/<platform>/` for AOT (`darwin-arm64`, `linux-x64`, or `windows-x64`):

- `dscode` (Windows: `dscode.exe`): the only file needed to run the CLI, relocatable to any directory. Missing bundled tools are extracted into DSCode's home at runtime. Sizes vary with the pinned runtime and dependencies; see `build.json`.
- `dscode.sha256` (Windows: `dscode.exe.sha256`): SHA-256 checksum file.
- `build.json`: package version, Git commit and dirty state (when available), build host, target, `aot` flag, size, dependency removal, and adapter records.
- `verification.json`: runtime acceptance results, generated only after validation; rebuilding removes the previous report.

```sh
./dist/standalone/linux-x64/dscode --version
./dist/standalone/linux-x64/dscode
```

Standalone `--version` includes the first seven characters of the build's Git commit, for example `1.8.1+g8929bce`. Staged changes, unstaged changes, or non-ignored untracked files at build time add `.dirty`, as in `1.8.1+g8929bce.dirty`. If the commit is unavailable, it prints just the package version, as the npm CLI does.

Native Windows builds (JIT and AOT) set the executable's file description, product name, and company name to `DSCode` for Task Manager and Explorer. The PE version uses the numeric package version (for example `1.15.0.0`). Windows acceptance checks these fields on the relocated executable. Cross-builds retain Bun's default resources because writing them requires Windows APIs.

The GitHub release workflow builds, validates, and publishes only AOT executables. Each native runner packages its verified executable and SHA-256 file from `dist/standalone/aot/<platform>/` as `dscode-v<version>-<platform>.tar.gz` (Windows: `dscode-v<version>-windows-x64.zip`). Container publication is independent. Failed standalone jobs can be retried with GitHub Actions' **Re-run failed jobs**; uploading replaces an existing asset with the same name.

The macOS executable currently uses ad-hoc signing; Linux and Windows executables are unsigned. Developer ID signing, notarization, Authenticode signing, and installer scripts are outside this implementation.
The ordinary Node distribution continues to use `pnpm build`; the npm package excludes the standalone executable.

## Layout and maintenance boundaries

| Path | Responsibility |
| --- | --- |
| `build.mjs` | Platform/version checks, asset collection, compilation of CLI and worker entry points, signing, and checksums |
| `cli.mjs` / `runtime.mjs` | Start DSCode, reject unsupported commands, and register OAuth/Bedrock entry points |
| `pi-adapter.mjs` | Centralize adaptations for the pinned pi version, embed assets and image/codemode workers, and disable user extensions and package resolution |
| `disabled.mjs` / `*-command*.mjs` / `windows-sandbox.mjs` | Build replacements for explicitly excluded features |
| `test/` | Local mock model, stdio/HTTP MCP, PTY, and acceptance checks for the relocated executable |
| `../packages/core/src/distribution.ts` | Compile-time constants controlling distribution-specific Core behavior |

The build does not modify node_modules or maintain a separate copy of Core. Ordinary Node builds leave these constants undefined and retain their existing defaults.
Core differences are limited to version metadata, file credentials, skipping legacy migration, host sandbox defaults, help, and subagents launching the executable itself.
Direct `dscode` commands through `exec_command` relaunch the standalone executable itself with ordinary CLI arguments and independent permissions. Children can edit, run ordinary commands, and use MCP; managed DSCode child depth is limited to one level, matching the original `delegate`. Children cannot launch another DSCode child through `exec_command`. Standalone user-extension limitations still apply. Print children wait for stdin EOF; RPC children use JSONL stdin/stdout. `timeout_ms: 0` disables managed-process deadlines. See [CLI children](../docs/CLI_REFERENCE.md#background-cli-children).
Explicit sandbox selections still follow the existing rules.

The pi adapter is currently pinned to **1.11.0**. The build fails if required source patterns no longer match or if a native `.node` module, Core SQLite, or the vision CLI unexpectedly enters the build graph.
When upgrading pi/Bun, review the adapter points and rerun `pnpm check` and `pnpm check:standalone`.
The `experiments/standalone/` directory preserves historical feasibility records and is not used for production builds.

## Runtime behavior

- Command: `dscode`; default state directory: `~/.dscode`; existing `DSCODE_*` variables are retained.
- Supports TUI, `-p`, JSON, RPC, subagents, local Skills, native Pi codemode/tool-search, stdio/HTTP MCP, image preprocessing, and HTML export.
- Local macOS and Windows TUIs use Pi's embedded native helpers for clipboard images and modifier keys. Windows also uses its helper to enable VT input. Linux image paste uses `wl-paste` on Wayland or `xclip` on X11 when installed. An SSH session does not expose the client's clipboard to the remote executable.
- Defaults to `danger-full-access` without implicitly granting `permission=full`; existing approvals remain in effect.
- Forces file credentials without rewriting configuration to override old keyring settings or migrating keyring credentials.
- Disables user pi extensions and pi package management; retains the built-in DSCode extension.
- Replaces Pi's local documentation paths in the system prompt with its version-matched online documentation index and a brief standalone limitation statement.
- Excludes SQLite, keyring, the vision CLI, Linux native clipboard helpers, the Windows sandbox helper, Kerberos, and native WebSocket accelerators. The target's macOS or Windows TUI helper is embedded in the executable.
- Embeds themes, HTML templates, Photon WASM, and the image worker without requiring adjacent auxiliary files; disables Bun's automatic loading of project `.env`, bunfig, tsconfig, and package.json as runtime configuration.
- Normal sessions, credentials, checkpoints, bundled tools, and user output may still be written to disk. Users supply other external tools and MCP services.
- DSCode `exec_command` prepends DSCode's `bin` directory to the child process PATH. Ordinary Node installations retain pi's existing managed-tool lookup and download behavior.
- Does not automatically check for new versions.

## Validation coverage and limitations

Offline acceptance copies **only one executable** to a temporary directory and uses an isolated HOME and a PATH without Node/Bun. On macOS, Seatbelt additionally denies reads from the source/build directories and restricts writes to the temporary directory; Linux runs the same checks without that OS-level isolation.
Tests do not use real credentials or call paid models.

Regular CI tests JIT and AOT on Linux and Windows. On macOS, run `pnpm check:standalone` for JIT and the separate AOT commands above.

After RPC `get_state` succeeds and before closing stdin, the runner checks that the OS reports `dscode` for the live child PID using macOS `ps -o ucomm`, Linux `/proc/<pid>/comm`, or Windows `Get-Process`. This is separate from the Windows PE resource check for Task Manager's display name.

The acceptance runner uses Node.js and installed repository test dependencies. Its stdio MCP server reuses `test/fixtures/mcp-server.mjs`, built with `@modelcontextprotocol/sdk` and bundled into the temporary directory so it can run without reading the checkout. The server and UI hook fixture use the runner's absolute Node.js executable path; DSCode's PATH still excludes Node/Bun. Python 3 remains a test requirement for the real PTY/TUI probes only. Windows uses Python 3.12 with pinned `pywinpty` for ConPTY; these test dependencies are not part of the executable.

Coverage includes version output, Bun configuration isolation, a local Skill, extension/package disabling, image input through the WASM worker, JSONL, TUI initialization and model replies under a PTY, RPC/EOF, actual read/exec/apply_patch operations, a managed CLI child relaunching itself and reading a file, session resume and HTML export, stdio/HTTP MCP calls, noninteractive approval rejection, RPC approval, model error exits, and preservation of existing credential configuration.

To verify macOS TUI image paste, first copy an image to the host clipboard, then run `DSCODE_TEST_CLIPBOARD_IMAGE=1 node standalone/test/verify.mjs dist/standalone/darwin-arm64`. Windows supports the same opt-in check with PowerShell's `$env:DSCODE_TEST_CLIPBOARD_IMAGE = "1"` and the `windows-x64` artifact directory. This check sends `Ctrl+V` in a PTY and verifies that the local mock model receives an image. It does not replace the clipboard contents and removes the pasted temporary image afterward.

These checks do not replace real provider/OAuth/enterprise proxy testing, and do not cover every TUI shortcut or tool combination.
Acceptance retains temporary directories for inspection; their paths are printed and recorded in `verification.json`.

## Windows 11 preview

Download `dscode-v<version>-windows-x64.zip`, extract it, and run `./dscode.exe` in PowerShell or Windows Terminal. The executable uses `%USERPROFILE%\.dscode` by default. Git and any runtimes needed by your skills/MCP servers remain external tools. To upgrade DSCode, close its running processes before replacing `dscode.exe`; to upgrade bundled tools, run `./dscode.exe --update-bundled-tools`. A tool currently running on Windows can block replacement; the updater keeps it intact and reports how to retry.

On a Windows build/test host:

```powershell
pnpm install --frozen-lockfile
python -m pip install --only-binary=:all: -r standalone/test/requirements-windows.txt
$env:DSCODE_TEST_PYTHON = (python -c "import sys; print(sys.executable)")
pnpm build:standalone --aot --target windows-x64
node --test standalone/test/tools-install.test.mjs
node standalone/test/verify.mjs dist/standalone/aot/windows-x64
```

The runner checks the artifact's platform and hash, copies only `dscode.exe` into a directory containing Chinese characters, spaces, an apostrophe, and brackets, and runs with an isolated user profile and a PATH containing only Windows system commands. It tests TUI/Web continuation, print/JSON/RPC, image and codemode workers, rg/fd, CLI children through both `dscode` and `DSCode.EXE` with a quoted trailing-backslash working directory, parent launch approval, hooks, MCP, and tool upgrades while an executable is running, with retry after exit. Python/Node are provided explicitly to test helpers; the CLI cannot resolve either runtime on PATH.

The `windows-2025` CI runner validates native Windows execution on Windows Server. It does not establish Windows 11 desktop, clipboard, or physical-keyboard acceptance. Before promoting this preview, run the suite on Windows 11 and manually verify Windows Terminal resize, Shift+Tab, Shift+Enter, Ctrl+C cancellation, Chinese input, and clipboard image paste. Cross-compilation alone is not runtime acceptance.

Managed DSCode child commands on Windows accept the bare names `dscode` and `dscode.exe`, case-insensitively, and always relaunch the fixed installation entrypoint. Path arguments retain backslashes, including UNC paths and a trailing backslash inside quotes. The literal parser supports PowerShell's doubled single/double quotes and backtick escapes for literal punctuation/spaces. Variables are never expanded; command substitutions, pipelines, redirects, chaining, and control/Unicode escape expressions are rejected. These aliases keep the existing parent launch approval and child-depth limit. For example, this `exec_command.cmd` starts a child in the selected directory:

```powershell
dscode.exe -C "C:\项目 files\" --no-session -p 'Inspect O''Brien project files'
```

In `--permission auto`, Windows commands use a PowerShell-specific literal classifier. Deletion (`Remove-Item`, `ri`, `del`, `rm`, and related built-in aliases), content clearing/replacement, output-file overwrites, process/service termination, shutdown/restart, and disk/partition changes require the existing destructive-command approval. Names are case-insensitive and may be module-qualified or invoked with `&`. Pipelines, supported control/script blocks, substitutions, and literal `pwsh`/`powershell` command payloads are inspected; comments and quoted data remain data. Literal encoded command payloads are decoded as UTF-16LE without execution.

`Remove-Item`/`Clear-Item` (and their built-in aliases) with explicit `Env:`, `Variable:`, `Alias:`, or `Function:` targets are treated as routine session setup. Names may expand after the fixed provider prefix, as in `Remove-Item "env:$v" -ErrorAction SilentlyContinue`; these commands only change process/session state. Module-qualified provider paths and comma lists of explicit session-provider paths are also supported. Unknown targets, splatted arguments, computed arrays, file/registry targets, and separate destructive commands still require approval.

Known cmdlets with a literal `-WhatIf` or `-WhatIf:$true` preview (including the `-wi` alias) do not require destructive-command approval; disabled/runtime values, quoted flag-like data, and flags after `--` do not grant that exemption. An append to an output file, or `Out-File -NoClobber`/`-NoOverwrite` with an explicitly enabled switch, is treated as routine work. Overwriting redirects are checked independently. Dynamic call operators, runtime `Invoke-Expression`, and PowerShell script/file launches that cannot be inspected literally require approval. `ask` still approves every command, and `full` retains its existing behavior.

This remains a bounded heuristic, like the Unix classifier. Custom alias/function definitions and arbitrary interpreter code are not evaluated, and the classifier is not an OS security boundary. Use `--permission ask` to require approval for every shell tool call. Direct CLI argument parsing is unchanged. Windows acceptance includes noninteractive deny/preview/read checks and RPC deny/allow deletion of an isolated fixture file.

The preview retains standalone's `danger-full-access` default and file credentials. It does not include the experimental native Windows sandbox or its elevated setup commands. Windows ARM64 is outside this target.

## Validation record

2026-09-25 Linux x86_64: built with Bun 1.3.14 targeting `bun-linux-x64-baseline` on glibc 2.34; all 20 offline acceptance checks passed, including both PTY/TUI checks, the embedded WASM image worker, an explorer subagent relaunching the executable, and stdio/HTTP MCP. The executable is 104,560,768 bytes (99.7 MiB) and links only against glibc, libpthread, libdl, and libm. Minimum glibc version and real provider/OAuth paths remain untested.

2026-09-26 macOS arm64: embedded pi's native clipboard helper in the standalone executable. The relocated executable passed the offline acceptance suite and the opt-in PTY image-paste check with a real clipboard image and local mock model. The Linux x86_64 cross-build completed; this change was not rerun on a Linux host.

2026-10-27: Cross-built all three targets with Bun 1.3.14. The Windows x64 executable is approximately 114 MiB; its PE x64 header, SHA-256, and embedded `win32-x64` TUI helper were checked. All 25 standard macOS offline acceptance checks and `pnpm check` passed (1395 Vitest tests passed, one skipped, plus 13 bundled-tool tests and the package smoke check). Windows native/ConPTY, Windows 11 desktop/clipboard, and Linux runtime acceptance were not run in this environment; CI and target-host acceptance remain required.
