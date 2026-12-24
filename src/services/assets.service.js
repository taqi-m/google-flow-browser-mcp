import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FlowApiError, HTTP_STATUS } from '../state/errors.js';
import { DashboardPage } from '../pom/DashboardPage.js';
import { WorkspacePage } from '../pom/WorkspacePage.js';
import { AssetPickerModal } from '../pom/AssetPickerModal.js';
import { NetworkSniffer } from '../browser/network-sniffer.js';
import { PACKAGE_ROOT } from '../config.js';

export const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const VIDEO_MAX_BYTES = 100 * 1024 * 1024;
export const MAX_BULK_DELETE = 100;

export const ALLOWED_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
]);

export const ALLOWED_VIDEO_TYPES = new Set([
  'video/mp4',
]);

const CONTENT_TYPE_TO_EXT = Object.freeze({
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'video/mp4': '.mp4',
});

function normalizeContentType(contentType) {
  if (!contentType || typeof contentType !== 'string') {
    return null;
  }
  return contentType.split(';')[0].trim().toLowerCase();
}

function validateUploadTypeAndSize(contentType, sizeBytes) {
  const normalized = normalizeContentType(contentType);
  const isImage = ALLOWED_IMAGE_TYPES.has(normalized);
  const isVideo = ALLOWED_VIDEO_TYPES.has(normalized);

  if (!isImage && !isVideo) {
    throw new FlowApiError(
      'BAD_REQUEST',
      `Unsupported contentType: ${contentType}. Allowed: image/png, image/jpeg, image/webp, video/mp4`,
      HTTP_STATUS.BAD_REQUEST,
      { contentType },
    );
  }

  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    throw new FlowApiError(
      'BAD_REQUEST',
      'Upload payload must be non-empty',
      HTTP_STATUS.BAD_REQUEST,
      { sizeBytes },
    );
  }

  const maxBytes = isVideo ? VIDEO_MAX_BYTES : IMAGE_MAX_BYTES;
  if (sizeBytes > maxBytes) {
    throw new FlowApiError(
      'LIMIT_EXCEEDED',
      `${isVideo ? 'Video' : 'Image'} upload exceeds ${isVideo ? '100 MB' : '20 MB'} limit`,
      HTTP_STATUS.BAD_REQUEST,
      { sizeBytes, maxBytes, contentType: normalized },
    );
  }

  return {
    contentType: normalized,
    mediaType: isVideo ? 'VIDEO' : 'IMAGE',
    isVideo,
  };
}

function parseRawFlag(raw) {
  if (raw === undefined || raw === null || raw === false || raw === 'false' || raw === '0') {
    return false;
  }
  if (raw === true || raw === 'true' || raw === '1') {
    return true;
  }
  throw new FlowApiError(
    'BAD_REQUEST',
    `Invalid raw query parameter: ${raw}. Accepted values are true and 1`,
    HTTP_STATUS.BAD_REQUEST,
    { raw },
  );
}

function inferMediaTypeFromAsset(asset) {
  const type = String(asset?.media_type ?? asset?.type ?? '').toLowerCase();
  if (type.includes('video')) {
    return 'video';
  }
  if (type.includes('image')) {
    return 'image';
  }
  const id = String(asset?.media_id ?? asset?.mediaGenerationId ?? '').toLowerCase();
  if (id.includes('-video:') || id.includes('video')) {
    return 'video';
  }
  return 'image';
}

/**
 * Domain service for project/media listing, asset upload/download, and batch deletion.
 */
