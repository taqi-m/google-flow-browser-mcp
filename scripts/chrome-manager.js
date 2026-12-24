#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { pathToFileURL } from 'node:url';
import { PACKAGE_ROOT, loadConfig } from '../src/config.js';
import {
  assertSafeUserDataDir,
  buildChromeArgs,
  findChromeExecutable,
} from '../src/browser/profile-pool.js';
import { launchFlowChrome } from './launch-chrome.js';

export const FLAG_CATALOG = Object.freeze([
  {
    flag: '--disable-sync',
    name: 'Disable Chrome Sync',
    category: 'Privacy & Isolation',
    recommended: true,
    description: 'Stops Chrome sign-in sync prompts and keeps each profile isolated from personal browser sync.',
  },
  {
    flag: '--disable-extensions',
    name: 'Disable Extensions',
    category: 'Performance & Stability',
    recommended: true,
    description: 'Starts Chrome without extensions for faster launch and zero extension interference with Flow UI.',
  },
  {
    flag: '--disk-cache-size=104857600',
    name: 'Cap Disk Cache (100 MB)',
    category: 'Performance & Stability',
    recommended: true,
    description: 'Caps cached assets on disk at 100 MB so project profile folders stay lightweight on laptops.',
  },
  {
    flag: '--media-cache-size=52428800',
    name: 'Cap Media Cache (50 MB)',
    category: 'Performance & Stability',
    recommended: true,
    description: 'Caps cached generated video/audio media streams at 50 MB.',
  },
  {
    flag: '--mute-audio',
    name: 'Mute Audio',
    category: 'Window & Behavior',
    recommended: false,
    description: 'Silences sound from generated videos or UI feedback while automation runs.',
  },
  {
    flag: '--window-size=1280,800',
    name: 'Fixed Window Size (1280x800)',
    category: 'Window & Behavior',
    recommended: false,
    description: 'Launches Chrome at a predictable 1280x800 viewport for consistent selector layout.',
  },
  {
    flag: '--start-maximized',
    name: 'Start Maximized',
    category: 'Window & Behavior',
    recommended: false,
    description: 'Opens Chrome maximized on launch instead of a compact window.',
  },
  {
    flag: '--disable-background-timer-throttling',
    name: 'Prevent Background Throttling',
    category: 'Performance & Stability',
    recommended: false,
    description: 'Keeps page timers and polling active even when the Chrome window is minimized or unfocused.',
  },
  {
    flag: '--disable-gpu',
    name: 'Disable GPU Acceleration',
    category: 'Compatibility & Debug',
    recommended: false,
    description: 'Workaround for laptops, VMs, or remote desktops with GPU rendering glitches.',
  },
  {
    flag: '--no-sandbox',
    name: 'Disable Sandbox (Containers Only)',
    category: 'Compatibility & Debug',
    recommended: false,
    description: 'Use only inside restricted Linux/Docker environments where Chrome sandbox fails (reduces isolation).',
  },
]);

export const DEFAULT_SLIM_FLAGS = Object.freeze([
  '--disable-sync',
  '--disable-extensions',
  '--disk-cache-size=104857600',
  '--media-cache-size=52428800',
]);

export const FLAG_PRESETS = Object.freeze({
  slim: {
    label: 'Slim Recommended (Default)',
    description: 'Fast, low-disk-usage isolated profile with sync and extensions disabled.',
    flags: [...DEFAULT_SLIM_FLAGS],
  },
  quiet: {
    label: 'Quiet Background Automation',
    description: 'Slim defaults + muted audio + 1280x800 window + no background timer throttling.',
    flags: [
      ...DEFAULT_SLIM_FLAGS,
      '--mute-audio',
      '--window-size=1280,800',
      '--disable-background-timer-throttling',
    ],
  },
  interactive: {
    label: 'Interactive Login / Debug',
    description: 'Allows extensions, keeps sync off, and opens a 1280x800 window for manual troubleshooting.',
    flags: [
      '--disable-sync',
      '--window-size=1280,800',
    ],
  },
});

