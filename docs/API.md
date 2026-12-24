# Google Flow REST API Reference

Base URL: `http://127.0.0.1:8787` (localhost-only binding)  
Route Prefix: `/v1/google-flow`  
Source: `src/transport/http-server.js`, `src/state/errors.js`, `src/services/*.service.js`

---

## Error Envelope & Status Code Reference

All REST error responses (unless noted, such as SSE stream errors or MCP JSON-RPC errors) return JSON formatted by `createHttpServer` error handler:

```json
{
  "error": "Human-readable error message",
  "code": "ERROR_CODE"
}
```

- Zod schema validation failures (`400 VALIDATION_ERROR`) also include `"issues": [ ... ]`.
- Domain `FlowApiError` instances spread `err.details` as top-level properties on the error object (e.g., `email`, `chatId`, `jobid`, `healId`, `supported`, `max`, `count`).

| HTTP Status | Error Codes | Description |
| :--- | :--- | :--- |
| `400` | `BAD_REQUEST`, `VALIDATION_ERROR`, `INVALID_PROFILE_DIR`, `SYSTEM_VOICE_IMMUTABLE`, `IMMUTABLE_PRESET`, `LIMIT_EXCEEDED` | Invalid parameters, Zod validation failure, bad profile directory, immutable system voice preset, or limit exceeded |
| `401` | `AUTH_EXPIRED`, `UNAUTHORIZED` | Google Flow browser session expired or unauthorized |
| `404` | `NOT_FOUND`, `ACCOUNT_NOT_FOUND`, `JOB_NOT_FOUND`, `ASSET_NOT_FOUND`, `CHAT_NOT_FOUND`, `HEAL_NOT_FOUND` | Requested account, job, asset, chat, heal, or UI element not found |
| `409` | `CONFLICT`, `PREFLIGHT_MISMATCH`, `TURN_IN_PROGRESS` | Pre-flight UI state mismatch (0 credits spent) or chat turn already running / waiting approval |
| `410` | `GONE`, `APPROVAL_EXPIRED` | Pending approval expired after 4 minutes (`240000` ms) |
| `428` | `HEALING_REQUIRED` | UI selector drift detected; job paused waiting for `AgentHealer` resolution |
| `429` | `RATE_LIMITED` | Upstream rate limit encountered |
| `500` | `INTERNAL_ERROR` | Missing service dependency, uninitialized `JobQueue`/`ProfilePool`, or unexpected failure |
| `501` | `NOT_IMPLEMENTED` | Endpoint intentionally excluded in local build |

