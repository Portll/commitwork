import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { msysPathconvEnv } from '../../lib/posix-shell.mjs'; // the Git Bash facts live there, not here

// guard: harness credentials never reach a scanner
export const HARNESS_ENV = /^(CLAUDE_|ANTHROPIC_|VELD_|SUBSTRATE_|SPINE_|MCP_)/;
export const GH_STORE = '~/.config/gh';

export function scannerEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !HARNESS_ENV.test(k)));
}

// fact: a lane that runs repo code gets an allowlisted env / the denylist above lets GH_TOKEN, AWS_*, NPM_TOKEN, COMMITWORK_TRUST_REPO_MANIFEST and CW_SANDBOX reach build scripts with open egress (expiry: never, prev: broken)
// What a toolchain needs to find itself, its caches, a proxy and a CA; nothing here carries a credential.
const REPO_CODE_KEYS = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'TZ', 'TMPDIR', 'LANG', 'LANGUAGE', 'CI',
  'NO_COLOR', 'FORCE_COLOR', 'COLORTERM', '__CF_USER_TEXT_ENCODING',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
  'JAVA_HOME', 'GOPATH', 'GOROOT', 'GOCACHE', 'GOMODCACHE', 'GOFLAGS', 'GOPROXY', 'GOPRIVATE', 'GONOPROXY', 'GONOSUMDB', 'GOSUMDB', 'GOTOOLCHAIN',
  'CARGO_HOME', 'RUSTUP_HOME', 'RUSTUP_TOOLCHAIN', 'CARGO_TARGET_DIR', 'LIBCLANG_PATH', 'DEVELOPER_DIR', 'SDKROOT',
  'npm_config_cache', 'NPM_CONFIG_CACHE', 'PIP_CACHE_DIR', 'COMPOSER_HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT',
  // Windows: a process without these cannot load its system libraries or find a temp dir
  'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'COMSPEC', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'TEMP', 'TMP', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  // commitwork's own wrappers (build-health, hermetic-test, depscan-scan.sh, codeql-*-build); bin/test/scanner-env.test.mjs holds the list against their reads
  'COMMITWORK_REPO', 'BH_DOCKER_ARGS', 'CW_ROOT', 'CW_REPORT_DIR', 'CW_CONTAINER_NAME', 'CW_CONTAINER_OWNER', 'CW_LOCKFILE_DIR', 'CW_NOW',
  'CW_TARGET_URL', 'CW_OPENAPI', 'CW_TLS_URL', 'CW_REGISTRY', 'CW_RUNNER_DISK_GB', 'CW_HERMETIC_TIMEOUT_SEC', 'CW_BH_PHASE_TIMEOUT',
  'CW_XCODEBUILD',
]);
// CW_WP_: the WordPress dynamic witness's own knobs (versions, port, boot window, route list) — none a credential
const REPO_CODE_PREFIXES = ['LC_', 'CW_DEPSCAN_', 'CW_DEPTH_', 'CW_INTENSITY_', 'CW_WP_'];
// An analyser lane keeps the denylist, less the operator switches no lane may hold.
const OPERATOR_SWITCHES = new Set(['CW_SANDBOX', 'COMMITWORK_TRUST_REPO_MANIFEST', 'CW_AGENT_PERMISSION_PROBE']);

// fact: `docker run -e NAME` forwards NAME from the docker client's own env / ci/run-ci.sh passes the CI database passwords that way so they never reach argv, and an allowlist that dropped them would boot the suite with no credentials (expiry: never, prev: missing)
export function dockerPassByName(args = '') {
  const words = String(args).split(/\s+/).filter(Boolean);
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const v = w === '-e' || w === '--env' ? words[++i] : w.startsWith('--env=') ? w.slice(6) : null;
    if (v && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v)) out.push(v);
  }
  return out;
}