const CACHE_SUBDIRS = Object.freeze([
  path.join('Default', 'Cache'),
  path.join('Default', 'Code Cache'),
  path.join('Default', 'GPUCache'),
  'ShaderCache',
  'GrShaderCache',
]);

function getPaths(rootDir = PACKAGE_ROOT) {
  const resolvedRoot = path.resolve(rootDir);
  return {
    rootDir: resolvedRoot,
    configPath: path.join(resolvedRoot, 'config', 'flow.config.json'),
    examplePath: path.join(resolvedRoot, 'config', 'flow.config.example.json'),
    defaultProfileDir: path.join(resolvedRoot, 'data', 'chrome-profile'),
    profilesRootDir: path.join(resolvedRoot, 'data', 'profiles'),
  };
}

export function sanitizeProfileName(name) {
  if (typeof name !== 'string') {
    throw new Error('Profile name must be a non-empty string.');
  }
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!slug || slug === '.' || slug === '..' || slug === 'user-data' || slug === 'user data') {
    throw new Error('Invalid profile name. Use letters, numbers, hyphens, or underscores (e.g. "work", "personal-2").');
  }
  return slug;
}

export function readRawConfig(rootDir = PACKAGE_ROOT) {
  const { configPath, examplePath } = getPaths(rootDir);
  if (fs.existsSync(configPath)) {
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  }
  if (fs.existsSync(examplePath)) {
    return JSON.parse(fs.readFileSync(examplePath, 'utf8'));
  }
  return {};
}

export function writeRawConfig(rawConfig, rootDir = PACKAGE_ROOT) {
  const { configPath } = getPaths(rootDir);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, `${JSON.stringify(rawConfig, null, 2)}\n`, 'utf8');
  return configPath;
}

function getDirStats(dirPath) {
  if (!fs.existsSync(dirPath)) {
    return { exists: false, initialized: false, bytes: 0 };
  }
  const prefs = path.join(dirPath, 'Default', 'Preferences');
  const cookies = path.join(dirPath, 'Default', 'Network', 'Cookies');
  const legacyCookies = path.join(dirPath, 'Default', 'Cookies');
  const initialized = fs.existsSync(prefs) || fs.existsSync(cookies) || fs.existsSync(legacyCookies);

  let bytes = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      try {
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile()) {
          bytes += fs.statSync(full).size;
        }
      } catch {
        // Ignore locked or transient Chrome files while reading stats
      }
    }
  }

  return { exists: true, initialized, bytes };
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / (1024 ** exp);
  return `${val.toFixed(exp === 0 ? 0 : 1)} ${units[exp]}`;
}

export function listProjectProfiles(rootDir = PACKAGE_ROOT) {
  const { configPath, defaultProfileDir, profilesRootDir } = getPaths(rootDir);
  const cfg = loadConfig(fs.existsSync(configPath) ? configPath : undefined, { defaultFlowHome: rootDir });
  const activeDir = path.resolve(cfg.chromeUserDataDir);

  const candidates = new Map();
  const addCandidate = (name, dirPath, kind) => {
    const resolved = path.resolve(dirPath);
    if (!candidates.has(resolved)) {
      const stats = getDirStats(resolved);
      candidates.set(resolved, {
        name,
        path: resolved,
        relativePath: path.relative(rootDir, resolved).replace(/\\/g, '/') || '.',
        kind,
        active: resolved === activeDir,
        ...stats,
      });
    }
  };

  if (fs.existsSync(defaultProfileDir) || activeDir === path.resolve(defaultProfileDir)) {
    addCandidate('default (chrome-profile)', defaultProfileDir, 'default');
  }

  if (fs.existsSync(profilesRootDir)) {
    for (const entry of fs.readdirSync(profilesRootDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        addCandidate(entry.name, path.join(profilesRootDir, entry.name), 'project-subfolder');
      }
    }
  }

  if (!candidates.has(activeDir)) {
    addCandidate(path.basename(activeDir), activeDir, 'external');
  }

  return [...candidates.values()];
}

