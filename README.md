# Google Flow Browser MCP

Local-only browser automation server for **Google Flow** (`https://flow.google.com`) built with Playwright/Chrome CDP, Fastify, SQLite, and the Model Context Protocol (MCP).

It provides:
- **16 MCP tools** over both `--stdio` and **Streamable HTTP** (`/v1/google-flow/mcp`)
- **REST API** under `/v1/google-flow/*` bound strictly to `127.0.0.1:8787`
- **Page Object Model (POM) + Self-Healing Selectors** (`SmartLocator` + `AgentHealer` with MCP `sampling/createMessage`)
- **Pre-flight Credit Lock** (`ComposerBar.submitPrompt` verifies mode, model, and aspect ratio before clicking submit)

---

## Prerequisites

- **Node.js `>= 24.0.0`** (uses built-in `node:sqlite` and `node --test`)
- **Google Chrome** with remote debugging enabled (CDP, default port `9223`) and an authenticated Google Flow session

---

## Installation & One-Time Setup

1. Clone and install dependencies:
   ```bash
   git clone https://github.com/taqi-m/google-flow-browser-mcp.git
   cd google-flow-browser-mcp
   npm install
   ```

2. Run the one-time setup (creates `config/flow.config.json`, `data/` directories, an isolated `data/chrome-profile`, and prints your ready-to-paste MCP client config):
   ```bash
   npm run setup -- --email your-google-account@gmail.com
   ```
   All paths default inside the repository folder (and `~/` or relative paths are resolved portably on Windows, macOS, and Linux). If Chrome is installed in a non-standard location, set `CHROME_PATH` or `"chromeExecutablePath"` in `config/flow.config.json`.

3. Launch the isolated Chrome profile and sign in to Google Flow once (or open the interactive Chrome Setup Manager to create profile subfolders under `data/profiles/`, toggle documented launch flags, and test CDP/login status):
   ```bash
   npm run chrome          # interactive menu: profiles, launch flags, login & CDP check
   # or directly launch the active profile:
   npm run launch-chrome
   ```
   *(On Windows, you can also double-click `launch-flow-chrome.bat`.)* Sign in to `https://flow.google.com` in that Chrome window—your session stays saved in the isolated profile.

---

## Running the Server

### HTTP REST + Streamable HTTP MCP Server
Starts Fastify on `http://127.0.0.1:8787` with REST routes and `/v1/google-flow/mcp`:
```bash
npm start
```

### MCP Stdio Mode
For Claude Desktop, Cursor, or other MCP clients:
```bash
npm run start-mcp
# or: node src/index.js --stdio
```

Example MCP client config (`stdio`):
```json
{
  "mcpServers": {
    "google-flow": {
      "command": "node",
      "args": ["/absolute/path/to/google-flow-browser-mcp/src/index.js", "--stdio"]
    }
  }
}
```

---

## Testing

```bash
npm test
```

---

## Documentation

- [REST API Reference](docs/API.md) — All `/v1/google-flow/*` endpoints, schemas, and `501` exclusions
- [MCP Server & Tools Reference](docs/MCP.md) — All 16 MCP tools, stdio/HTTP transport setup, and sampling self-healing
- [Agent & Developer Guide](AGENTS.md) — Architecture map, UI drift/self-healing, adding models/endpoints, hard rules
- [Changelog](CHANGELOG.md) — Release history

## License

MIT
