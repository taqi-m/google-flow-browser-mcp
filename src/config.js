import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

export const PACKAGE_ROOT = path.resolve(import.meta.dirname, '..');

function resolveUserPath(baseDir, targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    return targetPath;
  }
  const trimmed = targetPath.trim();
  if (trimmed === '~') {
    return os.homedir();
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(baseDir, trimmed);
}

const DEFAULT_SLIM_CHROME_FLAGS = [
  '--disable-sync',
  '--disable-extensions',
  '--disk-cache-size=104857600',
  '--media-cache-size=52428800',
];

export const FlowConfigSchema = z.object({
  host: z.string().default('127.0.0.1'),
  port: z.number().int().positive().default(8787),
  flowHome: z.string().default(PACKAGE_ROOT),
  flowUrl: z.string().url().default('https://flow.google.com'),
  expectedAccount: z.string().email().optional(),
  chromeProfile: z.string().default('Default'),
  chromeUserDataDir: z.string().default('data/chrome-profile'),
  chromeExecutablePath: z.string().optional(),
  useTempProfile: z.boolean().default(false),
  cdpPort: z.number().int().positive().default(9223),
  slimChromeFlags: z.array(z.string()).default(DEFAULT_SLIM_CHROME_FLAGS),
  dbPath: z.string().default('data/flow.sqlite'),
  mediaDir: z.string().default('data/media'),
  screenshotsDir: z.string().default('data/screenshots'),
  selectorsRegistryPath: z.string().default('config/selectors.registry.json'),
  jobTimeoutMs: z.number().int().positive().default(300000),
  actionDelayMs: z.number().int().nonnegative().default(800),
  generationPollIntervalMs: z.number().int().positive().default(5000),
  maxPollAttempts: z.number().int().positive().default(120),
  downloadWaitMs: z.number().int().positive().default(30000),
  browserMode: z.enum(['direct-cdp', 'launch']).default('direct-cdp'),
  headless: z.boolean().default(false),
  imageModels: z.record(z.string(), z.string()).default({
    'Nano Banana 2 Lite': 'nano-banana-2-lite',
    'Nano Banana 2.1': 'nano-banana-2.1',
    'Nano Banana 2': 'nano-banana-2',
    'Nano Banana 3': 'nano-banana-3',
  }),
  videoModels: z.record(z.string(), z.string()).default({
    'Omni Flash': 'omni-flash',
    'Veo 3.1 - Lite': 'veo-3.1-lite',
    'Veo 3.1 - Fast': 'veo-3.1-fast',
    'Veo 3.1 - Quality': 'veo-3.1-quality',
  }),
  ratios: z.array(z.string()).default([
    '8:1',
    '4:1',
    '21:9',
    '16:9',
    '3:2',
    '4:3',
    '5:4',
    '1:8',
    '1:4',
    '9:16',
    '2:3',
    '3:4',
    '4:5',
    '1:1',
  ]),
  defaultRatio: z.string().default('4:3'),
  videoRatios: z.array(z.string()).default(['9:16', '16:9']),
  durations: z.array(z.string()).default(['4s', '6s', '8s', '10s']),
  quantities: z.array(z.number().int().positive()).default([1, 2, 3, 4]),
  discoveredPages: z.array(z.string()).default([
    'main',
    'project',
    'characters',
    'scenes',
    'tools',
    'trash',
  ]),
  locale: z.string().default('en'),
}).strip();

/**
 * Load and validate Flow configuration from disk, applying Zod defaults.
 * Strips any unknown fields and never stores external auth tokens.
 */
export function loadConfig(configPath, options = {}) {
  const envConfigPath = process.env.FLOW_CONFIG_PATH?.trim();
  const effectivePath = configPath || envConfigPath || '';
  const resolvedPath = effectivePath
    ? resolveUserPath(PACKAGE_ROOT, effectivePath)
    : path.resolve(PACKAGE_ROOT, 'config', 'flow.config.json');

  let raw = {};
  if (fs.existsSync(resolvedPath)) {
    const content = fs.readFileSync(resolvedPath, 'utf8');
    raw = JSON.parse(content);
  } else if (configPath) {
    throw new Error(`Config file not found: ${resolvedPath}`);
  }

  const parsed = FlowConfigSchema.parse(raw);
  const fallbackFlowHome = options.defaultFlowHome
    ? resolveUserPath(PACKAGE_ROOT, options.defaultFlowHome)
    : PACKAGE_ROOT;
  const flowHome = raw.flowHome !== undefined
    ? resolveUserPath(PACKAGE_ROOT, parsed.flowHome)
    : fallbackFlowHome;
  return {
    ...parsed,
    flowHome,
    dbPath: parsed.dbPath === ':memory:' ? ':memory:' : resolveUserPath(flowHome, parsed.dbPath),
    mediaDir: resolveUserPath(flowHome, parsed.mediaDir),
    screenshotsDir: resolveUserPath(flowHome, parsed.screenshotsDir),
    selectorsRegistryPath: resolveUserPath(flowHome, parsed.selectorsRegistryPath),
    chromeUserDataDir: resolveUserPath(flowHome, parsed.chromeUserDataDir),
    ...(parsed.chromeExecutablePath
      ? { chromeExecutablePath: resolveUserPath(flowHome, parsed.chromeExecutablePath) }
      : {}),
  };
}