export function createProjectProfile(name, { rootDir = PACKAGE_ROOT, activate = true, email } = {}) {
  const slug = sanitizeProfileName(name);
  const { profilesRootDir } = getPaths(rootDir);
  const targetDir = path.join(profilesRootDir, slug);
  const safeDir = assertSafeUserDataDir(targetDir);

  fs.mkdirSync(safeDir, { recursive: true });
  const relativePath = path.relative(rootDir, safeDir).replace(/\\/g, '/');

  if (activate) {
    setActiveProfile(relativePath, { rootDir, email });
  }

  return {
    name: slug,
    path: safeDir,
    relativePath,
    activated: Boolean(activate),
  };
}

export function setActiveProfile(profilePathOrRelative, { rootDir = PACKAGE_ROOT, email, cdpPort } = {}) {
  const raw = readRawConfig(rootDir);
  const resolved = path.isAbsolute(profilePathOrRelative)
    ? profilePathOrRelative
    : path.resolve(rootDir, profilePathOrRelative);
  assertSafeUserDataDir(resolved);

  const rel = path.relative(rootDir, resolved);
  const storedValue = rel && !rel.startsWith('..') && !path.isAbsolute(rel)
    ? rel.replace(/\\/g, '/')
    : resolved;

  raw.chromeUserDataDir = storedValue;
  if (email !== undefined) {
    if (email) {
      raw.expectedAccount = email.trim();
    } else {
      delete raw.expectedAccount;
    }
  }
  if (Number.isInteger(cdpPort) && cdpPort > 0) {
    raw.cdpPort = cdpPort;
  }

  writeRawConfig(raw, rootDir);
  return loadConfig(getPaths(rootDir).configPath, { defaultFlowHome: rootDir });
}

export function deleteProjectProfile(profileDir, { rootDir = PACKAGE_ROOT } = {}) {
  const { profilesRootDir, defaultProfileDir, configPath } = getPaths(rootDir);
  const resolvedTarget = path.resolve(profileDir);
  const resolvedProfilesRoot = path.resolve(profilesRootDir);
  const cfg = loadConfig(fs.existsSync(configPath) ? configPath : undefined, { defaultFlowHome: rootDir });

  if (resolvedTarget === path.resolve(cfg.chromeUserDataDir)) {
    throw new Error('Cannot delete the currently active profile. Switch to another profile first.');
  }

  const isInsideProfiles = resolvedTarget.startsWith(`${resolvedProfilesRoot}${path.sep}`);
  const isDefault = resolvedTarget === path.resolve(defaultProfileDir);
  if (!isInsideProfiles && !isDefault) {
    throw new Error('Safety guard: only profiles inside data/profiles/ or data/chrome-profile can be deleted.');
  }

  if (!fs.existsSync(resolvedTarget)) {
    throw new Error(`Profile directory does not exist: ${resolvedTarget}`);
  }

  fs.rmSync(resolvedTarget, { recursive: true, force: true });
  return { deleted: true, path: resolvedTarget };
}

export function cleanProfileCache(profileDir) {
  const resolvedTarget = assertSafeUserDataDir(profileDir);
  let removedPaths = 0;

  for (const sub of CACHE_SUBDIRS) {
    const candidate = path.join(resolvedTarget, sub);
    if (fs.existsSync(candidate)) {
      fs.rmSync(candidate, { recursive: true, force: true });
      removedPaths += 1;
    }
  }

  return { path: resolvedTarget, removedPaths };
}