> **Note on Browser-Backed Endpoints:** Any endpoint that attaches to a Chrome profile via `ProfilePool` or drives POMs via `SmartLocator`/`AgentHealer` may also surface `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `404 NOT_FOUND`, `428 HEALING_REQUIRED`, or `500 INTERNAL_ERROR` in addition to its service-specific errors.

---

## 1. Accounts & Captcha

### `GET /v1/google-flow/accounts`
List all registered Google Flow accounts from SQLite, keyed by email.

- **Parameters:** None
- **Status Codes:**
  - `200 OK` — Account map returned
  - `500 INTERNAL_ERROR` — `accounts` service not configured
- **Response Schema (`200`):**
  ```json
  {
    "user@gmail.com": {
      "health": "OK",
      "backend": "flow",
      "status": "OK",
      "tier": "pro | ultra | free | null",
      "credits": 1000,
      "cdpPort": 9222,
      "userDataDir": "/path/to/profile",
      "isDefault": true,
      "updated": "2026-01-01T00:00:00.000Z"
    }
  }
  ```

---

### `POST /v1/google-flow/accounts`
Register a Google Flow account and spawn/attach its Chrome CDP profile.

- **Request Body Schema:**
  - `email` (`string`, email, **required**)
  - `userDataDir` (`string`, min length 1, optional)
  - `cdpPort` (`integer > 0`, coerced number, optional)
  - `headless` (`boolean`, optional)
  - `chromeExecutablePath` (`string`, min length 1, optional)
  - `extraFlags` (`string[]`, optional)
  - `checkAuth` (`boolean`, optional)
  - `spawnIfMissing` (`boolean`, optional)
  - `isDefault` (`boolean`, optional)
- **Status Codes:**
  - `201 Created` — Account registered and profile attached
  - `400 VALIDATION_ERROR` — Invalid request body
  - `400 BAD_REQUEST` — Invalid email
  - `400 INVALID_PROFILE_DIR` — `userDataDir` validation failed
  - `401 AUTH_EXPIRED` — `checkAuth: true` detected signed-out Google session
  - `500 INTERNAL_ERROR` — `accounts` service or `ProfilePool` not configured
- **Response Schema (`201`):**
  ```json
  {
    "email": "user@gmail.com",
    "health": "OK",
    "backend": "flow",
    "cdpPort": 9222,
    "userDataDir": "/path/to/profile",
    "attached": true,
    "updated": "2026-01-01T00:00:00.000Z"
  }
  ```

---

### `GET /v1/google-flow/accounts/captcha-providers`
Get local native-browser captcha handling status.

- **Parameters:** None
- **Status Codes:**
  - `200 OK`
  - `500 INTERNAL_ERROR` — `accounts` service not configured
- **Response Schema (`200`):**
  ```json
  {
    "mode": "native-browser",
    "providers": ["native-browser"],
    "freeCaptchaCredits": 300,
    "balances": {
      "native-browser": {
        "status": "ok",
        "checkedAt": "2026-01-01T00:00:00.000Z"
      }
    }
  }
  ```

---

### `POST /v1/google-flow/accounts/captcha-providers`
Update captcha provider settings. Rejects external captcha solver keys in native-browser mode.

- **Request Body Schema:** Arbitrary JSON object (`Record<string, unknown>`, default `{}`). Rejects keys: `CapSolver`, `AntiCaptcha`, `YesCaptcha`, `CapMonster`, `SolveCaptcha`, `2Captcha`, `EzCaptcha`, `apiKey`, `key`.
- **Status Codes:**
  - `200 OK`
  - `400 VALIDATION_ERROR` — Invalid JSON body
  - `400 BAD_REQUEST` — Forbidden external captcha solver key present (`rejectedKeys` in details)
  - `500 INTERNAL_ERROR` — `accounts` service not configured
- **Response Schema (`200`):**
  ```json
  {
    "mode": "native-browser",
    "providers": ["native-browser"],
    "updated": "2026-01-01T00:00:00.000Z"
  }
  ```

---

### `GET /v1/google-flow/accounts/captcha-stats`
Get native-browser captcha statistics.

- **Query Parameters:**
  - `date` (`string`, optional, defaults to current `YYYY-MM-DD`)
- **Status Codes:**
  - `200 OK`
  - `500 INTERNAL_ERROR` — `accounts` service not configured
- **Response Schema (`200`):**
  ```json
  {
    "mode": "native-browser",
    "date": "2026-01-01",
    "total": 0,
    "provider_ranking": ["native-browser"],
    "summary": {
      "sample_size_by_provider": { "native-browser": 0 },
      "success_rate_by_provider": { "native-browser": 100 },
      "by_provider_and_type": {
        "native-browser": {
          "image": { "samples": 0, "success_rate": 100 },
          "video": { "samples": 0, "success_rate": 100 }
        }
      }
    },
    "data": []
  }
  ```

---

### `GET /v1/google-flow/accounts/:email`
Inspect live credits, tier, and enabled models for an account via `DashboardPage`.

- **Path Parameters:**
  - `email` (`string`, **required**)
- **Query Parameters:**
  - `refresh` (`boolean` / `"true"` / `"1"`, optional, default `false`)
  - `wait` (`boolean` / `"true"` / `"1"`, optional, default `true`)
  - `timeoutMs` (`number`, optional)
- **Status Codes:**
  - `200 OK`
  - `400 BAD_REQUEST` — Invalid email format
  - `400 INVALID_PROFILE_DIR` — Invalid Chrome profile directory
  - `401 AUTH_EXPIRED` — Account session expired
  - `404 ACCOUNT_NOT_FOUND` — Account not registered or attached
  - `428 HEALING_REQUIRED` — UI selector heal required
  - `500 INTERNAL_ERROR` — `accounts` service or `ProfilePool` not configured
- **Response Schema (`200`):**
  ```json
  {
    "email": "user@gmail.com",
    "name": "User Name | null",
    "health": "OK",
    "backend": "flow",
    "credits": {
      "credits": 1000,
      "userPaygateTier": "pro | ultra | free | null"
    },
    "models": {
      "enabledModels": ["nano-banana-2-lite", "..."]
    },
    "updated": "2026-01-01T00:00:00.000Z"
  }
  ```

---

### `DELETE /v1/google-flow/accounts/:email`
Detach any active Chrome profile and remove the account from SQLite.

- **Path Parameters:**
  - `email` (`string`, **required**)
- **Status Codes:**
  - `200 OK`
  - `400 BAD_REQUEST` — Invalid email format
  - `404 ACCOUNT_NOT_FOUND` — Account not found in SQLite or `ProfilePool`
  - `500 INTERNAL_ERROR` — `accounts` service not configured
- **Response Schema (`200`):**
  ```json
  {
    "deleted": true,
    "email": "user@gmail.com"
  }
  ```

---

## 2. Jobs & UI Self-Healer

### `GET /v1/google-flow/jobs`
List background generation/upload jobs, queue depth, active accounts, and pending UI heals.

- **Query Parameters:** Optional filter query parameters passed to `repos.jobs.list(filters)` (e.g., `email`, `status`, `limit`).
- **Status Codes:**
  - `200 OK`
  - `500 INTERNAL_ERROR` — `jobs` service not configured
- **Response Schema (`200`):**
  ```json
  {
    "queueDepth": 0,
    "activeEmails": ["user@gmail.com"],
    "activeJobs": [ /* formatted job objects with status created|running|healing_required */ ],
    "pendingHeals": [ /* formatted heal objects */ ],
    "stats": { /* repos.jobs.stats() */ },
    "jobs": [
      {
        "jobid": "job_...",
        "email": "user@gmail.com",
        "endpoint": "POST /images",
        "type": "image | video | asset | job",
        "status": "created | running | healing_required | completed | failed",
        "created": "2026-01-01T00:00:00.000Z",
        "updated": "2026-01-01T00:00:00.000Z",
        "request": {},
        "response": {},
        "error": null,
        "heal": null
      }
    ]
  }
  ```

---

### `GET /v1/google-flow/jobs/:jobid`
Get status, parsed request/response/error, and latest heal record for a specific job.

- **Path Parameters:**
  - `jobid` (`string`, **required**)
- **Status Codes:**
  - `200 OK`
  - `400 BAD_REQUEST` — Missing/invalid `jobid`
  - `404 JOB_NOT_FOUND` — Job does not exist
  - `500 INTERNAL_ERROR` — `jobs` service not configured
- **Response Schema (`200`):**
  ```json
  {
    "jobid": "job_...",
    "email": "user@gmail.com",
    "endpoint": "POST /images",
    "type": "image",
    "status": "completed",
    "created": "2026-01-01T00:00:00.000Z",
    "updated": "2026-01-01T00:00:00.000Z",
    "request": {},
    "response": { "jobId": "job_...", "media": [] },
    "error": null,
    "heal": {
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
  }
  ```
  (`heal` is `null` if no heals are associated with the job.)

---

### `GET /v1/google-flow/healer/pending`
List all pending UI selector heal requests.

- **Parameters:** None
- **Status Codes:**
  - `200 OK`
  - `500 INTERNAL_ERROR` — `jobs` service not configured
- **Response Schema (`200`):** Array of heal objects:
  ```json
  [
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
  ```

---

### `POST /v1/google-flow/healer/:healId`
Resolve or reject a pending UI selector heal request and resume the paused job.

- **Path Parameters:**
  - `healId` (`string`, **required**)
- **Request Body Schema** (one of):
  - `Array<Record<string, unknown>>` (min 1) — Ordered list of selector strategy objects
  - `{ "strategies": Array<Record<string, unknown>> }` (min 1)
  - `{ "type": string (min 1), ... }` — Single strategy object (passthrough)
  - `{ "rejected": true, "reason": string (optional) }` — Reject the pending heal
- **Status Codes:**
  - `200 OK`
  - `400 VALIDATION_ERROR` — Body does not match any `ResolveHealSchema` union variant
  - `400 BAD_REQUEST` — Missing `healId` or empty strategies
  - `404 HEAL_NOT_FOUND` — Pending heal not found
  - `428 HEALING_REQUIRED` — Heal rejected or candidate strategies failed dry-run verification
  - `500 INTERNAL_ERROR` — `jobs` service, `AgentHealer`, or `JobQueue` not configured
- **Response Schema (`200`):**
  ```json
  {
    "healId": "heal_...",
    "status": "resolved | rejected"
  }
  ```

---

## 3. Images & Videos

### `POST /v1/google-flow/images`
Validate and enqueue an asynchronous image generation job. Returns immediately with `jobid`.

- **Request Body Schema** (`.passthrough()`, allows indexed `reference_1..reference_10` and `character_1..character_7`):
  - `prompt` (`string`, trimmed, min length 1, **required**) — Supports inline `@reference_N` and `@character_N` mentions matching provided slots
  - `email` (`string`, email, optional) — Falls back to reference asset owner, default SQLite account, or `config.expectedAccount`
  - `model` (`string`, optional, default `"nano-banana-2-lite"`) — Supported slugs: `"nano-banana-2-lite"` (alias `"imagen-4"`), `"nano-banana-2.1"` (aliases `"nano-banana-2"`, `"nano-banana"`), `"nano-banana-3"`
  - `aspectRatio` / `ratio` (`string`, optional) — Enum: `"8:1"`, `"4:1"`, `"21:9"`, `"16:9"`, `"3:2"`, `"4:3"`, `"5:4"`, `"1:8"`, `"1:4"`, `"9:16"`, `"2:3"`, `"3:4"`, `"4:5"`, `"1:1"`, `"auto"` (aliases `"landscape"` -> `"16:9"`, `"portrait"` -> `"9:16"`). Defaults to `"auto"` when references/characters are provided on `nano-banana-2.1` or `nano-banana-3`, otherwise `"16:9"`. `"auto"` requires at least one reference or character.
  - `count` (`integer`, `1..4`, optional, default `4`)
  - `resolution` (`"1K" | "2K" | "1k" | "2k"`, optional) — Supported only on `nano-banana-3`
  - `thinkingLevel` (`"low" | "medium" | "high"`, optional) — Supported only on `nano-banana-2.1` (including alias `"nano-banana-2"`) and `"nano-banana-3"`; `"low"`/`"medium"` require a non-`"free"` tier account
  - `seed` (`integer >= 0`, optional)
  - `references` (`string[]`, optional) — Max 10 total combined with `characters`
  - `characters` (`string[]`, optional) — Max 7 character slots (`character_1..character_7`)
  - `projectId` (`string`, optional) — Passed through via `.passthrough()`
  - `replyUrl` (`string` URL, optional) — Webhook callback URL on job completion
  - `replyRef` (`string`, optional) — Opaque correlation reference echoed back
- **Status Codes:**
  - `201 Created` — Job enqueued
  - `400 VALIDATION_ERROR` — Invalid prompt, model, ratio, count, resolution, thinkingLevel, seed, or unmatched `@mention`
  - `400 LIMIT_EXCEEDED` — Combined references + characters exceed `10`
  - `404 ACCOUNT_NOT_FOUND` — Specified or default account not found
  - `500 INTERNAL_ERROR` — `images` service or `JobQueue` not initialized
  - *(Async job execution may later record `401 AUTH_EXPIRED`, `409 PREFLIGHT_MISMATCH`, `428 HEALING_REQUIRED`, or `500 INTERNAL_ERROR` on the job record.)*
- **Response Schema (`201`):**
  ```json
  {
    "jobid": "job_...",
    "status": "created",
    "type": "image",
    "email": "user@gmail.com",
    "model": "nano-banana-2-lite",
    "aspectRatio": "16:9",
    "count": 4,
    "resolution": "2K",
    "thinkingLevel": "high",
    "replyRef": "optional-ref"
  }
  ```
  (`resolution`, `thinkingLevel`, and `replyRef` are omitted if not set.)

---

### `POST /v1/google-flow/images/upscale`
Synchronously upscale an existing generated image via `MediaActionMenu` (`Download` -> `2K Upscaled` / `4K Upscaled`).

- **Request Body Schema** (`.passthrough()`):
  - `mediaGenerationId` (`string`, trimmed, min length 1, **required**)
  - `resolution` (`"2K" | "4K" | "2k" | "4k"`, optional, default `"2K"`) — `"4K"` requires account tier `"ultra"`
  - `email` (`string`, email, optional)
  - `projectId` (`string`, optional)
- **Status Codes:**
  - `200 OK` — Upscale triggered
  - `400 VALIDATION_ERROR` — Missing `mediaGenerationId`, unsupported `resolution`, or `"4K"` requested on non-ultra tier
  - `400 INVALID_PROFILE_DIR` — Invalid profile directory
  - `401 AUTH_EXPIRED` — Browser session expired
  - `404 ACCOUNT_NOT_FOUND` — Account not found
  - `404 NOT_FOUND` — Target media or UI control not found
  - `428 HEALING_REQUIRED` — UI selector heal required
  - `500 INTERNAL_ERROR` — `images` service or `ProfilePool` not initialized
- **Response Schema (`200`):**
  ```json
  {
    "mediaGenerationId": "media_...",
    "resolution": "2K",
    "mode": "Image",
    "email": "user@gmail.com",
    "rpcEvent": {}
  }
  ```

---

### `POST /v1/google-flow/videos`
Validate and enqueue an asynchronous video generation job (T2V, I2V, R2V, or Omni V2V).

- **Request Body Schema** (`.passthrough()`, allows indexed `referenceImage_1..10`, `character_1..10`, `referenceAudio_1..5`, `references`, `characters`, `voices`, `startFrameIndex_1`, `endFrameIndex_1`, `projectId`):
  - `prompt` (`string`, trimmed, min length 1, **required**) — Supports inline `@character_N`, `@referenceImage_N`, `@referenceAudio_N` (`@referenceVideo_*` inline is rejected)
  - `email` (`string`, email, optional)
  - `model` (`string`, optional, default `"veo-3.1-fast"`) — Supported slugs: `"omni-flash-1.2"` (alias `"omni-1.2"`), `"omni-flash"`, `"veo-3.1-quality"`, `"veo-3.1-fast"`, `"veo-3.1-lite"`, `"veo-3.1-lite-low-priority"`
  - `aspectRatio` / `ratio` (`string`, optional, default `"16:9"`) — `"16:9"`, `"9:16"`, `"landscape"`, `"portrait"`
  - `resolution` (`string`, optional, default `"720p"`) — `"360p"` (Omni models only) or `"720p"`
  - `duration` (`string | number`, optional, default `8`) — Integer seconds: `3..15` for `omni-flash-1.2` (`3..10` if both `startImage` and `endImage` are set); `4|6|8|10` for `omni-flash`; `4|6|8` for Veo models. Disallowed in V2V mode (`referenceVideo_1`).
  - `count` (`integer`, `1..4`, optional, default `1`)
  - `startImage` (`string`, optional) — Cannot be combined with `referenceVideo_1`, `referenceImage_*`, or `character_*`
  - `endImage` (`string`, optional) — Requires `startImage`
  - `referenceVideo_1` (`string`, optional) — Omni models only; cannot combine with `startImage`/`endImage` or `duration`
  - `startFrameIndex_1` / `endFrameIndex_1` (`integer`, optional via passthrough) — V2V frame range (`0..359` for `omni-flash-1.2`, `0..239` for `omni-flash`)
  - `replyUrl` (`string` URL, optional)
  - `replyRef` (`string`, optional)
- **Status Codes:**
  - `201 Created` — Job enqueued
  - `400 VALIDATION_ERROR` — Invalid prompt, model, ratio, resolution, duration, count, incompatible combinations, or unmatched `@mention`
  - `400 LIMIT_EXCEEDED` — Image/character reference count exceeds model limit (`10` for `omni-flash-1.2`, `7` for `omni-flash`, `3` for Veo)
  - `404 ACCOUNT_NOT_FOUND` — Account not found
  - `500 INTERNAL_ERROR` — `videos` service or `JobQueue` not initialized
- **Response Schema (`201`):**
  ```json
  {
    "jobid": "job_...",
    "status": "created",
    "type": "video",
    "email": "user@gmail.com",
    "model": "veo-3.1-fast",
    "aspectRatio": "16:9",
    "duration": 8,
    "resolution": "720p",
    "count": 1,
    "replyRef": "optional-ref"
  }
  ```

---

### `POST /v1/google-flow/videos/extend`
Validate and enqueue a video extension job (`3..10` seconds using `omni-flash-1.2`).

- **Request Body Schema** (`.passthrough()`, allows `model`, `resolution`, `count`, `projectId`, `referenceImage_1..3`, `character_1..3`, `referenceAudio_1..3`):
  - `mediaGenerationId` (`string`, trimmed, min length 1, **required**)
  - `prompt` (`string`, trimmed, min length 1, **required** by service)
  - `duration` (`string | number`, optional, default `8`) — Integer `3..10`
  - `email` (`string`, email, optional)
  - `replyUrl` (`string` URL, optional)
  - `replyRef` (`string`, optional)
- **Status Codes:**
  - `201 Created`
  - `400 VALIDATION_ERROR` — Missing `mediaGenerationId`/`prompt`, non-`omni-flash-1.2` model, invalid duration/count/resolution, or unmatched `@mention`
  - `404 ACCOUNT_NOT_FOUND` — Account not found
  - `500 INTERNAL_ERROR` — `videos` service or `JobQueue` not initialized
- **Response Schema (`201`):**
  ```json
  {
    "jobid": "job_...",
    "status": "created",
    "type": "video",
    "email": "user@gmail.com",
    "mediaGenerationId": "media_...",
    "model": "omni-flash-1.2",
    "duration": 8,
    "count": 1
  }
  ```

---

### `POST /v1/google-flow/videos/upscale`
Validate and enqueue a video upscale job.

- **Request Body Schema** (`.passthrough()`, allows `projectId`):
  - `mediaGenerationId` (`string`, trimmed, min length 1, **required**)
  - `resolution` (`string`, optional, default `"1080p"`) — Supported by `MediaActionMenu`: `"720p"`, `"1080p"`, `"4K"` (case-insensitive)
  - `email` (`string`, email, optional)
  - `replyUrl` (`string` URL, optional)
  - `replyRef` (`string`, optional)
- **Status Codes:**
  - `201 Created`
  - `400 VALIDATION_ERROR` — Missing `mediaGenerationId` or unsupported `resolution`
  - `404 ACCOUNT_NOT_FOUND` — Account not found
  - `500 INTERNAL_ERROR` — `videos` service or `JobQueue` not initialized
- **Response Schema (`201`):**
  ```json
  {
    "jobid": "job_...",
    "status": "created",
    "type": "video",
    "email": "user@gmail.com",
    "mediaGenerationId": "media_...",
    "resolution": "1080p"
  }
  ```

---

### `POST /v1/google-flow/videos/concatenate` & `POST /v1/google-flow/videos/gif`
Intentionally excluded in the local build.

- **Status Codes:**
  - `501 NOT_IMPLEMENTED`
- **Response Schema (`501`):**
  ```json
  {
    "error": "Endpoint excluded in local build",
    "code": "NOT_IMPLEMENTED"
  }
  ```

---

## 4. Assets & Projects

### `POST /v1/google-flow/assets/:email`
Upload an image (`<= 20 MB`: `image/png`, `image/jpeg`, `image/webp`) or video (`<= 100 MB`: `video/mp4`) asset.

- **Path Parameters:**
  - `email` (`string`, **required**)
- **Query Parameters (multipart mode):**
  - `projectId` (`string`, optional)
- **Request Body:**
  - **Multipart (`multipart/form-data`):** File field + optional `projectId` field (max 100 MB).
  - **JSON (`application/json`):** At least one of `filePath` (`string`), `base64` (`string`), or `url` (`string` URL), plus optional `contentType` (`string`), `projectId` (`string`), `timeoutMs` (`integer > 0`).
- **Status Codes:**
  - `201 Created`
  - `400 VALIDATION_ERROR` — Missing multipart file or missing `filePath`/`base64`/`url`
  - `400 BAD_REQUEST` — Unsupported `contentType`, empty payload, missing local file, or failed URL fetch
  - `400 LIMIT_EXCEEDED` — Image > 20 MB or video > 100 MB
  - `400 INVALID_PROFILE_DIR` / `401 AUTH_EXPIRED` / `428 HEALING_REQUIRED`
  - `500 INTERNAL_ERROR` — `assets` service or `ProfilePool` not configured
- **Response Schema (`201`):**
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

---

### `GET /v1/google-flow/assets/projects/:email`
List Flow projects for `:email` via `DashboardPage`.

- **Path Parameters:** `email` (`string`, **required**)
- **Query Parameters:** Optional options passed to `DashboardPage.listProjects(query)`
- **Status Codes:**
  - `200 OK`
  - `400 BAD_REQUEST`, `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`200`):**
  ```json
  {
    "email": "user@gmail.com",
    "projects": [ /* project objects from DashboardPage */ ]
  }
  ```

---

### `POST /v1/google-flow/assets/projects/:email`
Create a new Flow project via `DashboardPage`.

- **Path Parameters:** `email` (`string`, **required**)
- **Request Body Schema:**
  - `title` (`string`, trimmed, `1..200`, optional)
- **Status Codes:**
  - `201 Created`
  - `400 VALIDATION_ERROR` / `400 BAD_REQUEST`, `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`201`):**
  ```json
  {
    "email": "user@gmail.com",
    "projectId": "proj_...",
    "title": "Project Title"
  }
  ```

---

### `PATCH /v1/google-flow/assets/projects/:email/:projectId`
Rename an existing Flow project.

- **Path Parameters:** `email` (`string`, **required**), `projectId` (`string`, **required**)
- **Request Body Schema:**
  - `title` (`string`, trimmed, `1..200`, **required**)
- **Status Codes:**
  - `200 OK`
  - `400 VALIDATION_ERROR` / `400 BAD_REQUEST`, `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `404 NOT_FOUND`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`200`):**
  ```json
  {
    "email": "user@gmail.com",
    "projectId": "proj_...",
    "title": "New Title"
  }
  ```

