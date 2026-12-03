import { execSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { localStart, localStop, localStatus, ensureBundledOpenClawPluginConfig } from './local.mjs';
import { cmdInit } from './init.mjs';
import { printRuntimeStatus, runInit as runApiOnboarding } from './onboarding.mjs';
import { ensureOperatorToken, readOperatorToken, signedInUiUrl, withOperatorAuth } from './operator-token.mjs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const COMPOSE_SOURCE = join(__dirname, '..', 'docker-compose.yml');

// Data directory where we keep the compose file and any local config
const DATA_DIR = join(homedir(), '.agent-hq');

const HELP = `
agent-hq — CLI launcher for Agent HQ

Usage:
  agent-hq <command> [options]

Commands:
  init      Plan or write first-install local configuration
  onboard   Configure providers, runtime, and starter Agent HQ records through the API
  start     Start Agent HQ
  restart   Restart Agent HQ
  stop      Stop Agent HQ
  status    Show current runtime status
  open      Open the Agent HQ UI in a browser, signed in
  token     Print the operator token that signs in to the UI and API
  help      Show this help message

Options:
  --port-api <port>   Host port for the API  (default: 3501, env: AGENT_HQ_API_PORT)
  --port-ui  <port>   Host port for the UI   (default: 3500, env: AGENT_HQ_UI_PORT)
  --docker            Run with Docker Compose
  --no-docker         Run native Node processes (requires DATABASE_URL)
  --api-url <url>     Agent HQ API base URL for API-backed onboarding/status
  --skip-provider     Skip provider setup in API-backed onboarding
  --skip-template     Skip starter project/workflow/agent setup in API-backed onboarding

Init options:
  --level <level>        Setup level: minimal, starter, full (default: starter)
  --yes, -y              Apply without confirmation
  --template <name>      Workflow/project template to use
  --non-interactive      Read setup input from --config
  --config <path>        JSON setup input for --non-interactive
  --dry-run              Print the setup plan without writing config
  --repair               Merge with an existing local config
  --skip-providers       Leave provider setup out of the plan
  --skip-runtime         Leave runtime setup out of the plan

Agent HQ defaults to Docker Compose, including PostgreSQL 17.
Native mode is explicit and requires DATABASE_URL or AGENT_HQ_DATABASE_URL.

The first start generates an operator token and keeps it in ~/.agent-hq/.env
(mode 0600). AGENT_HQ_OPERATOR_TOKEN in the environment takes precedence.

Examples:
  agent-hq init --dry-run
  agent-hq onboard --api-url http://localhost:3501 --template software-qa
  agent-hq init --level minimal --yes
  agent-hq init --non-interactive --config ./agenthq-init.json
  agent-hq start
  agent-hq restart
  agent-hq start --docker
  agent-hq start --port-ui 8080
  agent-hq status
  agent-hq token | pbcopy
  agent-hq stop
`.trim();

// ── Helpers ──────────────────────────────────────────────────────────────────

function die(msg) {
  console.error(`\x1b[31m✗\x1b[0m ${msg}`);
  process.exit(1);
}

function info(msg) {
  console.log(`\x1b[36mℹ\x1b[0m ${msg}`);
}

function success(msg) {
  console.log(`\x1b[32m✓\x1b[0m ${msg}`);
}

function warn(msg) {
  console.log(`\x1b[33m⚠\x1b[0m ${msg}`);
}

/** Returns true if Docker + Docker Compose are available and the daemon is running. */
function isDockerAvailable() {
  try {
    execFileSync('docker', ['--version'], { stdio: 'pipe' });
  } catch {
    return false;
  }
  try {
    execFileSync('docker', ['info'], { stdio: 'pipe' });
  } catch {
    return false;
  }
  try {
    execFileSync('docker', ['compose', 'version'], { stdio: 'pipe' });
  } catch {
    return false;
  }
  return true;
}

function checkDocker() {
  try {
    execFileSync('docker', ['--version'], { stdio: 'pipe' });
  } catch {
    die(
      'Docker is not installed or not in PATH.\n' +
      '  Install Docker Desktop: https://docs.docker.com/get-docker/\n' +
      '  Then run this command again.'
    );
  }

  // Check Docker daemon is running
  try {
    execFileSync('docker', ['info'], { stdio: 'pipe' });
  } catch {
    die(
      'Docker daemon is not running.\n' +
      '  Start Docker Desktop and try again.'
    );
  }

  // Check docker compose is available
  try {
    execFileSync('docker', ['compose', 'version'], { stdio: 'pipe' });
  } catch {
    die(
      'Docker Compose (V2) is not available.\n' +
      '  Update Docker Desktop or install the compose plugin:\n' +
      '  https://docs.docker.com/compose/install/'
    );
  }
}

function ensureDataDir() {
  if (!existsSync(DATA_DIR)) {
    mkdirSync(DATA_DIR, { recursive: true });
  }
  // Copy compose file into data dir so Docker Compose has a stable project dir
  const dest = join(DATA_DIR, 'docker-compose.yml');
  const composeFile = readFileSync(COMPOSE_SOURCE, 'utf8').replaceAll('${AGENT_HQ_RELEASE:?missing package version}', version);
  writeFileSync(dest, composeFile);
  return DATA_DIR;
}

/** The stored operator token, created on first use. Compose refuses to run without one. */
function operatorToken() {
  try {
    const result = ensureOperatorToken(DATA_DIR);
    if (result.created) info(`Generated an operator token in ${result.file}.`);
    return result.token;
  } catch (error) {
    die(error instanceof Error ? error.message : String(error));
  }
}

/** The operator token if one exists; never creates one. */
function existingOperatorToken() {
  try {
    return readOperatorToken(DATA_DIR);
  } catch (error) {
    die(error instanceof Error ? error.message : String(error));
  }
}

function compose(args, opts = {}) {
  const cwd = ensureDataDir();
  const cmd = ['docker', 'compose', ...args].join(' ');
  const env = { ...process.env, AGENT_HQ_OPERATOR_TOKEN: operatorToken() };
  try {
    execSync(cmd, { cwd, stdio: 'inherit', env, ...opts });
  } catch (e) {
    if (!opts.ignoreError) {
      die(`Command failed: ${cmd}`);
    }
  }
}

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port-api' && argv[i + 1]) {
      flags.apiPort = argv[++i];
    } else if (argv[i] === '--port-ui' && argv[i + 1]) {
      flags.uiPort = argv[++i];
    } else if (argv[i] === '--api-url' && argv[i + 1]) {
      flags.apiUrl = argv[++i];
    } else if (argv[i] === '--skip-provider') {
      flags.skipProvider = true;
    } else if (argv[i] === '--skip-template') {
      flags.skipTemplate = true;
    } else if (argv[i] === '--template' && argv[i + 1]) {
      flags.template = argv[++i];
    } else if (argv[i].startsWith('--template=')) {
      flags.template = argv[i].slice('--template='.length);
    } else if (argv[i] === '--non-interactive') {
      flags.nonInteractive = true;
    } else if (argv[i] === '--docker') {
      flags.docker = true;
    } else if (argv[i] === '--no-docker') {
      flags.noDocker = true;
    }
  }
  return flags;
}