export function toggleFlag(flag, { rootDir = PACKAGE_ROOT } = {}) {
  const trimmed = String(flag || '').trim();
  if (!trimmed.startsWith('--')) {
    throw new Error('Chrome launch flags must start with "--".');
  }

  const raw = readRawConfig(rootDir);
  const current = Array.isArray(raw.slimChromeFlags) ? [...raw.slimChromeFlags] : [...DEFAULT_SLIM_FLAGS];
  const idx = current.indexOf(trimmed);

  let enabled;
  if (idx >= 0) {
    current.splice(idx, 1);
    enabled = false;
  } else {
    current.push(trimmed);
    enabled = true;
  }

  raw.slimChromeFlags = current;
  writeRawConfig(raw, rootDir);
  return { flag: trimmed, enabled, flags: current };
}

export function applyFlagPreset(presetKey, { rootDir = PACKAGE_ROOT } = {}) {
  const preset = FLAG_PRESETS[presetKey];
  if (!preset) {
    throw new Error(`Unknown preset "${presetKey}". Available: ${Object.keys(FLAG_PRESETS).join(', ')}`);
  }

  const raw = readRawConfig(rootDir);
  raw.slimChromeFlags = [...preset.flags];
  writeRawConfig(raw, rootDir);
  return { preset: presetKey, flags: [...preset.flags] };
}

export async function probeCdpStatus(cdpPort, fetchImpl = fetch) {
  const baseUrl = `http://127.0.0.1:${cdpPort}`;
  try {
    const versionRes = await fetchImpl(`${baseUrl}/json/version`, {
      signal: AbortSignal.timeout(1200),
    });
    if (!versionRes?.ok) {
      return { online: false, cdpPort, tabs: [] };
    }
    const version = await versionRes.json();
    let tabs = [];
    try {
      const listRes = await fetchImpl(`${baseUrl}/json/list`, {
        signal: AbortSignal.timeout(1200),
      });
      if (listRes?.ok) {
        const rawTabs = await listRes.json();
        tabs = Array.isArray(rawTabs)
          ? rawTabs
            .filter((t) => t.type === 'page')
            .map((t) => ({ title: t.title || '(untitled)', url: t.url || '' }))
          : [];
      }
    } catch {
      // Ignore tab enumeration errors
    }

    const needsLogin = tabs.some((t) => t.url.toLowerCase().includes('accounts.google.com'));
    const flowOpen = tabs.some((t) => t.url.toLowerCase().includes('flow.google.com'));

    return {
      online: true,
      cdpPort,
      browser: version?.Browser || 'Chrome',
      tabs,
      needsLogin,
      flowOpen,
    };
  } catch {
    return { online: false, cdpPort, tabs: [] };
  }
}

export function formatChromeCommand(rootDir = PACKAGE_ROOT) {
  const { configPath } = getPaths(rootDir);
  const cfg = loadConfig(fs.existsSync(configPath) ? configPath : undefined, { defaultFlowHome: rootDir });
  const exe = findChromeExecutable(cfg.chromeExecutablePath) || '<chrome-executable>';
  const args = buildChromeArgs({
    userDataDir: cfg.chromeUserDataDir,
    cdpPort: cfg.cdpPort,
    headless: cfg.headless,
    slimChromeFlags: cfg.slimChromeFlags,
    startUrl: cfg.flowUrl,
  });
  return `"${exe}" ${args.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' ')}`;
}

async function promptLine(rl, text) {
  try {
    const ans = await rl.question(text);
    return ans.trim();
  } catch (err) {
    if (err?.code === 'ERR_USE_AFTER_CLOSE' || err?.name === 'AbortError' || /closed/i.test(err?.message || '')) {
      return null;
    }
    throw err;
  }
}