---

### `DELETE /v1/google-flow/assets/projects/:email/:projectId`
Delete an existing Flow project.

- **Path Parameters:** `email` (`string`, **required**), `projectId` (`string`, **required**)
- **Status Codes:**
  - `200 OK`
  - `400 BAD_REQUEST`, `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `404 NOT_FOUND`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`200`):**
  ```json
  {
    "email": "user@gmail.com",
    "projectId": "proj_...",
    "deleted": true
  }
  ```

---

### `GET /v1/google-flow/assets/projects/:email/:projectId/download`
Download all media in a Flow project as a ZIP archive via the workspace `More options` → `Download project` → `Download` confirmation dialog.

- **Path Parameters:** `email` (`string`, **required**), `projectId` (`string`, **required**)
- **Query Parameters:**
  - `raw` (`boolean | "true" | "1"`, optional) — when `true`, streams the saved ZIP file with `Content-Type: application/zip` and `Content-Disposition: inline; filename="..."`.
- **Status Codes:**
  - `200 OK`
  - `400 BAD_REQUEST`, `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `404 NOT_FOUND`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`, `502 DOWNLOAD_FAILED`
- **Response Schema (`200`, JSON mode):**
  ```json
  {
    "email": "user@gmail.com",
    "projectId": "proj_...",
    "filePath": "C:/.../data/media/proj_...-1700000000000.zip",
    "filename": "project-name.zip",
    "sizeBytes": 123456,
    "itemCount": 12
  }
  ```

---

### `GET /v1/google-flow/assets/:email`
Dual-purpose route:
- When `:email` contains `@`: lists media assets for that account (`AssetsService.listMedia`).
- Otherwise: treats the path param as a `mediaGenerationId` and delegates to `AssetsService.getAsset`.

- **Path Parameters:** `email` (`string`, **required**)
- **Query Parameters:**
  - Listing mode: `projectId` (`string`, optional), `mediaType` (`"image" | "video"`, optional), `limit` (`number`, optional)
  - Asset mode: `raw` (`"true" | "1" | "false" | "0"`, optional), `email` (`string`, optional)
- **Status Codes:**
  - `200 OK`
  - `400 BAD_REQUEST`, `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `404 ASSET_NOT_FOUND`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`200`, listing mode):**
  ```json
  {
    "email": "user@gmail.com",
    "projectId": "proj_... | null",
    "count": 1,
    "likelyUploads": 0,
    "media": [
      {
        "name": "item-name | null",
        "mediaGenerationId": "media_... | null",
        "mediaType": "IMAGE | VIDEO",
        "url": "https://... | null",
        "likelyUpload": false,
        "projectId": "proj_... | null"
      }
    ]
  }
  ```

