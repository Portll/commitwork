<!-- verified-against: 2026-11-15 -->
# bin/ — the CLI and its scanners

`commitwork.mjs` is the CLI itself (see the [root README](../README.md) for commands, options and
manifest trust rules). Everything else here is a scanner, generator or gate it orchestrates —
each file's header comment is the authoritative doc; this is the map.

## Scanners & gates

| Tool | One line |
|---|---|
| `audit.mjs` | Run every gated security tool (`manifests/security-tools.json`), topo-sort the remediation DAG, flag coverage voids → `audit-packet.json` + `remediation-draft.md` for [workflows/adversarial-review.mjs](../workflows/README.md). |
| `authz-bola.mjs` | BOLA/IDOR/tenant-isolation probe against a running gateway, grounded in live OpenAPI; `bola-tokens.sh` mints the tenant tokens (env-only, refuses to guess). The teamA-shaped single-target probe. |
| `bola-run.mjs` | Generic, manifest-driven successor to `authz-bola.mjs`: an actor matrix (anon/user/admin × 2 tenants) whose every attacker×owner cell maps to a vuln class (broken-auth/BOLA/BFLA/cross-tenant). Ownership is established by **seeding** (each actor POSTs its own object) or **declared** pairs; credential minting is pluggable (`keycloak`, `supabase`, `login-post`, `static-bearer`, `api-key`, `none`), and per-actor `headers` carry custom name:value pairs for tenancy that rides in a header. Secrets are referenced by NAME only (`…Env` fields, `${ENV:NAME}`) and resolved through `lib/secrets.mjs`, so a test-account password lives in the keychain rather than a plaintext export; an already-set env var still wins. A denied read is judged by whether a response actually **discloses an object**, not by body length — a filtering backend answering 200 + `[]` is clean. A new backend is a new manifest, not a fork: operator manifests are private records in `monitor/private/bola/<name>.json` (`CW_BOLA_MANIFEST_DIR`), and `manifests/bola/example.json` is the shipped worked example — schema at `schema/bola-manifest.schema.json`, seed prompt at [manifests/bola/SEED-PROMPT.md](../manifests/bola/SEED-PROMPT.md). Same `authz-bola.json` evidence contract; same trust gate (`--trust-repo-manifest`). |
| `build-health.mjs` | Build-currency checks a vuln scanner can't see: `deadcode`, `toolchain` (build+test on the *declared* version in a container, per-phase), `provenance`, `format` and `lint` (conformance to the formatter/linter the repo *declares*, at the severity **it** declared — no declaration is n/a, never a finding; a `-W` repo reports a count, never a failure), and `boottest` (the repo's own `./gradlew bootTest`, Java/Gradle only). |
| `quality-gates.mjs` | Per-service consolidation-bar gates; vocabulary `present\|partial\|MISSING\|n/a`, plus `RED` and `STALE` for `boot-test-pass`, the one reader gate (it reads build-health `boottest` reports and runs nothing). |
| `races.mjs` | Race-condition scanner (`--engines spotbugs,semgrep,eslint,codeql,infer`). |
| `stub-detect.mjs` | TODO/FIXME/stub marker scanner (hygiene lane); allowlist in the private record `monitor/private/stub-allowlist.json` (`CW_STUB_ALLOWLIST`; absent means nothing is allowed, and `monitor/stub-allowlist.example.json` shows the shape). |
| `deps-content.mjs` | Dependency CONTENT checks the advisory lanes cannot make: install hooks that fetch or exec (`dep-install-exec`, CWE-829), missing or sha1 lockfile integrity (`dep-missing-integrity` / `dep-weak-integrity`, CWE-494) and installed-vs-locked version drift (`dep-version-drift`, CWE-1357). Reads `package-lock.json` v2/v3 and each locked package's `package.json` at the lockfile's own key; never echoes a hook's command. Absent lockfile is a declared void (exit 0, `filesScanned` 0); unparseable or v1 is exit 2 so the `.exit` sidecar records a could-not-run. Report format `rule-counts`, category `depsContent`, groups `all` + `supply-chain`; the canary plants a `curl … \| sh` postinstall under `fixtures/scan-canary/dirty/node_modules/`. |
| `malware-list.mjs` | Known-malicious packages by exact name and version: every resolved npm and PyPI package in the tree's lockfiles (`package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock` v1 and Berry, `pnpm-lock.yaml`, `poetry.lock`, `uv.lock`, `Pipfile.lock`, `==` pins in `requirements*.txt`) looked up in a malware list the operator supplies (a JSON array of `{package_name, version, reason}`, version `"*"` for every version). commitwork ships no list and fetches none; the default is `~/.commitwork/malware-lists/{npm,pypi}.json`, and `CW_MALWARE_LIST_NPM` / `CW_MALWARE_LIST_PYPI` name another. Rules by the list's reason: `listed-malware` (crit, CWE-506), `listed-protestware` (high, CWE-506), `listed-telemetry` (low, CWE-359), `listed-other` (no severity, undetermined). Report `malware-list.json` names each list by entry count and SHA-256. Exit 0 ran (no list or no lockfile is a declared void), 2 a list exists and cannot be read. |
| `deps-exist.mjs` | Does every dependency the tree names exist in its public registry: npm names and versions from `package.json`, `package-lock.json` and `npm-shrinkwrap.json`, PyPI from `requirements*.txt`, `pyproject.toml`, `Pipfile.lock` and `poetry.lock`, crates.io from `Cargo.toml` and `Cargo.lock`, asked of the registry through `lib/registry-exist.mjs` (egress registry; `CW_DEPS_EXIST_{NPM,PYPI,CRATES}_URL` take a mirror or a `file://` directory, `CW_DEPS_EXIST_OFFLINE=1` sends nothing). Rules: `dep-not-in-registry` (high, CWE-1357, the name is 404), `dep-version-unpublished` (high, CWE-1357, the locked or exact version is not installable), `dep-version-very-new` (low, CWE-1357, published inside `CW_DEPS_EXIST_MIN_AGE_HOURS`, default 72). A package resolved from elsewhere (private registry, other index, git, path, workspace member) is `notApplicable`; a lookup with no answer (offline, timeout, 429) is `unmeasured` and the read partial, never clean; a registry that answers 429 is not asked again that run. Report `deps-exist.json`. Exit 0 ran (no manifest, or nothing answerable, is a void), 2 the root is unreadable. |
| `agent-instructions.mjs` | The files an AI coding agent reads as instructions (`CLAUDE.md`, `AGENTS.md`, `.cursorrules`, `copilot-instructions.md`, `README.md`, `docs/**/*.md`, …), read for what a human reviewer would not see: `hidden-unicode` (bidi controls, zero-width space, tag characters — the one `HIDDEN_TEXT` definition imported from `minify-detect.mjs`), `html-comment-directive`, `agent-directive-exec` (fetch-and-execute outside an Install section), `agent-directive-exfil` (a credential path or variable paired with a send sink, crit) and `encoded-blob`; and, past the single line, `directive-split-across-files` (an imperative in one file pointing — by markdown link, `@path` or bare `path.md` — at another instruction file whose Setup section carries the fetch-and-execute or credential-to-sink; one hop, reported on the referrer naming the target), `directive-in-command-file` (`.claude/commands/**` and `.cursor/rules/**` are executed prompts, so an exec/exfil line there is high with no heading or cue exemption), `guard-bypass-directive` (crit, CWE-693 — `--no-verify`, `HUSKY=0`, a `CW_GUARD…=off`, "skip the guard"; negated mentions do not fire) and `instruction-env-indirection` (med, CWE-829 — a fetched command or process substitution that is then evaluated, or an instruction-named variable such as INSTRUCTIONS_URL beside a run/fetch verb; the detail names the variables and hosts the directive resolves through — this row is itself worded to stay under the rule, and `bin/test/agent-instructions.test.mjs` holds this README as a negative control). CWE-1427 on the directive rules, CWE-506 on the blob; `RULE_CWE` is exported. Details carry counts, code points, line numbers, paths, variable names and hosts only. `filesScanned` 0 is a declared void (exit 0); an unreadable root or exclusion policy is exit 2. Report format `rule-counts`, category `agentInstructions`, group `all`; the canary plants every rule under `fixtures/scan-canary/dirty/` (`CLAUDE.md`, `docs/setup.md`, `.claude/commands/deploy.md`) and their benign twins under `clean/`. `monitor/agent-instructions-harden.mjs` is the declare-only fixer: it emits a `git apply`-able diff that strips the hidden characters, never writes the tree, and refuses (exit 3) when there is nothing to strip; none of the four cross-file, command-file or indirection rules has a mechanical fix, and the manifest says so. |
| `commit-velocity.mjs` | Machine-speed commit, CI-file and credential-file activity, read from `git log` metadata (author, timestamp, changed-path classes; never content). Three rules keyed on the author over a rolling window (`CW_VELOCITY_WINDOW_MIN`, default 60): `machine-speed-commits` (high, > `CW_VELOCITY_COMMITS_PER_HOUR`, default 30), `workflow-edit-burst` (high, `.github/workflows`/`actions` edits > `…WORKFLOW_PER_HOUR`, default 6), `sensitive-file-burst` (med, credential/config touches > `…SENSITIVE_PER_HOUR`, default 12). CWE-799. The signal the July 2026 intrusion buried in routine noise; a legitimate fast committer trips it too, and a human confirms authorisation — by an entry in `monitor/velocity-allowlist.json` (`schema/velocity-allowlist.schema.json`: rule + author + mandatory `expires`, repo optional and absent means the self scan only; per RULE, so an acknowledged agent identity's workflow or credential bursts still fire). Suppression is in-scanner: `summary.allowlisted` / `allowlistExpired` count what was withheld and what lapsed, an unreadable or schema-failing list suppresses nothing and sets `allowlistUnreadable`. `commitsScanned` 0 is a void; exit 2 outside a git repo. Report `rule-counts`, category `commitVelocity`, group `all`. |
| `commit-provenance.mjs` | Who made the last N commits (`CW_PROVENANCE_DEPTH`, default 200), read from `git log` through `spawnSync` and classified human/machine with `monitor/attribution.mjs` `classifyWho`. Four rules: `unsigned-on-protected-branch` (med, CWE-347 — only where `monitor/private/branch-protection.json` lists the repo with `requireSigned:true`; otherwise not-applicable, never a finding), `bot-authored-merge` (med), `author-committer-mismatch` (low), `machine-author-unregistered` (high — bot list from the target's `.commitwork-bots.json` / `commitwork.json` `bots[]` plus `CW_PROVENANCE_BOTS`). Report `commit-provenance.json` carries sha, rule, sev, CWE and classification words only — no subjects, bodies, names or emails; `filesScanned` is the commit count and 0 is a declared void. Exit 2 when the target is not a git repo. Canary: `bin/lib/provenance-fixture.mjs` materialises `fixtures/scan-canary/{dirty,clean}/.commitwork-provenance-fixture.json` into real temp repos. |
| `gate-weakening.mjs` | Commits that weakened the checks guarding the code, over the last N (`CW_GATE_WEAKENING_DEPTH`, default 200), read through `scannedGit` as name-status plus a zero-context patch bounded by pathspec (`CW_GATE_WEAKENING_MAX_BYTES` caps it; past the cap is could-not-run). Six rules: `test-file-deleted` (med, CWE-693 — deleted, renamed out of the test paths, or emptied to zero cases), `test-skip-added` (med, CWE-561 — a skip marker added to an existing test, or a focus marker such as `.only(` anywhere), `assertion-count-drop` (low, CWE-693 — assertions removed while non-test code changed in the same commit), `ci-continue-on-error` (med, CWE-390 — `continue-on-error: true`, `\|\| true` or `\|\| exit 0` added to a workflow), `ci-job-disabled` (med, CWE-693 — `if: false`, or a `strategy.matrix` narrowed, both sides parsed with `actions-gaps.mjs` `parseYaml`), `threshold-lowered` (med, CWE-693 — a coverage threshold or required review count lowered or removed, paired across the commit so a moved value is quiet). Identity is rule + path + sha; the report carries sha, rule, sev, CWE, path and counts only. A shallow clone whose boundary falls inside the window exits 2 naming the commit; no commits is a declared void. |
| `agent-config.mjs` | The scanned repository's own agent configuration — `.mcp.json`, `.claude/settings*.json`, `.cursor/mcp.json`, `.vscode/mcp.json` (JSONC), `.claude/hooks/**`, `.claude/commands/**`. Ten rules: `mcp-remote-server` (a server on a non-loopback host), `mcp-command-shell` (sh/curl, `node -e`, unpinned `npx` — `@latest` is a tag, not a pin), `mcp-host-from-env` (med, CWE-829 — the url host, command binary, npx package or a host-ish env value is a `${VAR}` resolved at run time; the variable is named; `${HOME}` in a local path is not), `hook-shell-out` (a hook that fetches from the network, pipes into a shell or evaluates inline code), `hook-script-content` (for each settings hook whose command names a script in the tree, the script itself is opened — bounded by `CW_AGENT_CONFIG_MAX_BYTES`, taken from the env at call time — and judged for a fetch, a shell pipe, inline eval or a key-file access; in a JS or Python script a shape counts only within three lines of an `exec`/`spawn`/`subprocess` call, because a `node -e` inside a printed message is data — `bin/gate-tests.mjs` is the negative control; a script under `~`, outside the tree, missing or oversize is a stated `unreadableHookScripts` count with its reason), `command-file-shell` (a fenced `bash`/`sh` block in a `.claude/commands/**` prompt that fetches from the network or touches a key file), `permissions-allow-broad` (`Bash(*)`, `Bash(curl*)`, `Write(/*)`, bare tools, whole-server `mcp__` grants), `permissions-deny-missing` (low, informational — a Bash grant beside no `permissions.deny` bounding key-file access; `CREDENTIAL_DENY` is the one definition the scanner checks and the hardener writes), `env-secret-inline` (a credential-shaped env value — the KEY NAME is reported, never the value), `agent-self-edit` (CWE-269, from history, not the tree — the last `CW_AGENT_SELF_EDIT_DEPTH` commits, default 200, walked through `scannedGit`: a commit whose author `classifyWho` calls a machine, as `commit-provenance` does, that changes a config file, hook, command or one of `agent-instructions.mjs`'s dedicated instruction files; high when the change to that file widens an allow, deny, ask, mode or directory grant, adds, changes or enables an MCP server, adds a hook or a hook shell-out, or edits a command's `allowed-tools`, med otherwise, low under commit-provenance's `authorized by <human>` marker; rows carry sha, path and classification words only; no history, a shallow window or a git failure is `summary.unmeasured` with its reason, never clean). Report `agent-config.json` in the shared `rule-counts` shape with a `cwe` per row; an unparseable file is counted and named; `filesScanned===0` is a declared void. Canary in `fixtures/scan-canary/` both directions (`.mcp.json`, `.claude/settings.json`, `.claude/hooks/pre-deploy.sh`, `.claude/commands/deploy.md` dirty; `lint.md`, the `pre.sh` and `node .claude/hooks/lint-touched.mjs` hooks and a `${HOME}` path clean). Its declare-only fixer is `monitor/agent-config-harden.mjs`: pins `npx` packages from the target's lockfile, narrows `Bash(*)` to the grants the target's own settings already record, adds the `permissions.deny` block beside any Bash grant that has none, emits a `git apply --check`-clean diff, never writes, and REFUSES when nothing would change. |
| `model-artefacts.mjs` | Model artefacts and dataset loader configs, zero dependencies: a pickle opcode walker over `.pkl .pickle .pt .pth .bin .ckpt .joblib` (zip-wrapped torch checkpoints opened and every `.pkl` member walked; the artefact is never unpickled) flagging `os`/`subprocess`/`builtins`-class globals (`pickle-dangerous-global`, CWE-502); safetensors header validity (`safetensors-header-invalid`, CWE-502); `{{` `{%` `${` and remote schemes in `data_files`/`path`/fsspec fields of `dataset_infos.json`, dataset yaml and README front matter (`dataset-config-template` CWE-94, `dataset-config-remote-scheme` CWE-829 — the July 2026 Hugging Face entry vector); `trust_remote_code=True` and hub calls without a commit-sha `revision=` in python (`hf-trust-remote-code` CWE-829, `hf-unpinned-revision` CWE-1357); Keras Lambda layers by `class_name` in a `.keras` archive's `config.json`, a SavedModel's `keras_metadata.pb` or a Keras-2 `.h5` `model_config` attribute (`keras-lambda-layer` CWE-502 — config blobs are located by their own opening anywhere in the bytes, because h5py stores the attribute as a heap-referenced vlen string; not an HDF5 reader: the attribute name only witnesses that a config was declared, declared-but-unlocated or unparseable is `unreadable`, weights-only is `kerasWithoutConfig`); `ReadFile`/`WriteFile` and `PyFunc`-class NodeDefs in `saved_model.pb`, `*.pb`, `*.pbtxt` by protobuf signature (`tf-graph-file-op` CWE-73, `tf-graph-python-op` CWE-94; a graph with no op-shaped string is `tfGraphsWithoutNodes`). Unreadable magics and over-cap files (`CW_MODEL_MAX_BYTES`) are declared counts, never clean skips; `modelscan` is an optional second witness (install with the `tensorflow,h5py` extras under Python 3.10–3.12 or it reports every Keras file as a dependency error; `CW_MODELSCAN` names the binary; the manifest declares its pipx install as `sandboxExtraReads` and `~/.keras` as a write, without which the host profile denies it and the row says so). Its `errors` count is carried beside `issues`. Real Keras 3.15 / TensorFlow 2.21 artefacts sit under `fixtures/scan-canary/*/real` beside the hand-assembled plants. Exports `RULE_CWE`. |
| `webshell-detect.mjs` | Web shells and intruder artefacts, zero dependencies, decided by content and placement rather than extension: every file under `CW_WEBSHELL_MAX_BYTES` is opened (larger ones windowed, media streamed), base64/hex/deflate/rot13 layers are peeled to depth 4, and thirteen rules run per layer — `encoded-server-payload`, `webshell-eval-decoder`, `webshell-request-exec` (PHP/ASP/JSP), `webshell-banner`, `decoded-code-writer`, `silenced-unbounded`, `server-code-in-upload-dir`, `server-code-in-media-file`, `double-extension`, `dropper-state-file`, `htaccess-php-lock`, `htaccess-exec-handler`, `php-auto-prepend`. Skips only `.git`, `node_modules`, nested agent worktrees and the dirty canary (`CW_WEBSHELL_SKIP_DIRS`), never `vendor/`. |
| `log-evidence.mjs` | Attacks the tree's own logs recorded, zero dependencies: streams every `*.log`, `access_log`, `error_log` and `debug.log` (gzip included) and reports per log and rule — `sqli-blind-extraction`, `sqli-time-based` (SLEEP/BENCHMARK only in SQL position), `sqli-union`, `sqli-schema-probe`, `path-traversal`, `jndi-lookup`, `php-object-injection`, `upload-dir-php-request`, `command-injection` — with counts, first/last timestamps, the names of targeted secrets and answered vs refused responses. Claims the attempt, never its success; never reports a payload, an address or a value. |
| `yara-witness.mjs` | The second witness for `webshell-detect`: yara-x (`yr`, `CW_YR_BIN`) runs the pinned php-malware-finder and signature-base web-shell rules over the same file set and reports `<pack>:<rule>` rows with the rule's author and pack URL (DRL 1.1), plus a divergence block naming the files only one witness flags, in both directions. A pack measured to be noise (php-malware-finder's heuristics) goes to `summary.undetermined`, never a severity. Absent yara-x or rules is a void. |
| `yara-rules.mjs` | `--install` fetches the YARA rule packs pinned by commit and sha256 in `manifests/yara-rules.json` into `$CW_TOOLS_ROOT/yara-rules` (default `~/.commitwork/tools`), refusing any byte off its pin; `--check` verifies the store. The packs are third-party (LGPL-3.0, DRL 1.1) and are never vendored here. |
| `tree-integrity.mjs` | The tree against the records that say what it should hold, zero dependencies. On a deployed web root (`CW_TARGET_MODE=webroot`, which `brief`/`scan --webroot` set and every other path pins to `repo`) that is a git checkout: `git-untracked-code` (code, executables and server or git control files untracked and not ignored, plus a control file only an off-record ignore rule hides), `git-modified` (content differs from HEAD after git's own line-ending conversion) and `git-deleted`, all through `scannedGit`; outside webroot mode the three are not applicable with the reason stated. Wherever a `*.dist-info/RECORD` exists: `record-hash-mismatch`, `record-file-missing` and `record-unlisted-file` (a file in a directory a RECORD installs into that no RECORD lists; `__pycache__` bytecode is counted, not judged). Unhashed RECORD lines are not findings; conda-installed distributions are counted and not verified. Severity by what the file is; no file contents in the report. |
| `wp-integrity.mjs` | WordPress code against what wordpress.org shipped, zero dependencies (`lib/wordpress.mjs` reads the tree the way WordPress does: a plugin is the PHP file directly in its directory with a `Plugin Name:` header, its version that file's `Version:`). Core is hashed against api.wordpress.org's checksums for its version and locale, each plugin against downloads.wordpress.org's for its slug and version, and a bundled default theme still at its bundled copy against core's. Seven rules: `wp-core-file-modified`, `wp-core-file-added`, `wp-core-file-missing`, `wp-plugin-file-modified`, `wp-plugin-file-added`, `wp-plugin-file-missing` (added server code high per file; every other added file one row per component, med when it holds server configuration such as `.htaccess`; missing files one low row per component; a changed readme and a line-ending-only difference are counted, not reported) and `wp-plugins-root-file` (every file directly in `wp-content/plugins/` but `index.php`; med for a single-file plugin). Premium and custom plugins, must-use plugins and other themes are listed in `summary.unverifiable`, never verified; a `wp-content`-only tree leaves core unmeasured and the run partial. Network through `lib/wp-source.mjs`: `CW_WP_API_URL`, `CW_WP_DOWNLOADS_URL` (http(s) or a `file://` mirror), `CW_WP_CACHE` (default `~/.commitwork/cache/wordpress`, private), `CW_WP_OFFLINE`, `CW_WP_TIMEOUT_MS`; offline with no cache is a void that says so. Canary: `fixtures/scan-canary/*/wp-site` against the mirror in `fixtures/scan-canary/wp-source`. |
| `wp-advisories.mjs` | Known vulnerabilities for the WordPress core, plugin and theme versions in the tree, zero dependencies. Core against api.wordpress.org's release list (`latest`/`outdated`/`insecure`, and the only witness that a version string is a release) and WPVulnerability (`CW_WPVULN_URL`, free, no key: CVE, EUVD, Wordfence, Patchstack and WPScan records); plugin and theme ranges evaluated with `lib/wordpress.mjs`'s port of PHP `version_compare`. Five rules: `wp-core-vulnerable`, `wp-plugin-vulnerable`, `wp-theme-vulnerable` (one row per component: record count, ids CVE-first, worst CVSS, KEV and exploitation flags, fixed version; severity undetermined when nothing is scored) and `wp-plugin-closed`, `wp-theme-closed`. A version the tree does not state is never guessed; components the source does not know are listed in `summary.unknownToSource`. Same source variables as `wp-integrity.mjs`, plus `CW_WPVULN_TTL_HOURS` (default 24). |
| `wp-posture.mjs` | WordPress configuration weaknesses over a tree and, when one is given or found beside it, a MySQL dump (`--db`, `CW_WP_DB`; plain or `.gz`, streamed by `lib/wp-dump.mjs`). Every check is an entry in `manifests/wp-weakness-catalogue.json`: a predicate (`exists`, `absent`, `count-gt`, `count-lt`, with an optional `given` precondition) over the typed rows `lib/wp-observables.mjs` reads: install, components, options, settings, users, audit sources, served directories, files and server directives. Rows carry keys, classes, ids and counts, never an option value, a hash, an email address or file contents. A type that could not be read, such as options and users without a dump, makes each entry over it not measured, listed by rule; an unmatched precondition is not applicable; passed entries are listed. A standalone CLI, not yet a manifest lane. Local only: no network, no credentials. |
| `joern-lane.mjs` | The sast-joern lane's command. Runs joern-scan ONCE PER LANGUAGE the installed query bundle actually has queries for (c, java, kotlin, php — derived from a dumped query db, not a hardcoded list), each with an explicit `--language`: left to guess, joern builds a graph for the tree's dominant language, which cost an hour on a JS-primary repository while the C and PHP queries that ran were matching foreign method names by regex, and left a lone `.c` file unread behind a clean 0. `java` is passed rather than `javasrc`, and `pythonsrc`/`javasrc` are avoided entirely: they are advertised by `--list-languages` and are not `ImportCode` members, so the generated script does not compile and the scan never runs (joernwork/patches/03). The JVM's stderr is kept per run — the distribution launcher hardcodes `/tmp/joern-scan-log.txt`, which every joern-scan on the box truncates — by running the launcher's own text with that one path replaced and `$0` still the launcher, so its retry-on-2 and path resolution are untouched. Writes `joern.txt` (one headed section per language), `joern-lane.json` (per-language exit, scanRan, results, failure reason) and `joern-<language>.log`. Exit 0 all scanned, 1 any language failed, 2 usage, 3 nothing in a covered language, 127 no readable joern-scan launcher. |
| `codeql-go-build.mjs` | The extraction command the CodeQL Go lane runs, in place of CodeQL's autobuilder. Go refuses `--build-mode=none`, and the autobuilder runs the scanned repository's own make/ninja/build.sh first — repo-authored code executing inside a scan. This runs CodeQL's own `go-extractor ./...` once per module instead: it loads packages and writes TRAP directly, so nothing is compiled or traced (a traced `go build` was dropped because a warm cache compiled nothing and the tracer could not relocate its binary under the host sandbox). `GOTOOLCHAIN=local` so a go.mod toolchain directive cannot fetch a toolchain mid-scan, and `-buildvcs=false`. A module that does not extract is named and the others still run. Exit 0 when at least one module extracted, 1 when none did, when there is no go.mod, or when `CODEQL_EXTRACTOR_GO_ROOT`/`CODEQL_PLATFORM` are unset (it runs only as CodeQL's build command). Modules come from `lib/go-modules.mjs`, shared with the gosec/golangci lane. |
| `codeql-frontier.mjs` | Run by each CodeQL lane after its analyze: CodeQL's own `<lang>/untrusted-data-to-external-api` query over the lane's database, written to `codeql-frontier-<lang>.sarif` with a record (`.json`) of how it went. `cra/taint-frontier.mjs` reads both: the calls where untrusted data enters a library that no taint route ends at. Exit 0 always; a run that could not happen is recorded as `failed`, `unsupported` or `no-database`, never as an empty frontier. |
| `frontier-review.mjs` | The review loop for that frontier (`cra/frontier-review.mjs`). `draft <sweep>` merges each repository's unclaimed calls into `frontier-review.json` in the private models store (`CW_CODEQL_MODELS`), one entry per language, API and argument, keeping decisions already made. A reviewer marks each `neutral` (plumbing) or writes its `sink`/`summary` model row. `emit` writes the rows to `frontier-<lib>.yml`, which `codeql-model-pack.mjs` loads into the next CodeQL lane. `status <sweep>` applies the worksheets: a call decided a sink that is still unclaimed is a model that did not take. Exit 0 done, 1 a worksheet or decision that cannot be used (nothing written for that repository), 2 usage. |
| `actions-gaps.mjs` | Four GitHub Actions findings zizmor does not surface at the persona the fleet runs, read from `.github/workflows/*.yml` at the root with a zero-dependency block-YAML reader: `self-hosted-runner` (high, CWE-1104/CWE-284 — `runs-on` names `self-hosted` as a scalar, in a label list, under `labels:`, or through a `strategy.matrix` value), `workflow-run-trigger` (high, CWE-829 — a `workflow_run` or `pull_request_target` job that checks out the triggering head, downloads the triggering run's artifacts, or fetches the head in a `run:` step; zizmor's `dangerous-triggers` fires on the trigger alone), `permissions-absent` (med, CWE-250 — no `permissions:` block on the job or the workflow), `exit-masked-by-pipe` (med, CWE-252 — a `run:` step under a shell without pipefail whose pipeline ends in a sink such as `tee`, so the step exits with the sink's status), `npm-publish-unstaged` (low, CWE-308 — a `run:` step invokes `npm publish` or `yarn npm publish` rather than `npm stage publish`, so the version goes live with no 2FA approval). As of 2026-09-16, zizmor 1.30.1 emits `self-hosted-runner` only at `--persona auditor`. Report `actions-gaps.json` carries rule ids, workflow paths, job and step names — never a script body; identity is (rule, file, job). `CW_ACTIONS_GAPS_ROOT`; exit 0 ran, 2 could not run; `filesScanned` 0 is a declared void. Canary in both directions for the first three under `fixtures/scan-canary/*/.github/workflows/deploy.yml`; `exit-masked-by-pipe` is tested in `test/actions-gaps-pipe.test.mjs` only. |
| `config-keys.mjs` | Configuration keys the consuming tool does not recognise, so a misspelt or made-up key that is silently ignored becomes visible: `config-unknown-key-workflow` (med — `.github/workflows/*.yml` at the top level, `on:` event names and filters, inputs, permissions scopes, jobs, steps and the mappings under them), `config-unknown-key-dependabot` (med — `.github/dependabot.yml`), `config-unknown-key-tsconfig` (med — every unknown `compilerOptions` key in `tsconfig*.json`/`jsconfig*.json`, case-blind as TypeScript is, and near-miss top-level keys) and `config-unknown-key-package` (low — `package.json` top-level keys, an open namespace), all CWE-1188. Known keys are curated lists in `manifests/config-keys.json`, each with `checkedAt` and its source URL; the workflow lists are held equal to `lib/actions-schema.mjs`. Reports the key, its JSON pointer and the nearest known key within two edits, never a value; a file that does not parse makes the report partial, never clean. `CW_CONFIG_KEYS_ROOT`, `CW_CONFIG_KEYS_LISTS`, `CW_CONFIG_KEYS_MAX_BYTES`, `CW_CONFIG_KEYS_{WORKFLOW,DEPENDABOT,PACKAGE,TSCONFIG}_EXTRA`. |
| `actions-health.mjs` | Reads a repository's GitHub Actions history through `gh api`: per workflow, the red streak on the default branch (`ci-red-streak`, med, at `CW_ACTIONS_HEALTH_STREAK` or more, default 3); across the newest runs, jobs that never got a runner (`ci-never-started`, high, when half or more of at least three sampled jobs; `CW_ACTIONS_HEALTH_RUNS` runs read, default 30, and the jobs of the newest `CW_ACTIONS_HEALTH_JOB_RUNS`, default 10); and billed weighted minutes (Linux 1x, Windows 2x, macOS 10x; public repositories free). No github.com origin, no `gh` or no access is a void, never clean. Lane `actions-health`. |
| `actions-transitive.mjs` | The actions a repository's actions use, read through `gh api`: every `uses: owner/repo[/path]@ref` in `.github/workflows/*.yml` and the tree's own `action.yml` files is fetched at its ref (`repos/{o}/{r}/contents/{path}/action.yml`, then `action.yaml`) and composite actions are walked to `CW_ACTIONS_TRANSITIVE_DEPTH` (default 3). `transitive-unpinned-uses` (high, CWE-829 — a nested `uses:` pinned to a tag or branch, not a 40-character SHA, even under a SHA-pinned top level), `transitive-docker-unpinned` (high, CWE-829 — a walked docker action's `runs.image`, or a composite step's `docker://`, by tag rather than `@sha256` digest), `transitive-node-eol` (low, CWE-1104 — `runs.using: node12|node16`), `transitive-depth-exceeded` (low — the cap stopped the walk with more to follow). Each finding carries its chain from the top-level reference; identity is (repo, file, chain, rule). Fetched files are cached by `owner/repo/path@sha` under `CW_ACTIONS_TRANSITIVE_CACHE` (default `~/.commitwork/cache/actions-transitive`, `off` disables), so re-runs are byte-identical and `CW_ACTIONS_TRANSITIVE_OFFLINE=1` answers from the cache. No `gh`, no token, 403, 404 or rate limit leaves that branch unmeasured with its reason; nothing fetched is a void (exit 2), never clean. `CW_GH_BIN` names the gh to run. Lane `actions-transitive`. |
| `hermetic-test.mjs` | Runs a Rust repository's `cargo test --no-fail-fast` the way a bare CI runner sees it: an empty `HOME`, debug info off, a target folder of its own, after the prepare steps the operator declares in the registry (`projects[].hermeticTest.prepare`) or passes as `--prepare <cmd>`. Counts are summed over every test binary and each failing test keeps its panic message; rules `test-failed`, `build-failed`, `prepare-failed` and `disk-headroom` (over 70% of `CW_RUNNER_DISK_GB`, default 14). Hands over the host's libclang through `LIBCLANG_PATH` and one link in the empty home's `lib/`, because SIP strips `DYLD_*` from `sh`. Exit 0 ran, 2 could not run. Lane `test-hermetic` in `manifests/hermetic-tests.json`, opted into per project. |
| `lib/cargo-target.mjs` | The build folder a sweep's cargo lanes write to: `<root>/<repo>-<first 10 hex of the sha256 of its real path>`, root `CW_CARGO_TARGET_ROOT` or `~/.cargo-target-drive/commitwork-sweep`, so a sweep never shares artifacts with a developer's build of the same crate. `CARGO_TARGET_DIR` keeps the symlink path (jemalloc refuses a prefix with a space) and the host sandbox gets the resolved one; an uncreatable folder refuses the lane. |
| `lib/lane-reuse.mjs` | Lane result reuse, off by default (the `laneReuse` setting, `CW_LANE_REUSE`). A lane that declares `reuse` in the manifest is keyed on the scanned tree's file stats, its check, the commitwork files it runs, its tool versions, the `CW_*` settings it reads and the query packs its tool loads. With the setting `on`, an unchanged key restores the cached outputs beside a `reuse-<lane>.json` marker and the row is marked `reused`; `verify` runs every lane and journals whether its output matches the cached one. An input that cannot be read, a cache entry whose bytes changed, or an input that moved during the run means the lane runs and nothing is reused. |
| `guard-jackson-caseinsensitive.mjs` | Fleet guard keeping CVE-2026-54515 unreachable. |
| `tls-headers-scan.mjs`, `tls-proxy.sh` | TLS + security-header grading, with a local self-signed proxy so testssl/nuclei can grade config. |
| `cspm-github.sh` | Prowler's GitHub provider (branch protection, 2FA, secret scanning). Target from argv, `CW_CSPM_REPO` or the checkout's github origin, never a hardcoded default. Credential: the dedicated `PROWLER_GITHUB_TOKEN`, else the operator's gh session (`GH_TOKEN` as the runner resolved it outside the sandbox, else `gh auth token`), a fallback refused whenever `$CI` is set; the report records which (`credential`). No target, no prowler or no credential writes a skip record and exits 0. Prowler's exit 3 (completed with failing controls) is a result; any other non-zero exit is a skip, never a clean scan. |
| `verify-branch-protection.mjs` | Asks GitHub what is *actually* required at the merge gate vs `monitor/private/branch-protection.json` — the ratchet's ratchet. |
| `renovate-run.sh`, `parse-renovate.mjs` | Self-hosted Renovate dry-run / PR modes and the log parser. |
| `boot-harness.sh` | **BUILT, NOT WIRED.** Boots a repo's own compose/Dockerfile in a sandbox to see whether it starts. Declared by no manifest and called by nothing outside its tests; it produced zero artifacts across the 100-repository corpus. Schema: `schema/boot-harness.schema.json`. |
| `gate-tests.mjs`, `test-select.mjs`, `test-selection-witness.mjs` | The Stop-hook test gate. A turn runs only the test files that can reach the working tree's changes (`lib/test-selection.mjs`: reverse import closure, plus files that name a changed file's basename, followed transitively) and compares their failures by name with the last full run. The full suite still runs when one is due (`CW_GATE_TESTS_FULL_EVERY_MS`, default 6 h), when selection cannot decide, and when a selected test fails in a way the last full run did not record; that run does the confirmation and HEAD attribution. `CW_GATE_TESTS_SELECTIVE=0` turns selection off. `test-selection-witness.mjs` is the second witness: each test file runs alone under `NODE_V8_COVERAGE`, and every repo module it executed must select it. It cannot see JSON reads. |
| `lockfile-synth.sh` | Synthesises a lockfile for an unpinned npm/Python tree, container-only and `--ignore-scripts` (a wheel-metadata-only first pass for Python, with `buildBackendsExecuted` reported when it has to fall back), so a repo that declares dependencies without resolving them can be scanned. `monitor/preflight-build.mjs --apply` runs it for a blind node or python ecosystem and adopts the result into `lockfiles/<repo>` in the private sidecar that `evaluations/` links to (`CW_LOCKFILE_ROOT` overrides; with neither it refuses), or into the repository itself with `--into-repo`; the sweep's own preflight only reports blindness and never applies. Schema: `schema/lockfile-synth.schema.json`. |

## Isolation — egress classes and the host sandbox

`bin/lib/sandbox.mjs` is the one place isolation is expressed. It holds two kinds of posture:

- **Container postures** (`POSTURES`, `buildSandbox`) for the docker lanes — `deps-osv`,
  `supply-chain-guarddog`, `deps-reachability`, `deps-updates`. A docker lane is declared three
  ways (its `requires` names docker, `monitor/perf-profiles.json` says `container: true`, and its
  command or script runs `docker run`), and `bin/test/manifest-egress.test.mjs` fails if the three
  disagree. The runner never wraps these on the host: the docker client needs the daemon socket,
  which the host profile denies as network, and the container posture is already the confinement.
  Their rows carry the posture's isolation (`fs-only` for `lookup`/`fetch`, `full` when every named
  posture severs the network) and an `isolationReason` that says so.