function setPortEnv(flags) {
  if (flags.apiPort) process.env.AGENT_HQ_API_PORT = flags.apiPort;
  if (flags.uiPort) process.env.AGENT_HQ_UI_PORT = flags.uiPort;
}

function getEnv(name, fallback) {
  return process.env[name] || fallback;
}

function getUiPort() {
  return getEnv('AGENT_HQ_UI_PORT', '3500');
}

function openBrowser(url) {
  const platform = process.platform;
  try {
    if (platform === 'darwin') {
      execFileSync('open', [url], { stdio: 'pipe' });
    } else if (platform === 'win32') {
      execFileSync('cmd', ['/c', 'start', url], { stdio: 'pipe' });
    } else {
      execFileSync('xdg-open', [url], { stdio: 'pipe' });
    }
  } catch {
    info(`Could not open browser automatically. Visit: ${url}`);
  }
}

/**
 * Docker is the zero-config default because it includes PostgreSQL. Native mode
 * remains available explicitly and requires an existing PostgreSQL URL.
 */
function shouldUseLocalMode(flags) {
  if (flags.docker) {
    if (!isDockerAvailable()) {
      die(
        'Docker mode was requested, but Docker is not available.\n' +
        '  Install Docker Desktop: https://docs.docker.com/get-docker/\n' +
        '  Or use --no-docker with an explicit DATABASE_URL.'
      );
    }
    return false;
  }
  if (flags.noDocker) return true;
  if (isDockerAvailable()) return false;
  die(
    'Docker is unavailable. Native mode is never selected implicitly.\n' +
    '  Install Docker Desktop for the bundled PostgreSQL stack, or retry with --no-docker and an explicit DATABASE_URL.'
  );
}

// ── Commands ─────────────────────────────────────────────────────────────────