---

### `GET /v1/google-flow/assets/media/:mediaGenerationId`
Resolve a signed download URL for an asset, or stream raw video bytes when `?raw=true`.

- **Path Parameters:** `mediaGenerationId` (`string`, **required**)
- **Query Parameters:**
  - `raw` (`"true" | "1" | "false" | "0"`, optional, default `false`) — Video assets only; streams `video/mp4`
  - `email` (`string`, optional)
- **Status Codes:**
  - `200 OK` — JSON `{ url, mediaGenerationId }` or binary `video/mp4` stream (`Content-Disposition: inline; filename="<id>.mp4"`)
  - `400 BAD_REQUEST` — Missing `mediaGenerationId`, invalid `raw` value, or `raw=true` on a non-video asset
  - `404 ASSET_NOT_FOUND` — Asset or streamable source not found
  - `500 INTERNAL_ERROR` — Remote stream fetch failed or `assets` service not configured
- **Response Schema (`200`, default JSON):**
  ```json
  {
    "url": "https://... | null",
    "mediaGenerationId": "media_..."
  }
  ```

---

### `DELETE /v1/google-flow/assets/:email`
Batch delete `1..100` media assets from Flow workspace (via `Move to trash` / bulk selection) and SQLite.

- **Path Parameters:** `email` (`string`, **required**)
- **Request Body Schema:**
  - `mediaGenerationIds` (`string[]`, min 1, max 100, **required**)
  - `projectId` (`string`, optional)