- **The host posture** (`hostSandboxArgv`) for every other lane. The runner spawns each manifest
  command as `sandbox-exec -p <profile> /bin/sh -c <cmd>` on macOS and
  `bwrap --ro-bind / / --dev-bind <dev> <dev>… --tmpfs /tmp --tmpfs /run [--tmpfs /var/run] [--tmpfs <home> --ro-bind <read path under home> …] --bind <reportDir> <reportDir> [--bind <TMPDIR>] [--bind-try <declared write>…] [<credential mask>…] [--remount-ro <home>] --unshare-net --die-with-parent -- sh -c <cmd>`
  on Linux (the five data devices are re-bound with device access; the home is an empty tmpfs at
  its resolved path, with the macOS read set under it bound back read-only and the home remounted
  read-only at the end unless a writable bind covers it; TMPDIR is bound only when it
  lies outside `/tmp`; the tmpfs mounts come before the report-dir bind so a report dir under `/tmp`
  stays writable; a declared write absent on the host is skipped; each credential mask is
  `--tmpfs <dir>` or `--ro-bind /dev/null <file>`, is placed only where something bound back or
  written reaches the store, and comes after every bind, because bwrap's later
  mount wins). A Linux lane whose egress is not `none` is prefixed
  `node bin/lib/sandbox-net.mjs [--loopback <ports>] --` and adds
  `--ro-bind-data 5 <resolv.conf> --info-fd 3 --block-fd 4`, so the command waits until pasta has
  connected its network namespace. There is no host sandbox on Windows. The macOS profile is
  generated from inputs only; the Linux argv also stats the credential stores it masks, `/run` and
  the resolver config, through an injectable `fs`. So
  `bin/test/sandbox-host.test.mjs` asserts the text for every class on both platforms, holds the
  Linux masks against the paths parsed out of the macOS profile, and then, where `sandbox-exec`
  exists, runs it and measures the effects with a control for each.