async function handleProfilesMenu(rl, rootDir) {
  while (true) {
    const profiles = listProjectProfiles(rootDir);
    console.log('\n--- Chrome Profiles ---');
    profiles.forEach((p, idx) => {
      const activeTag = p.active ? ' [ACTIVE]' : '';
      const loginTag = p.initialized ? 'initialized' : 'empty/new';
      console.log(
        `  ${idx + 1}. ${p.name}${activeTag}  (${p.relativePath})  [${loginTag}, ${formatBytes(p.bytes)}]`,
      );
    });
    console.log('');
    console.log('  [c] Create new profile subfolder (under data/profiles/)');
    console.log('  [s] Switch active profile');
    console.log('  [l] Launch a profile in Chrome (for Google Flow sign-in)');
    console.log('  [k] Clean cache inside a profile (keeps Google login cookies)');
    console.log('  [d] Delete a non-active profile');
    console.log('  [b] Back to main menu');

    const choiceRaw = await promptLine(rl, '\nSelect option: ');
    if (choiceRaw === null) return;
    const choice = choiceRaw.toLowerCase();
    if (choice === 'b' || !choice) return;

    try {
      if (choice === 'c') {
        const name = await promptLine(rl, 'New profile folder name (e.g. personal, work): ');
        if (!name) continue;
        const email = await promptLine(rl, 'Optional Google email for this profile (Enter to skip): ');
        const makeActiveAns = (await promptLine(rl, 'Set as active profile? (Y/n): '))?.toLowerCase() ?? 'n';
        const activate = makeActiveAns !== 'n';
        const created = createProjectProfile(name, {
          rootDir,
          activate,
          email: email || undefined,
        });
        console.log(`\nCreated profile "${created.name}" at ${created.relativePath}${created.activated ? ' (now active)' : ''}.`);
        const launchNow = (await promptLine(rl, 'Open Chrome with this profile now so you can log in? (Y/n): '))?.toLowerCase() ?? 'n';
        if (launchNow !== 'n') {
          await launchAndCheck(rl, rootDir, created.path);
        }
      } else if (choice === 's') {
        const num = Number(await promptLine(rl, `Enter profile number (1-${profiles.length}): `));
        const selected = profiles[num - 1];
        if (!selected) {
          console.log('Invalid selection.');
          continue;
        }
        const email = await promptLine(rl, 'Update expectedAccount email? (Enter to keep current): ');
        setActiveProfile(selected.path, {
          rootDir,
          ...(email ? { email } : {}),
        });
        console.log(`Active profile switched to: ${selected.relativePath}`);
      } else if (choice === 'l') {
        const num = Number(await promptLine(rl, `Enter profile number to launch (1-${profiles.length}, Enter for active): `));
        const selected = num ? profiles[num - 1] : profiles.find((p) => p.active);
        if (!selected) {
          console.log('Invalid selection.');
          continue;
        }
        await launchAndCheck(rl, rootDir, selected.path);
      } else if (choice === 'k') {
        const num = Number(await promptLine(rl, `Enter profile number to clean cache (1-${profiles.length}): `));
        const selected = profiles[num - 1];
        if (!selected) {
          console.log('Invalid selection.');
          continue;
        }
        const res = cleanProfileCache(selected.path);
        console.log(`Cleaned ${res.removedPaths} cache folder(s) inside ${selected.relativePath} (cookies/login preserved).`);
      } else if (choice === 'd') {
        const num = Number(await promptLine(rl, `Enter profile number to DELETE (1-${profiles.length}): `));
        const selected = profiles[num - 1];
        if (!selected) {
          console.log('Invalid selection.');
          continue;
        }
        const confirm = await promptLine(rl, `Type "${selected.name}" to confirm permanent deletion: `);
        if (confirm !== selected.name) {
          console.log('Deletion cancelled.');
          continue;
        }
        deleteProjectProfile(selected.path, { rootDir });
        console.log(`Deleted profile: ${selected.relativePath}`);
      }
    } catch (err) {
      console.log(`\nError: ${err.message}`);
    }
  }
}

