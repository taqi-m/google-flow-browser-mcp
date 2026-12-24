#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PACKAGE_ROOT, loadConfig } from '../src/config.js';
import { assertSafeUserDataDir, findChromeExecutable } from '../src/browser/profile-pool.js';

function parseArgs(argv) {
  const opts = { force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--email' && argv[i + 1]) {
      opts.email = argv[++i];
    } else if (arg === '--port' && argv[i + 1]) {
      opts.port = Number(argv[++i]);
    } else if (arg === '--cdp-port' && argv[i + 1]) {
      opts.cdpPort = Number(argv[++i]);
    } else if (arg === '--user-data-dir' && argv[i + 1]) {
      opts.userDataDir = argv[++i];
    }
  }
  return opts;
}

export function runSetup(argv = process.argv.slice(2), options = {}) {
  const opts = parseArgs(argv);
  const rootDir = options.packageRoot ? path.resolve(options.packageRoot) : PACKAGE_ROOT;
  const examplePath = path.resolve(rootDir, 'config', 'flow.config.example.json');
  const configPath = path.resolve(rootDir, 'config', 'flow.config.json');

  const existed = fs.existsSync(configPath);
  let createdConfig = false;

  if (!existed || opts.force) {
    const template = fs.existsSync(examplePath)
      ? JSON.parse(fs.readFileSync(examplePath, 'utf8'))
      : {};

    if (opts.email) template.expectedAccount = opts.email;
    if (Number.isInteger(opts.port) && opts.port > 0) template.port = opts.port;
    if (Number.isInteger(opts.cdpPort) && opts.cdpPort > 0) template.cdpPort = opts.cdpPort;
    if (opts.userDataDir) template.chromeUserDataDir = opts.userDataDir;

    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
    createdConfig = true;
  } else if (opts.email || opts.port || opts.cdpPort || opts.userDataDir) {
    const current = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (opts.email) current.expectedAccount = opts.email;
    if (Number.isInteger(opts.port) && opts.port > 0) current.port = opts.port;
    if (Number.isInteger(opts.cdpPort) && opts.cdpPort > 0) current.cdpPort = opts.cdpPort;
    if (opts.userDataDir) current.chromeUserDataDir = opts.userDataDir;
    fs.writeFileSync(configPath, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
  }

  const config = loadConfig(configPath, { defaultFlowHome: rootDir });
  const safeProfileDir = assertSafeUserDataDir(config.chromeUserDataDir);

  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });
  fs.mkdirSync(config.mediaDir, { recursive: true });
  fs.mkdirSync(config.screenshotsDir, { recursive: true });
  fs.mkdirSync(safeProfileDir, { recursive: true });

  const chromeExecutable = findChromeExecutable(config.chromeExecutablePath);
  const entrypoint = path.resolve(rootDir, 'src', 'index.js').replace(/\\/g, '/');

  return {
    rootDir,
    configPath,
    createdConfig,
    existed,
    config,
    safeProfileDir,
    chromeExecutable,
    entrypoint,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const result = runSetup();
  console.log('Google Flow Browser MCP — One-Time Setup Complete');
  console.log(`- Config file:       ${result.configPath} (${result.createdConfig ? 'written' : 'kept existing'})`);
  console.log(`- Chrome profile:    ${result.safeProfileDir}`);
  console.log(`- SQLite & media:    ${path.dirname(result.config.dbPath)}`);
  console.log(`- Chrome executable: ${result.chromeExecutable ?? 'NOT FOUND (set CHROME_PATH or chromeExecutablePath in config/flow.config.json)'}`);
  console.log('');
  console.log('Next steps:');
  console.log('  1. Launch isolated Chrome & sign in to Google Flow once:');
  console.log('       npm run launch-chrome');
  console.log('  2. Start the server (HTTP REST + Streamable HTTP MCP):');
  console.log('       npm start');
  console.log('     Or configure your MCP client (stdio):');
  console.log(JSON.stringify({
    mcpServers: {
      'google-flow': {
        command: 'node',
        args: [result.entrypoint, '--stdio'],
      },
    },
  }, null, 2));
}