export class AssetsService {
  /**
   * @param {object} deps
   * @param {object} deps.repos - Initialized SQLite repositories (`accounts`, `assets`).
   * @param {object} [deps.profilePool] - ProfilePool instance for Chrome CDP attach.
   * @param {object} [deps.smartLocator] - Shared SmartLocator instance.
   * @param {Function} [deps.snifferFactory] - Optional `(page) => NetworkSniffer` factory.
   * @param {Function} [deps.dashboardFactory] - Optional `(ctx) => DashboardPage` factory.
   * @param {Function} [deps.workspaceFactory] - Optional `(ctx) => WorkspacePage` factory.
   * @param {Function} [deps.assetPickerFactory] - Optional `(ctx) => AssetPickerModal` factory.
   * @param {Function} [deps.fetchImpl] - Fetch implementation for URL uploads and raw streams.
   * @param {string} [deps.uploadsDir] - Scratch directory for buffer/base64/URL uploads.
   */
  constructor({
    repos,
    profilePool = null,
    smartLocator = null,
    snifferFactory = null,
    dashboardFactory = null,
    workspaceFactory = null,
    assetPickerFactory = null,
    fetchImpl = fetch,
    uploadsDir = path.resolve(PACKAGE_ROOT, 'data', 'uploads'),
  } = {}) {
    if (!repos?.assets || !repos?.accounts) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        'AssetsService requires initialized repos.assets and repos.accounts',
        HTTP_STATUS.INTERNAL_ERROR,
      );
    }

    this.repos = repos;
    this.profilePool = profilePool;
    this.smartLocator = smartLocator;
    this.snifferFactory = snifferFactory ?? ((page) => new NetworkSniffer(page));
    this.dashboardFactory = dashboardFactory ?? ((ctx) => new DashboardPage(ctx));
    this.workspaceFactory = workspaceFactory ?? ((ctx) => new WorkspacePage(ctx));
    this.assetPickerFactory = assetPickerFactory ?? ((ctx) => new AssetPickerModal(ctx));
    this.fetchImpl = fetchImpl;
    this.uploadsDir = uploadsDir;
    this.sniffers = new Map();
  }

  #resolveEmail(email) {
    if (email && typeof email === 'string' && email.trim()) {
      return email.trim();
    }
    const defaultAccount = this.repos.accounts.getDefault();
    if (!defaultAccount?.email) {
      throw new FlowApiError(
        'BAD_REQUEST',
        'Account email is required when no default account is configured',
        HTTP_STATUS.BAD_REQUEST,
      );
    }
    return defaultAccount.email;
  }

  #getSniffer(email, page) {
    if (!this.sniffers.has(email)) {
      const sniffer = this.snifferFactory(page);
      if (sniffer && typeof sniffer.attach === 'function') {
        sniffer.attach(page);
      }
      this.sniffers.set(email, sniffer);
    }
    return this.sniffers.get(email);
  }

  async #attachProfile(email) {
    if (!this.profilePool) {
      throw new FlowApiError(
        'INTERNAL_ERROR',
        'ProfilePool is required for browser-backed asset operations',
        HTTP_STATUS.INTERNAL_ERROR,
      );
    }
    const profile = this.profilePool.get?.(email) ?? (await this.profilePool.attach(email));
    const sniffer = this.#getSniffer(email, profile.page);
    return { profile, sniffer };
  }

  /**
   * Validate size/MIME (<=20MB image, <=100MB MP4) and upload an asset via AssetPickerModal.
   */
  async uploadAsset(emailOrInput, input = {}) {
    let email = emailOrInput;
    if (emailOrInput && typeof emailOrInput === 'object') {
      email = emailOrInput.email;
      input = emailOrInput;
    }
    const accountEmail = this.#resolveEmail(email);

    let resolvedPath = null;
    let tempFilePath = null;
    let uploadMeta = null;

    if (input.filePath) {
      if (!fs.existsSync(input.filePath)) {
        throw new FlowApiError(
          'BAD_REQUEST',
          `File not found: ${input.filePath}`,
          HTTP_STATUS.BAD_REQUEST,
          { filePath: input.filePath },
        );
      }
      const stat = fs.statSync(input.filePath);
      uploadMeta = validateUploadTypeAndSize(input.contentType, stat.size);
      resolvedPath = input.filePath;
    } else if (Buffer.isBuffer(input.buffer) || input.buffer instanceof Uint8Array) {
      const buf = Buffer.isBuffer(input.buffer) ? input.buffer : Buffer.from(input.buffer);
      uploadMeta = validateUploadTypeAndSize(input.contentType, buf.byteLength);
      fs.mkdirSync(this.uploadsDir, { recursive: true });
      const ext = CONTENT_TYPE_TO_EXT[uploadMeta.contentType] ?? '.bin';
      tempFilePath = path.join(this.uploadsDir, `${crypto.randomUUID()}${ext}`);
      fs.writeFileSync(tempFilePath, buf);
      resolvedPath = tempFilePath;
    } else if (typeof input.base64 === 'string' && input.base64.trim()) {
      const cleaned = input.base64.replace(/^data:[^;]+;base64,/, '').trim();
      const buf = Buffer.from(cleaned, 'base64');
      uploadMeta = validateUploadTypeAndSize(input.contentType, buf.byteLength);
      fs.mkdirSync(this.uploadsDir, { recursive: true });
      const ext = CONTENT_TYPE_TO_EXT[uploadMeta.contentType] ?? '.bin';
      tempFilePath = path.join(this.uploadsDir, `${crypto.randomUUID()}${ext}`);
      fs.writeFileSync(tempFilePath, buf);
      resolvedPath = tempFilePath;
    } else if (typeof input.url === 'string' && input.url.trim()) {
      const res = await this.fetchImpl(input.url);
      if (!res?.ok) {
        throw new FlowApiError(
          'BAD_REQUEST',
          `Failed to download upload source URL (HTTP ${res?.status ?? 'unknown'})`,
          HTTP_STATUS.BAD_REQUEST,
          { url: input.url },
        );
      }
      const arrayBuf = await res.arrayBuffer();
      const buf = Buffer.from(arrayBuf);
      const headerType = res.headers?.get?.('content-type');
      uploadMeta = validateUploadTypeAndSize(input.contentType ?? headerType, buf.byteLength);
      fs.mkdirSync(this.uploadsDir, { recursive: true });
      const ext = CONTENT_TYPE_TO_EXT[uploadMeta.contentType] ?? '.bin';
      tempFilePath = path.join(this.uploadsDir, `${crypto.randomUUID()}${ext}`);
      fs.writeFileSync(tempFilePath, buf);
      resolvedPath = tempFilePath;
    } else {
      throw new FlowApiError(
        'BAD_REQUEST',
        'Upload requires filePath, buffer, base64, or url',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    try {
      const { profile, sniffer } = await this.#attachProfile(accountEmail);
      if (input.projectId && typeof profile.page?.goto === 'function') {
        const workspace = this.workspaceFactory({
          page: profile.page,
          smartLocator: this.smartLocator,
          sniffer,
        });
        const currentUrl = typeof profile.page?.url === 'function' ? profile.page.url() : '';
        if (!currentUrl.includes(`/project/${input.projectId}`)) {
          await workspace.openProject(input.projectId, { waitForData: true });
        }
      }
      const picker = this.assetPickerFactory({
        page: profile.page,
        smartLocator: this.smartLocator,
        sniffer,
      });

      if (typeof picker.open === 'function') {
        await picker.open();
      }
      const uploaded = await picker.uploadFile(resolvedPath, {
        timeoutMs: input.timeoutMs,
      });

      const mediaGenerationId = uploaded?.mediaGenerationId ?? uploaded?.referenceId ?? crypto.randomUUID();

      this.repos.assets.upsert({
        media_id: mediaGenerationId,
        email: accountEmail,
        project_id: input.projectId ?? null,
        media_type: uploadMeta.mediaType,
        is_upload: 1,
        remote_url: uploaded?.url ?? null,
      });

      return {
        media: {
          name: mediaGenerationId,
          projectId: input.projectId ?? null,
          mediaType: uploadMeta.mediaType,
        },
        mediaGenerationId: {
          mediaGenerationId,
        },
        url: uploaded?.url ?? null,
        email: accountEmail,
      };
    } finally {
      if (tempFilePath && fs.existsSync(tempFilePath)) {
        fs.rmSync(tempFilePath, { force: true });
      }
    }
  }

  /**
   * List projects for an account via DashboardPage.
   */
  async listProjects(email, options = {}) {
    if (!email || typeof email !== 'string') {
      throw new FlowApiError('BAD_REQUEST', 'email is required', HTTP_STATUS.BAD_REQUEST);
    }
    const cleanEmail = email.trim();
    const { profile, sniffer } = await this.#attachProfile(cleanEmail);
    const dashboard = this.dashboardFactory({
      page: profile.page,
      smartLocator: this.smartLocator,
      sniffer,
    });

    const projects = await dashboard.listProjects(options);
    return {
      email: cleanEmail,
      projects,
    };
  }

  /**
   * Create a new Flow project via DashboardPage.
   */
  async createProject(email, input = {}, options = {}) {
    const accountEmail = this.#resolveEmail(email);
    const rawTitle = input?.title;
    if (rawTitle !== undefined && rawTitle !== null && (typeof rawTitle !== 'string' || !rawTitle.trim())) {
      throw new FlowApiError(
        'BAD_REQUEST',
        'title must be a non-empty string when provided',
        HTTP_STATUS.BAD_REQUEST,
      );
    }
    const title = typeof rawTitle === 'string' ? rawTitle.trim() : null;

    const { profile, sniffer } = await this.#attachProfile(accountEmail);
    const dashboard = this.dashboardFactory({
      page: profile.page,
      smartLocator: this.smartLocator,
      sniffer,
    });

    const created = await dashboard.createProject(title, options);
    return {
      email: accountEmail,
      ...created,
    };
  }

  /**
   * Rename an existing Flow project via DashboardPage.
   */
  async renameProject(email, projectId, input = {}, options = {}) {
    const accountEmail = this.#resolveEmail(email);
    if (!projectId || typeof projectId !== 'string' || !projectId.trim()) {
      throw new FlowApiError('BAD_REQUEST', 'projectId is required', HTTP_STATUS.BAD_REQUEST);
    }
    const title = input?.title;
    if (!title || typeof title !== 'string' || !title.trim()) {
      throw new FlowApiError('BAD_REQUEST', 'title is required', HTTP_STATUS.BAD_REQUEST);
    }

    const { profile, sniffer } = await this.#attachProfile(accountEmail);
    const dashboard = this.dashboardFactory({
      page: profile.page,
      smartLocator: this.smartLocator,
      sniffer,
    });

    const renamed = await dashboard.renameProject(projectId.trim(), title.trim(), options);
    return {
      email: accountEmail,
      ...renamed,
    };
  }

  /**
   * Delete a Flow project via DashboardPage.
   */
  async deleteProject(email, projectId, options = {}) {
    const accountEmail = this.#resolveEmail(email);
    if (!projectId || typeof projectId !== 'string' || !projectId.trim()) {
      throw new FlowApiError('BAD_REQUEST', 'projectId is required', HTTP_STATUS.BAD_REQUEST);
    }

    const { profile, sniffer } = await this.#attachProfile(accountEmail);
    const dashboard = this.dashboardFactory({
      page: profile.page,
      smartLocator: this.smartLocator,
      sniffer,
    });

    const deleted = await dashboard.deleteProject(projectId.trim(), options);
    return {
      email: accountEmail,
      ...deleted,
    };
  }

  /**
   * Download all media in a Flow project as a ZIP archive via WorkspacePage.
   */
  async downloadProject(email, projectId, options = {}) {
    const accountEmail = this.#resolveEmail(email);
    if (!projectId || typeof projectId !== 'string' || !projectId.trim()) {
      throw new FlowApiError('BAD_REQUEST', 'projectId is required', HTTP_STATUS.BAD_REQUEST);
    }

    const cleanProjectId = projectId.trim();
    const isRaw = parseRawFlag(options.raw);
    const { profile, sniffer } = await this.#attachProfile(accountEmail);
    const workspace = this.workspaceFactory({
      page: profile.page,
      smartLocator: this.smartLocator,
      sniffer,
    });

    await workspace.openProject(cleanProjectId, options);

    const mediaRoot = path.resolve(PACKAGE_ROOT, this.config?.mediaDir ?? 'data/media');
    fs.mkdirSync(mediaRoot, { recursive: true });
    const zipFilename = `${cleanProjectId}-${Date.now()}.zip`;
    const zipPath = path.join(mediaRoot, zipFilename);

    const result = await workspace.downloadProject(zipPath, {
      downloadTimeoutMs: options.downloadTimeoutMs ?? this.config?.downloadWaitMs ?? 60_000,
      ...options,
    });

    const savedPath = result?.filePath ?? zipPath;
    const sizeBytes = fs.existsSync(savedPath) ? fs.statSync(savedPath).size : 0;
    const filename = result?.suggestedFilename || `${cleanProjectId}.zip`;

    if (isRaw) {
      return {
        stream: fs.createReadStream(savedPath),
        contentType: 'application/zip',
        filename,
        filePath: savedPath,
        sizeBytes,
        itemCount: result?.itemCount ?? null,
      };
    }

    return {
      email: accountEmail,
      projectId: cleanProjectId,
      filePath: savedPath,
      filename,
      sizeBytes,
      itemCount: result?.itemCount ?? null,
    };
  }

  /**
   * List media items in a project via WorkspacePage and local asset records.
   */
  async listMedia(email, options = {}) {
    if (!email || typeof email !== 'string') {
      throw new FlowApiError('BAD_REQUEST', 'email is required', HTTP_STATUS.BAD_REQUEST);
    }
    const cleanEmail = email.trim();
    const { profile, sniffer } = await this.#attachProfile(cleanEmail);
    const workspace = this.workspaceFactory({
      page: profile.page,
      smartLocator: this.smartLocator,
      sniffer,
    });

    if (options.projectId && typeof workspace.openProject === 'function') {
      await workspace.openProject(options.projectId, {
        ...options,
        waitForData: options.waitForData ?? true,
      });
    }

    const scanned = await workspace.scanMediaGrid(options);
    const stored = this.repos.assets.list({
      email: cleanEmail,
      projectId: options.projectId,
    });
    const storedById = new Map(stored.map((row) => [row.media_id, row]));

    const media = scanned.map((item) => {
      const id = item.mediaGenerationId ?? item.url;
      const saved = storedById.get(id);
      return {
        name: item.name ?? item.title ?? null,
        mediaGenerationId: item.mediaGenerationId ?? null,
        mediaType: item.type ? String(item.type).toUpperCase() : (saved?.media_type ?? 'IMAGE'),
        url: item.url ?? saved?.remote_url ?? null,
        likelyUpload: Boolean(saved?.is_upload ?? item.likelyUpload),
        projectId: options.projectId ?? saved?.project_id ?? null,
      };
    });

    const likelyUploads = media.filter((item) => item.likelyUpload).length;

    return {
      email: cleanEmail,
      projectId: options.projectId ?? null,
      count: media.length,
      likelyUploads,
      media,
    };
  }

  /**
   * Resolve a signed download URL for an asset, or stream video bytes when `?raw=true`.
   */
  async getAsset(mediaGenerationId, options = {}) {
    if (!mediaGenerationId || typeof mediaGenerationId !== 'string') {
      throw new FlowApiError(
        'BAD_REQUEST',
        'mediaGenerationId is required',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    const isRaw = parseRawFlag(options.raw);
    const cleanId = mediaGenerationId.trim();

    let asset = this.repos.assets.get(cleanId);
    let url = asset?.remote_url ?? null;

    if (!url && (options.email || this.profilePool)) {
      const targetEmail = options.email ?? this.repos.accounts.getDefault()?.email;
      if (targetEmail && this.profilePool?.get?.(targetEmail)) {
        const { profile, sniffer } = await this.#attachProfile(targetEmail);
        const workspace = this.workspaceFactory({
          page: profile.page,
          smartLocator: this.smartLocator,
          sniffer,
        });
        const item = await workspace.getMediaItem(cleanId, options);
        if (item) {
          url = item.url ?? null;
          asset = asset ?? {
            media_id: cleanId,
            media_type: item.type ?? 'IMAGE',
            remote_url: url,
          };
        }
      }
    }

    if (!asset && !url) {
      throw new FlowApiError(
        'ASSET_NOT_FOUND',
        `Asset not found: ${cleanId}`,
        HTTP_STATUS.NOT_FOUND,
        { mediaGenerationId: cleanId },
      );
    }

    const mediaKind = inferMediaTypeFromAsset(asset);
    if (isRaw) {
      if (mediaKind !== 'video') {
        throw new FlowApiError(
          'BAD_REQUEST',
          'raw=true streaming is only supported for video assets',
          HTTP_STATUS.BAD_REQUEST,
          { mediaGenerationId: cleanId, mediaType: mediaKind },
        );
      }

      if (url) {
        const res = await this.fetchImpl(url);
        if (!res?.ok) {
          throw new FlowApiError(
            'INTERNAL_ERROR',
            `Failed to stream video asset (HTTP ${res?.status ?? 'unknown'})`,
            HTTP_STATUS.INTERNAL_ERROR,
            { mediaGenerationId: cleanId },
          );
        }
        return {
          mediaGenerationId: cleanId,
          contentType: 'video/mp4',
          filename: `${cleanId}.mp4`,
          stream: res.body,
        };
      }

      if (asset?.local_path && fs.existsSync(asset.local_path)) {
        return {
          mediaGenerationId: cleanId,
          contentType: 'video/mp4',
          filename: `${cleanId}.mp4`,
          stream: fs.createReadStream(asset.local_path),
        };
      }

      throw new FlowApiError(
        'ASSET_NOT_FOUND',
        `No streamable source available for video asset: ${cleanId}`,
        HTTP_STATUS.NOT_FOUND,
        { mediaGenerationId: cleanId },
      );
    }

    return {
      url,
      mediaGenerationId: cleanId,
    };
  }

  /**
   * Validate batch size (1..100 IDs) and delete assets via WorkspacePage and SQLite.
   */
  async deleteAssets(email, payload = {}) {
    if (!email || typeof email !== 'string') {
      throw new FlowApiError('BAD_REQUEST', 'email is required', HTTP_STATUS.BAD_REQUEST);
    }
    const cleanEmail = email.trim();
    const ids = payload?.mediaGenerationIds;

    if (!Array.isArray(ids) || ids.length === 0) {
      throw new FlowApiError(
        'BAD_REQUEST',
        'mediaGenerationIds must be a non-empty array',
        HTTP_STATUS.BAD_REQUEST,
      );
    }

    if (ids.length > MAX_BULK_DELETE) {
      throw new FlowApiError(
        'LIMIT_EXCEEDED',
        `Cannot delete more than ${MAX_BULK_DELETE} assets per call`,
        HTTP_STATUS.BAD_REQUEST,
        { count: ids.length, max: MAX_BULK_DELETE },
      );
    }

    for (const id of ids) {
      if (!id || typeof id !== 'string' || !id.trim()) {
        throw new FlowApiError(
          'BAD_REQUEST',
          'Every entry in mediaGenerationIds must be a non-empty string',
          HTTP_STATUS.BAD_REQUEST,
        );
      }
    }

    const { profile, sniffer } = await this.#attachProfile(cleanEmail);
    const workspace = this.workspaceFactory({
      page: profile.page,
      smartLocator: this.smartLocator,
      sniffer,
    });

    if (payload.projectId && typeof workspace.openProject === 'function') {
      await workspace.openProject(payload.projectId, { waitForData: true });
    }

    const assetsById = {};
    for (const id of ids) {
      const row = this.repos.assets.get(id);
      if (row) {
        assetsById[id] = row;
      }
    }

    await workspace.bulkDelete(ids, { assetsById });
    this.repos.assets.deleteMany(ids);

    return {
      deleted: ids.length,
      projectId: payload.projectId ?? null,
      email: cleanEmail,
    };
  }
}

export function createAssetsService(deps) {
  return new AssetsService(deps);
}