async function handleFlagsMenu(rl, rootDir) {
  while (true) {
    const raw = readRawConfig(rootDir);
    const activeFlags = Array.isArray(raw.slimChromeFlags) ? raw.slimChromeFlags : [...DEFAULT_SLIM_FLAGS];
    const catalogSet = new Set(FLAG_CATALOG.map((item) => item.flag));
    const customFlags = activeFlags.filter((f) => !catalogSet.has(f));

    console.log('\n--- Chrome Launch Flags ---');
    console.log('Core flags always enabled: --remote-debugging-port, --user-data-dir, --no-first-run, --no-default-browser-check, --remote-allow-origins=*');
    console.log('');

    FLAG_CATALOG.forEach((item, idx) => {
      const enabled = activeFlags.includes(item.flag);
      const badge = enabled ? '[ON ]' : '[OFF]';
      const rec = item.recommended ? ' (Recommended)' : '';
      console.log(`  ${String(idx + 1).padStart(2, ' ')}. ${badge} ${item.name}${rec} [${item.category}]`);
      console.log(`      Flag: ${item.flag}`);
      console.log(`      ${item.description}`);
    });

    if (customFlags.length > 0) {
      console.log('\n  Custom flags currently enabled:');
      customFlags.forEach((f, idx) => console.log(`    [custom ${idx + 1}] ${f}`));
    }

    console.log('\n  [1-10] Toggle catalog flag by number');
    console.log('  [p]    Apply flag preset (slim / quiet / interactive)');
    console.log('  [a]    Add custom flag (e.g. --proxy-server=http://127.0.0.1:8080)');
    console.log('  [r]    Remove a custom flag');
    console.log('  [v]    Preview full Chrome launch command');
    console.log('  [b]    Back to main menu');

    const choiceRaw = await promptLine(rl, '\nSelect option: ');
    if (choiceRaw === null) return;
    const choice = choiceRaw.toLowerCase();
    if (choice === 'b' || !choice) return;

    try {
      const idx = Number(choice);
      if (Number.isInteger(idx) && idx >= 1 && idx <= FLAG_CATALOG.length) {
        const res = toggleFlag(FLAG_CATALOG[idx - 1].flag, { rootDir });
        console.log(`${res.flag} -> ${res.enabled ? 'ENABLED' : 'DISABLED'}`);
      } else if (choice === 'p') {
        console.log('\nAvailable presets:');
        for (const [key, preset] of Object.entries(FLAG_PRESETS)) {
          console.log(`  - ${key}: ${preset.label} — ${preset.description}`);
        }
        const presetKey = (await promptLine(rl, 'Enter preset name (slim/quiet/interactive): '))?.toLowerCase() ?? '';
        if (presetKey) {
          const res = applyFlagPreset(presetKey, { rootDir });
          console.log(`Applied "${res.preset}" preset (${res.flags.length} flags).`);
        }
      } else if (choice === 'a') {
        const custom = await promptLine(rl, 'Enter custom Chrome flag (starting with --): ');
        if (!custom) continue;
        const rawCfg = readRawConfig(rootDir);
        const list = Array.isArray(rawCfg.slimChromeFlags) ? [...rawCfg.slimChromeFlags] : [...DEFAULT_SLIM_FLAGS];
        if (!custom.startsWith('--')) {
          console.log('Flags must start with "--".');
          continue;
        }
        if (!list.includes(custom)) {
          list.push(custom);
          rawCfg.slimChromeFlags = list;
          writeRawConfig(rawCfg, rootDir);
          console.log(`Added custom flag: ${custom}`);
        } else {
          console.log('Flag is already enabled.');
        }
      } else if (choice === 'r') {
        const toRemove = await promptLine(rl, 'Enter exact flag string to remove: ');
        if (!toRemove) continue;
        const rawCfg = readRawConfig(rootDir);
        const list = Array.isArray(rawCfg.slimChromeFlags) ? [...rawCfg.slimChromeFlags] : [...DEFAULT_SLIM_FLAGS];
        rawCfg.slimChromeFlags = list.filter((f) => f !== toRemove);
        writeRawConfig(rawCfg, rootDir);
        console.log(`Removed flag (if present): ${toRemove}`);
      } else if (choice === 'v') {
        console.log(`\nCommand preview:\n${formatChromeCommand(rootDir)}\n`);
      }
    } catch (err) {
      console.log(`\nError: ${err.message}`);
    }
  }
}