- **Status Codes:**
  - `200 OK`
  - `400 VALIDATION_ERROR` / `400 BAD_REQUEST` — Invalid or empty `mediaGenerationIds`
  - `400 LIMIT_EXCEEDED` — More than 100 IDs
  - `400 INVALID_PROFILE_DIR` / `401 AUTH_EXPIRED` / `428 HEALING_REQUIRED`
  - `500 INTERNAL_ERROR`
- **Response Schema (`200`):**
  ```json
  {
    "deleted": 2,
    "projectId": "proj_... | null",
    "email": "user@gmail.com"
  }
  ```

---

## 5. Characters & Voices

### `GET /v1/google-flow/characters`
List saved Google Flow characters for an account.

- **Query Parameters:** `email` (`string`, optional — falls back to default account)
- **Status Codes:**
  - `200 OK`
  - `400 VALIDATION_ERROR` — Missing account email when no default account exists
  - `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`200`):**
  ```json
  [
    {
      "ref": "character_...",
      "name": "Hero",
      "voiceRef": "voice_... | null"
    }
  ]
  ```

---

### `POST /v1/google-flow/characters`
Create a new character with 1–2 reference images.

- **Request Body Schema:**
  - `email` (`string`, email, optional)
  - `name` (`string`, trimmed, min length 1, **required**)
  - `images` (`string[]`, `1..2` non-empty strings, **required**)
  - `voiceRef` (`string | null`, optional)
  - `description` (`string | null`, optional)
- **Status Codes:**
  - `201 Created`
  - `400 VALIDATION_ERROR` — Missing/invalid `name`, `images` count not in `1..2`, or missing account email
  - `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`201`):**
  ```json
  {
    "ref": "character_... | null",
    "name": "Hero",
    "voiceRef": "voice_... | null",
    "description": "Description | null",
    "images": ["media_1"]
  }
  ```

