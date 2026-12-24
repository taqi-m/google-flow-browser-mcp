# Google Flow MCP Server Reference

Source: `src/transport/mcp-server.js`, `src/state/errors.js`, `src/services/*.service.js`  
Server Name: `google-flow-mcp`  
Default Version: `2.0.0`  
Exposed Tools: **16** (`MCP_TOOL_NAMES`)

---

## Transports & Setup

### 1. Stdio Transport (`--stdio`)
Used by desktop MCP clients (Claude Desktop, Cursor, Windsurf, etc.):
```bash
npm run start-mcp
# or
node src/index.js --stdio
```

Client configuration example:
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
> **Note:** Runtime paths resolve from `PACKAGE_ROOT` (`src/config.js`), so `--stdio` works regardless of the client's working directory.

### 2. Streamable HTTP Transport (`/v1/google-flow/mcp`)
Started automatically with `npm start` (`http://127.0.0.1:8787/v1/google-flow/mcp`).
- Requests without an `mcp-session-id` header initialize a `StreamableHTTPServerTransport` session and return an `mcp-session-id` header.
- Subsequent requests include `mcp-session-id: <uuid>`. Unknown session IDs return HTTP `404` with JSON-RPC error `{ "code": -32001, "message": "MCP session not found: <sessionId>" }`.

### 3. Self-Healing via MCP Sampling
If the connected MCP client advertises `sampling` capability, `AgentHealer` automatically invokes `sampling/createMessage` when a UI selector fails, attempting to heal the selector without manual intervention.

---

## Response & Error Envelope

### Success Payload
Every tool returns an MCP `content` array with a single pretty-printed JSON text block:
```json
{
  "content": [
    {
      "type": "text",
      "text": "<JSON-serialized result>"
    }
  ]
}
```

### Error Payload (`isError: true`)
When `executeTool()` catches an error, it returns `isError: true` with a JSON-serialized error object:
```json
{
  "isError": true,
  "content": [
    {
      "type": "text",
      "text": "{\n  \"error\": \"Human-readable error message\",\n  \"code\": \"ERROR_CODE\",\n  \"statusCode\": 400\n}"
    }
  ]
}
```
Any `err.details` fields (e.g., `chatId`, `healId`, `allowed`, `maxLength`, `count`, `max`) are spread into the top-level error JSON object.