async function handleSettingsMenu(rl, rootDir) {
  const raw = readRawConfig(rootDir);
  const { configPath } = getPaths(rootDir);
  const cfg = loadConfig(fs.existsSync(configPath) ? configPath : undefined, { defaultFlowHome: rootDir });

  console.log('\n--- Runtime & Chrome Settings ---');
  console.log(`  Current expectedAccount:    ${cfg.expectedAccount ?? '(not set)'}`);
  console.log(`  Current cdpPort:            ${cfg.cdpPort}`);
  console.log(`  Current headless:           ${cfg.headless}`);
  console.log(`  Current chromeExecutable:   ${cfg.chromeExecutablePath ?? '(auto-detect)'}`);
  console.log('');

  const email = await promptLine(rl, 'expectedAccount email (Enter to keep, "clear" to unset): ');
  if (email.toLowerCase() === 'clear') {
    delete raw.expectedAccount;
  } else if (email) {
    raw.expectedAccount = email;
  }

  const cdpInput = await promptLine(rl, `CDP port [${cfg.cdpPort}]: `);
  if (cdpInput) {
    const port = Number(cdpInput);
    if (Number.isInteger(port) && port > 1024 && port <= 65535) {
      raw.cdpPort = port;
    } else {
      console.log('Invalid port; keeping current value.');
    }
  }

  const headlessInput = (await promptLine(rl, `Headless mode? (true/false) [${cfg.headless}]: `))?.toLowerCase() ?? '';
  if (headlessInput === 'true' || headlessInput === 'false') {
    raw.headless = headlessInput === 'true';
  }

  const exeInput = await promptLine(rl, 'Custom Chrome path (Enter to keep, "auto" to auto-detect): ');
  if (exeInput.toLowerCase() === 'auto') {
    delete raw.chromeExecutablePath;
  } else if (exeInput) {
    raw.chromeExecutablePath = exeInput;
  }

  writeRawConfig(raw, rootDir);
  console.log('Saved settings to config/flow.config.json.');
}

async function launchAndCheck(rl, rootDir, profileDirOverride) {
  const { configPath } = getPaths(rootDir);
  const cfg = loadConfig(fs.existsSync(configPath) ? configPath : undefined, { defaultFlowHome: rootDir });
  const cdpStatus = await probeCdpStatus(cfg.cdpPort);

  if (cdpStatus.online) {
    console.log(`\nChrome CDP is already listening on 127.0.0.1:${cfg.cdpPort} (${cdpStatus.browser}).`);
    printCdpDetails(cdpStatus);
    return;
  }

  const info = launchFlowChrome({
    configPath: fs.existsSync(configPath) ? configPath : undefined,
    userDataDir: profileDirOverride ?? cfg.chromeUserDataDir,
  });
  console.log(`\nLaunched Chrome (PID ${info.pid}) on CDP port ${info.cdpPort}`);
  console.log(`Profile: ${info.userDataDir}`);
  console.log(`Opening: ${info.url}`);
  console.log('Sign in to your Google account in the Chrome window if prompted.');

  const check = (await promptLine(rl, 'Press Enter once Chrome opens to verify CDP & login status (or "s" to skip): '))?.toLowerCase() ?? 's';
  if (check !== 's') {
    const after = await probeCdpStatus(info.cdpPort);
    printCdpDetails(after);
  }
}

function printCdpDetails(status) {
  if (!status.online) {
    console.log(`CDP Status: OFFLINE (nothing listening on 127.0.0.1:${status.cdpPort})`);
    return;
  }
  console.log(`CDP Status: ONLINE (${status.browser} on 127.0.0.1:${status.cdpPort})`);
  console.log(`Open tabs (${status.tabs.length}):`);
  for (const tab of status.tabs) {
    console.log(`  - ${tab.title}: ${tab.url}`);
  }
  if (status.needsLogin) {
    console.log('Auth Hint:  A tab is currently on accounts.google.com — complete sign-in in Chrome.');
  } else if (status.flowOpen) {
    console.log('Auth Hint:  Google Flow tab detected and ready.');
  }
}