// guard: a credential-shaped name reaches an analyser lane only when the check declares it / an analyser the tree coerces (R6) holds every token it is handed (expiry: never, prev: missing)
// fact: the suffixes are the names lanes and their tools read / PGPASSWORD, MYSQL_PWD, GITHUB_PAT, DOCKER_AUTH_CONFIG, *_SECRET_KEY and DATABASE_URL each carry a credential (expiry: never, prev: wrong)
const CREDENTIAL_SUFFIX = /(?:^|_)(?:TOKEN|SECRET|SECRET_KEY|PASSWD|PWD|PAT|API_?KEY|PRIVATE_KEY|ACCESS_KEY(?:_ID)?|SESSION_TOKEN|BEARER(?:_[A-Z0-9]+)?|CREDENTIALS?|AUTH_TOKENS|AUTH_CONFIG|REGISTRIES_AUTH|DATABASE_URL|DSN)$|PASSWORD$/i;
const NOT_A_CREDENTIAL = /(?:^|_)MAX_TOKENS?$|^(?:OLD)?PWD$/i;
export const isCredentialKey = (k) => CREDENTIAL_SUFFIX.test(k) && !NOT_A_CREDENTIAL.test(k);
const GH_NAMES = ['GH_TOKEN', 'GITHUB_TOKEN'];

/** Does the check declare this credential? requires.secrets, an envPassthrough name or PREFIX* pattern (`*` is every name), or a gh name beside a declared gh store. */
export function declaresCredential(check, name) {
  if (!check) return false;
  if (((check.requires && check.requires.secrets) || []).includes(name)) return true;
  if ((check.sandboxExtraReads || []).includes(GH_STORE) && GH_NAMES.includes(name)) return true;
  return (check.envPassthrough || []).some((p) => (p.endsWith('*') ? name.startsWith(p.slice(0, -1)) : p === name));
}

/** The credential-shaped names an analyser lane is NOT handed: names only, never a value. */
export function withheldCredentials(check, env) {
  if (check && check.executesRepoCode === true) return [];
  return Object.keys(scannerEnv(env)).filter((k) => isCredentialKey(k) && !declaresCredential(check, k)).sort();
}

// fact: an npx lane fetches from a registry the operator chose, with npm config only commitwork's / in a tree carrying an .npmrc, `npx --yes` fetched retire and the scoped @cyclonedx package from the tree's registry, an env registry pin did not override the scoped one, and a tree shipping node_modules/retire at the pinned version had its own copy run, measured 2026-10-19 with npm 11.19 (threat model R6) (expiry: never, prev: broken)
// The lane passes --prefix=$CW_NPX_PREFIX, so npm reads its project config and local bins from that
// directory, not the scanned tree, while the tool still runs in the tree. npm refuses one file as
// both user and global config, so each names its own absent path there.
export const NPX_PREFIX = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'manifests', 'npx-prefix');
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org/';
export const fetchesWithNpx = (check) => ((check && check.requires && check.requires.tools) || []).includes('npx');

// env, read at call time: CW_NPM_REGISTRY (the registry npx lanes fetch from; default the public npm registry)
export function npxEnv(env) {
  return {
    npm_config_registry: env.CW_NPM_REGISTRY || DEFAULT_NPM_REGISTRY,
    npm_config_userconfig: join(NPX_PREFIX, 'user.npmrc'),
    npm_config_globalconfig: join(NPX_PREFIX, 'global.npmrc'),
    CW_NPX_PREFIX: NPX_PREFIX,
  };
}

const namesUtf8 = (locale) => /(?:^|\.)utf-?8(?:@|$)/i.test(locale);

