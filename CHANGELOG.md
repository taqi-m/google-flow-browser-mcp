# Changelog

All notable changes to this project will be documented in this file.

## [2.0.0] - 2026-12-10

### Added
- **Unified HTTP + MCP Server (`src/index.js`, `src/transport/`)**:
  - Fastify REST API under `/v1/google-flow/*` bound strictly to `127.0.0.1:8787`.
  - MCP Server (`google-flow-mcp`) exposing 16 tools over `--stdio` and Streamable HTTP (`/v1/google-flow/mcp`).
- **Domain Services & Persistence (`src/services/`, `src/state/`)**:
  - Node SQLite persistence (`data/flow.sqlite`) for accounts, jobs, assets, characters, voices, agent chats, settings, and pending heals.
  - Async `JobQueue` with per-account serialization and `pauseForHeal()` / `resumeHeal()`.
  - Image & Video generation services supporting `Nano Banana 3` (`1K` / `2K` resolution), `Nano Banana 2`, `Nano Banana 2 Lite`, `Nano Banana Pro`, `Omni Flash 1.2`, and `Veo 3.1` models.
  - Flow Agent service with SSE chat streaming (`/v1/google-flow/agent/chats/:chatId/stream`), tool approval cards, and settings sync.
- **Page Object Model & Self-Healing (`src/pom/`, `src/browser/`)**:
  - `SmartLocator` tiered selector registry (`config/selectors.registry.json`) with `verifyOpen` / `mustNotOpen` gates.
  - `AgentHealer` with MCP `sampling/createMessage` and out-of-band heal resolution (`flow_heal_selector` / `/v1/google-flow/healer/*`).
  - `ComposerBar.submitPrompt()` pre-flight credit lock (`PREFLIGHT_MISMATCH` 409 with zero submit clicks on mismatch).
- **Documentation & Configuration**:
  - Added `AGENTS.md`, `README.md`, `docs/API.md`, `docs/MCP.md`, `CHANGELOG.md`, and `config/flow.config.example.json`.

### Changed
- Excluded `POST /v1/google-flow/videos/concatenate` and `POST /v1/google-flow/videos/gif` in local build (`501 NOT_IMPLEMENTED`).
- Standardized runtime path resolution on `PACKAGE_ROOT` (`src/config.js`) instead of `process.cwd()`.