---

### `GET /v1/google-flow/characters/:ref`
Get a single character with signed preview image URLs and optional voice audio URL.

- **Path Parameters:** `ref` (`string`, **required**)
- **Query Parameters:** `email` (`string`, optional)
- **Status Codes:**
  - `200 OK`
  - `400 VALIDATION_ERROR` — Missing `ref` or account email
  - `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `404 NOT_FOUND`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`200`):**
  ```json
  {
    "ref": "character_...",
    "name": "Hero | null",
    "description": "Description | null",
    "voiceRef": "voice_... | null",
    "previewUrls": ["https://..."],
    "audioUrl": "https://... | null"
  }
  ```

---

### `DELETE /v1/google-flow/characters/:ref`
Delete a character by `ref` (leaves any attached voice intact).

- **Path Parameters:** `ref` (`string`, **required**)
- **Query / Body:** `email` (`string`, optional; read from query or body)
- **Status Codes:**
  - `200 OK`
  - `400 VALIDATION_ERROR`, `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `404 NOT_FOUND`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`200`):**
  ```json
  {
    "ref": "character_...",
    "deleted": true
  }
  ```

---

### `GET /v1/google-flow/voices`
List available Google Flow voices (30 system presets and custom user voices).

- **Query Parameters:**
  - `email` (`string`, optional)
  - `source` (`"all" | "system" | "custom"`, optional, default `"all"`)