// fact: an Opengrep lane always gets a UTF-8 locale / with none in effect, 1.30.0 decodes the scanned tree's .semgrepignore as ASCII and exits 2 on its first non-ASCII byte, so a repository could void its own SAST lane; launchd, cron and minimal containers set no locale, and PYTHONUTF8=1 does not reach the bundled interpreter (expiry: on an Opengrep bump that reads the file as UTF-8, prev: broken)
// Semgrep 1.180.0 reads the same file under every locale, so it is not covered. LC_ALL because it is the one
// variable that outranks an inherited LC_ALL=C.
// On Linux only an LC_ALL that names UTF-8 stands. LANG and LC_CTYPE often name a locale the host has not installed
// (a slim image, a name forwarded over ssh), which reads as ASCII, and nothing Opengrep prints depends on the
// operator's language. An LC_ALL naming a UTF-8 locale that is not installed still fails.
// macOS gets en_US.UTF-8, which it ships: C.UTF-8 is reported missing on macOS 12, where naming it reads as US-ASCII
// (not re-measured). There any UTF-8 name in effect stands. Windows takes its encoding from the code page.
export function laneLocaleEnv(check, env, { platform = process.platform } = {}) {
  if (platform === 'win32' || !(check?.requires?.tools || []).includes('opengrep')) return {};
  if (platform === 'darwin') return namesUtf8(env.LC_ALL || env.LC_CTYPE || env.LANG || '') ? {} : { LC_ALL: 'en_US.UTF-8' };
  return namesUtf8(env.LC_ALL || '') ? {} : { LC_ALL: 'C.UTF-8' };
}

/**
 * The base env of a lane's shell: an allowlist where the check executes repo code or fetches its tool
 * through npx, the denylist otherwise. An npx lane also gets npxEnv, an Opengrep lane laneLocaleEnv.
 */
export function laneEnv(check, env) {
  const npx = fetchesWithNpx(check);
  const locale = laneLocaleEnv(check, env);
  if (!(check && check.executesRepoCode === true) && !npx) {
    return { ...Object.fromEntries(Object.entries(scannerEnv(env)).filter(([k]) => !OPERATOR_SWITCHES.has(k) && (!isCredentialKey(k) || declaresCredential(check, k)))), ...locale };
  }
  // A secret the check declares is the one credential it may hold.
  const keep = new Set([...((check.requires && check.requires.secrets) || []), ...dockerPassByName(env.BH_DOCKER_ARGS)]);
  const base = Object.fromEntries(Object.entries(env).filter(([k]) => REPO_CODE_KEYS.has(k) || keep.has(k)
    || REPO_CODE_PREFIXES.some((p) => k.startsWith(p))));
  return { ...base, ...locale, ...(npx ? npxEnv(env) : {}) };
}

// guard: the gh session reaches only a lane that declares its store and runs no repository code.
// The host sandbox denies the keychain gh keeps its token in, so gh inside it is anonymous (60
// requests an hour, public repositories only); the token is resolved out here instead. Never in CI,
// where a run must be handed a token explicitly, and never over one the operator already set.
export function laneCredentialEnv(check, env, resolveGhToken) {
  if (!(check.sandboxExtraReads || []).includes(GH_STORE)) return {};
  if (check.executesRepoCode || env.CI || env.GH_TOKEN || env.GITHUB_TOKEN) return {};
  const token = resolveGhToken();
  return token ? { GH_TOKEN: token } : {};
}

// fact: a lane that runs java gets JAVA_HOME resolved outside the sandbox / Apple's /usr/bin/java stub asks java_home, which cannot resolve under the profile even with the JDK registry readable, and the CodeQL Java extractor dies at "Unable to locate a Java Runtime" (expiry: never, prev: broken)
export function laneJavaEnv(check, env, resolveJavaHome) {
  if (!(check.requires?.tools || []).includes('java') || env.JAVA_HOME) return {};
  const home = resolveJavaHome();
  return home ? { JAVA_HOME: home } : {};
}

export const SEMGREP_STORE = '~/.semgrep';