> **Browser-Backed Tools:** Tools that attach to a Chrome profile (`ProfilePool`) or interact with Google Flow UI (`SmartLocator` / `AgentHealer`) can also return `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `404 NOT_FOUND`, `428 HEALING_REQUIRED`, or `500 INTERNAL_ERROR`.

---

## Tool Reference (16 Tools)

### 1. `flow_agent_chat`
Start a new Flow Agent chat or send a follow-up message in an existing chat.

- **`inputSchema`:**
  - `email` (`string`, optional): Google Flow account email (falls back to default SQLite account when creating a chat)
  - `chatId` (`string`, optional): Existing chat ID to continue; omit to create a new chat
  - `projectId` (`string`, optional): Optional Flow project ID
  - `prompt` (`string`, min length `1`, **required**): User message or task prompt for the Flow Agent
  - `title` (`string`, optional): Optional chat title when creating a new chat (truncated to 200 chars; defaults to first 80 chars of `prompt`)
  - `approval` (`"ask" | "auto" | "always_ask"`, optional): Tool approval policy (used when creating a new chat)
  - `mode` (`string`, optional): Optional agent mode
  - `model` (`string`, optional): Optional model override (e.g. `nano-banana-2-lite`, `nano-banana-2.1`, `nano-banana-3`)
  - `images` (`string[]`, optional): Optional media/reference IDs
- **Output Schema (success JSON):**
  ```json
  {
    "statusCode": 202,
    "chatId": "uuid-...",
    "status": "running"
  }
  ```
- **Error Codes / `statusCode`s (`isError: true`):**
  - `400 VALIDATION_ERROR` — Missing/empty `prompt`, or missing account email when no default account exists
  - `404 CHAT_NOT_FOUND` — `chatId` provided but chat does not exist
  - `409 TURN_IN_PROGRESS` — Existing chat is already `running` or `waiting_approval`
  - `500 INTERNAL_ERROR` — `agentService` not configured

---

### 2. `flow_agent_get_chat`
Get Flow Agent chat status, transcript events, and optional long-poll wait.

- **`inputSchema`:**
  - `chatId` (`string`, min length `1`, **required**): Chat ID
  - `media` (`boolean`, optional, default `true`): Include media items in response (`false` omits `media`)
  - `limit` (`integer > 0`, optional): Maximum events to return (tail-sliced)
  - `wait` (`integer >= 0`, optional): Long-poll wait duration in ms (capped at `50000` ms)
  - `after` (`integer >= 0`, optional, default `0`): Return events with `id > after`
- **Output Schema (success JSON):**
  ```json
  {
    "chatId": "uuid-...",
    "email": "user@gmail.com",
    "projectId": "proj_... | null",
    "title": "Chat title | null",
    "status": "idle | running | waiting_approval",
    "approvalMode": "ask | auto",
    "pendingApproval": null,
    "updatedAt": "2026-01-01T00:00:00.000Z",
    "turns": [],
    "toolCalls": [],
    "media": [],
    "events": [
      {
        "id": 1,
        "event": "message | tool_call | approval_required | media | turn_end | healing_required | error",
        "data": {},
        "createdAt": "2026-01-01T00:00:00.000Z"
      }
    ],
    "lastEventId": 1
  }
  ```
- **Error Codes / `statusCode`s (`isError: true`):**
  - `400 VALIDATION_ERROR` — Missing `chatId`
  - `404 CHAT_NOT_FOUND` — Chat does not exist
  - `500 INTERNAL_ERROR` — `agentService` not configured

---

### 3. `flow_agent_answer_approval`
Approve, always-approve, or reject a pending Flow Agent tool approval request. Pending approvals expire after 4 minutes (`240000` ms).

- **`inputSchema`:**
  - `chatId` (`string`, min length `1`, **required**): Chat ID with pending approval
  - `decision` (`"approve" | "always" | "reject"`, **required**): Approval decision (`"always"` updates settings approval to `"auto"`)
- **Output Schema (success JSON):**
  ```json
  {
    "chatId": "uuid-...",
    "decision": "approve | always | reject",
    "answered": true,
    "status": "running | idle"
  }
  ```
- **Error Codes / `statusCode`s (`isError: true`):**
  - `400 VALIDATION_ERROR` — Missing `chatId` or invalid `decision`
  - `400 BAD_REQUEST` — Chat has no pending approval request
  - `404 CHAT_NOT_FOUND` — Chat does not exist
  - `410 APPROVAL_EXPIRED` — Pending approval expired after 4 minutes
  - `400 INVALID_PROFILE_DIR` / `401 AUTH_EXPIRED` / `428 HEALING_REQUIRED` (when browser-synced)
  - `500 INTERNAL_ERROR` — `agentService` not configured

---

### 4. `flow_agent_list_chats`
List Flow Agent chat threads newest first.

- **`inputSchema`:**
  - `email` (`string`, optional): Filter by account email
  - `projectId` (`string`, optional): Filter by project ID
- **Output Schema (success JSON):**
  ```json
  [
    {
      "chatId": "uuid-...",
      "email": "user@gmail.com",
      "projectId": "proj_... | null",
      "title": "Chat title | null",
      "status": "idle | running | waiting_approval",
      "approvalMode": "ask | auto",
      "pendingApproval": null,
      "updatedAt": "2026-01-01T00:00:00.000Z"
    }
  ]
  ```
- **Error Codes / `statusCode`s (`isError: true`):**
  - `500 INTERNAL_ERROR` — `agentService` not configured

---

### 5. `flow_agent_rename_chat`
Rename an existing Flow Agent chat thread (max 200 characters).

- **`inputSchema`:**
  - `chatId` (`string`, min length `1`, **required**): Chat ID
  - `title` (`string`, min length `1`, max length `200`, **required**): New chat title
- **Output Schema (success JSON):**
  ```json
  {
    "chatId": "uuid-...",
    "title": "New Chat Title"
  }
  ```
- **Error Codes / `statusCode`s (`isError: true`):**
  - `400 VALIDATION_ERROR` — Missing `chatId`, empty `title`, or `title` > 200 characters
  - `404 CHAT_NOT_FOUND` — Chat does not exist
  - `500 INTERNAL_ERROR` — `agentService` not configured

---

### 6. `flow_agent_delete_chat`
Delete a Flow Agent chat thread while keeping project media intact.

- **`inputSchema`:**
  - `chatId` (`string`, min length `1`, **required**): Chat ID to delete
- **Output Schema (success JSON):**
  ```json
  {
    "chatId": "uuid-...",
    "deleted": true
  }
  ```
- **Error Codes / `statusCode`s (`isError: true`):**
  - `400 VALIDATION_ERROR` — Missing `chatId`
  - `404 CHAT_NOT_FOUND` — Chat does not exist
  - `500 INTERNAL_ERROR` — `agentService` not configured

---

### 7. `flow_agent_get_settings`
Get Flow Agent settings (approval mode, custom instructions, model defaults).

- **`inputSchema`:**
  - `email` (`string`, optional): Google Flow account email (falls back to default SQLite account)
  - `projectId` (`string`, optional, default `"default"`): Project ID
- **Output Schema (success JSON):**
  ```json
  {
    "email": "user@gmail.com",
    "projectId": "default",
    "approval": "ask",
    "instructions": [],
    "imageDefaults": {
      "model": "nano-banana-2-lite",
      "aspectRatio": "16:9",
      "count": 4,
      "thinkingLevel": "high"
    },
    "videoDefaults": {
      "model": "veo-3.1-fast",
      "aspectRatio": "16:9",
      "count": 1,
      "duration": 8,
      "resolution": "720p"
    },
    "models": {
      "image": ["nano-banana-2-lite", "nano-banana-2.1", "nano-banana-3"],
      "video": ["veo-3.1-fast", "veo-3.1-quality", "omni-1.2"]
    }
  }
  ```
- **Error Codes / `statusCode`s (`isError: true`):**
  - `400 VALIDATION_ERROR` — Missing account email when no default exists
  - `400 INVALID_PROFILE_DIR` / `401 AUTH_EXPIRED` / `428 HEALING_REQUIRED` (when browser-backed)
  - `500 INTERNAL_ERROR` — `agentService` not configured

---

### 8. `flow_agent_update_settings`
Update Flow Agent settings (approval mode, up to 3 custom instructions, model defaults).

- **`inputSchema`:**
  - `email` (`string`, optional): Google Flow account email
  - `projectId` (`string`, optional, default `"default"`): Project ID
  - `approval` (`"ask" | "auto" | "always_ask"`, optional): Approval mode (service accepts `"ask"` or `"auto"`)
  - `instructions` (`string[]`, max `3` items, optional): Up to 3 custom instructions
  - `imageDefaults` (`object`, `.passthrough()`, optional): Default image generation settings (3 Nano Banana models, 14 aspect ratios, Nano Banana 3 resolution: `"1K" | "2K"`):
    - `model` (`string`, min length `1`, optional): Image model slug or label (`nano-banana-2-lite`, `nano-banana-2.1`, `nano-banana-3`)
    - `aspectRatio` (`string`, min length `1`, optional): Aspect ratio (`8:1`, `4:1`, `21:9`, `16:9`, `3:2`, `4:3`, `5:4`, `1:8`, `1:4`, `9:16`, `2:3`, `3:4`, `4:5`, `1:1`)
    - `ratio` (`string`, min length `1`, optional)
    - `count` (`integer`, `1..4`, optional)
    - `thinkingLevel` (`"low" | "medium" | "high"`, optional)
    - `resolution` (`"1K" | "2K" | "1k" | "2k"`, optional)
  - `videoDefaults` (`Record<string, unknown>`, optional): Default video generation settings
- **Output Schema (success JSON):** Same shape as `flow_agent_get_settings`.
- **Error Codes / `statusCode`s (`isError: true`):**
  - `400 VALIDATION_ERROR` — Invalid `approval` (e.g. `"always_ask"` rejected by service), invalid `imageDefaults.resolution`, or missing account email
  - `400 LIMIT_EXCEEDED` — More than 3 `instructions`
  - `400 INVALID_PROFILE_DIR` / `401 AUTH_EXPIRED` / `428 HEALING_REQUIRED` (when browser-backed)
  - `500 INTERNAL_ERROR` — `agentService` not configured

---

### 9. `flow_list_characters`
List saved Google Flow characters for an account.

- **`inputSchema`:**
  - `email` (`string`, optional): Google Flow account email (falls back to default SQLite account)
- **Output Schema (success JSON):**
  ```json
  [
    {
      "ref": "character_...",
      "name": "Hero",
      "voiceRef": "voice_... | null"
    }
  ]
  ```
- **Error Codes / `statusCode`s (`isError: true`):**
  - `400 VALIDATION_ERROR` — Missing account email when no default exists
  - `400 INVALID_PROFILE_DIR` / `401 AUTH_EXPIRED` / `428 HEALING_REQUIRED`
  - `500 INTERNAL_ERROR` — `charactersService` not configured

---

### 10. `flow_list_voices`
List available Google Flow voices (30 system presets and custom voices).

- **`inputSchema`:**
  - `email` (`string`, optional): Google Flow account email (falls back to default SQLite account)
  - `source` (`"all" | "system" | "custom"`, optional, default `"all"`): Filter voice source
- **Output Schema (success JSON):**
  ```json
  [
    {
      "ref": "Aoede",
      "name": "Aoede",
      "source": "system | custom",
      "preset": "Aoede | null",
      "audioUrl": "https://... | null"
    }
  ]
  ```
- **Error Codes / `statusCode`s (`isError: true`):**
  - `400 VALIDATION_ERROR` — Invalid `source` or missing account email
  - `400 INVALID_PROFILE_DIR` / `401 AUTH_EXPIRED` / `428 HEALING_REQUIRED`
  - `500 INTERNAL_ERROR` — `voicesService` not configured

---

### 11. `flow_list_assets`
List Flow projects (when `projectId` is omitted) or media assets within a project (when `projectId` is provided).

- **`inputSchema`:**
  - `email` (`string`, min length `1`, **required**): Google Flow account email
  - `projectId` (`string`, optional): Project ID to list media from; omit to list projects
  - `mediaType` (`"image" | "video"`, optional): Filter media by type (used when `projectId` is set)
  - `limit` (`integer > 0`, optional): Maximum items to return (used when `projectId` is set)
- **Output Schema (success JSON):**
  - **When `projectId` is omitted (projects):**
    ```json
    {
      "email": "user@gmail.com",
      "projects": [ /* project objects from DashboardPage */ ]
    }
    ```
  - **When `projectId` is provided (media):**
    ```json
    {
      "email": "user@gmail.com",
      "projectId": "proj_...",
      "count": 1,
      "likelyUploads": 0,
      "media": [
        {
          "name": "item-name | null",
          "mediaGenerationId": "media_... | null",
          "mediaType": "IMAGE | VIDEO",
          "url": "https://... | null",
          "likelyUpload": false,
          "projectId": "proj_..."
        }
      ]
    }
    ```
- **Error Codes / `statusCode`s (`isError: true`):**
  - `400 BAD_REQUEST` — Invalid/empty `email`
  - `400 INVALID_PROFILE_DIR` / `401 AUTH_EXPIRED` / `428 HEALING_REQUIRED`
  - `500 INTERNAL_ERROR` — `assetsService` or `ProfilePool` not configured

---

### 12. `flow_upload_image`
Upload an image (`<= 20 MB`) or video (`<= 100 MB`) reference asset to Google Flow from `filePath`, `base64`, or `url`.

- **`inputSchema`:**
  - `email` (`string`, optional): Google Flow account email (falls back to default SQLite account)
  - `projectId` (`string`, optional): Optional Flow project ID
  - `filePath` (`string`, optional): Local file path to upload
  - `base64` (`string`, optional): Base64-encoded payload (optionally data URI)
  - `url` (`string`, URL, optional): Remote HTTP(S) URL to fetch and upload
  - `contentType` (`string`, optional): MIME type (`image/png`, `image/jpeg`, `image/webp`, `video/mp4`)
- **Output Schema (success JSON):**
  ```json
  {
    "media": {
      "name": "media_...",
      "projectId": "proj_... | null",
      "mediaType": "IMAGE | VIDEO"
    },
    "mediaGenerationId": {
      "mediaGenerationId": "media_..."
    },
    "url": "https://... | null",
    "email": "user@gmail.com"
  }
  ```
- **Error Codes / `statusCode`s (`isError: true`):**
  - `400 BAD_REQUEST` — Missing `email` (no default), missing `filePath`/`base64`/`url`, missing local file, failed URL fetch, unsupported `contentType`, or empty payload
  - `400 LIMIT_EXCEEDED` — Image > 20 MB or video > 100 MB
  - `400 INVALID_PROFILE_DIR` / `401 AUTH_EXPIRED` / `428 HEALING_REQUIRED`
  - `500 INTERNAL_ERROR` — `assetsService` or `ProfilePool` not configured

---

### 13. `flow_heal_selector`
List pending UI selector heal requests (when `healId` is omitted) or submit candidate strategies / reject a pending `healId`.

- **`inputSchema`:**
  - `healId` (`string`, optional): Pending heal ID to resolve; omit to list pending heals
  - `strategies` (`Record<string, unknown>[]`, optional): Ordered candidate selector strategies
  - `strategy` (`Record<string, unknown>`, optional): Single candidate selector strategy (wrapped as `[strategy]`)
  - `rejected` (`boolean`, optional): Set `true` to reject the pending heal
  - `reason` (`string`, optional): Rejection reason when `rejected=true` (defaults to `"Heal rejected via MCP tool"`)
- **Output Schema (success JSON):**
  - **List mode (`healId` omitted):**
    ```json
    {
      "pending": [
        {
          "healId": "heal_...",
          "jobid": "job_...",
          "controlKey": "composer.promptInput",
          "status": "pending",
          "ariaSnapshot": "...",
          "screenshotPath": "/path/to/screenshot.png",
          "candidate": null,
          "errorText": "...",
          "createdAt": "2026-01-01T00:00:00.000Z"
        }
      ]
    }
    ```
  - **Resolve mode (`healId` provided):**
    ```json
    {
      "healId": "heal_...",
      "status": "resolved | rejected"
    }
    ```
- **Error Codes / `statusCode`s (`isError: true`):**
  - `400 BAD_REQUEST` — Missing `strategies`/`strategy` when `rejected` is not `true`
  - `404 HEAL_NOT_FOUND` — Pending heal ID not found
  - `428 HEALING_REQUIRED` — Heal rejected or candidate strategies failed dry-run verification
  - `500 INTERNAL_ERROR` — `JobsService` or `AgentHealer` not configured

---

### 14. `flow_create_project`
Create a new Google Flow project, optionally setting its title.

- **`inputSchema`:**
  - `email` (`string`, optional): Google Flow account email (falls back to default SQLite account)
  - `title` (`string`, min length `1`, max length `200`, optional): Optional project title
- **Output Schema (success JSON):**
  ```json
  {
    "email": "user@gmail.com",
    "projectId": "proj_...",
    "title": "Project Title"
  }
  ```
- **Error Codes / `statusCode`s (`isError: true`):**
  - `400 BAD_REQUEST` — Missing `email` (no default) or empty `title`
  - `400 INVALID_PROFILE_DIR` / `401 AUTH_EXPIRED` / `428 HEALING_REQUIRED`
  - `500 INTERNAL_ERROR` — `assetsService` or `ProfilePool` not configured

---

### 15. `flow_rename_project`
Rename an existing Google Flow project.

- **`inputSchema`:**
  - `email` (`string`, optional): Google Flow account email (falls back to default SQLite account)
  - `projectId` (`string`, min length `1`, **required**): Project ID to rename
  - `title` (`string`, min length `1`, max length `200`, **required**): New project title
- **Output Schema (success JSON):**
  ```json
  {
    "email": "user@gmail.com",
    "projectId": "proj_...",
    "title": "New Title"
  }
  ```
- **Error Codes / `statusCode`s (`isError: true`):**
  - `400 BAD_REQUEST` — Missing `email` (no default), `projectId`, or `title`
  - `400 INVALID_PROFILE_DIR` / `401 AUTH_EXPIRED` / `404 NOT_FOUND` / `428 HEALING_REQUIRED`
  - `500 INTERNAL_ERROR` — `assetsService` or `ProfilePool` not configured

---

### 16. `flow_delete_project`
Delete a Google Flow project.

- **`inputSchema`:**
  - `email` (`string`, optional): Google Flow account email (falls back to default SQLite account)
  - `projectId` (`string`, min length `1`, **required**): Project ID to delete
- **Output Schema (success JSON):**
  ```json
  {
    "email": "user@gmail.com",
    "projectId": "proj_...",
    "deleted": true
  }
  ```
- **Error Codes / `statusCode`s (`isError: true`):**
  - `400 BAD_REQUEST` — Missing `email` (no default) or `projectId`
  - `400 INVALID_PROFILE_DIR` / `401 AUTH_EXPIRED` / `404 NOT_FOUND` / `428 HEALING_REQUIRED`
  - `500 INTERNAL_ERROR` — `assetsService` or `ProfilePool` not configured