- **Status Codes:**
  - `200 OK`
  - `400 VALIDATION_ERROR` — Invalid `source` or missing account email
  - `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`200`):**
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

---

### `POST /v1/google-flow/voices`
Create a custom voice from a validated system preset and optional style instructions.

- **Request Body Schema:**
  - `email` (`string`, email, optional)
  - `name` (`string`, trimmed, min length 1, **required**)
  - `preset` (`string`, trimmed, min length 1, **required** — must match one of the 30 system voice presets)
  - `instructions` (`string | null`, optional)
- **Status Codes:**
  - `201 Created`
  - `400 VALIDATION_ERROR` — Missing `name`, unknown `preset`, or missing account email
  - `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`201`):**
  ```json
  {
    "ref": "voice_... | null",
    "name": "Narrator",
    "preset": "Aoede",
    "instructions": "Warm and calm | null",
    "source": "custom"
  }
  ```

---

### `GET /v1/google-flow/voices/:ref`
Resolve a system preset `.wav` URL or fresh signed user `audioUrl` for a voice `ref`.

- **Path Parameters:** `ref` (`string`, **required**)
- **Query Parameters:** `email` (`string`, optional)
- **Status Codes:**
  - `200 OK`
  - `400 VALIDATION_ERROR`, `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `404 NOT_FOUND`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`200`):**
  ```json
  {
    "ref": "Aoede",
    "source": "system | custom",
    "audioUrl": "https://... | null"
  }
  ```

---

### `DELETE /v1/google-flow/voices/:ref`
Delete a custom voice. Rejects immutable system presets before opening the browser UI.

- **Path Parameters:** `ref` (`string`, **required**)
- **Query / Body:** `email` (`string`, optional; read from query or body)
- **Status Codes:**
  - `200 OK`
  - `400 VALIDATION_ERROR` — Missing `ref` or account email
  - `400 IMMUTABLE_PRESET` / `400 SYSTEM_VOICE_IMMUTABLE` — Attempted to delete a system voice preset
  - `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `404 NOT_FOUND`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`200`):**
  ```json
  {
    "ref": "voice_...",
    "deleted": true
  }
  ```

---

## 6. Flow Agent (Chats, Streaming, Approvals, Settings)

### `GET /v1/google-flow/agent/settings`
Read Flow Agent settings for an account/project (syncing from live drawer when browser-backed).

- **Query Parameters:**
  - `email` (`string`, optional)
  - `projectId` (`string`, optional, defaults to `"default"`)
- **Status Codes:**
  - `200 OK`
  - `400 VALIDATION_ERROR` — Missing account email when no default exists
  - `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`200`):**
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

---

### `PATCH /v1/google-flow/agent/settings` & `PUT /v1/google-flow/agent/settings`
Update Flow Agent settings for an account/project.

- **Request Body Schema:**
  - `email` (`string`, email, optional)
  - `projectId` (`string`, optional, defaults to `"default"`)
  - `approval` (`"ask" | "auto"`, optional)
  - `instructions` (`string[]`, max 3 items, optional)
  - `imageDefaults` (`object`, `.passthrough()`, optional):
    - `model` (`string`, min 1, optional) — Image model slug or label (`nano-banana-2-lite`, `nano-banana-2.1`, `nano-banana-3`)
    - `aspectRatio` (`string`, min 1, optional) — Aspect ratio (`8:1`, `4:1`, `21:9`, `16:9`, `3:2`, `4:3`, `5:4`, `1:8`, `1:4`, `9:16`, `2:3`, `3:4`, `4:5`, `1:1`)
    - `ratio` (`string`, min 1, optional) — Alias for `aspectRatio`
    - `count` (`integer`, `1..4`, optional)
    - `thinkingLevel` (`"low" | "medium" | "high"`, optional)
    - `resolution` (`"1K" | "2K" | "1k" | "2k"`, optional)
  - `videoDefaults` (`Record<string, unknown>`, optional)
  - `syncToBrowser` (`boolean`, optional)
- **Status Codes:**
  - `200 OK`
  - `400 VALIDATION_ERROR` — Invalid approval, resolution, or body schema
  - `400 LIMIT_EXCEEDED` — More than 3 `instructions`
  - `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`200`):** Same shape as `GET /v1/google-flow/agent/settings`.

---

### `POST /v1/google-flow/agent/chats`
Create a new Flow Agent chat thread and start the initial turn asynchronously.

- **Request Body Schema** (`.passthrough()`):
  - `email` (`string`, email, optional)
  - `projectId` (`string`, optional)
  - `chatId` (`string`, optional — generated UUID if omitted)
  - `title` (`string`, max 200, optional)
  - `prompt` (`string`, optional)
  - `approval` (`"ask" | "auto"`, optional)
- **Status Codes:**
  - `202 Accepted`
  - `400 VALIDATION_ERROR` — Invalid body or missing account email
  - `500 INTERNAL_ERROR` — `agent` service not configured
- **Response Schema (`202`):**
  ```json
  {
    "statusCode": 202,
    "chatId": "uuid-...",
    "status": "running"
  }
  ```

---

### `GET /v1/google-flow/agent/chats`
List Flow Agent chat threads newest first.

- **Query Parameters:**
  - `email` (`string`, optional)
  - `projectId` (`string`, optional)
  - `syncFromBrowser` (`boolean`, optional)