function printMcpSnippet(rootDir) {
  const entrypoint = path.resolve(rootDir, 'src', 'index.js').replace(/\\/g, '/');
  console.log('\nMCP Client Config (stdio):');
  console.log(JSON.stringify({
    mcpServers: {
      'google-flow': {
        command: 'node',
        args: [entrypoint, '--stdio'],
      },
    },
  }, null, 2));
}

export async function runChromeManager(rootDir = PACKAGE_ROOT) {
  const { configPath, examplePath } = getPaths(rootDir);
  if (!fs.existsSync(configPath) && fs.existsSync(examplePath)) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.copyFileSync(examplePath, configPath);
    console.log('Created initial config/flow.config.json from config/flow.config.example.json.');
  }

  const rl = readline.createInterface({ input, output });
  try {
    while (true) {
      const cfg = loadConfig(fs.existsSync(configPath) ? configPath : undefined, { defaultFlowHome: rootDir });
      const chromeExe = findChromeExecutable(cfg.chromeExecutablePath);
      const cdp = await probeCdpStatus(cfg.cdpPort);
      const activeRel = path.relative(rootDir, cfg.chromeUserDataDir).replace(/\\/g, '/') || cfg.chromeUserDataDir;

      console.log('\n======================================================');
      console.log('  Google Flow Browser MCP — Chrome Setup Manager');
      console.log('======================================================');
      console.log(`  Active Profile:   ${activeRel}`);
      console.log(`  Expected Account: ${cfg.expectedAccount ?? '(not set)'}`);
      console.log(`  Chrome Binary:    ${chromeExe ?? 'NOT FOUND (configure in option 4)'}`);
      console.log(`  CDP Endpoint:     127.0.0.1:${cfg.cdpPort} [${cdp.online ? 'ONLINE' : 'OFFLINE'}]`);
      console.log(`  Headless:         ${cfg.headless}`);
      console.log(`  Active Flags (${cfg.slimChromeFlags.length}): ${cfg.slimChromeFlags.join(' ') || '(none)'}`);
      console.log('------------------------------------------------------');
      console.log('  1. Manage Chrome Profiles (create subfolder, switch, clean cache, delete)');
      console.log('  2. Launch Active Chrome Profile for Login');
      console.log('  3. Manage Chrome Launch Flags (descriptions, presets, custom flags)');
      console.log('  4. Configure Account Email, CDP Port, Headless & Chrome Path');
      console.log('  5. Check Live CDP & Google Login Status');
      console.log('  6. Print MCP Client Config Snippet');
      console.log('  0. Exit');

      const choice = await promptLine(rl, '\nChoose an option (0-6): ');
      if (choice === null || choice === '0' || choice.toLowerCase() === 'q' || choice.toLowerCase() === 'exit') {
        break;
      }

      try {
        if (choice === '1') {
          await handleProfilesMenu(rl, rootDir);
        } else if (choice === '2') {
          await launchAndCheck(rl, rootDir);
        } else if (choice === '3') {
          await handleFlagsMenu(rl, rootDir);
        } else if (choice === '4') {
          await handleSettingsMenu(rl, rootDir);
        } else if (choice === '5') {
          const status = await probeCdpStatus(cfg.cdpPort);
          printCdpDetails(status);
        } else if (choice === '6') {
          printMcpSnippet(rootDir);
        } else {
          console.log('Unknown option. Please choose 0-6.');
        }
      } catch (err) {
        console.log(`\nError: ${err.message}`);
      }
    }
  } finally {
    rl.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runChromeManager().catch((err) => {
    console.error(`Fatal error: ${err.message}`);
    process.exitCode = 1;
  });
}
