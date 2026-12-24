import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { initDb } from './state/db.js';
import { JobQueue } from './state/job-queue.js';
import { ProfilePool } from './browser/profile-pool.js';
import { NetworkSniffer } from './browser/network-sniffer.js';
import { SmartLocator } from './browser/healer/smart-locator.js';
import { AgentHealer } from './browser/healer/agent-healer.js';
import { createAccountsService } from './services/accounts.service.js';
import { createJobsService } from './services/jobs.service.js';
import { createAssetsService } from './services/assets.service.js';
import { createImagesService } from './services/images.service.js';
import { createVideosService } from './services/videos.service.js';
import { createCharactersService } from './services/characters.service.js';
import { createVoicesService } from './services/voices.service.js';
import { createAgentService } from './services/agent.service.js';
import { createHttpServer } from './transport/http-server.js';
import { createMcpServer, mountMcpHttp, startMcpStdio } from './transport/mcp-server.js';

const LOCAL_HOST = '127.0.0.1';
const DEFAULT_PORT = 8787;

/**
 * Bootstrap config, SQLite DB, browser runtime primitives, and all domain services.
 */
export function bootstrapRuntime(options = {}) {
  const config = options.config ?? loadConfig(options.configPath);
  const db = options.db ?? initDb(config.dbPath, { config });
  const jobQueue = options.jobQueue ?? new JobQueue(db);
  const profilePool = options.profilePool ?? new ProfilePool({ config, db });
  const pageSniffers = new WeakMap();
  const snifferFactory = options.snifferFactory ?? ((page) => {
    if (page && typeof page === 'object') {
      if (!pageSniffers.has(page)) {
        pageSniffers.set(page, new NetworkSniffer(page));
      }
      return pageSniffers.get(page);
    }
    return new NetworkSniffer(page);
  });
  const agentHealer = options.agentHealer ?? new AgentHealer({
    screenshotsDir: config.screenshotsDir,
    jobQueue,
    repos: db,
  });
  const smartLocator = options.smartLocator ?? new SmartLocator({
    registryPath: config.selectorsRegistryPath,
    healer: agentHealer,
  });

  const accountsService = createAccountsService({
    repos: db,
    profilePool,
    smartLocator,
    snifferFactory,
  });

  const jobsService = createJobsService({
    repos: db,
    jobQueue,
    agentHealer,
  });

  const assetsService = createAssetsService({
    repos: db,
    profilePool,
    smartLocator,
    snifferFactory,
    uploadsDir: path.join(config.mediaDir, 'uploads'),
    mediaDir: config.mediaDir,
  });

  const imagesService = createImagesService({
    db,
    jobQueue,
    profilePool,
    config,
  });

  const videosService = createVideosService({
    db,
    jobQueue,
    profilePool,
    config,
  });

  const charactersService = createCharactersService({
    db,
    profilePool,
    smartLocator,
    healer: agentHealer,
    baseUrl: config.flowUrl,
    screenshotsDir: config.screenshotsDir,
  });

  const voicesService = createVoicesService({
    db,
    profilePool,
    smartLocator,
    healer: agentHealer,
    baseUrl: config.flowUrl,
    screenshotsDir: config.screenshotsDir,
  });

  const agentService = createAgentService({
    db,
    profilePool,
    smartLocator,
    healer: agentHealer,
    baseUrl: config.flowUrl,
    screenshotsDir: config.screenshotsDir,
  });

  const services = {
    config,
    db,
    repos: db,
    jobQueue,
    profilePool,
    snifferFactory,
    smartLocator,
    agentHealer,
    accounts: accountsService,
    accountsService,
    jobs: jobsService,
    jobsService,
    assets: assetsService,
    assetsService,
    images: imagesService,
    imagesService,
    videos: videosService,
    videosService,
    characters: charactersService,
    charactersService,
    voices: voicesService,
    voicesService,
    agent: agentService,
    agentService,
  };

  return services;
}

/**
 * Start either `--stdio` MCP mode or the local Fastify HTTP + Streamable HTTP MCP server
 * bound strictly to `127.0.0.1:8787`.
 */
export async function startApp(argv = process.argv.slice(2), options = {}) {
  const isStdio = options.stdio === true || argv.includes('--stdio');
  const services = bootstrapRuntime(options);
  const mcpServer = createMcpServer(services);

  if (isStdio) {
    const { transport } = await startMcpStdio(mcpServer, options);
    return { mode: 'stdio', services, mcpServer, transport };
  }

  const app = createHttpServer(services);
  mountMcpHttp(app, mcpServer);

  const port = services.config.port ?? DEFAULT_PORT;
  await app.listen({ host: LOCAL_HOST, port });

  return { mode: 'http', services, mcpServer, app, host: LOCAL_HOST, port };
}

function isMainModule() {
  if (!process.argv[1]) {
    return false;
  }
  return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
}

if (isMainModule()) {
  startApp().then((runtime) => {
    const shutdown = async () => {
      try {
        if (runtime.app) {
          await runtime.app.close();
        }
        if (runtime.mcpServer) {
          await runtime.mcpServer.close();
        }
        if (runtime.services?.db?.close) {
          runtime.services.db.close();
        }
      } finally {
        process.exit(0);
      }
    };

    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);

    if (runtime.mode === 'http') {
      process.stderr.write(`Google Flow MCP & REST listening on http://${runtime.host}:${runtime.port}\n`);
    }
  }).catch((err) => {
    process.stderr.write(`Failed to start Google Flow MCP server: ${err.stack || err.message}\n`);
    process.exit(1);
  });
}