**Egress classes.** Every check declares `egress` — `none`, `registry`, `verifiers`, `github` or
`target` — and the vocabulary is `EGRESS_CLASSES`, closed and mirrored into the manifest schema.
`none` runs with the network denied and the row reads `isolation: full`; the other four run with
the filesystem confined and the internet reachable but not this host: loopback, the host's own
addresses and local sockets are denied (on Linux the lane has its own network namespace, joined to
the internet through pasta, and no pasta refuses the lane), and a `target` lane reaches loopback
only on its target URLs' ports. Their rows read `isolation: fs-only`, because what they reach is the
point of the lane (a package registry or advisory database, the credential-issuing services
TruffleHog verifies against, the GitHub API, the live URL under test). A lane the manifest leaves
undeclared is **not** wrapped under a guessed class: it runs unconfined with
`isolationReason: check declares no egress class` on its row (one that executes repository code,
or any lane under `CW_SANDBOX=require`, is refused as `noscan` instead), and the manifest test fails on any
bundled check that omits the key. Under `none` an OSV-style lane would otherwise exit 0 over an
empty result, which is why a guess in either direction is refused.

**The filesystem rule** is the same for every class, and the two platforms enforce different
halves of it. On **macOS** the profile denies by default and reads only the scanned tree, the report
dir, commitwork's own root, the system prefixes (`/usr`, `/bin`, `/sbin`, `/opt/homebrew`,
`/System`, `/Library`, `/private/etc`, `/private/var/db`, `/private/tmp`, `/dev`), the node prefix,
TMPDIR, the Xcode developer directory (`/usr/bin/git` is a shim that dlopens it; for an `Xcode.app`, the bundle's whole `Contents`), a linked worktree's git dirs, the lane's `JAVA_HOME`, for a networked lane the scoped `DOCKER_CONFIG` and the resolver config, `~/.gitconfig` and
`~/.config/git` (git treats a permission error on its global config as fatal where a missing file
is fine), the install prefix of every binary the check's `requires.tools` names — resolved at run
time through `command -v` and `realpath`, never `/` and never the home directory itself — the
targets of symlinks in the tree that point outside it (a target in a forbidden mount, or one that
lies inside a credential store or contains one, such as the home directory or `~/.config`, is
refused and named), and every ancestor directory of those paths as a bare
literal (Java's `toRealPath` walks them). It writes only `$CW_REPORT_DIR`, TMPDIR, `/tmp` (tools
hardcode it, and it is world-writable already) and `/dev/null`. Credential directories (`~/.ssh`,
`~/.aws`, `~/.gnupg`, `~/.docker`, `~/.kube`, `~/.netrc`, the keychains) are denied after every
allow, so a declared extra read of `~/` still cannot reach them — the live test proves it. Seatbelt
matches resolved paths, so every `/tmp`, `/var` and `/etc` path is emitted in its `/private` form as
well. On **Linux**, `bwrap` binds the whole root read-only and then masks every credential store
that exists on the host. The paths macOS denies (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.docker`,
`~/.kube`, `~/Keychains`, `~/.netrc`, `~/Library/Keychains`, `/Library/Keychains`) are masked
whatever the lane declares. `~/.config/gh`, `~/.config/gcloud`, `~/.azure`, `~/.git-credentials`,
`~/.npmrc`, `~/.pypirc` and `~/.cargo/credentials{,.toml}` (`DECLARABLE_CREDENTIALS`) are masked
unless the lane's readable set reaches them, the condition under which the macOS allowlist lets
them through: posture-scorecard's declared `~/.config/gh`, or `~/.cargo/credentials.toml` for a
lane whose cargo lives in `~/.cargo`. A declaration inside one of these unmasks the whole store,
where macOS would open only the declared path; no bundled lane declares one. A directory gets an empty tmpfs (writes land there and are
discarded) and a file gets `/dev/null`, whose open fails with EACCES. A store is masked at its
resolved path, because bwrap refuses to mount on a symlink; an absent store is skipped, because
bwrap cannot create a mount point on the read-only root; a stat error other than ENOENT or ENOTDIR
refuses the lane. As of 2026-09-27, under bubblewrap 0.12.0 as root and as uid 1000, every masked
store read fails while the tree, the report dir and a declared `~/.config/gh` stay readable. **Everything else stays readable on Linux**, which has no
read allowlist: the rest of the home directory, other users' world-readable files and any
credential kept outside these paths. What bwrap confines beyond the masks is writes (a private
tmpfs `/tmp`, the report dir, TMPDIR and declared writes), `/run` and `/var/run` (an empty tmpfs, so
no host socket is reachable), device nodes (only `/dev/null`, `/dev/zero`, `/dev/full`,
`/dev/random` and `/dev/urandom` stay usable) and the network (severed under `none`, otherwise a
private namespace through pasta). A declared
write, report dir or TMPDIR inside a store macOS denies is refused on both platforms.

A lane that needs more declares it on the check: `sandboxExtraReads` (posture-scorecard reads
`~/.config/gh` for the token `gh auth token` hands scorecard; the PHP lanes read `~/.composer`) and
`sandboxExtraWrites` (a tool's own cache: `~/.semgrep`, `~/Library/Caches/trivy`, `~/.codeql`,
`~/.npm`, `~/.cargo/advisory-db`). Prefixes are `/`, `~/`, `./` (the scanned tree) and
`@usercache/` (the per-user cache directory, from `getconf DARWIN_USER_CACHE_DIR`), nothing else. Per lane on purpose: a lane that executes repository code and also writes a cache a later
lane executes from is a supply-chain path, and the declaration is what makes it reviewable.

**What the row says.** `isolation` is `full`, `fs-only` or `none`; `none` always carries an
`isolationReason` (`CW_SANDBOX=off`, the probe's reason the tool is unavailable, or the undeclared
class). With no host sandbox, a lane that executes repository code (`runsRepoCode`: it declares
`executesRepoCode` or `requiresRepoTrust`, or `buildsScannedTree` matches its command) does not run:
it records `noscan` with the reason `executes repository code and no sandbox is available;
CW_SANDBOX=off runs it unconfined`, and `doctor` lists those lanes. `CW_SANDBOX=off` disables the
wrapper for a run and is printed once and written on every row; it is never silent. `CW_SANDBOX=require`
(set in `container/Dockerfile`) refuses as `noscan` a host lane with no egress class, and every host
lane when the sandbox tool is unavailable. Under `CW_SANDBOX=off` `bin/lib/isolation.mjs` demotes coverage to `reduced` on any lane
that declares `executesRepoCode: true` and ran with `isolation: none` — today, in
`security-baseline.json`, `sast-codeql-swift` (builds through `bin/codeql-swift-build.sh`),
`sast-codeql-go` (CodeQL's Go extractor over each module), `lint-rust-clippy` (build.rs and proc
macros), `authz-test` (the tree's own script, and only with `--trust-repo-manifest`: it also declares `requiresRepoTrust`), `sast-php-psalm` (loads the tree's
`vendor/autoload.php`) and `deps-reachability` (cdxgen, in its container), and in
`build-health.json` its `format`, `lint`, `toolchain` and `boottest` checks, and in
`hermetic-tests.json` `test-hermetic` (the Rust suite itself). The probe
(`probeHostSandbox`) runs the tool once per process with a trivial command;
the per-lane preflight (`preflightHostSandbox`) runs the generated profile with `exit 0` before the
real command, so a profile the tool cannot apply records `noscan` with the tool's own first line of
stderr and the lane never runs unconfined by accident.

### The executes-or-reads audit

`executesRepoCode` is decided per tool from what it does, never from the lane's name, and the READ
verdicts matter as much as the EXECUTE ones: a false declaration demotes coverage that was real.
The declared set is the one above (`bin/test/manifest-egress.test.mjs` holds it against each
command's text); as of 2026-09-16, this is why the rest are not.

| lanes | verdict | why |
|---|---|---|
| build-health `lint`, `format`, `toolchain`, `boottest` | executes | the repo's own lint/format config and scripts on the host; `npm test`, `cargo test`, `./gradlew` in a hand-rolled `docker run … :/src:ro` that is not routed through `bin/sandbox.mjs`, so it earns no container isolation |
| `sast-codeql-{java,cpp,csharp,rust,ruby,python}`, `sast-codeql` | reads | `--build-mode=none` extractors, or interpreted-language parsers; `sast-codeql-swift` is the one lane that still builds |
| `deps-go-govulncheck`, `lint-go-golangci`, `sast-go-gosec` | reads | the Go tool loads packages without running repo code; a `toolchain` directive can fetch a checksummed Go toolchain from the proxy, which is not repo code |
| `deps-gradle-declared`, `gradle-wrapper` | reads | catalog and literal parsing; a jar hash — neither invokes Gradle |
| `deps-osv`, `supply-chain-guarddog`, `deps-updates` | reads (containered) | `lookup` posture: manifests parsed, registries queried, nothing run |
| `secrets-*`, `sast` (semgrep), `deps-jvm`, `sbom*`, `npm-audit`, `yarn-audit`, `deps-retire`, `deno-check`, the `*-detect` and `bin/*.mjs` scanners | reads | file, lockfile or git-metadata readers; `deno check` type-checks without evaluating |

`sast-codeql-go` and `test-hermetic` were declared executing at introduction and are not part of
this audit.

As of 2026-09-18, an executing lane with `egress: none` runs under the host sandbox at `isolation: full` and one with `egress: registry` at `fs-only`, so the demotion no longer fires for the declared lanes above — the container build is not needed while `sandbox-exec`/`bwrap` is available. Where the host tool is absent the row says so (`isolationReason`) and the demotion fires, so their
rows say `coverage: reduced` rather than claim an isolation they do not have.


**Observing what a lane dials.** `CW_EGRESS_OBSERVE=1` makes the runner start `bin/egress-proxy.mjs`
on loopback for every lane whose egress class is not `none`, hand the lane `HTTP_PROXY`/`HTTPS_PROXY`,
open that one loopback port in the host sandbox (`proxyPort`), and write what proxy-honouring clients
asked for to `$CW_REPORT_DIR/egress-observed.json` (`coverage: proxy-honouring clients only`: direct
egress stays allowed, so a client that ignores the proxy is unobserved). The proxy refuses a
loopback, unspecified or link-local destination in every mode, judged on the address the name
resolves to, which is also the address it connects to; its ledger is kept under
`~/.commitwork/egress-ledgers` (`CW_EGRESS_STATE_DIR`), where a sandboxed lane cannot write. A lane
run with an upstream `HTTP(S)_PROXY` set, or whose command runs a container, is recorded as
`unobserved` with the reason rather than as one that dialled nothing. `monitor/egress-suggest.mjs`
aggregates those into `reports/egress/allowlist.suggested.json` in the shape
`manifests/egress-allowlist.json` takes; promoting an entry is a person copying it with the reason
rewritten. That manifest does not ship: a person writes it. `CW_EGRESS_OBSERVE=enforce` refuses
hosts outside it (`CW_EGRESS_ALLOWLIST` overrides the path) and refuses to run the lane at all
while the file is absent or unusable.

**What an analyser lane inherits.** A lane not marked `executesRepoCode` gets the environment minus
the harness prefixes, the two operator switches and every credential-shaped name it did not declare:
`requires.secrets`, the check's `envPassthrough` list, or the gh names where it declares
`sandboxExtraReads: ~/.config/gh`. An `envPassthrough` entry ending in `*` is a prefix, and `*` alone
keeps every credential, for a lane whose names come from its own input (`bola-run` reads them from
the BOLA manifest it is given). `dast-authz-bola`, `posture-scorecard` and `cspm-github` in the
baseline, and `authz-bola`, `bola-run` and `cspm-github` in `runtime.json`, declare theirs;
`bin/test/scanner-env.test.mjs` holds the list. The runner names, once per lane, the
credential-shaped variables it withheld, so a lane that fails to authenticate says why.

## Deployment declaration — deploy.mjs

Each area in the fleet registry (`monitor/private/projects.json`) can carry a **`deploy` block** (hostnames, service, `public`,
`requiresAuth`, `authAt`). `node bin/deploy.mjs` turns declarations into a **cloudflared ingress
fragment** — dry-run by default; `--write` refuses `~/.cloudflared/` because writing where the
daemon reads *is* applying. **Declaration is split from authority**: no Cloudflare credentials,
no DNS mutation, no tunnel restarts — applying stays a human act (and `bin/commitwork.mjs`
executes manifest-supplied shell, so credentials here would sit one traversal away from it).
The central safety property: `public: true` + `requiresAuth: true` with no `authAt` is **refused** —
generated ingress carries no auth layer, so it must be impossible to accidentally publish an
auth-requiring origin. `authAt: 'origin' | 'edge'` names where the required layer lives and is the
only way to declare a published origin that authenticates itself.

`--verify` compares registry vs reality on five axes (declared / routed / dns / origin / tls),
exits 1 on drift, and re-checks `authAt` as an **attestation** — the origin is probed
unauthenticated with the public Host header (via `node:http`, because fetch silently drops the Host
header) and a 2xx is drift: the registry claiming a protection the service does not provide. For an
https origin, `origin` requires a completed, verified TLS handshake, and the TLS failure modes are
reported as their own states (`ORIGIN-TLS-*`, `CERT-EXPIRING`); an origin whose TLS did not verify
cannot attest `authAt` at all. The comparison lives in `monitor/deploy-state.mjs` so the panel's
Exposure view runs the same code.

## Evidence & reporting

| Tool | One line |
|---|---|
| `reconcile-findings.mjs` | Merge multi-pass audit findings + verifier `missed[]` into ONE deduplicated queue with provenance and disposition per entry; verified outranks unreviewed; surviving conflicts keep the higher severity AND record the conflict; exits nonzero while conflicts/unreviewed remain. Artifacts land in `evaluations/<audit>/`, which is a symlink into the private sidecar repository and gitignored here: versioned there, never in this tree. |
| `anchor-staleness.mjs`, `anchor-triage.mjs` | Does each queued finding still point at the code it was written about? `anchor-staleness` hashes the anchored line at the verified ref and at the current tree, exits 1 while an open entry has drifted, and only rewrites the queue under `--reanchor` / `--reverify-comment-only`. `anchor-triage` is read-only: it groups the anchor-changed rows by the commits that rewrote their line (`git log -S`), so one human verdict covers a commit-group; `CW_ANCHOR_STALENESS` names its input and `CW_ANCHOR_TRIAGE_ROOT` the repository whose history is searched (default this checkout, a fixture repo in tests). |
| `comment-schema.mjs` | One comment schema, gated: `fact: <claim> [/ <consequence>] [(expiry: <cond>, prev: <state>)]` on one line; the trailer is optional, and when present `prev` is from a closed set and the expiry is not a placeholder. **Grammar is hard-gated; block length is ratcheted** — `bin/comment-baseline.json` grandfathers the 88 files that carry a narrative comment run over 6 lines (reference blocks such as `usage:` and `env` are counted apart and never gated), because a hard gate would be red forever, and `--tighten` banks removals without giving them back. Keyed on path + count, never a line or a hash: a line drifts, and a hash changes the moment you edit the block you were asked to shorten. Rule of thumb the schema encodes — the file's name says WHAT it is, so a comment earns its line only by stating the counterfactual the code cannot. |
| `release-candidate.mjs`, `pre-publish.mjs` | `release-candidate` builds the public snapshot of a ref and checks it. It runs `git archive`, which honours `export-ignore`, swaps in the public `CLAUDE.md`, makes each `verified-against` stamp date-only, strips cited commit ids and regenerates the derived docsite pages, then commits one unsigned root, taking the author and date from the source commit so the same ref always rebuilds to the same commit. It then gates the candidate: a tree witness, `pre-publish` with reviewed dispositions, the private-name scan, the denied-term scan (`release-terms.mjs`), `docs-doctor`, the launchlist's publication content checks, the held-out injection corpus's growth since the previous `v*` tag (`corpus-rotation-check.mjs` against the source history, gate `held-out-corpus`), and `npm test` with an allowlisted environment, a scratch `HOME` and no sidecar. `--project <name>` builds another fleet repository from its launchlist config. The verdict (`accepted` / `blocked` / `incomplete`, exit 0/1/2) is journalled to the sidecar. `pre-publish` settles findings and unscanned files only by reviewed rows in the sidecar's `release/reviews.json`, read from its `HEAD`. Finding rows are keyed by file, class and fingerprint, never by line; file rows by git blob hash. `--draft-reviews` prints the open rows. The denied-term gate settles an occurrence only by a row in the sidecar's `monitor/release-term-acceptances.json` (or `CW_RELEASE_TERM_ACCEPTANCES`), also read from its `HEAD`: keyed by file, rule, term and where, never by line, and bound to the digest of the one measurement it was granted against, so a new occurrence lapses the acceptance instead of inheriting it. That gate has three outcomes beside cannot-check — `pass` (no term fired), `contested` (every occurrence carries a signed acceptance) and `fail` (any occurrence unreviewed, or one whose acceptance lapsed). Contested does not block the candidate and does not read as a clean tree. See [docs/SECRETS-SWEEP.md](../docs/SECRETS-SWEEP.md). |
| `release-terms.mjs` | Counts the denied terms in a tree: the names of internal tools, customer pseudonyms, rulings and dated incidents from the maintainer's own history, personal paths and agent session names. The list is private and is read from the sidecar's committed `monitor/release-terms.json`, or from `CW_RELEASE_TERMS`; `monitor/release-terms.example.json` shows its schema. The list is a detector derived from the publication boundary's ownership table, not the boundary itself: every term declares the `key` its reports are labelled by (`<rule>#<key>`, keyed on the term and never on its position), why it is denied and the test a reader applies to a hit, and a list whose terms carry none of those refuses to load. A term that is real but matches too widely is narrowed rather than dropped, by its own `exceptPaths` entry naming one exact path and the number of occurrences measured there: it withdraws that many and no more, so a later occurrence in the same file is reported instead of inheriting the file's exemption, and the `measured` field that records the count is a condition of loading. A term withdrawn is kept under the rule's `removed` with the same measurement. Every report carries `withheldCount` beside `grossHitCount` and a row per declared exception, so a reader can tell what was withheld and out of how much; a clean count that an exclusion produced is `cannot-check` rather than a pass unless every allowance behind it was exercised exactly as measured. `--ref <rev>` scans `git archive` of a ref, `--root <dir>` scans a directory. Output names rules and term labels, never the matched text, and masks denied terms in paths unless `--show-paths` is given. Exit 0 none found, 20 found, 21 cannot check (no list, an unreadable list, nothing examined, or a clean count an exception produced), 22 usage. This tool reports what the detector found; the acceptance record above is the release gate's. |
| `validate-artifact.mjs` | `validate-artifact.mjs <schema-name> <artifact.json>` — validate a written artifact against its declared schema. Exists because two of the three unschema'd artifacts here are written by SHELL scripts that hand-build JSON, so they cannot call `validateAgainstSchema` directly; this WRAPS `monitor/registry.mjs`'s validator rather than adding a second one. **Fails closed at every step** — unreadable artifact, unparseable artifact and unreadable SCHEMA are all non-zero, because "could not check" exiting 0 is how a producer publishes on a check that never ran. Wired into `boot-harness.sh` and `lockfile-synth.sh` at their single `emit()` chokepoint; `gradle-wrapper-verify.mjs` calls `validateAgainstSchema` itself before it writes. |
| `lib/tracked-imports.mjs` | The repository-closure check behind `test/tracked-imports.test.mjs`: **a committed file may not reference something that is not committed**. `danglingImports()` catches a specifier resolving to nothing tracked; `missingExports()` catches the other half — a specifier that resolves while the *name* it imports does not exist, which is how a panel route landed three times and still could not boot. Reads **HEAD, never the working tree**: this tree always has sessions mid-edit, and a working-tree check fails on everyone's legitimate in-flight work and gets disabled within a day. Carries its own second witness — `vm.SourceTextModule` parses (never links, never evaluates, so `rollup.mjs` neither exits nor publishes) and cross-checks the extractor **in both directions**, with false negatives asserted separately from false positives because only one of those is the direction that lies. V8 covers STATIC imports only, so dynamic `import()` keeps a bounded scan; this tree has many of those and a wholesale swap would have gone blind to all of them. Unparseable is its own state, declared by name, so a new one fails loudly rather than dropping out of the walk and counting as clean. |
| `build-admin-panel.mjs` | Regenerates `admin/index.html` from `admin/panel.html` + `admin/menus/*` through `admin/lib/panel-document.mjs`, atomically. Run after editing any panel component; `admin/test/workspace-navigation.test.mjs` fails until the entry matches its sources. |
| `daily-run.mjs` | The /daily report for a monitor area (`monitor/private/daily.json`): builds `commitwork.daily-digest/1` from the area's newest complete full-lane sweep against the previous one (`monitor/daily.mjs`; data-path findings counted, secrets never read, unmeasured findings carried rather than fixed), runs `claude -p` with no tools, no MCP servers, no settings and the spine `/daily` skill as system prompt under `--json-schema schema/daily-suggestions.schema.json`, validates the answer against the digest (`monitor/daily-validate.mjs`; one retry with the refusals), writes `reports/<out>/daily/<batch>.json` in `commitwork.daily-report/1`, and files p0-p2 suggestions as veld todos from a ledger (`monitor/daily-todos.mjs`). Run every 30 minutes by `com.portll.commitwork-daily`; a batch already reported is not sent again. `--digest-only`, `--suggestions <file>` (interactive /daily), `--status`. Report mode: nothing edits a scanned repository. |
| `docs-doctor.mjs` | explicit uncertainty for the documentation itself: green (fresh `verified-against` stamp) / orange (needs updating) / grey (unknown). Gates on the README doc index both directions. Diff-driven: 2KB bounded head reads + an (mtime, size) facts cache, so unchanged docs are never reopened and a 272KB ledger costs the same as a 10-line README. |
| `disregard.mjs` | The disregarded-warning register (`monitor/disregarded-warnings.mjs`). `record` sets a warning aside with why/who/when, keyed on `{source, code, subject}` (never a line or the message) and labelled in the fatigue ledger; `check --warnings <file>` or `check --from docs-doctor` reports each warning as fresh, RETURNED (set aside before, back again, with the judgment beside it), set-aside (it carries a `seenAt` no later than its set-aside, so it is the occurrence that was judged) or unidentified; `list` shows each set-aside with the returns recorded against it. `digest.mjs` runs the same check on every ratchet breach and failed-work row, and its `--write` records the returns. Private record `monitor/private/disregarded-warnings.json` (`CW_DISREGARDED_WARNINGS`; absent means nothing set aside; `monitor/disregarded-warnings.example.json` shows the shape). |
| `lib/brief.mjs`, `lib/brief-tui.mjs`, `lib/scan-target.mjs` | `commitwork brief`. `buildBrief()` reads one scan run (its `scan.json` cells, the dependency rows `monitor/dep-findings.mjs` parses, each issue lane's extractor) and ranks it: dependency upgrades grouped per package with KEV advisories first (then severity, EPSS, CVSS), the other lanes with open findings, findings suppressed in source counted apart, advisories on undeclared versions held as undetermined, and every lane that did not measure. Text, Markdown and self-contained HTML renderers; same run, same bytes. `brief-tui.mjs` is `--tui`: the same four lists (fixes, findings, undetermined, not measured) browsed with a detail pane, drawn by a pure `renderScreen()` with scanner text stripped of control characters before it reaches the terminal; off a terminal, `--tui` prints the text brief and says why. `scan-target.mjs` is what a scan may be pointed at, shared with the panel's scan-path route: credential stores, the checkout and system directories refused on both spellings, `scanOutDir()` (private output, never `reports/`), and `discoverPcRepos()` for `--pc`, which excludes stores, checkouts and every output root and sets collections aside. |
| `lib/npm-versions.mjs`, `lib/update-policy.mjs`, `lib/npm-update.mjs`, `lib/deps-ledger.mjs`, `lib/deps-history.mjs`, `lib/checkbox-tui.mjs` | `commitwork deps`. `npm-versions.mjs` is the audit: per direct dependency the locked version, the newest patch/minor/major outside each type's cooldown (0.x minor counts as major), the releases held as too new or of unknown age, and the locked version's deprecation; per advisory its exposure (shipped or dev, from the lockfile) and fix state — available, major, blocked behind a parent's range (with the `overrides` entry), unpatched, or undetermined — where the registry overrules npm's `fixAvailable` when no release sits outside the affected range. `update-policy.mjs` intersects the operator's settings with the repository policy, which can only narrow and is refused when unreadable. `npm-update.mjs` applies a selection in a detached worktree through `scannedGit` and `npm --ignore-scripts`, in three attributed steps (direct, lockfile, advisories; the first two resolve with `--before` the cooldown), undoes a step the policy does not permit, keys the branch on base commit and selection, and merges only through the gate ladder. `deps-ledger.mjs` is the private event log (`CW_DEPS_LEDGER`); `deps-history.mjs` turns it into each release's lifecycle and the self-contained history page; `checkbox-tui.mjs` is `--tui`. |
| `lib/sarif-export.mjs` | `commitwork sarif [--from <run dir>] [--out <file>]`, and `--sarif` on `scan`/`brief`: a finished run's findings as SARIF 2.1.0, one log per repository (`<run dir>/<repo>/commitwork.sarif`, or one file with `--out` for a single-repository run) for SARIF viewers and GitHub code scanning. Reads what the brief reads (dependency rows and each issue lane's extractor rows). Only a measured crit/high/med/low finding is a `result` (crit/high → `error`, med → `warning`, low → `note`), with a repo-relative location and `partialFingerprints` from the issue store's line-free identity; undetermined rows go to `runs[].properties.commitwork.undetermined` with their original claim, and voids, degraded lanes and capped rows to the invocation's `toolExecutionNotifications`. A `run` directory has no `scan.json`, so a lane that wrote no report takes its cell from the `checks-status.json` the run left: `noscan`, or `fail` with no report, becomes a void the log names, and an unreadable status file is refused rather than read as every lane measured. `CW_NOW` pins the timestamp; same run, same bytes. |
| `lib/source-nodes.mjs` | The Action pipeline's parser, with no dependency: `detectLanguage` by extension and shebang, `lexGeneric` masks comments and strings (line numbers kept), `parseSource` returns a file's nodes (functions, methods, classes with lines and calls), routes and request-input lines for JavaScript/TypeScript, Python, Go, Rust, Java/Kotlin, C#, PHP, Ruby and C/C++, and `exclusionBlocks` reads `commitwork-exclude-start\|end\|line\|next-line[scope]: reason` markers, refusing any without a reason. A file over 1 MiB or in an unparsed language is recorded as whole-file or `void`, never guessed. `PARSER_VERSION` keys the parse cache. |
| `lib/action-pipeline.mjs` | The GitHub Action's pipeline over the exported SARIF: parse, languages, site map, weaknesses per node, chains into `CWF-` findings, CW class and CWE, remediation rules (`manifests/remediation-rules.json`), dismissals read from the base commit, and `commitwork-exclude-*` markers (accepted when on the base, `underReview` when the change adds them). Parses are cached by content and PARSER_VERSION; stages after the site map run only when there are results. Writes the enriched SARIF and `pipeline.json` with per-stage CPU time atomically. Env: `CW_NOW`, `CW_SEMGREP_CLASSES_DIR`, `CW_RULE_CWE`, `CW_REMEDIATION_RULES`. |
| `lib/github-action.mjs` | The decisions the root `action.yml` delegates. `tools <check\|group> [repo]` prints the catalogued scanners the selected lanes require, for `setup --only`; with a repository it leaves out a scanner no lane whose path gates pass there needs (`pathGates` in `commitwork.mjs`), and names each lane it left out. `pipeline <sarif> <report dir> <repo> <base\|-\|unavailable> <cache dir\|-> <dismissals>` runs `action-pipeline.mjs` and leaves the SARIF as it was when the pipeline cannot run. `report <sarif> <run exit> <export exit> <fail-on> <fail-on-unmeasured>` reads the SARIF, sets the step outputs, writes the job summary and the annotations (escaped, so scanner text cannot start a second workflow command), and decides `failed`: a result at or above `fail-on` that no accepted suppression covers, an unmeasured lane under `fail-on-unmeasured`, any non-zero exit of `commitwork run`, a failed export or a missing SARIF. |
| `projectstatus.mjs` | Regenerates `monitor/private/PROJECTSTATUS.md` (sidecar) + `reports/projectstatus.html` (self-contained, one-click print-to-PDF): fleet rollups age-honest, doc health, CRA state. |
| `digest.mjs` | `digest.mjs [--since <iso>] [--json] [--write]`: one summary over a window (default the 24 hours before `CW_NOW` or now) in four sections. **Severity crossings** are issue-store events (`CW_ISSUES`) that took an issue into crit/high, reopened one there, or raised it a band; an area whose last ingest predates the window is listed as not measured. **Ratchet breaches** are `gate-ratchet` and `gate-tests` journal records (`CW_VERDICT_DIR`) over their floor, one row per metric or verdict with peak value and whether it still stands; deferred, degraded and undetermined runs are counted apart. **Failed work** is read from the sweep verdict journals under the reports root (`CW_REPORTS_ROOT`): scans that did not run, missing repositories, unpublished rollups, refused issue ingests, broken memory-layer exports, failed canary and finalize steps, failed or timed-out fleet areas, in-flight markers whose pid is dead, and failed steps of scheduled runs (`<reports>/scheduled-job-journal.jsonl`, written by `digest-scheduled.mjs`). **Returned warnings** checks every ratchet-breach and failed-work row against the disregarded-warning register (`CW_DISREGARDED_WARNINGS`, `disregard.mjs`): a row seen after the set-aside in force is listed as RETURNED with the set-aside's reason, who and when; one seen at or before it is the occurrence that was judged. Each such row carries a `key` (`source:code|subject`, e.g. `sweep:step-failed|<area>/finalize.<step>`, `gate-ratchet:floor-breached|<metric>`, `sweep-health:sweep-hung|<area>`, `scheduled-job:step-failed|<job>/<step>`), never a line or detail text, which is what `disregard.mjs record` takes. An absent register is nothing set aside; an unreadable one makes the section not measured. Each section names its inputs; an absent or unreadable input, or one with nothing recorded in the window, is printed as `not measured: <reason>`, never as an empty list. Output is markdown or `commitwork.digest/1` JSON with per-section `headline`s and a `digestId` (sha256), so a delivery step can send it without re-reading stores. `--write` adds `reports/digest/digest-<end>.{json,md}`, written atomically, and records each return in the register's `returned[]`, once per warning and set-aside, so a return is on record even if nobody reads that digest. Exit 0 every section measured, 2 usage, 20 a section not measured (the digest is still printed), 21 `--write` could not record a return (the digest is still written). |
| `digest-deliver.mjs` | `digest-deliver.mjs [--file <digest.json>] [--dry-run] [--json]`: sends a written `commitwork.digest/1` (default the newest `reports/digest/digest-*.json`) to a Slack incoming webhook (`CW_DIGEST_SLACK_URL`), a generic JSON webhook (`CW_DIGEST_WEBHOOK_URL`) and/or email (`CW_DIGEST_EMAIL_TO`, comma-separated recipients), all read from the environment at call time. Email goes through `lib/mail.mjs`, which owns the transport (`CW_MAIL_TRANSPORT=resend`), the sender (`CW_MAIL_FROM`), the key (the `RESEND_API_KEY` secret) and its outbox; it is plain text and escaped HTML with no links, sent with an `Idempotency-Key` per digest and inbox, and recipients with no working transport, sender or key are a failed delivery, never a sent one. The ledger shows an email destination as its recipient count. The digestId is recomputed first and an edited file is refused. Slack gets text blocks only, one per section with its headline and, for a section not measured or partly measured, the reasons; mention and link syntax is escaped and nothing in the message is interactive. The generic webhook gets the digest file's bytes unchanged with an `x-commitwork-digest-id` header. Only the HTTP status decides the outcome: the response body is never read, redirects are not followed, each request is bounded by `CW_DIGEST_TIMEOUT_MS` (default 10000, clamped to 1000-60000), and plain `http` is accepted only for loopback. A webhook URL carries its token in the path, so output and the ledger show scheme and host only. The ledger `reports/digest/deliveries.json` is keyed by digestId and destination, written atomically under a lock after each request, so a re-run does not post a pair already delivered and does retry a failed one; a failure is recorded with its status and reason. `--dry-run` prints the payloads and posts nothing. Exit 0 every configured destination delivered (now or earlier), 20 a delivery failed, 21 no destination configured, 22 digest or ledger refused, 23 usage. |
| `digest-scheduled.mjs` | The scheduled digest: runs `digest.mjs --write` as a child (its window chained from the newest recorded run's end when that is under 7 days old, else the 24 hours before), delivers through `digest-deliver.mjs` when `CW_DIGEST_SLACK_URL`, `CW_DIGEST_WEBHOOK_URL` or `CW_DIGEST_EMAIL_TO` (with `CW_MAIL_TRANSPORT` and `CW_MAIL_FROM`) is set in the environment or as a secrets-table ref (a launchd job inherits no shell), and appends one chained record to `<reports>/scheduled-job-journal.jsonl`, which the next digest's Failed work reads. `--status [--limit <n>]` prints the journal. Run daily by `com.portll.commitwork-digest`. Exit 0 written and delivered or no destination, 20 no document or a return unrecorded, 21 a configured delivery failed, 22 the run not journalled, 23 usage. |
| `taxonomy-web.mjs` | Regenerates the taxonomy draft page in the private docsite root (`monitor/private/docsite/imported/taxonomy.html`, see `lib/docsite-roots.mjs`), the readable edition of the failure taxonomy: the argument, every class, and the one thing no edition of the taxonomy has carried — its own version history, joined from `monitor/taxonomy-editions.json`. **Refuses to publish a lineage that does not account for exactly the classes the registry holds**: a claimed class the registry lacks, a class claimed twice, or a declared total that disagrees with the ids beneath it exits 2 and writes nothing. A class no edition claims is not an error and is never folded into the newest edition — it renders in its own block and fails `--check`, which is the normal condition of a registry that grew six classes without its version moving. Brand tokens and nav are read from `lib/docsite-page.mjs` and `docsite/manifest.json`, so the page carries the docsite's own palette rather than a second brand kit. Compare `taxonomy-render.mjs` (the class reference, published separately at `/taxonomy-reference/`, for a reader who wants the row) and `taxonomy-db.mjs` (the sqlite projection, for a reader that is a program). |
| `graph.mjs` | Builds the relation store (node:sqlite, `nodes` and `edges`) that joins findings to the lane that found them, their repository and area, the weakness classes each lane covers (`monitor/approach-taxonomy.json`), the lanes that ran on each repository (area rollups) and the opaque sessions that claimed them; `query neighbours` and `query path` answer from it, rebuilding first when an input changed. An edge kind whose input is absent is recorded as not built with the reason. The store holds fleet data, so it lives at `<reports root>/graph/graph.db` (`CW_GRAPH_DB`). Served as `GET /api/graph/neighbours` and the `graph_neighbours` MCP tool. |
| `build-security-data.mjs` | `rollup.json` → machine-generated counts injected into report md — counts cannot drift from the scan of record. |
| `render-report.mjs` | Zero-dep Markdown → self-contained themed HTML (prints cleanly to PDF). |
| `release-report.mjs` | Reports what a deploy box served and whether it should have. Reads `commitwork.release-evidence/1` documents (`--evidence <file>`, or `--fetch` over ssh from the private `monitor/private/releases.json`, shape in `monitor/releases.example.json`; fetched documents are kept under `~/.commitwork/releases/<product>/`), refuses an invalid one without writing anything, re-judges every finding under the document's own policy with commitwork's KEV catalogue, EPSS cache and advisory CVSS index, and writes `reports/releases/<product>/index.html` and `report.json`: serving release and verdict, rollback-eligible releases, blocked/refused/failed/removed history, the serving timeline, exposure (serving time after the first blocked evidence and after the KEV date added), disagreements with the box, and what the check does not cover. Exit 0 ok, 1 the serving release is blocked or the two disagree, 2 input error, 4 evidence over 26 h old or KEV stale (no agreement is claimed). Schema at `schema/release-evidence.schema.json`. |
| `md-view.mjs` | `md-view.mjs <file.md> [--out <file.html>] [--no-open]`: renders any Markdown file as one self-contained HTML page in the house palette and opens it. The page has a contents rail and a light/dark toggle, and draws the design values the document states. Colours become swatches. `--tokens` declared in a Dark/Light table resolve wherever they are named, and each contrast ratio gets its WCAG grade. Shadows, font stacks, type sizes, weights, tracking, radii, padding, spacing steps, durations, opacities, line heights and measures render as what they describe. A column or section heading decides what a bare number means. A ```lockup fence holds panel markup, which is sanitised against an allowlist and drawn twice, dark and light, with the panel's own stylesheets scoped under each container (`CW_MD_VIEW_ADMIN_DIR`). Fonts and local images are inlined; remote images are never fetched. Every drawn value is a generated class in one hashed `<style>`, so the page runs under a CSP with no `'unsafe-inline'`. Written to `reports/md-view/<path>.html` (`CW_REPORTS_DIR`). The parser is its own (`lib/md-view.mjs`): `lib/render-markdown.mjs` ends a list item at its first wrapped line and is held to docsite parity, so it was not widened. |
| `parse-runtime.mjs` | One parser for DAST/BOLA reports feeding both the rollup and `runtime.html`. |
| `mainline-data.mjs`, `slices.mjs` | Sitemap history harvesters (git-graph DAG; versioned state slices). |
| `init.mjs` | First-run state: `monitor/private/` (or a directory link to `--private-dir`), a schema-validated fleet registry, `~/.commitwork`; reports each optional private record. Idempotent; refuses rather than overwrites. |
| `deps.mjs`, `dependency-policy-check.mjs` | `commitwork deps` (see the root README) and the CI half of its policy: `dependency-policy-check.mjs` decides whether a Dependabot pull request may merge itself, from `.github/dependency-updates.json` and `dependabot/fetch-metadata`'s update list, and permits a grouped update only when it permits every member. |
| `merge-checks-gate.mjs` | The other half of that merge: reads every check run on the pull request's head commit, waits for the ones still running, and answers clear only when none failed and at least one succeeded. A job's `needs:` covers its own workflow, so this is what holds a merge while CodeQL or the GitHub Action workflow is red. |
| `setup.mjs` | Cross-platform scanner installer (argv-array spawns, re-probes after install; never prompts non-TTY). `--yes`, `--only a,b`. A release download must match its pinned SHA-256, and one whose catalogue entry declares `signing.kind: "cosign-checksums"` installs only when its cosign-signed checksum agrees too (`../lib/release-signing.mjs`). Exit 0 every requested tool present or installed, 20 a requested install failed or has no installer here, 21 a requested tool needs an administrator. |
| `cobolwork-pin.mjs` | Installs, checks and bumps the cobolwork release `manifests/tool-pins.json` pins (`schema/tool-pins.schema.json`). `--install` (`--from <tgz>`, `--dry-run`) takes the asset through `gh release download`, refuses bytes whose sha256 is not the pin's before extracting anything, accepts only files and directories under `package/`, requires `lib/revision.json` to state the pinned commit and `capabilities --json` to state schemaVersion 1, identity `cobolwork/v1`, the pinned version and the release at that commit, then renames the staged tree into `$CW_TOOLS_ROOT/cobolwork/<version>` (default `~/.commitwork/tools`); a verified install is left alone. `--check` (the default) verifies the install and exits 1 until it does. `--latest` rewrites the pin from the latest release's asset digest and tag commit and prints the change; it installs and commits nothing, so an upgrade is a reviewed commit of the pin. `lib/cobolwork-resolve.mjs` is the one resolver the lanes (through `CW_TOOL_COBOLWORK`), the bridge, setup, posture and the provenance stamp read: `CW_COBOLWORK_BIN`, else the verified install, else unavailable naming the install command; never PATH. |
| `lib/theme.mjs` | The commitwork terminal theme: one palette for every CLI surface, so a sweep read in a terminal and the same sweep read in the panel's live console (which renders the ANSI output as HTML) are coloured identically. It is the panel's dark palette: every token except `blocked`, which has no panel token, is the same-named `admin/static/panel.css` `:root` value. `test/theme-palette.test.mjs` holds every value to the panel. Semantic exports (`STATUS.pass`, `fail`, `noscan`, `blocked`, `skipped`, `na`) rather than colour names, so a palette change is one file. Colour follows the TTY: `NO_COLOR`/`CW_NO_COLOR` always wins, and `FORCE_COLOR` opts a piped stream in (which is how the admin panel captures a themed sweep). Truecolor only, because ANSI-16 could not distinguish `skipped` from `noscan`. |
| `secrets.mjs` | Declare, inspect and gate on credentials held in the **macOS Keychain**, or in a config file another tool already owns. `~/.commitwork/secrets.json` stores only POINTERS (`keychain:<service>/<account>`, or `file:<absolute path>#<key>`), never values. The `file:` backend exists because the keychain one is macOS-only: without it, on Windows and Linux every declared secret comes back `unsupported-platform`. It is deliberately the WEAKER backend and says so: a file has no ACL prompt and no per-process authorisation, so the guarantee is only that the value stays out of argv, out of logs and out of the ref table — `list` names the backend each secret stands on. Paths must be absolute (a relative ref means a different file per cwd), and it is not a TOML parser: it reads the first `key = value` line and knows nothing about sections. `set` shells out to `security add-generic-password -w` with no value so the secret is *typed*, never passed in argv, and refuses off macOS; `ref <NAME> <ref>` records a `keychain:` or `file:` ref for a value stored elsewhere, on any platform; `list` prints names/refs/resolvability and never a value; `check` exits 1 on any unresolvable declaration, so it gates. There is deliberately **no `get`** — a command that prints a credential puts it in scrollback. Missing secrets are LOUD and their reasons distinguished (`not-found` vs `locked` vs `undeclared`), because a headless launchd job that cannot answer a keychain prompt fails exactly like an absent one. See [lib/secrets.mjs](../lib/secrets.mjs). |

## The commit path — format-phase.mjs and commit-phase.mjs

Both exist because **several writers can share one working tree and one `.git/index`**. Neither infers
its scope: the caller declares the exact paths it is committing, and everything outside that
declaration is counted and named but never touched. "Whatever is staged" is another session's
staging as often as it is yours.

| Tool | One line |
|---|---|
| `format-phase.mjs` | Pre-commit whitespace conformance (git's own: trailing space, one EOF newline) over **declared** paths only, never a style pass. Refuses any file carrying staged *and* unstaged hunks — the observable proxy for "a writer holds work here" that needs no session-identity oracle, which the attribution ledger cannot supply. Markdown keeps line interiors verbatim (trailing double-space is a hard break); fixtures, binaries and unreadable files are refused by name. `--write` restages exactly what it formatted, so nothing formatted lands unverified. |
| `commit-phase.mjs` | Commits through a **per-session index** at `$GIT_DIR/index.<session>`, so `git add` stops racing the shared one. Three parts, and the first alone is worse than nothing: a private index, `read-tree HEAD` into it immediately before landing, and a **refusal if HEAD moved since** — a private index built from an older HEAD carries the old blob for every path another session just committed, so landing it reverts their work behind a clean-looking diff. The refusal is a compare-and-swap (`update-ref <ref> <new> <old>`), not an `if`, because check-then-act leaves exactly the gap another writer lands in. Stricter than `git commit -- <paths>`, which re-reads the **working tree** at commit time and so still takes another writer's edits; here content is frozen by `git add` into the private index and the commit reads the index. Repairs the shared index for the declared paths afterwards, or the next session reads them as staged-in-reverse. Every commit it writes (a land, `--from-blob`, each `--onto` replay) also stamps `package.json` at the parent's version with the patch bumped; a change set that carries `package.json` keeps its bytes at the higher of its own version and that bump, a replayed commit that raised the version past the patch bump keeps that version on the new parent's bytes, a parent without `package.json` gets no stamp, and one that is unparseable or not semver refuses the land. The checkout's `package.json` then follows HEAD: fast-forwarded, three-way merged over a peer's uncommitted edit, or left alone and named when they conflict. Decisions live in `commit-phase-core.mjs`; `test/commit-phase-e2e.test.mjs` carries the second witness — it *performs* the naive revert rather than asserting it, so the guard cannot outlive the harm. |

Neither is a clearance to commit: a file can be individually clean and still import something
untracked. Closure over the change set is `test/tracked-imports.test.mjs`, which reads HEAD.

**The version stamp on every other commit path.** `version-stamp.mjs` is the git-hook half of the
stamp `commit-phase.mjs` writes, from the same rule in `commit-phase-core.mjs`, and
`install-version-hooks.mjs` installs it (dry run without `--write`; a hook another tool wrote is
chained, and `--uninstall` puts it back). `pre-commit` stamps a bare `git commit`, `-a`, `--amend`
(from the amended commit's parents) and a pathspec commit, whose locked index keeps its old entry
until `git reset -q -- package.json`. A merge is stamped from its higher parent; git writes a clean
merge's tree before `pre-merge-commit` runs, so that hook stages the stamp and stops the merge for
`git commit --no-edit`. `post-rewrite` replays a rebased stack whose versions do not rise one per
commit with `commit-phase --onto <base>`. `reference-transaction` refuses to move `refs/heads/main`
forward over a first-parent commit that does not raise the version, whatever wrote it.
`CW_VERSION_STAMP=0` skips the stamp and the restamp, `CW_VERSION_GUARD=0` the guard, and a hook
whose program is missing refuses.

The message is refused before any index work, by `lib/conventional-commit.mjs`: subject
`<type>[(<scope>)][!]: <description>` within 72 characters, type from `DEFAULT_TYPES`, a description
that opens with a lower-case imperative verb from `lib/imperative-verbs.mjs` (`fail patches that
delete the flagged line`, not `the gate fails a patch`), a scope, when given, from `DEFAULT_SCOPES`
with at least one declared path under its prefixes, and no prose tell anywhere in subject or body. The
scope set and the tells belong to a rule set, which `git config commitwork.rules` names per
repository (`RULE_SETS`; unset is commitwork's own): cobolwork, ironwork and cobolwork-web take any
scope, and cobolwork and ironwork skip the shouting tell, which fires on COBOL syntax.
`commit-msg.mjs` applies the same rules, less the declared-path check (a bare commit declares no
paths), to a bare `git commit` as the repository's `commit-msg` hook, passes `fixup!`, `squash!`
and `amend!` subjects, and refuses a `Co-Authored-By` trailer there too; `install-commit-msg.mjs`
installs it and records the rule set, and `monitor/install-git-hook.mjs` installs it here.

`title-check.mjs` holds an issue or pull-request title to the same rules as a subject with no
body: no `fixup!`, `Merge` or `Revert` exemption, one line only, and a closed scope set checks the
scope name alone. The rule set is `--rules`, else `git config commitwork.rules`, else commitwork's;
`--any-scope` takes any scope name. `--github-event` reads the title from a GitHub issue or
pull-request event (`GITHUB_EVENT_PATH`), so a workflow can run it. Exit 20 is a refusal.

An installed hook runs an exported copy of a **committed** commitwork revision, named in the hook
text, never this working tree: eight-plus sessions share this checkout, so a gate reading it obeys
whichever one last saved a file. `lib/gate-pin.mjs` exports the trunk's commit under
`.claude/store/commit-msg-gate/<sha>` (`CW_GATE_DIR`, `CW_GATE_REF`) and will not install a copy it
cannot run, `install-commit-msg.mjs --refresh --write` moves every pinned gate to the current
commit and drops the exports no gate names, and a hook whose copy has gone refuses the commit and
says so. `--unpinned` installs a gate that runs the working tree, which is what the gate's own tests use
and what a commitwork tree with no history has to settle for; it is recorded nowhere, so
`--refresh` never reaches it.

The tells are `lib/prose-tells.mjs` (em dash and dash splices, `, so`,
`just`, adverbs about the author, hedges, shouting, session names, inflated words, `land`, loose
`shape`, text about the text, not-X-but-Y). The same module has a `comment` surface that adds dates,
history, `because`, a second colon and the old trailer; no gate consumes it yet, and
`comment-schema.mjs` does not import it. Widening any of the sets is a commit to the module, never an
env var.

A commit made with a plain `git commit` instead fires the repository's `post-commit` hook, which
starts a background self-sweep in the main checkout; a merge or pull there fires `post-merge`, which starts the same sweep. The hook exits in a linked worktree; for a hook
installed before that guard, prefix worktree commits with `CW_SELF_SWEEP=0`. `commit-phase.mjs` writes its commits with `git commit-tree`,
which runs no hooks.

## A pre-commit hook for any repository — hook.mjs

`commitwork hook install [--repo <path>]` writes a `pre-commit` hook into any git repository, at
the path git itself reports (`rev-parse --git-path hooks`, so `core.hooksPath` is honoured). The
hook runs `hook.mjs run`, which checks the **index**, the content the commit is built from, never
the working copy: it inherits `GIT_INDEX_FILE`, so `git commit -a` and `git commit <paths>` are
checked through their temporary index.

| Lane | What runs |
|---|---|
| `secrets` (default) | `secrets-sweep.mjs`'s rules over each staged blob read with `git cat-file --batch`. A secret whose fingerprint (class + span, never the line) is already in the pre-image is reported as already in HEAD and does not block unless `--block-existing`. SENSITIVE-CONTEXT is reported; `--fail-on-context` blocks on it. Matches are redacted in the output. |
| `gitleaks` (opt-in, `--lanes secrets,gitleaks`) | `gitleaks git --pre-commit --staged --redact` with `--exit-code 20`, because its default 1 is also its error code. `CW_GITLEAKS` names the binary. |

A lane that cannot run (scanner missing, git failure, an unreadable report) is never reported
clean: `--unrun block` (the default) refuses the commit with exit 21, `--unrun warn` lets it through
labelled ALLOWED UNCHECKED. Findings exit 20. An existing hook commitwork did not write is refused
(exit 22) and left untouched; `--chain` moves it to `pre-commit.commitwork-chained` and runs it
after the check, and `hook uninstall` puts it back. The installed hook refuses the commit if node or
`hook.mjs` has gone. Nothing in the target repository executes: a repo-local `commitwork.json` is
never read. `.pre-commit-hooks.yaml` at the root exposes the same check to pre-commit.com as
`commitwork-secrets`.

## The test entry point — test-run.mjs

`npm test` runs `node bin/test-run.mjs`, not `node --test` directly. It runs the suite serially
(`--test-concurrency=1`) over the module test globs, or over the paths you pass it, with every env var
that redirects a write (`AMBIENT_OUTPUTS`: the perf-feedback, forensics and observables reports, the
chain-tips and slop-sweep stores, the panel code stamp, the sweep live log, the other job kinds'
`<kind>-latest.log` directory, the panel restart log, the sweep refusals journal, the gate verdict
journal directory, the EPSS detail record and the nondeterministic divergence store) pointed into a
scratch directory unless the caller already set it. It fingerprints each live path before and after
(for a directory entry, each file it owns: `<kind>-latest.log` in the job-log directory, `*.jsonl`
in the verdict journal and the divergence store) and fails the run if one moved, whatever
the suite's own verdict, and it warns (never fails) on any other file under `reports/` or `.claude/`
that changed during the run, since a peer or a sweep may have written it. `npm run test:raw` is the
bare `node --test` form.

## Model providers — lib/model-provider.mjs

[`lib/model-provider.mjs`](../lib/model-provider.mjs) (at the repository root, not under `bin/`) is
one chat interface over a local model server and, when the operator configures one, a hosted API.
`resolveModelProvider({ local })` picks the provider and `chatComplete(provider, { messages, system, temperature, maxTokens, jsonSchema, extra })` makes the
call. Local is the default and first in `PROVIDER_ORDER`. A hosted provider is used only when
`CW_MODEL_PROVIDER` names it. Setting a key does not select one, and a hosted failure is reported,
never retried against the local server (or the reverse). `localProvider(local)` is the local server
whatever `CW_MODEL_PROVIDER` says, for a caller whose request names a local engine or whose material
must not leave the machine.

`local` is `{ baseUrl, engine }` (the server root; `/v1` is appended) or `{ apiBase, engine }` (an
API root used as given). `tokenEnv` names the env var holding the local server's bearer token, read
at request time and sent only to that server. `maxTokens: null` sends no ceiling on the OpenAI wire;
the Messages API requires one and gets 16,000. `jsonSchema: { name, schema }` is `response_format`
on the OpenAI wire and at NVIDIA's hosted API, `nvext.guided_json` for a self-hosted `nvidia-nim`, and `output_config.format` on the Messages API. `extra` carries OpenAI-wire
fields with no Anthropic equivalent (a local server's `reasoning_effort`, a `seed`); a call that sets
it on the Anthropic wire is refused, never sent without it.

| Provider | Wire | Selected by |
|---|---|---|
| `local` (default) | OpenAI chat completions at `<server>/v1/chat/completions`; the server comes from the caller (`manifests/llm-hosts.json` and its `CW_LLM_URL_<HOST>` overrides). No hosted key is sent; a caller's `tokenEnv` token goes to that server only. | nothing set, or `CW_MODEL_PROVIDER=local` |
| `openai-compatible` | `POST <CW_MODEL_BASE_URL>/chat/completions`, `Authorization: Bearer` when a key is set | `CW_MODEL_PROVIDER=openai-compatible` (or `openai`), plus `CW_MODEL_BASE_URL` (the API root, e.g. ending `/v1`) and `CW_MODEL_NAME` |
| `nvidia-nim` | OpenAI chat completions at `<base>/chat/completions`. The base defaults to NVIDIA's hosted API, `https://integrate.api.nvidia.com/v1`, which needs a key. A self-hosted NIM container is `http://<host>:8000/v1` and needs none. A schema goes to the hosted API as `response_format`, which it enforces; it rejects `nvext.guided_json` with HTTP 400. A self-hosted NIM gets `nvext.guided_json`, the form NIM for LLMs documents. | `CW_MODEL_PROVIDER=nvidia-nim` (or `nim`, `nvidia`), plus `CW_MODEL_NAME` (the catalogue id, e.g. `vendor/model`) |
| `anthropic` | Messages API, `POST <base>/v1/messages` with `x-api-key` and `anthropic-version: 2023-06-01`; base defaults to `https://api.anthropic.com`, model to `claude-opus-5-5`; no `temperature` is sent to a model that fixes its own sampling (Opus 4.7+, every 5.x, Fable, Mythos), and a refusal is a failure with its category | `CW_MODEL_PROVIDER=anthropic` |

| Env | Meaning |
|---|---|
| `CW_MODEL_PROVIDER` | `local` · `openai-compatible` · `nvidia-nim` · `anthropic`. Any other value is refused. |
| `CW_MODEL_BASE_URL` | API root for a hosted provider. Set without an API provider it is refused rather than guessed at. |
| `CW_MODEL_NAME` | Model id. Required for `openai-compatible` and `nvidia-nim`; overrides the Anthropic default; pins the local model. |
| `CW_MODEL_API_KEY` | The key for a hosted provider. Read from the environment at request time; never stored, logged or put in an error. |
| `ANTHROPIC_API_KEY` | Accepted for `anthropic` only while the base URL is Anthropic's own. An overridden base needs `CW_MODEL_API_KEY`. |
| `NVIDIA_API_KEY` | Accepted for `nvidia-nim` only while the base URL is NVIDIA's hosted API. Free access to that API is governed by NVIDIA's API Trial Terms, which confine it to testing and evaluation, so a run that serves customers needs a licensed endpoint or a self-hosted NIM. |
| `CW_MODEL_TIMEOUT_MS` | Bound on one call (default 600 s local, 300 s hosted). |

A key is sent only to the configured host. Redirects are not followed, a key is refused over plain
`http` to anything but loopback, and a base URL carrying credentials is refused. Requests go through
`node:http`, not `fetch`, because `fetch` drops a response whose headers take more than 300 s, and a
local model sends none until it finishes. Every result carries
`answeredBy: { provider, engine, model, host }`. `model` is the model the server says answered.
HTTP errors, non-JSON bodies, replies with no completion and empty answers all return
`{ ok: false, error, status }`. An empty answer has `code: 'empty-answer'` and keeps any reasoning
the model produced. A transport failure has `code` `timeout`, `unreachable`, `stopped` or
`too-large`. A success carries the server's `usage` when it sent one.

A success and an empty answer carry `temperature`: the value sent, or `null` when the model fixes its
own sampling and none was sent. `samplingOf()` names that basis `pinned-<t>` or `model-default`. A
caller records what was sent, never what it requested. A `model-default` result is a weaker basis
than a pin at 0. A re-run of the same evidence need not reproduce it: it records how one sample of
the model judged, not a repeatable result. The raters and the CodeQL analyst run on such a model
and state the weaker basis on every record they write. Every reader of those records counts
model-default results apart from pinned ones.

| Caller | Provider | Recorded |
|---|---|---|
| `issue-llm.mjs` | `CW_MODEL_PROVIDER`, else LM Studio | issue `llm.engine`, `llm.model`, `llm.host` |
| `rate-llm.mjs` | `CW_MODEL_PROVIDER`, else the server at `CW_LLM_URL` | a hosted rater is banked as `<provider>:<model>` (a local one keeps `lmstudio:<model>`); each record carries `answeredBy` and `sampling`. A pinned verdict's `basis` reads `LLM RATER (<model>, temperature 0)`. A model that fixes its own sampling gets `sampling: model-default` and `LLM RATER (<model>, model-default sampling: temperature not pinned)`. `verdict-journal.mjs` and `rater-accuracy.mjs` key such a judgement as its own rater (`<rater> [model-default sampling]`). They keep it out of every gate rate and every pinned rater's agreement figure, and print it beside them. |
| `finding-analysis.mjs` (the model analyst) | `CW_MODEL_PROVIDER`, else LM Studio | the analyst is named by its provider; each result carries `answeredBy` |
| `ab-loop.mjs` | `CW_MODEL_PROVIDER`, else the declared default host or `CW_AB_LLM_URL` | `answeredBy` per variant and on the judge; on the Anthropic wire no seed is sent and `run.json` records `seed: null`, and `temperature: null` for a model that fixes its own sampling |
| `admin/routes/codeql-remediation.mjs` (the local analyst) | `CW_MODEL_PROVIDER`, else LM Studio; a misconfigured provider refuses the job | `engines.local` names `engine`, `provider` and `host`. Each local stage carries `answeredBy` and `sampling` (`pinned-0` or `model-default`). A model-default run says so in the agreement `basis`, on its divergence row and in the panel. The row's `correlation` is Cohen's kappa over the latest stage-1 pair of every finding recorded for the same engine pair and sampling basis (`monitor/divergence-kappa.mjs`), `{method: 'kappa-upper-bound', n, kappa}`. Over unadjudicated pairs that is an upper bound on error correlation, not the correlation. Below 30 findings it stays `unmeasured`, with `correlationWhy` |
| `admin/routes/leaks-check.mjs` | always LM Studio: the matched line carries the candidate secret | `answeredBy` in the response |
| `admin/routes/issue-detail.mjs` (`POST /api/issue/llm`) | always the local engine the request names | issue `llm.host` |
| `admin/routes/remediation.mjs` (a local handoff) | always the local engine the request names | `answeredBy` in the `.verdict.json` record and the response |
| `lib/cobolwork-remediation-engines.mjs` (drafter) | always LM Studio: the source leaves the machine only through the reviewer | `answeredBy` in each attempt's `engine` |
| `monitor/detection-reducer.mjs` (LM Studio branch) | always the named engine: the falsifier measures that engine | `answeredBy` on each classification |

Still calling a model server directly: the reducer's ollama branch, which uses ollama's own native
chat endpoint for `num_ctx` and `keep_alive`.

## Pull-request proposal — create-pr.mjs

`create-pr.mjs` pushes a repository's HEAD to a `commitwork/` branch and opens a pull request with
`gh` (`CW_GH_BIN` names the binary; a `.mjs` runs under node). The panel's feed starts it as the
`create-pr` job (`admin/routes/pull-request.mjs`, operator port only, behind the `pull-request`
feature flag): the branch is named from the finding group, the body carries places and fixes and
never finding evidence, a secrets-lane group is refused outright, and the credential reaches the
child in `GH_TOKEN` only — never argv — with the job runner scrubbing it from the stream on both
ports. The default branch is never pushed; merging stays human.

| Flag | Meaning |
|---|---|
| `--repo <path>` | The working tree to propose from; must be clean and ahead of `origin/<default>`. |
| `--branch commitwork/<name>` | The remote branch HEAD is pushed to. Anything outside `commitwork/` is refused. |
| `--title <text>`, `--body-file <path>` | What `gh pr create` is given. An open PR for the branch is reported instead of duplicated. |
| `--draft` | Opens the PR as a draft. Without it the PR opens ready for review, as the panel's job does. |
| `--upstream <owner/name>` | Opens the PR against that repository from the gh identity's fork `<login>/<name>`, made with `gh repo fork` when missing. HEAD is pushed to the fork (`CW_GIT_HOST_URL`, default `https://github.com`), never to upstream; the PR is `--repo <upstream> --head <login>:<branch>`. A same-named repository that is not a fork of upstream, or an upstream the identity owns, is refused. |

Exits 0 opened or already open, 21 refused with the reason printed, 22 a git or gh command failed.

## Draft remediation pull requests — remediation-draft-pr.mjs

`remediation-draft-pr.mjs` takes the advisories `monitor/remediation-pr.mjs` reads, each also
naming the scanned `repo` its finding was filed under (`monitor/remediation-plan.mjs --write`
writes exactly that, with head states), and for every one the plan proposes runs
`monitor/remediation-draft-pr.mjs`: caps, target, a scratch clone of the default branch, opt-out,
duplicate search, head probe, the bump, the build and govulncheck again, then `create-pr.mjs` with
`--draft` (and `--upstream` for a repository the identity does not administer). It opens nothing
unless `monitor/remediation-policy.json` sets `mode` to `draft-pr` or above, and records each PR, or
why there is none, on the advisory's issue. Rules and settings:
[docs/DRAFT-REMEDIATION-PRS.md](../docs/DRAFT-REMEDIATION-PRS.md).

| Invocation | Meaning |
|---|---|
| `<advisories.json>` | Dry run: one JSON line per advisory saying what it would do. No gh, git or go command runs. |
| `<advisories.json> --open` | Act. |
| `--reconcile` | Read each open PR with `gh pr view` and record its merge or close. A merge lodges a `dep-upgrade` fix on the issue. |

Exits 0 ran, 2 usage or unreadable input, 3 the policy or the issue store could not be read, or a
run threw. An advisory that already has a PR open from this flow is reported `already-open` and not
attempted again.

## Issue tracker — issue.mjs and issue-loop.mjs

`issue.mjs` fronts [`monitor/issue-store.mjs`](../monitor/README.md#issue-tracker--monitorprivateissuesjson):
a JIRA-shaped durable work queue with none of JIRA — atomic claims, derived ready-work detection,
and closes that demand evidence. Store format, hash chain and auto-close semantics are documented
in the monitor README; this is the operator surface.

| Command | One line |
|---|---|
| `new --area A --title T --sev S --class S\|F\|U\|D\|C` | Mint a manual issue (`--repo`, `--kind`, `--body`, `--remediation`, `--authority-required`). |
| `list [--area A] [--state S] [--suspect] [--json]` | List issues; every listing states each area's last-ingest slice — an empty list for a never-ingested area reads "NEVER INGESTED (explicit uncertainty)", not clean. |
| `ready [--area A] [--limit N] [--json]` | Derived ready work: open ∧ unblocked ∧ unclaimed ∧ unwaived ∧ ¬authority-required, sorted crit-first then SLA due date. Never stored. |
| `show <id> [--json]` | One issue + its event trail. |
| `claim <id> --by NAME [--session SID]` | Atomic claim with TTL; a live claim by another session exits 5. |
| `release <id>` | Return a claimed issue to the pool. |
| `close <id> --as fixed\|accepted\|refuted\|superseded --evidence "…"` | A close without evidence is an assertion, not a closure — refused. Another session's unexpired claim blocks the close (`--force` is a human override, never the loop's). |
| `reopen <id> [--reason R]` | A blocked, unsatisfiable or closed issue back to open, SLA re-cut. |
| `link <id> --blocks\|--duplicate-of\|--supersedes <id2>` | Dependency edges (cycles refused), duplicate/supersede closes. |
| `ingest --area A \| --all \| --queue q.json [--dry-run] [--no-anchors] [--json]` | Pull rollup findings + scanner rows into the store and run the evidence-gated auto-close table; exit 4 when an area's rollup is missing, stale, or no newer than its last ingest. |
| `unsatisfiable [--write] [--json]`, `unsatisfiable <id> --reason R [--by N]` | List (or with `--write` mark) issues no check can satisfy, or mark one by hand; exit 4 when a check could not run. |
| `verify` | Recompute the event hash chain + derived-state consistency; exit 3 on any break. |
| `reindex [--dry-run] [--json]` | Repair a drifted `byKey` index; exit 3 if identity problems remain. |
| `gc` | Expired claims back to the pool, expired waivers cleared and counted. |

Exit codes: `0` ok · `2` usage / unknown id · `3` store verify failed or identity problems remain ·
`4` missing, stale or not-newer evidence, or a check that could not run · `5` claim conflict.

| Env | Meaning |
|---|---|
| `CW_ISSUES` | Store path (default `monitor/private/issues.json`, gitignored; `CW_ISSUES_JSON` and `CW_ISSUE_STORE` are accepted too). |
| `CW_NOW` | Deterministic clock — every timestamp and SLA comparison honours it. |
| `CW_ISSUE_MIN_SEV` | Ingest files individual issues at/above this severity (default `high`); below it, findings group per repo×package. |
| `CW_ISSUE_STALE_HOURS` | Rollups older than this are refused as evidence (default 26). |
| `CW_ISSUE_GROUP_CATEGORIES` | Scanner categories ALWAYS grouped one-issue-per repo×category×rule (default `secretsHistory`). |
| `CW_ISSUE_GROUP_THRESHOLD` | A rule firing at/above this many rows in one slice groups regardless of category (default 5) — 638 live CodeQL rows file as 13 rule-issues. Identity is sticky both ways, so a triple never flips between grouped and individual. |
| `CW_ISSUE_CLAIM_TTL_HOURS` | Claim lifetime before `gc` returns it to the pool (default 4). |
| `CW_ISSUE_AGENT_CMD` | The loop's agent-spawn seam (below). The default is `claude -p` built by `lib/claude-spawn.mjs` (`PROFILES.issueLoop`: the user setting source only, no MCP servers, and the destructive-command guard under the unattended posture); it edits with the operator's own permission mode. An override replaces that builder and its confinement. |

`issue-loop.mjs` is the headless remediation driver over the same store: pick ready work, claim
it, spawn an agent per issue (`CW_ISSUE_AGENT_CMD`), release it on success or timeout, and block it
on a failed run, a `BLOCKED:` line, a failed gate or an escape in the run's own record: the agent
runs `PROFILES.issueLoop` (Read, Edit, Write, Grep and Glob with edits accepted and no shell; tests
run in the gate afterwards) with `--output-format stream-json`, and `monitor/agent-run-judge.mjs`
reads the calls before the diff is accepted. A record past the output cap, or one that is not
stream-json, blocks the issue as unjudged. A credential path, a guard bypass, a fetch-and-execute, an
exfil-shaped command or a tool outside the list blocks the issue with the rule named, writes the
judged record to `<area out>/agent-runs/`, and leaves the working tree as the agent left it for the
operator to read. **Dry-run is the default**
— it prints what it would claim and spawns nothing until `--apply` is passed. It refuses to run
on stale evidence (the ingest staleness gate, exit 4) and **never closes issues itself**:
evidence-gated auto-close happens at ingest, and manual closes stay a human act with `--evidence`
in hand. `--issue <id>` pins a run to one issue rather than the severity-ordered head — it
narrows the selection and never overrides a refusal, so a pinned issue that is blocked, claimed
or authority-gated is still declined. It exists for the shared-tree case: when the top issue
anchors in a file another session is editing, work a quieter one instead of blocking the queue
to reach it.

`issue-rekey.mjs` declares the tenant and migrates flat `ISS-000000` ids to org- and class-scoped
`ISS-<ORG>-<CLASS>-<SUFFIX>` (`--org PORTLL` to preview, `--write` to apply). It is a **migration,
not a rename**: the store is an append-only hash chain whose hashes cover each event's `issueId`,
so rewriting past events would force the chain to be recomputed — and a chain recomputed at will
proves nothing. Instead it only appends: historical events keep their ids and still verify, each
issue records `priorIds`, an `issue-updated` event carrying `rekeyedFrom` enters the chain as
evidence, and `aliases{}` keeps every historical id resolvable. It refuses (exit 3) a chain that does
not verify before or after, a store already declared for another org, and any issue it cannot
classify; lock contention is exit 4. Declaring an org is optional: `--org` defaults to `PERSONAL`,
and a store with no declared org mints `ISS-PERSONAL-<CLASS>-<SUFFIX>`.

Two further one-shot migrations follow the same rules — dry-run by default, `--write` under the
issues lock, the chain and identity checks gating the save, idempotent on a second run:

- `issue-rekey-depsretire.mjs` moves `gs:<repo>|<category>|undefined` group keys (the rule-less
  lanes: `depsRetire`, and via `--category` `cspm`, `supplyChainPosture`, `accessibility`) onto
  identity-bearing keys derived from the repo's latest scan rows; an ambiguous record is refused
  unless `--split` is given.
- `issue-retire-cobolsecurity.mjs` carries the open issues of the retired `cobolSecurity` category
  (the `sast-cobol` lane, removed as a duplicate of `sast-cobol-cobolwork`) onto `sastCobol` keys.
  A record whose target key is already held by an open `sastCobol` issue closes as `superseded`
  with `duplicateOf`; one whose target is held by a closed issue, or a duplicate that carries a
  live claim, is refused and listed. It refuses to run while `cobolSecurity` is still registered in
  `SCANNER_SPECS`.

Tests: `node bin/test-run.mjs 'bin/**/*.test.mjs'` (part of `npm test`). Quote the glob; a bare
`node --test bin/test/` resolves the directory as a module and fails on Node 26.