function cmdStart(flags) {
  if (shouldUseLocalMode(flags)) {
    localStart(flags);
    return;
  }

  checkDocker();
  setPortEnv(flags);
  const uiPort = getUiPort();
  const apiPort = getEnv('AGENT_HQ_API_PORT', '3501');

  info(`Fetching images for Agent HQ ${version}…`);
  compose(['pull', '--policy', 'missing']);

  info('Starting Agent HQ…');
  compose(['up', '-d', '--remove-orphans']);

  // OpenClaw runs on the host, not in the containers — wire the bundled
  // capability-tools plugin into ~/.openclaw/openclaw.json, same as local mode.
  ensureBundledOpenClawPluginConfig();

  success(`Agent HQ is starting!`);
  console.log(`  UI:  http://localhost:${uiPort}`);
  console.log(`  API: http://localhost:${apiPort}`);
  console.log(`\n  Run \x1b[1magent-hq open\x1b[0m to open the UI signed in, or \x1b[1magent-hq token\x1b[0m to print the operator token.`);
}

function cmdStop(flags) {
  const localState = readLocalState();
  // Match start/restart's mode contract: an existing native state wins unless Docker was
  // requested explicitly; otherwise plain commands address the default Docker deployment.
  if (flags.noDocker || (!flags.docker && localState?.mode === 'local')) {
    localStop();
    return;
  }

  checkDocker();
  info('Stopping Agent HQ…');
  compose(['down']);
  success('Agent HQ stopped.');
}

function cmdRestart(flags) {
  if (shouldUseLocalMode(flags)) {
    const localState = readLocalState();
    if (localState && localState.mode === 'local') {
      info('Restarting Agent HQ (local mode)…');
      localStop();
    } else {
      info('No local-mode Agent HQ instance found. Starting a fresh local instance…');
    }
    localStart(flags);
    return;
  }

  checkDocker();
  setPortEnv(flags);
  const uiPort = getUiPort();
  const apiPort = getEnv('AGENT_HQ_API_PORT', '3501');

  info('Restarting Agent HQ…');
  compose(['down'], { ignoreError: true });
  compose(['up', '-d', '--remove-orphans']);

  ensureBundledOpenClawPluginConfig();

  success('Agent HQ restarted.');
  console.log(`  UI:  http://localhost:${uiPort}`);
  console.log(`  API: http://localhost:${apiPort}`);
}

async function cmdStatus(flags) {
  const localState = readLocalState();
  if (flags.noDocker || (!flags.docker && localState?.mode === 'local')) {
    localStatus();
    if (localState?.mode === 'local') {
      const fetchAsOperator = withOperatorAuth(fetch, existingOperatorToken());
      await printRuntimeStatus(`http://localhost:${localState.apiPort}`, fetchAsOperator).catch(error => {
        warn(`Runtime status unavailable: ${error.message}`);
      });
    }
    return;
  }

  checkDocker();
  ensureDataDir();
  compose(['ps'], { ignoreError: true });
}

function cmdOpen(flags) {
  setPortEnv(flags);
  const base = `http://localhost:${getUiPort()}`;
  const token = existingOperatorToken();
  if (!token) {
    warn('No operator token found yet; the UI will ask for one. Run `agent-hq start` first.');
    info(`Opening ${base}…`);
    openBrowser(base);
    return;
  }
  // The URL carries the token once; the UI signs in and redirects it out of the address bar.
  info(`Opening ${base}, signed in…`);
  openBrowser(signedInUiUrl(base, token));
}

function cmdToken() {
  const token = existingOperatorToken();
  if (!token) die('No operator token yet. Run `agent-hq start` to generate one.');
  // Bare on stdout so it can be piped; paste it on the UI's sign-in page.
  console.log(token);
}

/** Read local state without importing local.mjs dependency (avoids circular). */
function readLocalState() {
  const stateFile = join(DATA_DIR, 'local.json');
  if (!existsSync(stateFile)) return null;
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return null;
  }
}

// ── Main ─────────────────────────────────────────────────────────────────────

export async function run(argv) {
  const command = argv[0];
  const flags = parseFlags(argv.slice(1));

  switch (command) {
    case '--version':
      console.log(version);
      break;
    case 'init': {
      const code = await cmdInit(argv.slice(1));
      if (code !== 0) process.exit(code);
      break;
    }
    case 'onboard':
      await runApiOnboarding(flags, { openBrowser, operatorToken: existingOperatorToken() });
      break;
    case 'start':
      cmdStart(flags);
      break;
    case 'restart':
      cmdRestart(flags);
      break;
    case 'stop':
      cmdStop(flags);
      break;
    case 'status':
      await cmdStatus(flags);
      break;
    case 'open':
      cmdOpen(flags);
      break;
    case 'token':
      cmdToken();
      break;
    case 'help':
    case '--help':
    case '-h':
    case undefined:
      console.log(HELP);
      break;
    default:
      die(`Unknown command: ${command}\n\nRun \x1b[1magent-hq help\x1b[0m for usage.`);
  }
}
