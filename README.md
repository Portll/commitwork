<!-- verified-against: 2026-11-18 -->
# commitwork

**Repository security scanner, local CI runner and scheduled monitor, with remediation and
compliance-evidence tooling.**

commitwork runs 92 checks over a repository: secrets, SAST, dependencies, supply chain, IaC and
CI, runtime probes, posture and code quality. It runs the same checks on a schedule across a fleet
of repositories. From the results it makes rollups, an issue tracker, remediation plans and EU CRA /
SOC 2 evidence.

commitwork started as a way to run a repository's GitHub Actions CI locally without spending
Actions minutes. That runner is still its core. The other parts are layers over the runner: a
scheduled fleet monitor, a web panel, an MCP server and a set of viewers.

commitwork has no runtime dependencies. It runs on macOS, Linux and Windows. `package.json`
declares Node ≥ 22.18, and the CLI refuses an older runtime. (Node 22 is the oldest Node.js line
still maintained.) CI runs Node 22 and 26. It runs the full suite on Linux and macOS, and the
platform-contract subset on Windows ([docs/SCOPE.md](docs/SCOPE.md)).

Docker is optional. Without Docker, the four checks that run in Docker record `noscan` and name the
missing tool. If the daemon is installed but stopped, `deps-osv` and `supply-chain-guarddog` record
n/a and `deps-reachability` records `noscan`. None of the three records a pass.

