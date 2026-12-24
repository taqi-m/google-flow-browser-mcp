# AGENTS.md — Developer & Agent Guide

This repository implements **Google Flow Browser MCP** (`google-flow_mcp`), a local-only Playwright/CDP browser automation server exposing both a Fastify REST API and an MCP server (`--stdio` and Streamable HTTP) for Google Flow (`https://flow.google.com`).

---

## 1. Architecture Map

```text
src/
├── config.js                   # Zod-validated config loader; exports PACKAGE_ROOT & loadConfig()
├── index.js                    # Entry point: bootstrapRuntime(), startApp() (--stdio or 127.0.0.1:8787)
├── state/
│   ├── db.js                   # Node SQLite persistence (accounts, jobs, assets, chats, heals, settings)
│   ├── errors.js               # FlowApiError, HTTP_STATUS, ERROR_CODE_TO_STATUS, formatErrorResponse()
│   └── job-queue.js            # Async job queue, per-account serialization, pauseForHeal() / resumeHeal()
├── browser/
│   ├── profile-pool.js         # Chrome CDP connection & persistent profile management
│   ├── network-sniffer.js      # Passive Playwright response/request sniffer for media & workflow capture
│   └── healer/
│       ├── smart-locator.js    # Tiered selector resolver + verifyOpen / mustNotOpen gate validator
│       └── agent-healer.js     # Cooperative UI self-healer (MCP sampling/createMessage + HTTP/MCP heal)
├── pom/                        # Page Object Model & Component Objects (all extend BasePage)
│   ├── BasePage.js             # Shared SmartLocator helpers: ui(), uiOptional(), gate assertions
│   ├── WorkspacePage.js        # Project workspace navigation & mode switching
│   ├── ComposerBar.js          # Prompt input, @-mentions, attachment chips, submitPrompt() preflight lock
│   ├── AgentSettingsDrawer.js  # Mode, approval, custom instructions, model/ratio/count/resolution controls
│   ├── AgentChatPanel.js       # Flow Agent chat thread, streaming events, tool approval cards
│   ├── AssetPickerModal.js     # Reference/start/end asset picker modal
│   ├── MediaActionMenu.js      # Download, upscale, extend, delete actions on generated media
│   ├── DashboardPage.js        # Project list, create/rename/delete project
│   ├── CharactersPage.js       # Character creation, listing, deletion
│   └── VoicesPage.js           # System preset & custom voice listing/creation/deletion
├── services/                   # Domain services (orchestrate DB, JobQueue, ProfilePool, POMs)
│   ├── accounts.service.js     # Account registration, auth checks, captcha provider config/stats
│   ├── jobs.service.js         # Job listing/lookup & pending heal listing/resolution
│   ├── images.service.js       # Image generation & upscaling (Nano Banana / Imagen models)
│   ├── videos.service.js       # Video generation, extension, upscaling (Omni / Veo models)
│   ├── assets.service.js       # Asset upload (multipart/filePath/base64/url), media/project CRUD
│   ├── characters.service.js   # Character CRUD
│   ├── voices.service.js       # Voice CRUD
│   └── agent.service.js        # Flow Agent chat, SSE streaming, approvals, settings
└── transport/
    ├── http-server.js          # Fastify REST API under /v1/google-flow/*
    └── mcp-server.js           # McpServer with 16 tools, stdio transport, Streamable HTTP (/v1/google-flow/mcp)

config/
├── flow.config.example.json    # Committed template configuration
├── flow.config.json            # Local runtime configuration (gitignored)
└── selectors.registry.json     # Tiered UI selector registry with verification gates

scripts/
├── setup.js                    # One-time setup: config, data dirs, MCP snippet (npm run setup)
├── chrome-manager.js           # Interactive Chrome profile, flags, cache & CDP menu (npm run chrome)
└── launch-chrome.js            # Cross-platform isolated Chrome CDP launcher (npm run launch-chrome)

tests/                          # Node built-in test runner (`node --test tests/**/*.test.js`)
```

---

## 2. Handling UI Drift & Self-Healing

Google Flow UI selectors live in `config/selectors.registry.json` rather than hardcoded POM strings.

1. **Tiered Strategies (`SmartLocator`)**:
   - Each registry key (e.g., `composer.promptInput`, `settings.drawerToggle`) defines an ordered array of strategies: `role`, `aria`, `css`, `text`, `placeholder`, `testid`.
   - `interpolateTemplate()` substitutes `{{varName}}` placeholders at lookup time.
   - `verifyOpen` and `mustNotOpen` gates validate that clicking/interacting with an element produced the expected UI state (and did not open an unintended drawer/modal).

2. **Self-Healing Flow (`AgentHealer`)**:
   - When all strategies for a key fail or violate a gate, `AgentHealer` captures a screenshot in `config.screenshotsDir` and pauses the job via `JobQueue.pauseForHeal()`.
   - **Automatic MCP Sampling**: If an MCP client connected with `sampling` capability, `createSamplingCallback()` invokes `sampling/createMessage` to request candidate strategies.
   - **Manual / Out-of-Band Resolution**: Pending heals are exposed via:
     - MCP tool `flow_heal_selector` (omit `healId` to list pending; pass `healId` + `strategy`/`strategies` or `rejected: true` to resolve).
     - REST endpoints `GET /v1/google-flow/healer/pending` and `POST /v1/google-flow/healer/:healId`.
   - Candidate strategies are dry-run verified against gates (up to `maxDryRunAttempts = 3`) before resuming the paused job.