// fact: a sandboxed Semgrep lane keeps its settings, log and version cache inside the declared ~/.semgrep / Semgrep puts them under XDG_CONFIG_HOME and XDG_CACHE_HOME when those name a directory, which every GitHub runner sets, and there it wrote outside the declared roots and died at "Read-only file system" before scanning (expiry: never, prev: broken)
// An inherited value does not win here as it does for JAVA_HOME: a path outside the declared store is one the sandbox denies.
export const OPENGREP_STORE = '~/.opengrep';

// fact: Opengrep has the same failure under the same runner / 1.30.0 still reads SEMGREP_SETTINGS_FILE and SEMGREP_LOG_FILE but defaults them to $XDG_CONFIG_HOME/.opengrep, and the Action self-test died at "Read-only file system: '/home/runner/.config/.opengrep'" before scanning; it has no version cache to pin (expiry: on an Opengrep bump that renames the variables, prev: broken)
export function laneSemgrepEnv(check, home) {
  const tools = check.requires?.tools || [];
  const writes = check.sandboxExtraWrites || [];
  if (tools.includes('semgrep') && writes.includes(SEMGREP_STORE)) {
    const store = `${home}/.semgrep`;
    return { SEMGREP_SETTINGS_FILE: `${store}/settings.yml`, SEMGREP_LOG_FILE: `${store}/semgrep.log`, SEMGREP_VERSION_CACHE_PATH: `${store}/semgrep_version` };
  }
  if (tools.includes('opengrep') && writes.includes(OPENGREP_STORE)) {
    const store = `${home}/.opengrep`;
    return { SEMGREP_SETTINGS_FILE: `${store}/settings.yml`, SEMGREP_LOG_FILE: `${store}/semgrep.log` };
  }
  return {};
}

// Tools whose entry point is a CPython script, MEASURED by reading the installed shebang rather
// than inferred from the installer (ruff and zizmor ship via pipx and are native binaries, so a
// pipx entry proves nothing). A tool absent from this set carries no claim either way.
const CPYTHON_TOOLS = new Set(['semgrep', 'bandit', 'flawfinder', 'prowler', 'schemathesis']);

/**
 * Env a lane needs on Windows and nowhere else. `platform` and `container` are parameters, not
 * reads, so the win32 behaviour is decidable on a host that is not Windows.
 *
 * PYTHONUTF8: Python on Windows defaults its I/O encoding to the ANSI code page (cp1252), and a
 * CPython scanner printing a non-ASCII path or a non-ASCII match dies on the encode. UTF-8 mode
 * fixes it for the child only. An inherited value wins, as it does for JAVA_HOME above: the
 * operator's choice outranks ours.
 *
 * MSYS_NO_PATHCONV / MSYS2_ARG_CONV_EXCL: on Windows the lane's shell is the bash.exe inside Git
 * for Windows (lib/posix-shell.mjs), whose MSYS runtime rewrites any argument that looks like a
 * POSIX path when it spawns a NATIVE program. `docker run -v C:/src:/src:ro` and
 * `node bin/sandbox.mjs --mount-source "$PWD:/src:ro"` both carry a container-internal path in
 * that position, and MSYS rewrites it to a host path under the Git install — the mount lands
 * somewhere the container does not expect, and docker either refuses or mounts the wrong tree.
 * Only a lane that hands a container a path needs this, so the switch is the container predicate
 * the runner already computes (bin/commitwork.mjs isContainerLane) rather than a second one here.
 */
export function laneWindowsEnv(check, env, { platform = process.platform, container = false } = {}) {
  if (platform !== 'win32') return {};
  const out = {};
  if ((check?.requires?.tools || []).some((t) => CPYTHON_TOOLS.has(t)) && !env.PYTHONUTF8) out.PYTHONUTF8 = '1';
  if (container) Object.assign(out, msysPathconvEnv(platform));
  return out;
}

// guard: a headless model keeps only its own key
export function llmEnv(env) {
  return {
    ...scannerEnv(env),
    ...(env.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY } : {}),
    CW_GUARD_UNATTENDED: '1',
  };
}