> **Licence:** AGPL-3.0-or-later, or PolyForm Internal Use 1.0.0 by written agreement. The wire
> layer is also under Apache-2.0. See [Licensing](#licensing). **No warranty is implied or given.**
> commitwork's runtime lanes probe live targets. Run them only against systems that you own or
> that you are authorised to test.

---

## What it does

- **Runs checks.** `bin/commitwork.mjs` runs a manifest of checks against one repository or every
  git repository under a root. Each check wraps a third-party scanner or a bundled one and writes a
  normalised report. Section 2 lists the baseline.
- **Monitors a fleet.** `monitor/sweep.mjs` runs on a schedule over declared areas. It aggregates
  each sweep into a historical slice. It tracks each finding from first sighting to verified
  remediation, and files issues with SLA clocks.
- **Serves a panel.** `admin/serve.mjs` is a loopback-only web panel over that evidence, with its
  own authentication, reached from outside only through a declared tunnel.
- **Drafts remediation.** commitwork writes per-check triage prompts and agent hand-offs.
  Declare-only hardeners emit a `git apply`-able diff. The issue loop is dry-run by default. If the
  operator sets the remediation policy's mode to `draft-pr`, commitwork also opens draft pull
  requests on a repository's default branch. Each one bumps a Go dependency with a reachable
  advisory. A human merges, and a human applies every other fix.
- **Produces compliance evidence.** `cra/` maps the same evidence onto EU CRA Art. 14 cases,
  CycloneDX SBOM and VEX, POA&M, SOC 2 and OSCAL, all as drafts.

[CLAUDE.md](CLAUDE.md#house-invariants) lists the engineering
invariants. [docs/INVARIANTS.md](docs/INVARIANTS.md) names the test that enforces each one:

- **Fail closed.** A parse failure is never an empty result. Only `ENOENT` means "legitimately
  absent".
- **Determinism.** The same inputs give byte-identical outputs. Writes are atomic, and re-runs are
  idempotent.
- **Never key a finding's identity on a line number.** Code moves for reasons unrelated to the
  finding.
- **Declaration split from authority.** Tools that describe deployments never hold credentials or
  apply changes.

## Scope

- **Lanes:** 92 checks, 85 in `all`. Four need a live URL. `authz-test` and `wp-dynamic-witness`
  need `--trust-repo-manifest`.
  On `scan` and `brief`, the three lanes that build the scanned repository need `--allow-build`
  (or `--trust-repo-manifest`). `brief --pc` never runs them.
- **Platforms:** Node >= 22.18. macOS has the `sandbox-exec` sandbox and launchd scheduling. Linux
  has a weaker `bwrap` sandbox, uses cron or systemd timers, and installs with `bin/install.sh` or
  the `container/Dockerfile` image. Windows has no host sandbox, and
  its CI does not run the full suite.
- **Refuses:** repo-local manifests and repo-supplied scripts without consent, non-bundled
  manifests over MCP, unreadable stores.
- **Not measured, not done:** 75 of 87 lanes have no scan-canary record. Four residual risks are
  high under an opt-in: R1–R3 with consent, R5 under `CW_SANDBOX=off`
  ([docs/THREAT-MODEL.md](docs/THREAT-MODEL.md#residual-risks)). commitwork changes a scanned repository only by opening a draft remediation pull
  request, and only when the policy file enables it. It holds no deploy credentials.

[docs/SCOPE.md](docs/SCOPE.md) gives the counts, their sources, and what is still unknown.

---

## Quick start

```sh
node bin/commitwork.mjs init --root ~/Repositories              # private store dir + fleet registry
node bin/commitwork.mjs setup                                    # install missing scanners
node bin/commitwork.mjs doctor   --manifest security-baseline    # what tooling is available?
node bin/commitwork.mjs list     --manifest security-baseline    # checks + readiness
node bin/commitwork.mjs run fast --manifest security-baseline    # the fast pre-commit set
node bin/commitwork.mjs run all  --manifest security-baseline    # everything that's ready
```

`scan` covers every git repository under a root. It installs nothing. Run `setup` first for the
scanners you want:

```sh
node bin/commitwork.mjs scan --root ~/Repositories --out reports/my-scan
```

`brief` ranks what to fix. It runs the same scan over a repository, a directory of repositories,
or every repository under your home directory (`--pc`). It then writes `brief.html`, `brief.md`
and `brief.json`. Each lists dependency upgrades with KEV advisories first, then the other open
findings, then every lane that did not measure. The output names local paths. It therefore goes to
`--out`, `CW_SCAN_PATH_OUT` or the private sidecar, never into this checkout:

```sh
node bin/commitwork.mjs brief ~/Repositories/acme --out ~/scans/acme
node bin/commitwork.mjs brief --pc --out ~/scans/this-machine
```

`--webroot` scans a deployed site, or a backup that is not a git repository, in place. File
permissions and timestamps survive. The brief lists what the tree cannot show (no history, a CMS
core missing from a `wp-content` backup, the web root above it) under "Not measured". It does not
read those gaps as clean.

If the web root is a git checkout updated by `git pull`, `--webroot` also enables the git-drift
rules of `tree-integrity`. These rules compare untracked code, modified tracked files and deleted
files with HEAD. They apply only to a web root, because untracked and modified files are normal in
a working repository:

```sh
node bin/commitwork.mjs brief /srv/backups/site/wp-content --webroot --out ~/scans/site
```

On a WordPress tree, two lanes use outside sources for what the files cannot show:

- `wp-integrity` compares core and every wordpress.org plugin with the checksums that
  wordpress.org publishes. It reports any loose file in `wp-content/plugins/`.
- `wp-advisories` checks the core, plugin and theme versions against wordpress.org's release list
  and WPVulnerability.

Both lanes send component names and versions to those services. They cache the answers under
`~/.commitwork/cache/wordpress`. `CW_WP_OFFLINE=1` limits them to the cache. The brief lists a
premium plugin, a theme, or a core missing from a `wp-content` backup as unverifiable or
unmeasured, never as clean.

`wp-authz` reads access control from the PHP source and sends nothing out. It follows each entry
point (`wp_ajax_` and `admin_post_` actions, REST routes, and hooks that run on every request)
through its handler to the site state it writes. On the way it reads the capability check, the
nonce check and the route's `permission_callback`. It parses the tree with nikic/php-parser 5
and never runs it. Three rules carry a severity. `wp-ajax-unguarded-write` and
`wp-rest-unguarded-write` (a write with no guard at all) are high when the request picks the key
of a high-weight write, med for another high-weight write and low otherwise. `wp-check-discarded`
is low. The other seven rules, `wp-nopriv-unguarded-write` and `wp-triggered-write` among them,
list undetermined rows with no severity.

`wp-dynamic-witness` is opt-in and outside `all`. It installs the plugin in WordPress Playground
(PHP in WASM, no Docker or MySQL) and calls each entry point as an anonymous visitor and as a
subscriber. A change to site state that the caller's role should not be able to make is a
confirmed finding. A request that changed nothing is not a pass. The witness runs the plugin's
code, so it needs `--trust-repo-manifest`. Its results stay in `wp-witness.json`, which no rollup
reads.

Put `commitwork` on your PATH. This works the same on macOS, Linux and Windows, because npm
generates the right shim for each platform:

```sh
npm link
```

(Unix alternative, if you'd rather not use npm link: `ln -s "$PWD/bin/commitwork.mjs" /usr/local/bin/commitwork`.)

`--dry-run` prints every command without executing it. Use it before you trust a command.

### Installing and updating

`bin/install.sh` installs a checkout's HEAD, or a release tarball checked against its SHA-256,
into a prefix (default `~/.local`: the tree in `~/.local/lib/commitwork`, the launcher in
`~/.local/bin/commitwork`). `--no-link` writes no launcher; [container/README.md](container/README.md)
describes the other flags.

```sh
sh bin/install.sh --from commitwork-X.Y.Z.tgz --sha256 <hex>   # the release lists the hash
commitwork update --check                                      # is a newer release out?
commitwork update                                              # verify it and install it
```

`commitwork update` reads a signed `portll-update@1` manifest from `https://updates.portll.net`,
then from the `portll-update.json` asset of the GitHub release. It refuses a manifest whose schema,
product or Ed25519 signature does not check, and one signed under a key commitwork does not ship
(`lib/update/keys.mjs`). It installs only a version newer than `package.json`'s. It downloads the
tarball, checks its size and SHA-256 against the manifest, and runs `bin/install.sh --from <tgz>
--sha256 <hex>` with the installed tree's `--prefix` and `--dest`, or with `--dest` and `--no-link`
when the launcher in that prefix is not the installer's. The installer keeps
the replaced tree at `<dest>.previous`. A git checkout is never installed over: `update` reports
the release, and you update the checkout with git.

- `--channel beta` takes every build published from main, and a stable release when it is higher.
  The default is the `update.channel` setting, `stable`.
- `--source portll|github` reads one source. The default is the `update.sources` setting.
- `--yes` installs without asking. Without a terminal, `update` only reports.
- No token is needed: the repository is public. A token raises GitHub's rate limit. `update`
  takes `GITHUB_TOKEN`, then `gh auth token`, then the stored token: the macOS Keychain item
  `PORTLL_UPDATE_TOKEN`, or a 0600 file `~/.commitwork/update-token` elsewhere.
  `--login` signs in with the GitHub device flow: it prints `https://github.com/login/device` and
  a code, then waits. It needs `PORTLL_GITHUB_CLIENT_ID`. `--token-stdin` stores a pasted token.
  `--logout` removes it.
- Every check and install is one JSON line in `~/.commitwork/update.log`: source, version, keyId
  and outcome.

The panel checks once a day, a few minutes after it starts and then every 24 hours plus up to an
hour of jitter. The `update.auto` setting decides what the check does: `install` (the default),
`notify` or `off`. With `install`, it installs only while no panel job is running and no sweep is
in flight, then restarts onto the new code at its next idle point. A panel run from a git checkout
reports the release and installs nothing. The restart is the panel's own
automatic update, the same one that loads any change on disk. The panel log and the health line on
the Settings page say what was installed and that the restart is pending. `CW_PANEL_AUTO_UPDATE=0`
turns off both.

Releases are published from spine by its `publish-commitwork.yml`, because GitHub refuses a public
repository's call to a private repository's reusable workflow. It runs hourly and publishes a beta
manifest for main and a stable one for the latest `v*` release, each when its version is newer than
the published manifest. `npm run publish-update -- --channel <c>` runs spine's publisher by hand,
with `SPINE_DIR` naming the spine checkout.

### Windows

The commands above run from **Windows Terminal / PowerShell**. On Windows, CI checks the platform
contract described at the end of this section. It does not run the full test suite.

**Prerequisite: Git for Windows.** commitwork requires `git` on every platform, so you probably
have it. Every check in `security-baseline.json` runs as POSIX shell. All 92 of them use
`$VAR`, redirection or `$?`, so they need a POSIX shell. commitwork finds the `bash.exe` **inside
your Git installation**. It does not need `bash.exe` on PATH. A normal
`winget install -e --id Git.Git` is sufficient:

```powershell
node bin/commitwork.mjs doctor --manifest security-baseline   # reports the shell it resolved
```

If no shell resolves, checks report **noscan with the reason**. They never report a failure or a
pass. To override the search, set `CW_POSIX_SHELL` to a `bash.exe` path.

**commitwork does not use WSL**, even when WSL is present. WSL resolves `C:\x` as `/mnt/c/x`, so
commitwork would write reports inside the WSL namespace, where the caller cannot read them.

**GNU findutils, `lsof` and `ps` are not needed.** Repository discovery walks the tree in Node. The
listening-port lens uses `netstat` and `tasklist`, which ship with Windows.

Scanner coverage on Windows is thinner than on macOS. Some of the 60 tools in
[`manifests/install-catalog.json`](manifests/install-catalog.json) install only through `pipx`,
`gem` or `composer`. `commitwork setup` reports two cases separately:

- *"this needs a package manager you do not have"*, with the name of that manager
- *"nobody has written an installer for this"*

The **Windows portability** job in [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on
`windows-latest`. It requires these results:

1. Every module parses.
2. The platform-contract suites pass: shell resolution, the Node repository walk, process-tree
   kill, batch-shim spawning, path hazards, the listener lens and the installer's manager shapes.
3. The `bin/` and `lib/` suites leave the working tree clean.
4. `doctor` resolves a POSIX shell from the runner's Git.

The full suite does not run on Windows in CI yet.

### The admin panel

```sh
node admin/serve.mjs
```

This command starts the web panel on two loopback-only ports:

- a published port: default `7878`, or `CW_ADMIN_PORT`, or the first argument
- an operator port: default one higher, or `CW_ADMIN_LOCAL_PORT`

On first launch there is no operator account. The panel prints the operator URL where you create
one. After that, you log in on the published port.

The **Scanning** section of the Config page (`/config`) enables and disables lanes. It also records
which scanner binaries this machine may execute. It writes that record to
`.claude/store/scan-config.json` and journals each change. The panel never runs a scanner from this
page. An approval is consent only. A lane that waits for an unapproved binary reports `noscan`. It
stays in the results. The gate is off until that store exists.

---

### How results are classified

commitwork normalises each lane's output into crit, high, med and low findings. It also uses three
states that are not findings:

- `noscan`: the lane could not run, for example because of a missing tool or an unreadable report.
- `n/a`: the lane does not apply.
- `undetermined`: the scanner's own output cannot support the row, for example a field the scanner
  never received or a detector with a known defect.

An undetermined row keeps the scanner's original claim. It never counts in a severity bucket. To
retire a defective detector, commitwork uses one `incorrect-scan-result` annotation that names the
defect. It does not add one suppression per file.

# The feature set

## 1. Local CI runner — `bin/commitwork.mjs`

GitHub Actions workflows only execute inside their own repo on GitHub's runners. commitwork gives
you a local equivalent: a per-repo **manifest** maps each workflow to the local command(s) that
perform the same checks, and deliberately drops the parts that only make sense on GitHub (SARIF
upload to the Security tab, PR comments, artifact retention, cloud uploads).

Checks run as plain local commands. On macOS and Linux each runs under the host sandbox
(`sandbox-exec` / `bwrap`) according to the egress class it declares, and the four docker lanes use
their container posture instead — see [bin/README.md](bin/README.md#isolation--egress-classes-and-the-host-sandbox).
A manifest may also give a check an `act` block, which `--act` runs through
[`act`](https://github.com/nektos/act) against the target repo's own workflow YAML; no check in the
bundled manifests defines one.

The workflow files themselves are read by commitwork's own reader, validated against GitHub's
workflow schema and graded against GitHub's published parser in tests that never ship it; see
[docs/ACTIONS-MODEL.md](docs/ACTIONS-MODEL.md).

| Command | What it does |
|---|---|
| `init [--root <dir>] [--repo <path>] [--private-dir <dir>]` | First-run state for a fresh clone: the private store directory, a fleet registry naming only what you declare, and the credential-store directory. Refuses rather than overwrite existing state. |
| `list` | Every check, whether it's `ready` or `blocked` (and why), and the groups. |
| `run <check\|group\|all>` | Runs one check, a named group, or everything. A check whose requirements aren't met is not run: a missing tool is recorded as `noscan`, a check that does not apply to the repository as n/a. |
| `scan --root <dir>` | Runs the baseline across every git repo under one or more roots. Installs nothing. |
| `brief [dir] [--pc]` | Scans a repository, a directory of them, or every repository under the home directory, then ranks the fixes: dependency upgrades KEV-first, other open findings, lanes that did not measure. `--from <run dir>` rebuilds the brief for a finished scan or scheduled-sweep batch without re-running it. `--tui` browses the result in the terminal instead of printing it. |
| `deps [dir]` | How far each direct npm dependency is behind (newest patch, minor and major outside a release cooldown, measured from the locked version), and which advisories an upgrade clears, judged against the registry rather than npm's own fix flag. `--audit-gate` fails on a shipped advisory with an available fix. `--update` proposes the updates on a branch `commitwork/deps-<id>` in that repository, built in a scratch worktree with its hooks and install scripts off; `--merge` fast-forwards it when every change is allowed to merge, the repository's own tests pass (`--trust-repo-manifest`) and shipped advisories do not rise; `--tui` picks the update types and packages. What may change is the `depsProdUpdateTypes`, `depsDevUpdateTypes`, `depsAutoMergeTypes` and `depsCooldownDays` settings, narrowed by the repository's committed `.github/dependency-updates.json`. `--history` draws how closely each release was found and applied, from the deps ledger. Experimental (flag `npm-updates`). |
| `sarif [--from <run dir>] [--out <file>]` | Exports a finished `run`, `scan` or sweep batch as SARIF 2.1.0, one log per repository. Only a measured finding with a severity becomes a result; a lane that did not measure is a tool execution notification, and an undetermined row goes to the run's properties with its original claim. |
| `scan-images` | CVE-scans local container images via Trivy (OS packages + language deps). |
| `reindex --out <dir>` | Regenerates `index.md` + summaries from existing report files — no re-run. |
| `sbom-review --project <name> \| --group <area> \| --repo <path>` | Reviews the CycloneDX SBOM of one project or a whole area: which components the product actually declares (vs. local tool binaries, installed trees, vendored code), licences, known vulnerabilities (`--vulns`, osv-scanner), weak identities and tag-pinned actions, and whether the SBOM predates a lockfile change. Reads the newest scanned SBOM or makes one (`--generate`). Writes JSON, Markdown and a self-contained HTML page under `reports/sbom-review/<target>/`. Not checked and no SBOM are reported as undetermined, never as clean. |
| `doctor` | Tool/service availability (node, npm, docker, act, semgrep, …) with a per-tool install hint. |
| `setup [--yes] [--only a,b]` | Cross-platform scanner installer driven by [`manifests/install-catalog.json`](manifests/install-catalog.json): for each tool, the first manager present wins, in the order a pinned release tarball, brew, winget or scoop per platform, then pipx, npm, cargo, gem, composer or go. On Linux apt or dnf comes last and installs only those managers (pipx, go, cargo, Ruby's gem, composer), the Elixir runtime, the PHP CLI, bubblewrap and passt, never a scanner, because distribution versions trail by years. gitleaks and trufflehog install from their upstream release tarball on every platform, ahead of brew, winget or scoop: the tag and each platform and architecture's SHA-256 are pinned in the catalogue, a mismatch is refused, and only the tool's binary is copied, to `~/.local/bin`. apt and dnf run as root or through passwordless `sudo -n`; otherwise setup prints the one `sudo apt-get install …` line that would supply the missing managers, and a second `setup --yes` then installs the scanners they unlock. The CI `installer` job installs a scanner through pipx on Ubuntu on every pull request and on every push that changes more than prose. Offered once on first interactive launch (stamped in `~/.commitwork/setup.json`); never prompts in non-TTY runs (launchd/CI) or under `CW_SKIP_SETUP=1`. |
| `help` | Usage. |

<details>
<summary><strong>Options</strong></summary>

| Flag | Meaning |
|---|---|
| `--manifest <path\|name>` | Manifest file path, or a bundled name under `manifests/`. |
| `--repo <path>` | Target repo path; overrides `manifest.repoPath`. |
| `--root <dir>` | (`scan`) Root to discover git repos under; repeatable. |
| `--skip <name>` | (`scan`/`scan-images`) Name substring to exclude; repeatable. |
| `--filter <substr>` | (`scan-images`) Only images whose ref contains the substring; repeatable. |
| `--out <dir>` | (`scan`) Report output dir (default `reports/<timestamp>`). (`reindex`) The report dir to rebuild (default: the current directory). (`brief`) The run directory (default `<CW_SCAN_PATH_OUT or <sidecar>/reports/scan-path>/brief-<timestamp>`). |
| `--pc` | (`brief`) Every repository under the home directory, each scanned on its own; credential stores, the checkout and the output directory are excluded, and a directory holding 100 or more repositories is set aside unless `--include-collections`. Lanes that build a repository never run here, even with `--allow-build` or `--trust-repo-manifest`. |
| `--url <baseURL>` / `--urls <file>` | (`scan`) Live base URL for runtime scanners — one target, or a JSON map slug\|basename → baseURL for a fleet. `$CW_TARGET_URL` is also honoured, and a per-repo `commitwork.url` file only with `--trust-repo-manifest`. |
| `--act` | For checks that define an `act` block, run the real workflow via `act`. |
| `--strict` | Treat unmet requirements as a failure instead of a skip. |
| `--dry-run` | Print each check's commands without executing anything. |
| `--trust-repo-manifest` | Execute commands from a repo-local `commitwork.json`, run lanes that execute a script the scanned repo supplies (`requiresRepoTrust`: `authz-test` and `wp-dynamic-witness`; without the flag they record `noscan`), honour a repo's `commitwork.url`, and (`scan`/`brief`) run the lanes that build the scanned repository, as `--allow-build` does. **Untrusted by default** — running commitwork inside a hostile checkout must not be an RCE. (`COMMITWORK_TRUST_REPO_MANIFEST=1` also works.) |
| `--allow-build` | (`scan`/`brief`) Run the lanes that build the scanned repository (`sast-codeql-swift`, `sast-codeql-go`, `lint-rust-clippy`: the ones `run all` contains), in the host sandbox. It allows nothing else `--trust-repo-manifest` does. Without either flag those lanes record `noscan`; `brief --pc` never runs them. |
| `--no-fail-fast` | Keep going after a failing check. |
| `--verbose` | Print the GitHub-only steps each check deliberately drops. |

Env: `COMMITWORK_MANIFEST`, `COMMITWORK_REPO` mirror `--manifest` / `--repo`. Every input path is
env-overridable (`CW_*`) so the test suite runs entirely on fixtures.
</details>

### Adding a repo

1. Write `manifests/<repo>.json` against [`schema/manifest.schema.json`](schema/manifest.schema.json):
   each check maps a workflow to its `local` command(s), declares `requires` (tools/secrets/docker)
   and an `egress` class, tags `groups`, and documents `skipsOnGitHub`.
2. `commitwork list --manifest <repo>` to verify readiness.

Or drop a `commitwork.json` at the root of the target repo and run commitwork from that root: a
repo-local manifest is read from the current directory, never from `--repo`. Repo-local manifests are structurally
validated on every load and refuse to run until you inspect (`--dry-run`) and opt in
(`--trust-repo-manifest`). For the **monitor**, repos usually don't need registering at all — see
below.

### On GitHub's runners: the GitHub Action

[`action.yml`](action.yml) is a composite action. It runs `commitwork run <checks>` with the
bundled security baseline over a checkout, exports the run with `commitwork sarif`, and uploads the
SARIF to code scanning. With `pr-review: 'true'` it also shows the findings on the pull request, as
inline comments on changed lines and one summary comment ([below](#reviewing-a-pull-request)).

```yaml
jobs:
  baseline:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      security-events: write  # the SARIF upload
      actions: read           # the SARIF upload, in a private repository only
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: Portll/commitwork@<commit-sha>
        with:
          install-tools: 'true'
```

The public repository has no release tags. Pin `Portll/commitwork` to a commit SHA on its `main`.

| Input | Default | Meaning |
|---|---|---|
| `checks` | `fast` | A check id or group of the security baseline, as `commitwork run` takes it. |
| `path` | `.` | The repository to scan, relative to the workspace. SARIF paths are relative to it, so it should be the root of a checkout. |
| `sarif` | the runner's temp directory | Where the SARIF is written, relative to the workspace. |
| `upload-sarif` | `true` | Upload the SARIF to code scanning. Needs `security-events: write`. |
| `fail-on` | `error` | The lowest SARIF level that fails the step: `error` (critical and high), `warning` (also medium), `note` (any result), or `none`. |
| `fail-on-unmeasured` | `false` | Also fail the step when a lane did not measure. Otherwise each such lane is a warning annotation. |
| `install-tools` | `false` | `true` runs `commitwork setup --yes` for the scanners the selected lanes that can run on this checkout require; a comma-separated list installs those scanners instead. |
| `trust-repo-manifest` | `false` | Pass `--trust-repo-manifest`, so lanes that execute a script the scanned repository supplies can run. |
| `cache` | `true` | Keep scanner installs, lane results whose inputs did not change, and source parses between runs with `actions/cache`. `false` starts every run cold. |
| `pipeline` | `true` | Run the analysis pipeline over the SARIF before it is uploaded (below). `false` uploads the baseline's SARIF as it is. |
| `dismissals` | `.commitwork/dismissals.json` | The dismissals file, relative to the scanned repository. On a pull request it is read from the base commit. |
| `pr-review` | `false` | On a `pull_request` event, `true` posts inline comments on changed lines and keeps one summary comment up to date; needs `pull-requests: write`. `handoff` posts nothing and leaves a file for a second workflow to post with (see forks below). |
| `review-level` | `warning` | The lowest SARIF level reported: `error`, `warning` or `note`. |
| `review-max-comments` | `25` | The most new inline comments one run posts, 0 to 50. Every finding is still in the summary comment. |
| `review-scope` | `diff` | `diff` lists findings in files the pull request changes and counts the rest; `all` also lists findings in unchanged files. |
| `github-token` | the job's `GITHUB_TOKEN` | The token the review is posted with. |

Outputs: `sarif` (empty when none was written), `report-dir` (each lane's report and
`checks-status.json`), `exit-code` (of `commitwork run`), `results`, `unmeasured` and `failed`; with
`pr-review`, also `review` (what it did), `review-url`, `review-comments`, `summary-url` and
`review-handoff` (the hand-off file's path, when the review was handed off).

**What a hosted runner has.** The action installs Node 26 with `actions/setup-node`, which stays on
PATH for the rest of the job. A GitHub-hosted runner has none of the scanners most lanes wrap. With
`install-tools` left `false`, `fast` runs its Node lanes and records each lane whose scanner is
missing as not measured, naming the tool: gitleaks, TruffleHog and Semgrep on every repository,
zizmor where it has workflows, and the Deno, Rust and C lanes where it has their files. Each of those lanes appears in
the SARIF's tool execution notifications, in the job summary and as a warning annotation, and none
is reported as clean. `install-tools: 'true'` installs what `fast` needs that a Linux runner can
install: Semgrep, zizmor and flawfinder through pipx, and gitleaks and TruffleHog from release
binaries whose SHA-256 the install catalogue pins. cppcheck, which the catalogue installs on Linux
only through Homebrew, stays missing. The install's time on a hosted runner has not been measured. With
`checks: all` it tries every catalogued scanner the group names, which takes far longer. Lanes run
under bubblewrap where it works on the runner. Otherwise a lane that executes repository code
records `noscan` and the rest run unconfined, and each lane's row in `checks-status.json` records
which.

**Less CPU without less coverage.** Every lane the group names still runs, or is reported as not
measured, exactly as before; the savings come from not doing work whose answer is already known.
- **Only the scanners a lane can use.** Before installing, the action asks each selected lane's path
  gates (a `.git`, the files it reads, a source of its languages) whether it can run on this
  checkout. `commitwork run` skips a lane whose gates fail whatever is installed, so its scanner is
  not installed for it. On the dirty scan canary `fast` installs 3 scanners instead of 8 and `all`
  21 instead of 41; on this repository, 6 instead of 8 and 28 instead of 41.
- **Installs kept between runs.** Release binaries, pipx environments and Go binaries install into
  the action's own `~/.cache/commitwork-tools`, which is cached, keyed on the runner image, the
  install catalogue, the pins and the scanner list. Only what the action installed is cached, not
  the runner's preinstalled pipx tools. A restored scanner is still checked by `setup` before it is
  used. Lane results and parses are cached per job, and every run saves its own.
- **Lane results kept between runs.** Lanes that declare `reuse` (CodeQL, Joern, cppcheck) restore
  their last result when the key, which covers every input the lane reads, has not changed
  ([`bin/lib/lane-reuse.mjs`](bin/lib/lane-reuse.mjs)). Any other change runs the lane.
- **Parses kept between runs.** The pipeline caches each file's parse by its content, so only
  changed files are lexed again. On this repository (4,963 source files) the pipeline took 4.2 s of
  CPU cold and 0.36 s with the cache warm, measured with `process.cpuUsage()` and written to
  `pipeline.json` in the report directory.

**The pipeline.** Between the SARIF export and the upload, [`bin/lib/action-pipeline.mjs`](bin/lib/action-pipeline.mjs)
runs nine stages and writes what each found to `pipeline.json` and to the SARIF.
1. **Parse:** every source file, lexed by [`bin/lib/source-nodes.mjs`](bin/lib/source-nodes.mjs) with comments and strings masked. When the baseline found nothing, only the files the change touched are read.
2. **Languages:** each file's language, and whether it was lexed, read as a whole file only, or could not be read (`void`, never guessed).
3. **Site map:** functions, methods and classes with their lines and calls, routes (Express, Flask, FastAPI, Spring, Go, Rust, WordPress) and request-input lines.
4. **Weaknesses per node:** each result attached to the innermost node holding its line.
5. **Chains into findings:** weak nodes joined when one calls the other directly or through one node, as one `CWF-` finding with the highest level among its results (never a new one) and the route or input it is reachable from.
6. **Mapping:** the commitwork class (CW, from [`manifests/semgrep-classes`](manifests/semgrep-classes)) and CWE ids from the rule, the class manifest or `monitor/ruleId-cwe.json`. A rule that asserts neither stays unmapped and is counted; its name is not read for a CWE.
7. **Remediation:** the rule from [`manifests/remediation-rules.json`](manifests/remediation-rules.json), class first, then CWE, with what it closes, the class it could introduce and how to verify it.
8. **Dismissals:** the dismissals file (below).
9. **Exclusions:** `commitwork-exclude-*` markers in code comments (below).

A stage that cannot run leaves the SARIF as the baseline wrote it and says why in a warning, so a
pipeline failure never hides a result.

**Dismissals.** `.commitwork/dismissals.json` records judgements on findings:
`{"version": 1, "dismissals": [{"rule": "secrets/generic", "file": "test/**", "reason": "test fixtures hold fake keys", "expires": "2027-06-30"}]}`.
Each entry needs a `reason` and an `id` (a result's identity or a `CWF-` finding) or a `file`
(exact, or a directory ending in `/**`), so none can match everything; `rule`, `id` and `file` must
all match. An expired entry no longer applies and is listed. A dismissed result keeps its place in
the SARIF with an external, accepted suppression and does not count toward `fail-on`. On a pull
request the file is read from the base commit, so a change cannot dismiss its own findings; when the
base cannot be read, nothing is dismissed.

**Exclusion markers.** A comment marks code a reviewer has looked at:
`// commitwork-exclude-next-line[CWE-78]: runs a fixed command`, `commitwork-exclude-line`, or a
`commitwork-exclude-start: reason` / `commitwork-exclude-end` block. The scope in brackets may name
CW classes, CWEs or rule ids and leaves the marker covering every result when absent. A reason is
required; a marker without one, an unclosed block or a stray end is refused and reported. A marker
already on the base branch gives the result an in-source, accepted suppression. One the pull
request adds is recorded as `underReview`, listed in the job summary, and still counts toward
`fail-on` until it merges.

**How the step ends.** `commitwork run` exits 0 whatever it found, 1 when a lane failed to execute
and 2 when it could not run. The action therefore judges findings from the SARIF, against
`fail-on`. Exit 1 or 2, a failed export or a missing SARIF fails the step whatever `fail-on` says.
The upload runs before the step fails, so a failing run's findings still reach code scanning.

**Untrusted by default.** The action runs only the bundled baseline (`--manifest
security-baseline`), so it never reads a repository's own `commitwork.json`. It clears an inherited
`COMMITWORK_TRUST_REPO_MANIFEST` and runs a repo-supplied script only when `trust-repo-manifest` is
`'true'`.

Code scanning on a private repository needs GitHub Advanced Security, and without it the upload
fails the step. Set `upload-sarif: 'false'` there and keep the SARIF from the `sarif` output.
[`.github/workflows/github-action.yml`](.github/workflows/github-action.yml) runs the action from this
checkout over the dirty scan canary, once with no scanner installed and once with `install-tools`.

#### Reviewing a pull request

```yaml
on: pull_request

jobs:
  baseline:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write    # the review
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
          ref: ${{ github.event.pull_request.head.sha }}  # the commit the diff is of, so lines match
      - uses: Portll/commitwork@<commit-sha>
        with:
          install-tools: 'true'
          upload-sarif: 'false'   # or keep it, and add security-events: write
          pr-review: 'true'
```

Two things are written, through the REST API with the job's own token, and nothing else:

- **Inline comments.** A finding on a line the pull request changed becomes an inline comment, in one
  review of event `COMMENT` per run. It never approves and never requests changes, so it cannot block
  a merge; `fail-on` stays the gate. A review is posted only when a run finds something on a changed
  line that no earlier review reported, and it carries at most `review-max-comments` (25) comments.
- **One summary comment.** It lists every finding in the changed files, counts the rest (`review-scope:
  all` lists them), names every lane that did not measure, and links the run. It is created when
  there is first something to show and then edited in place when a push changes it, so the pull request shows
  the current state without a new comment each time. A run that changes nothing edits nothing.
  Findings the pipeline marks as dismissed or excluded on the base commit are counted there, not
  shown; an exclusion marker this change adds is still shown, so a change cannot silence itself.

Each inline comment carries a hidden marker keyed on the finding's line-free identity, so a finding
that only moved lines is not posted again. Only comments by `github-actions[bot]` count, as markers
or as the summary, so pasting one silences nothing; a run whose token is another account's re-reports
until `CW_REVIEW_AUTHORS` names it.

That keeps the action well inside GitHub's limits: one run makes three paged reads and at most two
writes, a review and one comment edit. GitHub asks integrations not to create content in bursts,
and a busy pull request gets one edited comment rather than one per push.

Scanner text sits in a code block, so it cannot mention anyone, link or render markup, and a
secret-scanning lane's message is never repeated: the comment names the rule and the line, and the
text stays in the SARIF.

- **Checkout.** `pull_request` checks out the merge commit by default, whose line numbers can differ
  from the head commit's. When the checkout is not the head commit, nothing is placed inline and the
  summary says why. Check out `github.event.pull_request.head.sha`, as above.
- **Failures.** A review asked for and not posted (no token, a refused permission, an API error)
  fails the action at its last step, after the upload, with the reason in the log and the job
  summary. If GitHub refuses an inline line, those findings go in the summary instead
  (`posted-without-inline`).
- **Code scanning.** `upload-sarif` still works beside the review. Repositories with GitHub Code
  Security get the same findings as code scanning alerts as well.
- **Privacy.** The scan runs on the runner, as everywhere else. Nothing leaves it except the comments,
  posted to the repository's own pull request.

#### Pull requests from forks

A pull request from a fork runs with a read-only token, so its scan job cannot post. There the
action writes a hand-off file beside the SARIF (`review` is `fork-handoff`, a warning, not a failure)
and puts the findings on changed lines in file annotations, which need no write access. To get the
comments too, upload both files and post them from a second workflow that runs on `workflow_run`,
holds the write token, and checks out and runs nothing from the pull request.
[`review/action.yml`](review/action.yml) is that posting step. It treats the files as untrusted:
it posts only when the pull request is open and its head is the commit and repository the scan ran
for, keeps no link from the SARIF, and takes its settings from its own inputs. Never use
`pull_request_target` for this, which would run a contributor's code with a write token.

```yaml
# .github/workflows/commitwork.yml: the scan, with no write permission
on: pull_request
jobs:
  baseline:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
          ref: ${{ github.event.pull_request.head.sha }}
      - id: commitwork
        uses: Portll/commitwork@<commit-sha>
        with:
          install-tools: 'true'
          upload-sarif: 'false'
          pr-review: handoff    # every pull request, fork or not, is posted by the second workflow
          sarif: commitwork-out/commitwork.sarif
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        if: always() && steps.commitwork.outputs.review-handoff != ''
        with:
          name: commitwork-review
          path: commitwork-out/
```

```yaml
# .github/workflows/commitwork-review.yml: the posting, on the base repository's code only
on:
  workflow_run:
    workflows: [commitwork]   # the scan workflow's name
    types: [completed]
jobs:
  post:
    if: github.event.workflow_run.event == 'pull_request'
    runs-on: ubuntu-latest
    permissions:
      actions: read           # download the scan run's artifact
      pull-requests: write    # the comments
    steps:
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with:
          name: commitwork-review
          path: commitwork-review
          run-id: ${{ github.event.workflow_run.id }}
          github-token: ${{ github.token }}
      - uses: Portll/commitwork/review@<commit-sha>
        with:
          sarif: commitwork-review/commitwork.sarif
          handoff: commitwork-review/commitwork-review.json
```

Neither workflow needs `checks: write`: annotations come from workflow commands, and no check run is
created. A pull request from a branch of the same repository can use the one-job setup above
instead; `pr-review: 'true'` hands off on its own when it sees a fork.

## 2. The security baseline — 92 checks

[`manifests/security-baseline.json`](manifests/security-baseline.json) is the portable check set,
organised into twelve groups (`all`, `fast`, `supply-chain`, `deep`, `runtime`, `compare`, `langs`,
`rust`, `elixir`, `haskell`, `cobol`, `wp-dynamic`). Each check wraps a scanner, normalises its output into
commitwork's finding schema, and records `noscan` naming the missing tool when a check applies to
the repository but its binary is absent. Group membership is the union of the top-level `groups`
map and each check's own `groups` tags. **85 are in `all`**, the group the schedule runs. The seven outside it are `sast`
(Semgrep, off by default since 2026-12-15, with Opengrep's `sast-opengrep` in `all` and `fast` in its place),
`sast-auto` and `secrets-betterleaks` (the `compare` group: second engines whose counts stay out of
the headline total), `lint-rust-clippy`, `sast-codeql-swift` and `sast-codeql-go` (all three
build the code), and `wp-dynamic-witness` (the `wp-dynamic` group: it runs the plugin).

| Area | Checks |
|---|---|
| **Secrets** | gitleaks · TruffleHog · mainframe credentials in COBOL and JCL (`secrets-cobol-jcl`) |
| **SAST** | Semgrep · Opengrep · CodeQL (JS/TS, Java, Ruby, Python, C/C++, Swift, C#, Rust, Go) · gosec · Joern · Bearer · bandit · Brakeman · Sobelow · phpcs / Psalm · cppcheck · flawfinder · Node hazards · weak randomness in credentials |
| **Dependencies** | OSV · dep-scan reachability · govulncheck · npm/yarn audit · retire.js · bundler-audit · cargo-audit · JVM + Gradle · provenance · dependency content (install hooks, lockfile integrity, version drift) · Renovate |
| **Supply chain** | Socket · GuardDog · SBOM (CycloneDX / Syft) · vendor-scan · model artefacts and dataset loader configs · commit provenance and commit velocity |
| **IaC & CI** | Trivy config · Hadolint · actionlint · zizmor · Actions gaps · shellcheck · gradle-wrapper |
| **Compromise evidence** | web shells and droppers (`webshell-detect`) with a YARA second witness (`yara-witness`) · attacks recorded in the tree's logs (`log-evidence`) · the tree against its records (`tree-integrity`: git drift on a deployed web root, installed-package RECORD hashes) |
| **Agent configuration** | agent instruction files (`agent-instructions`) · MCP servers, hooks and permission grants (`agent-config`) |
| **Runtime / DAST** | Nuclei · BOLA + authz probes · TLS & security headers · API fuzzing |
| **Posture** | Prowler (GitHub cloud posture) · OpenSSF Scorecard · WCAG a11y |
| **Mobile** | Android and iOS manifests (`mobile-manifest`) |
| **WordPress** | core and plugins against wordpress.org checksums, files loose in `wp-content/plugins/` (`wp-integrity`) · core, plugin and theme versions against wordpress.org's release list and WPVulnerability (`wp-advisories`) · access control and CSRF guards read from source (`wp-authz`) · an opt-in Playground witness of broken access control (`wp-dynamic-witness`) |
| **Code-quality signals** | stub-detect · minify-detect · deno lint/check · ruff · golangci-lint · PMD · clippy · rustfmt · hlint |
| **Mainframe** (optional) | [cobolwork](https://github.com/Portll/cobolwork): one security lane, `sast-cobol-cobolwork` (COBOL/CICS/JCL data flow, credentials and authority grants), plus `cobol-inventory` (what COBOL is present and which copybooks are missing) and `secrets-cobol-jcl` (gitleaks with cobolwork's RACF/JCL/TSO rule pack). A separate repository with no dependencies; when it is not installed these lanes record `noscan` naming it, never a clean zero |

The DSN rule (a credential in URL userinfo, which neither gitleaks nor TruffleHog carries by
default) is not a fleet lane. It lives in this repository's own `.gitleaks.toml` and in
`bin/secrets-sweep.mjs`, which `bin/pre-publish.mjs` runs over commitwork itself
([method](docs/SECRETS-SWEEP.md)).

### The Top 100 — what any of this actually covers

[docs/TOP-100.md](docs/TOP-100.md) is a taxonomy of **110 vulnerability classes** extending the OWASP
Top 10, which appears as a crosswalk column rather than as ten of the list. Every entry is phrased as
a *defect* — a property of the system, true or false of a given commit — rather than as an attack or
an outcome, so it can be machine-evaluated.

Each class carries an evidence tier stating what commitwork can prove about it: **provable** (a check
in `all` produces evidence you can re-derive), **provable but uninstalled**, **indicative** (a
candidate automation cannot settle), **partial**, and **unobservable** — no check looks. The
per-tier counts live in the document rather than here, so they move with the lanes instead of going
stale in prose. The unobservable classes are published *as part of the taxonomy* rather than omitted
from it.

## 3. The scheduled fleet monitor — `monitor/`

Promotes commitwork from a per-repo runner into a **scheduled monitor over declared areas**. No new
server stack: a registry, a scheduler, a rollup, and viewers.

The registry (`monitor/private/projects.json`, `CW_REGISTRY` overrides; a redacted
`monitor/projects.example.json` loads in its place, with a warning, on a checkout that has none)
takes Steam-library-style **roots** — folders scanned for git repos (org subfolders up to
`maxDepth`), each discovered repo becoming a project; explicit entries win over discovery, `~/`
expands per machine. **Areas** are the declared unit of report output, retention, freshness and
identity; registry-entry to area is N:1 and declared, never inferred from a sweep's contents. A
scheduled caller (`CW_REGISTRY_REQUIRE_REAL=1`, set on every generated launchd agent) refuses the
example registry rather than sweeping it. `commitwork init --root <dir> --repo <path>` writes a
validated registry with one `local` area that claims every declared and discovered repository,
creates `monitor/private/` (or links it to `--private-dir`), and lists each optional private
record with what its absence means and which shipped `*.example.json` gives its shape. It never
overwrites an existing file and never copies an example into a live store.

```
sweep.mjs [group] [project|--all] [--dry]
  │  batch-manifest.json anchors each repo's SHA/branch/dirty state   ← intent, before
  ├─ scanner-preflight --update                          (tool versions; trivy/grype databases)
  ├─ per repo: bin/commitwork.mjs run <group>  ──▶ reports/sweep-<stamp>-<area|all>/
  ├─ rollup.mjs   ──▶ {rollup.json, dashboard.html, REMEDIATION.md, lifecycle.json, history/}
  ├─ preflight-build · issue ingest · liveness · timeline · runtime-report · races  (non-blocking)
  ├─ compact-reports.mjs --apply                         (retention; reports/ once hit 37G)
  ├─ export-overwatch.mjs                                (rollup → the overwatch-layer)
  └─ batch-verdict.json + sweep-journal.jsonl            ← what happened, after
```

With no project named, a sweep covers the registry's primary area; `--all` fans out one child
sweep per area. Preview the resolved fleet without running anything:
`node monitor/sweep.mjs all --all --dry`.

**Historical slices + verified-remediation ledger.** Every rollup is a *slice* — a historically
accurate, provenance-gated cut through the fleet. `monitor/ledger.mjs` keeps the ledger whose
evidence tiers decide what counts as *cleaned*; weak evidence never does.

**Dependency remediation pull requests.** `monitor/remediation-pr.mjs` plans a dependency bump for
each Go advisory govulncheck proved reachable, and proposes one only when a probe confirms the
advisory is still live on the upstream default branch. With the policy's mode at `draft-pr` or
above, `bin/remediation-draft-pr.mjs --open` takes each proposal, applies the bump in a scratch clone
of the default branch, re-runs the build and govulncheck, and opens the pull request as a draft: on
an own repository directly, on any other through a fork. It stops on an opt-out, an existing PR or
issue for the same fix, a cap or anything it could not read, and records the PR, or why there is
none, on the advisory's issue. [docs/DRAFT-REMEDIATION-PRS.md](docs/DRAFT-REMEDIATION-PRS.md) has
the rules and how to enable it.

**Failure taxonomy.** The monitor ships a classification of every way an oversight system can say
"this is fine" while being wrong: **edition 19, 208 classes**, held as
[`monitor/failure-taxonomy.json`](monitor/failure-taxonomy.json) with prose renderers, because
editions past v3 never took prose and the registry is the source of truth. Its sibling
[FALSE-CLEAN-TAXONOMY.md](monitor/FALSE-CLEAN-TAXONOMY.md) records every time *this* system did it,
with citations.

## 4. The panel — `admin/` (:7878)

Zero-dependency local web panel (`node:http` and siblings only) over the monitor's evidence. Binds
**loopback only**; the outside world reaches it exclusively through a declared cloudflared tunnel.
Front door: scrypt passwords, TOTP, passkeys (WebAuthn) and SSO that authenticates an existing
account but never creates one, a loopback-only bootstrap window, and a fail-closed store.

The section rail has three parts:

- **All projects** — Overview · Rollups · Remediation · Project list · Agent follow-ups · Decisions &
  reviews · Reporting deadlines. These pages cover every project and ignore the picker.
- **Project** — the project picker, then six workspaces for the selected project: **Summary**,
  **Findings** (all findings, security risks, code quality, accessibility, and every scanner page
  through a check selector), **Websites & services**, **Site map**, **Work** and **History**.
- **Manage** — Check schedules · Check configuration · Credentials & connections · Get set up
  (hidden once complete or dismissed) · Configuration · Memory records · Actions runner · Service
  operations.

Two details carry the house rules into the UI. **Count badges are cleared, not zeroed**, when a
source is missing or unparsed — a tab nobody has scanned must never read the same as a tab that was
scanned and came back empty. And the **Issues** view splits a row's disposition into two dropdowns —
a *ruling* (is the finding real) and a *fix type* (how it was addressed) — because they are two
questions, and collapsing them is how a suppression gets filed as a fix.

The page is assembled from `admin/panel.html` and the `admin/menus/` components, and its client
code is fourteen classic scripts under `admin/static/panel-*.js`, loaded in a fixed order with
`panel-boot.js` last. See [admin/README.md](admin/README.md).

`/api/exposure` answers the operator's question directly: what is reachable from outside, and is it
running software with known unpatched findings?

On the operator port (`127.0.0.1:7879`, never routed by the tunnel) the Scanners view can scan a
directory or every repository on the machine, and shows the remediation brief each scan writes. The
published port has no such control. See [admin/SPEC-scan-path.md](admin/SPEC-scan-path.md).

## 5. Compliance evidence — `cra/`

EU Cyber Resilience Act Art. 14 reporting obligations apply from **11 September 2026**. This module
turns the monitor's existing evidence into that compliance surface:

- a repo → **product** registry (the CRA regulates products, not repos);
- a 30-minute exploited-vulnerability watch (KEV × EPSS) opening hash-chained **cases** with the
  24h / 72h / 14-day clocks;
- per-product CycloneDX **SBOM** and **VEX** exports mapped from the provenance-gated lifecycle;
- POA&M / SOC 2 / OSCAL evidence, and signed hash-chained attestations.

**Everything it emits is a draft.** Submission to an authority is always a human act.

## 6. Viewers and code graph — `sitemap/`, `map/`, `chunk-diff/`, `codegraph/`

`sitemap/` renders a repo as a 3D site: services as buildings, severity as encoded glow, connections
as routes. `map/` is the modernization map engine, rendering migration state across a codebase.
`chunk-diff/` is an N-way Markdown comparison sidecar with chunk-fingerprint identity and a
secret-scan gate on the review UI. All emit **self-contained HTML** — data inlined, `file://` safe,
no CDN — which is a hard rule everywhere in this repo.

`codegraph/` is a symbol graph of this repository: export surfaces, importers, blast radius and dead
exports, read by a hand-rolled lexer that V8's own parser checks in both directions. Its answers are
served to agents through the MCP server.

## 7. MCP server — `mcp/`

`node mcp/server.mjs` (stdio JSON-RPC, zero-dep) exposes commitwork to coding agents. They can
**gate their own commits** (`run_checks`, restricted to bundled manifests, or without blocking
through `run_checks_start` and `run_checks_result`), **read the evidence as
context** (`coverage`, `readiness`, `open_cases`, `poam`, `findings`, `list_products`, resources),
**work the issue tracker** (`issues_ready`, `issue_claim`, `issue_close`, which refuses `fixed` for
scanner-sourced issues, `issue_dispositions`, and `issue_judge`, which appends a ruling and never
deletes the finding), **query the code graph** (`code_about`, `code_blast_radius`,
`code_dead_exports`), **relate findings to lanes, repositories and areas** (`graph_neighbours`),
and read `turn_efficiency` aggregates.

## 8. Supporting machinery

**Deployment declaration — `bin/deploy.mjs`.** Areas declare their public hostnames; deploy renders a
cloudflared ingress *fragment* (dry-run by default), and `--verify` compares declaration against
reality on five axes (declared / routed / dns / origin / authAt), exit 1 on drift. No credentials, no
DNS mutation. `public` + `requiresAuth` with no named `authAt` layer is refused outright.

**Secrets — `lib/secrets.mjs` + `bin/secrets.mjs`.** Credentials are *referenced*, never stored:
`~/.commitwork/secrets.json` is a pointer table holding no secret material, so it can be read and
diffed freely. A pointer names the macOS Keychain (`keychain:<service>/<account>`) or a config file
another tool already owns (`file:<absolute path>#<key>`, the weaker backend, added so Windows and
Linux resolve anything at all). `resolveInto()` returns a *copy* of the environment and never mutates
`process.env` — so the CI jobs the panel spawns cannot read the panel's own OAuth secret out of their
environment. There is deliberately no `get` subcommand: a command that prints a credential puts it
in scrollback. Writing to the keychain passes *no* value, so `security` prompts and the secret is
typed rather than sitting in argv. A missing secret is **loud**, because one export once looked for a
key in a file that does not exist on this machine, found nothing, and exited 0 — silently no-opping
for months while the sweep reported success.

**Verdict journals — `bin/verdict-journal.mjs`.** Every gate decision is journaled, *including the
suppressed turns*, because a silent turn is a decision. Rotation caps each live file and archives
rather than overwrites, so a reader who opens only the live file sees a bounded window and knows the
bound. The exposure split is load-bearing: free text lives under `.claude/`, which nothing serves;
records under `reports/` are structured fields only, because that tree goes over the tunnel.

**Reconciling audit findings — `bin/reconcile-findings.mjs`.** Multi-pass audits produce a narrative
and a findings array that drift apart. `reconcile` merges every pass into one deduplicated queue
with explicit provenance and disposition, and **exits nonzero while conflicts or unreviewed entries
remain**.

**The commit path — `bin/commit-phase.mjs`.** Commits declared paths through a per-session index,
refuses if HEAD moved, and stamps `package.json` with the parent's version and the patch bumped on
every commit it writes. See [bin/README.md](bin/README.md#the-commit-path--format-phasemjs-and-commit-phasemjs).

**The test entry point — `bin/test-run.mjs`.** `npm test` runs the suite serially through this
wrapper, which points every output the spawned production code would write under `reports/` and
`.claude/store/` into a scratch directory, fingerprints the live paths before and after, and fails
the run if one moved.

**Documentation gate — `bin/docs-doctor.mjs`.** Four documentation tiers (durable / living register /
cycle artifact / generated), each with different rules about staleness. Durable docs carry a
`verified-against: <date> <sha>` stamp; the gate exits 1 on orange, 2 on grey-only.

---

# Limitations

Planned work is on the [roadmap](https://www.commitwork.online/roadmap/).

### Coverage

- **Some Top-100 classes have no bundled check**, and others are only indicative: a candidate is
  raised that automation cannot settle, and it is recorded as `undetermined`, not as a finding.
  Per-class coverage is in [docs/TOP-100.md](docs/TOP-100.md).
- **A check whose binary is absent reports `noscan`**, naming the missing tool. That is not
  coverage, and which lanes it applies to depends on the machine: `commitwork doctor` lists them.
- **The overwatch export is capped.** Each repository's record carries its top five CVE findings,
  every scanner category's counts and the top three rows per category, and says when it was
  truncated.

### The sitemap viewer

Keyboard access, a find-a-service box, text severity labels (`CRIT`/`HIGH`/`MED`/`LOW`) and light
and dark modes are in place. Orthogonal routing for roads and wiring, five of the six exterior
views specified in [EXTERIOR-VIEWS.md](sitemap/EXTERIOR-VIEWS.md) and label de-cluttering at fleet
scale are not.

### Not implemented

- **Slice backfill.** `--backfill <slug>@<sha>` is reserved in `bin/slices.mjs` and prints
  `backfill: reserved, not yet implemented`.

### CRA evidence is drafts only

A case opened by a declared incident, a KEV listing or an EPSS score at its threshold or above runs
the Art. 14 clocks: a 24h
early warning, a 72h notification and a final report (14 days for a vulnerability, one month for an
incident). It is on the filing (`article14`) track only when its product's reporting locale is an
EU Member State or `EU`, or the product declares `market.eu: true`; otherwise it runs on the
`bestpractice` track and files nothing. A `crit` or `near-miss` case runs on the `internal` track,
a 72h triage and 30-day remediation policy that is not an Art. 14 obligation. The shipped example registry
(`cra/products.example.json`) has `market.eu: false`. Preflight flags placeholder manufacturer
fields, and a manufacturer with `establishedInEU: false` and no EU representative once any product
declares `market.eu: true` (CRA Art. 18). Nothing is submitted automatically. The `TODO` strings
across `cra/*.mjs` (support-period end, CVD policy URL, the security-update delivery mechanism) are
placeholders the generated drafts carry until the registry supplies them.

### What this is NOT

- Run locally, it does **not** reproduce GitHub-side reporting (Security tab, PR comments, issues,
  artifacts). Those are reporting and orchestration, not checks — read the local stdout or the
  generated reports. The [GitHub Action](#on-githubs-runners-the-github-action) uploads its SARIF
  to code scanning; it posts no PR comments and opens no issues.
- It does **not** apply fixes on its own authority. Its remediation tooling drafts — prompts,
  hand-offs, hardener diffs, an issue loop that is dry-run by default. The one thing it opens is a
  draft dependency-remediation pull request, and only when the operator has set the policy file's
  mode to `draft-pr` or above. Merging that pull request, applying any other fix, submitting a
  notification and mutating DNS all stay human acts by design.

---

## Commands

```sh
npm test                          # the full suite, through bin/test-run.mjs
node bin/docs-doctor.mjs          # documentation freshness gate
node bin/projectstatus.mjs        # regenerate monitor/private/PROJECTSTATUS.md + reports/projectstatus.html
node monitor/sweep.mjs all --all --dry   # resolve the whole fleet, run nothing
node bin/verdict-journal.mjs --tally
node bin/commit-phase.mjs -m <msg> -- <paths>   # commit on a shared tree
```

## Deliberately malicious test fixtures — read this before you scan this repo

`fixtures/scan-canary/` holds two synthetic repositories, `clean/` and `dirty/`, that the canary
tests point the scanners at: across the sixteen lanes it plants, `dirty/` must produce the findings
`fixtures/scan-canary/EXPECTED.json` names and `clean/` must produce none, so a detector that has gone
silent cannot pass as a tidy tree.

**`dirty/` is hostile by design. Your scanner and your antivirus are expected to fire on it, and
that hit is the correct result rather than a finding against this repository.** Eighteen of the
files are model artifacts — nine in each tree — and the dirty ones carry real attack structure:
`dirty/model.pkl` is a pickle whose opcodes call `os.system` on load; `dirty/real/real.keras` and
`dirty/real/real_legacy.h5` are genuine Keras archives with a `Lambda` layer holding base64
marshalled Python bytecode that runs when the model is deserialised; and
`dirty/real/real_savedmodel/` is a TensorFlow graph containing `ReadFile` and `EagerPyFunc` ops.
Alongside them are a fake GitHub-shaped token, fetch-and-execute pipelines in `.claude/` and a
`Dockerfile`, two unsafe workflows (`pull_request_target` with write-all permissions, and
`workflow_run` on a self-hosted runner), an npm install hook, and injection and hardcoded-credential
patterns under `dirty/src/`.

Every payload is inert on purpose — the pickle's command is `true`, the embedded bytecode decodes to
`lambda x: x * 1.0`, and every host a payload contacts is under the reserved `.invalid` TLD (the
lockfile's `resolved` entries are ordinary integrity-pinned registry.npmjs.org URLs). The structure is
real so that structural detectors fire; the effect is nothing so that the test suite is not itself
the hazard. Do not execute or load them, and exclude `fixtures/scan-canary/dirty/` if you mirror
this repository into a scanned environment.
[.github/SECURITY.md](.github/SECURITY.md#deliberately-malicious-test-fixtures) has the file-by-file
table.

## Documentation

Four tiers — durable (stamped `verified-against`, listed here), living registers
(`<!-- living-doc -->` marker: current state, never archived), cycle artifacts (archived on close),
generated (never hand-edited) — enforced by `node bin/docs-doctor.mjs`: 🟢 fresh · 🟠 needs updating ·
⚪ unknown freshness. `node bin/projectstatus.mjs` regenerates the status document into the private stores
(+ HTML/PDF twin in `reports/`).

**The evaluation record is not in this tree.** It is audit output about private repositories and is
versioned in a private sidecar, so this index does not list it.

- [.github/CONTRIBUTING.md](.github/CONTRIBUTING.md) — how to contribute: the contributor licence agreement every contributor signs once before their first change is merged, how CLA assistant records it on a pull request, what is welcome without one (bug reports, reproductions, design discussion), the house invariants a change has to satisfy, how to tell your failure from the known test baseline, and the warning that `fixtures/scan-canary/dirty/` will trip your scanner. Lives under `.github/` for the same reason as the security policy
- [.github/CLA.md](.github/CLA.md) — the contributor licence agreement, version 1 of 7 October 2026: the agreement cobolwork and ironwork use, adapted to commitwork's AGPL-3.0-or-later, PolyForm Internal Use and Apache-2.0 wire-layer licences. A licence, not an assignment; section 8 keeps every accepted contribution under AGPL-3.0-or-later permanently, and section 9 passes it to the company on incorporation
- [CLAUDE.md](CLAUDE.md) — the agent instructions the public snapshot ships as its CLAUDE.md: what commitwork is, the commands, the house invariants and how to read the larger files. `bin/release-candidate.mjs` swaps it in; the operational CLAUDE.md for the shared working tree is export-ignored
- [.github/SECURITY.md](.github/SECURITY.md) — the security policy: where to send a vulnerability (john@portll.net, the single contact for all four components of the distribution), the 48h/7d response windows, and what is in scope. Two parts are commitwork-specific rather than boilerplate — a **false clean is explicitly in scope and is the most serious class of defect here**, because a check that lies is worse in this system than a crash; and the posture table names the defaults that are load-bearing (`--trust-repo-manifest`, `CW_ALLOW_UNSIGNED`, `CW_OAUTH_LIVE_EXCHANGE`) so an operator can tell a deliberate posture from an accident. Lives under `.github/` because root is reserved and GitHub reads it there
- [docs/THREAT-MODEL.md](docs/THREAT-MODEL.md) — the threat model for scanning untrusted repositories: per command (`run`, `scan`, `brief`, `doctor`, the monitor sweep, MCP `run_checks`/`run_checks_start`, the pre-commit hook and the standalone target tools), what commitwork executes, reads and reaches over the network. It covers the controls between a scanned tree and the host (`--trust-repo-manifest`, the host sandbox, container postures, lane environment allowlists, the single confined `claude` builder), the attacker model, trust boundaries, residual risks with severity, and what is not defended
- [LICENSING.md](LICENSING.md) — the three licences and what each covers: AGPL-3.0-or-later, **or** PolyForm Internal Use 1.0.0 by written agreement, with Apache-2.0 carved out over the wire layer `manifests/wire-layer.json` lists. The grants apply to commitwork as published at github.com/Portll/commitwork. Also: when you would need the second, why this pair, PolyForm Internal Use having no SPDX identifier, and three open questions (the licensor's legal entity, hosting and redistribution, governing law)
- [docs/AGPL-SCOPE.md](docs/AGPL-SCOPE.md) — where the copyleft boundary falls: CLI, MCP stdio and the admin API are arm's-length, `lib/` imports are not, and every artifact commitwork generates is unencumbered — the document a licensee's legal review resolves against
- [docs/THIRD-PARTY-NOTICES.md](docs/THIRD-PARTY-NOTICES.md) — every third-party work this repository redistributes, measured over the tracked set: IBM Plex (OFL-1.1), three.js and OrbitControls (MIT), the GitHub Advisory Database (CC-BY-4.0), NVD, MITRE CWE/CAPEC/ATT&CK, FIRST.org EPSS, and the CycloneDX, CSAF 2.0/2.1 and OpenVEX schemas in `schema/upstream/`, and what the two container images ship; the mark is original work and the wordmark is live IBM Plex text. Records what could not be determined, and how the two notice conditions are met (the OFL notice travels with every artifact that inlines the faces; the MIT licence travels beside `OrbitControls.js`)
- [docs/ACTIONS-MODEL.md](docs/ACTIONS-MODEL.md) — how commitwork reads a repository's GitHub Actions workflow files with its own code: the YAML subset reader, the expression language with GitHub's coercion rules and the `format()` transform, the workflow schema as data, the model of events, jobs, steps, conditions and matrix expansion, and the oracle, GitHub's own MIT parser packages installed outside the tree and imported only by tests, that grades all of it over local corpora of public repositories. The measured agreement figures and the known limits are on the page
- [docs/PUBLIC-REPOSITORY-BOUNDARY.md](docs/PUBLIC-REPOSITORY-BOUNDARY.md) — how the repository opens: one reviewed snapshot as the root commit of a fresh public history, what belongs permanently in the private sidecar, the snapshot acceptance steps, and the current state of the separation
- [docs/stack/README.md](docs/stack/README.md) — draft README for the four-part distribution (overwatch-layer, spine, memory-layer, commitwork): four repositories joined by wires with overwatch-layer on top, which layers are replaceable, the licence stack (AGPL-3.0-or-later plus PolyForm Internal Use 1.0.0 by agreement, Apache-2.0 intended for the wire layer), and each component's measured publication status. Parked here until the distribution has a repository of its own
- [docs/stack/TERMS-OF-USE.md](docs/stack/TERMS-OF-USE.md) — draft terms of use for the hosted surface and for evaluating unpublished builds, written for a solicitor's review: authorised-testing-only, South Australian law, and what the Australian Consumer Law does not let a warranty disclaimer exclude
- [docs/stack/CLA.md](docs/stack/CLA.md) — where the September CLA draft stood; now a pointer to the agreement in force, `.github/CLA.md`, and why the draft was replaced
- [docs/stack/COPYRIGHT-ASSIGNMENT.md](docs/stack/COPYRIGHT-ASSIGNMENT.md) — draft deed assigning the four components' copyright from the author to the company before the first commercial sale; South Australian deed formalities; for solicitor review under D19 item 5
- [docs/SCOPE.md](docs/SCOPE.md) — the 1.0 scope statement: the declared lanes by group and kind with their measured trust evidence, the three platforms and each one's limits, what commitwork refuses, what it leaves unmeasured and what is out of scope, every figure cited to the file or command it came from
- [container/README.md](container/README.md) — installing on Linux: `bin/install.sh` (a checkout's HEAD or a SHA-256-checked release tarball into a prefix, Node floor checked, then `setup` for the named scanners; idempotent, refuses to replace what it did not write) and the `container/Dockerfile` image (digest-pinned Debian 12 base, bwrap and pasta, seven scanners, non-root, `CW_SANDBOX=require`), with each `docker run` flag, what happens without it as measured, and what was not measured
- [container/runner/README.md](container/runner/README.md) — the Actions runner slot: one job per container lifetime, the run flags and what happens without each, the job-started hook, per-slot networks and the egress proxy, which jobs admission refuses, the self-hosted-runner waiver, and what was measured and what was not
- [docs/PLATFORM-SEAMS.md](docs/PLATFORM-SEAMS.md) — every macOS-only seam in tracked source (launchd, keychain, zsh, `/Users/` paths, Homebrew, `sandbox-exec`, macOS tools), each with its portable path or stated limit; `bin/test/platform-seams.test.mjs` fails on an unlisted one
- [docs/THEME.md](docs/THEME.md) — the house style for every surface (panel, `/config`, docsite, generated reports, terminal): dark and light colour tokens with measured contrast, the colour-vision palettes and how the theme switch works, IBM Plex type scale and weights, spacing steps, page frame, radii, borders, elevation, motion and focus, the panel component vocabulary, the decision controls in `admin/static/theme.css`, the seal and wordmark lock-up, which generated pages follow the palette and which carry their own, and a dated list of where live surfaces depart from it
- [docs/TOP-100.md](docs/TOP-100.md) — the commitwork Top 100: 110 vulnerability classes extending the OWASP Top 10, with OWASP as a crosswalk rather than ten of the list, every entry stated as a defect rather than an attack or outcome, and a per-class evidence column read from the check manifests — what the scheduled `all` sweep can prove, what is one install away, what is merely indicative, and what nothing looks at (per-tier counts live in the document, where they can move with the lanes) — plus the coverage plan for memory safety and mobile.
- [docs/LANE-TRUST.md](docs/LANE-TRUST.md) — how far to trust each lane: its fixture source, its last scan-canary result in both directions, and the share of its findings left undetermined (`monitor/lane-trust.mjs`)
- [docs/SECRETS-SWEEP.md](docs/SECRETS-SWEEP.md) — the belt-and-braces secrets method: why three scanners, the DSN class both off-the-shelf tools miss, verdict vocabulary, the class-and-count canary, and the pre-publish gate (deliberately not pre-commit)
- [docs/LAUNCHLIST.md](docs/LAUNCHLIST.md) — the launch checklist (`bin/launchlist.mjs`): publication, marketing-site, webapp and featureset profiles run against any fleet repository, measured items versus human ticks, acceptances that lapse when the evidence changes, the private store in the sidecar, and the proposed feature-census prompts with their containment rules
- [bin/review-ab.md](bin/review-ab.md) — `/review-ab` slash-command source for `bin/ab-loop.mjs`, the prompt A/B build-loop backbone
- [docs/SPEC-dataflow-oversight.md](docs/SPEC-dataflow-oversight.md) — the spec `flow/` was built from: two witnesses over the repo's producer/consumer graph that cannot share a failure mode, why the runtime witness must prove it can observe before its agreement counts, and why `contradicted` is a verdict no evidence can currently reach
- [docs/INVARIANTS.md](docs/INVARIANTS.md) — the invariants register: one row per house invariant with the test that guards it, the second check that cannot share that test's failure mode, where its number is published, its state (stated, guarded, witnessed, measured) and the measured incident behind it
- [docs/UPSTREAM-FINDINGS.md](docs/UPSTREAM-FINDINGS.md) — defects in third-party scanners that commitwork's own reporting checks surfaced: the four 2026-08-22 cases (TruffleHog's `Lob` detector, Prowler's `security_and_analysis` controls, GuardDog's `capability-*` rules, dep-scan's `in_triage` state), each with what was reported, what was true, the published count, the register property that found it and the upstream report or the reason there is none; plus the other upstream reports recorded in the tree with their tracker state on the day they were read
- [admin/README.md](admin/README.md) — the :7878 panel: routes, auth model, exposure view
- [docs/COBOLWORK-REMEDIATION.md](docs/COBOLWORK-REMEDIATION.md) — cobolwork remediation: a local model drafts line edits to one COBOL finding, `cobolwork gate` passes or fails the draft, a person applies it by fast-forward, and a later gate verifies it held
- [docs/INTRODUCED-ADVISORIES.md](docs/INTRODUCED-ADVISORIES.md) — the introduced-advisories verdict: the advisories a dependency update's resolved lockfile graph carries that the graph before it did not, keyed on (advisory, package) so a moved version is not an introduction. devDependencies are included and unknown severity blocks by default, and a graph or lookup that could not be measured is `unmeasured`, never clear. It covers the JSON contract (`commitwork deps --introduced`, schema version 1), its settings, and where CI, the local merge and spine consume it
- [docs/DRAFT-REMEDIATION-PRS.md](docs/DRAFT-REMEDIATION-PRS.md) — draft remediation pull requests: the `draft-pr` policy mode and its `draftPr` keys, how to enable it, and the rules as given/when/then — caps, own and upstream targets, the fork, opt-out and CLA/DCO detection, the duplicate search, the head probe, the build and advisory re-check, the PR body, and the issue-store events that record each PR and its merge or close
- [bin/README.md](bin/README.md) — CLI scanners, deploy declaration, evidence tooling
- [manifests/bola/SEED-PROMPT.md](manifests/bola/SEED-PROMPT.md) — generate a per-repo BOLA manifest for `bin/bola-run.mjs`
- [monitor/README.md](monitor/README.md) — scheduled monitor: areas, sweep pipeline, slices/ledger
- [docs/RELEASING.md](docs/RELEASING.md) — how a release is cut: a tag is `v` plus the version `package.json` carries at that commit, read out of the commit and never off the working tree; why the counted `0.<commit count>` tags were retired (a rebase renumbers every tag already shipped) and why `0.1108` is kept and never moved; the five-step procedure, every refusal the two tools make, and the env overrides that let the tests run on throwaway repositories instead of a shared ref store
- [docs/RELEASE-RUNBOOK.md](docs/RELEASE-RUNBOOK.md) — what surrounds a release: notes generated from its commit range by `bin/changelog.mjs`, why private-history notes never enter the public changelog, withdrawing (yanking) a release without deleting or moving its tag, rolling back by fixing forward or checking out the previous tag, the release workflow that builds, attests and publishes a pushed `v*` tag after CI and approval, the GitHub settings a person applies for it, who does each step, and which parts are not yet available
- [docs/CHANGELOG.md](docs/CHANGELOG.md) — generated by `bin/changelog.mjs`: one section per release, commits grouped by conventional-commit type with breaking changes first; it describes only the history of the repository it is in
- [docs/STABILITY.md](docs/STABILITY.md) — the stability policy: which interfaces are public (CLI commands and flags, exit codes, `CW_*` variables, schemas and output formats, MCP tool schemas, finding identity), which changes each may take before 1.0 and from 1.0, and the deprecation process a removal or renumbering goes through
- [docs/EXIT-CODES.md](docs/EXIT-CODES.md) — generated by `bin/exit-codes.mjs` (`--check` exits 20 when stale): one exit-code table per command, read from each entry point's header comment and not verified against the code; commands whose header states no exit codes are listed as undeclared rather than guessed
- [docs/REFERENCE.md](docs/REFERENCE.md) — generated by `bin/reference.mjs` (`--check` exits 20 when stale): every command with its usage, option lines and declared exit codes; every `CW_*` environment variable with the files that read it; and every key a lane manifest's checks use, with how many checks use it. Descriptions come from header comments and `schema/manifest.schema.json`, and each surface counts what has none as undocumented
- [monitor/FAILURE-TAXONOMY.md](monitor/FAILURE-TAXONOMY.md) — the master classification: seven families by which proposition the oversight system got wrong, with incidents, measured rates, and ranked mitigations
- [monitor/FAILURE-TAXONOMY-v2.md](monitor/FAILURE-TAXONOMY-v2.md) — successor pass: the controller/implementation layer split, warrant shading, and 26 further classes (v1 keeps the incident record); superseded by v3
- [monitor/FAILURE-TAXONOMY-v3.md](monitor/FAILURE-TAXONOMY-v3.md) — v2 plus Family VIII (false progress): avoidance, rumination, gate theatre, and the `gate-focus` sensor that feeds them to the verdict ledger; the **last prose edition** (96 classes)
- [monitor/failure-taxonomy.json](monitor/failure-taxonomy.json) — the taxonomy's current form: editions past v3 never took prose, so the registry, not the three documents above, is the source of truth (edition 19, 208 classes, STPA cross-cut). Lineage in [monitor/taxonomy-editions.json](monitor/taxonomy-editions.json); renderers are `bin/taxonomy-render.mjs` (class reference), `bin/taxonomy-web.mjs` (readable edition + version history), `bin/taxonomy-db.mjs` (sqlite projection)
- [monitor/FALSE-CLEAN-TAXONOMY.md](monitor/FALSE-CLEAN-TAXONOMY.md) — every way this system has said "fine" while wrong: classes, incidents, citations, and what closes each
- [workflows/README.md](workflows/README.md) — agent workflow scripts (adversarial review)
- [workflows/MULTI-AGENT-PROTOCOL.md](workflows/MULTI-AGENT-PROTOCOL.md) — running a multi-agent evaluation: probe manifest, evidence rules, who writes the artefact
- [cra/README.md](cra/README.md) — EU CRA readiness: cases, SBOM/VEX, POA&M, SOC 2, attestation
- [mcp/README.md](mcp/README.md) — commitwork as an MCP server
- [map/README.md](map/README.md) — modernization map engine
- [chunk-diff/README.md](chunk-diff/README.md) — N-way Markdown comparison sidecar: chunk-fingerprint identity, secret-scan gate, hide/master/copy/revert/apply review UI
- [joernwork/README.md](joernwork/README.md) — repairs for [joernio/joern](https://github.com/joernio/joern) found while wiring the `sast-joern` lane: two upstream defects with patches and reproducers, one distribution-layout mismatch repaired only locally, all measured against joern 4.0.610
- [joernwork/patches/03-pythonsrc-not-a-member.md](joernwork/patches/03-pythonsrc-not-a-member.md) — joern's `pythonsrc` frontend is advertised and detected but `ImportCode` has no such member: a measured report rather than a patch, since fixed upstream in joernio/joern#6243
- [flow/README.md](flow/README.md) — dataflow oversight: which artifacts nothing reads and which readers have a producer that never runs, measured by a static pass and a runtime pass that share no extraction code, with the coverage gap between them reported apart from genuine disagreement
- [codegraph/README.md](codegraph/README.md) — symbol graph of this repository: export surfaces, importers, blast radius and dead exports, read by a hand-rolled lexer floored in both directions by V8's own linker without evaluating a line, with every answer carrying the reason it might be incomplete
- [sitemap/README.md](sitemap/README.md) — 3D code-structure viewer (SiteMap tab)
- [sitemap/EXTERIOR-VIEWS.md](sitemap/EXTERIOR-VIEWS.md) — exterior view themes spec (1 of 6 built)
- [design/brand/README.md](design/brand/README.md) — the logo: the seal, its default mark for light grounds and its dark-ground variant, the lockup with the wordmark, and the rules for using them
- [admin/SPEC-settings-tab.md](admin/SPEC-settings-tab.md) — the original proposal for a global Settings tab, kept as a proposal: its settings store and tab were built with a different key set (sweep, perf, scan, learning and report settings with per-area override rules; `monitor/settings.mjs` and `admin/routes/settings.mjs` are the authority), and its documentation-health and remediation-sharing sections were never built
- [admin/SPEC-scan-path.md](admin/SPEC-scan-path.md) — scanning a directory, or every repository on the machine, from the panel's Scanners view, an operator-port-only feature: requirements with the exact refusals, the path rules (realpath first, credential stores in both directions, the checkout itself), the reused job runner, the remediation brief each scan writes and the routes that serve it, and the decisions it applies

---

## Licensing

commitwork is licensed under the **GNU Affero General Public License v3.0 or later**
([LICENSE](LICENSE)). An organisation that cannot take the AGPL can license the same code under
**PolyForm Internal Use 1.0.0** by written agreement. The wire layer (schemas, MCP tool descriptors
and the memory-layer client, exactly the files `manifests/wire-layer.json` lists) is also under
**Apache-2.0** ([LICENSE-APACHE-2.0](LICENSE-APACHE-2.0)). [LICENSING.md](LICENSING.md) states the
terms and when the commercial licence is needed; [docs/AGPL-SCOPE.md](docs/AGPL-SCOPE.md) states
where the copyleft boundary falls for the CLI, the MCP server, `lib/` imports and generated reports.

These grants apply to commitwork as published at <https://github.com/Portll/commitwork>. Running an unmodified commitwork locally,
in your own CI or on a schedule against your own repositories triggers no source obligation.

**No warranty is implied or given.** commitwork's runtime lanes (`dast-nuclei`, `dast-authz-bola`,
`api-fuzz`, `tls-headers`) actively probe live targets. Point them only at systems you own or are
authorised to test; doing otherwise may be unlawful where you are.

Commercial licence and licensing questions: **john@portll.net**.

© 2026 Portll.
