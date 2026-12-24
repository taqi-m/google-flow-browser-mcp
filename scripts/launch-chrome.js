#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.js';
import {
  assertSafeUserDataDir,
  buildChromeArgs,
  findChromeExecutable,
} from '../src/browser/profile-pool.js';

export function launchFlowChrome({ configPath, userDataDir: overrideDir, cdpPort: overridePort, headless: overrideHeadless, url: overrideUrl } = {}) {
  const config = loadConfig(configPath);
  const userDataDir = assertSafeUserDataDir(overrideDir ?? config.chromeUserDataDir);
  const cdpPort = overridePort ?? config.cdpPort;
  const headless = overrideHeadless ?? config.headless;
  const targetUrl = overrideUrl ?? config.flowUrl;
  fs.mkdirSync(userDataDir, { recursive: true });

  const executable = findChromeExecutable(config.chromeExecutablePath);
  if (!executable) {
    throw new Error(
      'Could not locate Google Chrome executable. Set CHROME_PATH or "chromeExecutablePath" in config/flow.config.json.',
    );
  }

  const args = buildChromeArgs({
    userDataDir,
    cdpPort,
    headless,
    slimChromeFlags: config.slimChromeFlags,
    startUrl: targetUrl,
  });

  const child = spawn(executable, args, {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();

  return {
    pid: child.pid,
    executable,
    cdpPort,
    userDataDir,
    url: targetUrl,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const info = launchFlowChrome();
    console.log(`Launched Chrome (PID ${info.pid}) on CDP port ${info.cdpPort}`);
    console.log(`Profile dir: ${info.userDataDir}`);
    console.log(`Opening:     ${info.url}`);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
  }
}