- **Status Codes:**
  - `200 OK`
  - `400 VALIDATION_ERROR` — Invalid email when `syncFromBrowser` cannot resolve an account
  - `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`200`):**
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

---

### `GET /v1/google-flow/agent/chats/:chatId`
Get chat state, turns, tool calls, media links, and `lastEventId`. Supports long-polling up to 50s (`50000` ms).

- **Path Parameters:** `chatId` (`string`, **required**)
- **Query Parameters:**
  - `wait` (`boolean`, optional) — Long-poll until an event arrives after `after` or chat is `idle` (capped at `50000` ms)
  - `after` (`number`, optional, default `0`) — Return events with `id > after`
  - `limit` (`number`, optional) — Tail-slice selected events to `limit`
  - `media` (`boolean`, optional, default `true`) — Set `false` to omit `media` items
- **Status Codes:**
  - `200 OK`
  - `400 VALIDATION_ERROR` — Missing `chatId`
  - `404 CHAT_NOT_FOUND` — Chat does not exist
  - `500 INTERNAL_ERROR`
- **Response Schema (`200`):**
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

---

### `GET /v1/google-flow/agent/chats/:chatId/stream`
Server-Sent Events (SSE) stream (`Content-Type: text/event-stream; charset=utf-8`) replaying events after `after` / `Last-Event-ID` and streaming live events until `turn_end` or client disconnect.

- **Path Parameters:** `chatId` (`string`, **required**)
- **Query / Header Parameters:**
  - `after` (query, `number`, optional, default `0`)
  - `Last-Event-ID` (header, `number`, optional)
- **Status Codes:**
  - `200 OK` — SSE stream (`id: <id>\nevent: <type>\ndata: <json>\n\n`). Valid event types: `message`, `tool_call`, `approval_required`, `media`, `turn_end`, `healing_required`, `error`.
  - `400 VALIDATION_ERROR` — Missing `chatId`
  - `404 CHAT_NOT_FOUND` — Chat does not exist (checked before hijacking response)
  - `500 INTERNAL_ERROR`

---

### `POST /v1/google-flow/agent/chats/:chatId/messages`
Send a follow-up message to an existing Flow Agent chat.

- **Path Parameters:** `chatId` (`string`, **required**)
- **Request Body Schema** (`.passthrough()`):
  - `prompt` (`string`, trimmed, min 1, optional)
  - `message` (`string`, trimmed, min 1, optional)
  - *(At least one of `prompt` or `message` is required.)*
- **Status Codes:**
  - `202 Accepted`
  - `400 VALIDATION_ERROR` — Missing `prompt`/`message` or empty string
  - `404 CHAT_NOT_FOUND` — Chat does not exist
  - `409 TURN_IN_PROGRESS` — Chat status is already `running` or `waiting_approval`
  - `500 INTERNAL_ERROR`
- **Response Schema (`202`):**
  ```json
  {
    "statusCode": 202,
    "chatId": "uuid-...",
    "status": "running"
  }
  ```

---

### `POST /v1/google-flow/agent/chats/:chatId/approval`
Respond to a pending tool approval card. Pending approvals expire after 4 minutes (`240000` ms).

- **Path Parameters:** `chatId` (`string`, **required**)
- **Request Body Schema:**
  - `decision` (`"approve" | "always" | "reject"`, **required**)
- **Status Codes:**
  - `200 OK`
  - `400 VALIDATION_ERROR` — Invalid `decision` or missing `chatId`
  - `400 BAD_REQUEST` — Chat has no pending approval request
  - `404 CHAT_NOT_FOUND` — Chat does not exist
  - `410 APPROVAL_EXPIRED` — Pending approval older than 4 minutes (resets chat to `idle`)
  - `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`200`):**
  ```json
  {
    "chatId": "uuid-...",
    "decision": "approve",
    "answered": true,
    "status": "running | idle"
  }
  ```

---

### `PATCH /v1/google-flow/agent/chats/:chatId`
Rename an existing Flow Agent chat thread.

- **Path Parameters:** `chatId` (`string`, **required**)
- **Request Body Schema:**
  - `title` (`string`, trimmed, `1..200`, **required**)
- **Status Codes:**
  - `200 OK`
  - `400 VALIDATION_ERROR` — Empty title or length > 200
  - `404 CHAT_NOT_FOUND` — Chat does not exist
  - `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`200`):**
  ```json
  {
    "chatId": "uuid-...",
    "title": "New Title"
  }
  ```

---

### `DELETE /v1/google-flow/agent/chats/:chatId`
Delete a Flow Agent chat thread and its SSE history while keeping project media intact.

- **Path Parameters:** `chatId` (`string`, **required**)
- **Status Codes:**
  - `200 OK`
  - `400 VALIDATION_ERROR` — Missing `chatId`
  - `404 CHAT_NOT_FOUND` — Chat does not exist
  - `400 INVALID_PROFILE_DIR`, `401 AUTH_EXPIRED`, `428 HEALING_REQUIRED`, `500 INTERNAL_ERROR`
- **Response Schema (`200`):**
  ```json
  {
    "chatId": "uuid-...",
    "deleted": true
  }
  ```

---

## 7. MCP Streamable HTTP Endpoint

### `ALL /v1/google-flow/mcp`
Mounted by `mountMcpHttp()` in `src/transport/mcp-server.js`.
- Requests without `mcp-session-id` initialize a new `StreamableHTTPServerTransport` session and return an `mcp-session-id` response header.
- Requests with an unknown `mcp-session-id` return `404` JSON-RPC error (`code: -32001`).
- See [MCP Server Reference](MCP.md) for all 16 tools and schemas.