---

## 3. Adding a New Flow Model or Setting

Follow this layered pattern across config, POM, domain services, transport schemas, tests, and docs:

1. **Config Schema & Example**:
   - Add the model display-name-to-slug entry in `src/config.js` (`FlowConfigSchema` defaults for `imageModels` or `videoModels`) and `config/flow.config.example.json` (plus your local `config/flow.config.json`).
2. **POM (`src/pom/AgentSettingsDrawer.js`)**:
   - Add the slug-to-label mapping in `MODEL_SLUG_TO_LABEL`.
   - Add any new setting constants & label maps (e.g., valid enum arrays and UI label maps).
   - Update `parseDefaultsSummary()` and drawer setter/getter methods so the new control is both read and applied in the UI.
3. **Domain Service (`src/services/images.service.js` or `videos.service.js`)**:
   - Add the canonical slug/label in `IMAGE_MODEL_MAP` (or `VIDEO_MODEL_MAP`) and aliases in `IMAGE_MODEL_ALIASES` (or `VIDEO_MODEL_ALIASES`).
   - Validate and normalize any new setting and pass it through to the POM.
4. **Transport Schemas**:
   - Update Zod schemas in `src/transport/http-server.js` and `src/transport/mcp-server.js`.
5. **Tests & Docs**:
   - Add unit/integration tests under `tests/media-assets/`, `tests/flow-agent/`, or `tests/api-transport/`.
   - Document the new model/setting in `docs/API.md` and `docs/MCP.md`.

---

## 4. Adding a New API Endpoint or MCP Tool

Always implement bottom-up in this order:

1. **POM (`src/pom/*.js` + `config/selectors.registry.json`)**: Add selector keys and page/component methods extending `BasePage`.
2. **Service (`src/services/*.service.js`)**: Add business logic, validation (`FlowApiError`), DB/JobQueue orchestration, and POM calls.
3. **Transport (`src/transport/http-server.js` and/or `src/transport/mcp-server.js`)**:
   - Add Zod request schema and Fastify route under `/v1/google-flow/...` in `http-server.js`.
   - If exposing to MCP, add the tool name to `MCP_TOOL_NAMES` and register `mcpServer.tool(...)` wrapped in `executeTool(...)` in `mcp-server.js`.
4. **Tests (`tests/**/*.test.js`)**: Add route/tool contract tests and service tests.
5. **Docs (`docs/API.md`, `docs/MCP.md`)**: Document the new endpoint/tool, parameters, and response/error behavior.

---

## 5. Hard Rules

- **`PACKAGE_ROOT` paths only**: Always resolve config, SQLite DB, media, screenshots, and selector registry paths relative to `PACKAGE_ROOT` (`src/config.js`). **Never** use `process.cwd()` for runtime file resolution (MCP clients such as Claude Desktop or IDEs often spawn `--stdio` with a different working directory).
- **Pre-flight credit lock**: All generation submissions must go through `ComposerBar.submitPrompt()` (which calls `assertMode()`). If the active UI mode, model, or aspect ratio does not match `expected`, it **must** throw `FlowApiError('PREFLIGHT_MISMATCH', ..., 409)` with **0 submit clicks** so paid credits are never spent on the wrong model/settings.
- **Localhost-only binding**: `src/index.js` binds strictly to `127.0.0.1:8787` (`LOCAL_HOST = '127.0.0.1'`, `DEFAULT_PORT = 8787`). Do not bind to `0.0.0.0` or expose unauthenticated public listeners.
- **No external API tokens or proxy brands**: Never introduce external SaaS proxy brand names or token fields anywhere in `src/`, `config/`, `tests/`, `docs/`, `AGENTS.md`, or `README.md`. All automation runs locally via Playwright/Chrome CDP.
- **Mandatory documentation sync**: Any minor or major change to REST routes, MCP tools, Zod schemas, status/error codes, supported models/settings, or response payloads must be checked against `docs/API.md`, `docs/MCP.md`, and `README.md`; if any portion of those docs is affected, update the corresponding doc(s) in the same change.

---

## 6. Release & Versioning Checklist

> **Note:** Version bumps and Git release tags are **only for intentional milestone releases**, not for every minor change, bug fix, or documentation update.

1. Bump `"version"` in `package.json` (semver) and default server version if applicable.
2. Add a release entry to `CHANGELOG.md`.
3. Verify `config/flow.config.example.json` matches `FlowConfigSchema` in `src/config.js` with no personal emails or local machine paths.
4. Run `npm test` and confirm all tests pass.
5. Verify `git status -s` shows no tracked local dev docs, databases (`data/`, `*.sqlite*`), or personal `config/flow.config.json`.
6. Verify zero banned brand names or external token fields appear in `src/`, `config/`, `tests/`, `docs/`, `AGENTS.md`, `README.md`.
7. Create an annotated Git tag (e.g., `git tag -a v2.0.0 -m "Release v2.0.0"`).
