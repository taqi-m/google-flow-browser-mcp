import { EventEmitter } from 'node:events';

export const RPC_EVENT_MAP = Object.freeze({
  o30O0e: 'profile',
  nzlxg: 'credits',
  yBhWQ: 'enabled_models',
  HTrJv: 'catalog',
  UpteDb: 'projects',
  jHPbke: 'create_project',
  Zzl0ze: 'voices',
  vrrFtb: 'workflow_status',
  bOKtO: 'results',
  as29s: 'media',
  GN0Bre: 'project_data',
});

const ANTI_XSSI_PREFIX = /^\)\]\}'\r?\n?/;
const MEDIA_URL_REGEX = /https?:\/\/(?:flow\.google\.com|lh3\.googleusercontent\.com)\/asb\/[^\s"'<>\\]+/g;

/**
 * Strip Google's anti-XSSI `)]}'\n` prefix from a response body.
 */
export function stripAntiXssiPrefix(text) {
  if (typeof text !== 'string') {
    return '';
  }
  return text.replace(ANTI_XSSI_PREFIX, '').trimStart();
}

/**
 * Parse a `batchexecute` response body into decoded RPC frame objects.
 */
export function parseBatchExecute(rawText) {
  const cleaned = stripAntiXssiPrefix(rawText);
  if (!cleaned) {
    return [];
  }

  const frames = [];
  const lines = cleaned.split(/\r?\n/);
  let buffer = '';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }

    if (!buffer && /^\d+$/.test(line)) {
      continue;
    }

    buffer = buffer ? `${buffer}\n${line}` : line;
    let parsed;
    try {
      parsed = JSON.parse(buffer);
      buffer = '';
    } catch {
      continue;
    }

    if (!Array.isArray(parsed)) {
      continue;
    }

    for (const item of parsed) {
      if (!Array.isArray(item) || item[0] !== 'wrb.fr' || typeof item[1] !== 'string') {
        continue;
      }

      const rpcId = item[1];
      const rawPayload = item[2];
      let payload = rawPayload;

      if (typeof rawPayload === 'string') {
        try {
          payload = JSON.parse(rawPayload);
        } catch {
          payload = rawPayload;
        }
      }

      frames.push({
        rpcId,
        type: RPC_EVENT_MAP[rpcId] ?? null,
        payload,
        rawPayload,
        frame: item,
      });
    }
  }

  return frames;
}

/**
 * Parse an `aisandbox-pa-webchannel` response body into JSON chunks.
 */
export function parseWebChannel(rawText) {
  const cleaned = stripAntiXssiPrefix(rawText);
  if (!cleaned) {
    return [];
  }

  const chunks = [];
  const lines = cleaned.split(/\r?\n/);
  let buffer = '';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }

    if (!buffer && /^\d+$/.test(line)) {
      continue;
    }

    buffer = buffer ? `${buffer}\n${line}` : line;
    try {
      const parsed = JSON.parse(buffer);
      buffer = '';
      chunks.push(parsed);
    } catch {
      continue;
    }
  }

  return chunks;
}

/**
 * Extract `flow.google.com/asb/` and `lh3.googleusercontent.com/asb/` URLs from text.
 */
export function extractMediaUrls(text) {
  if (typeof text !== 'string' || !text) {
    return [];
  }
  const matches = text.match(MEDIA_URL_REGEX);
  return matches ? [...new Set(matches)] : [];
}

/**
 * Passive Playwright network listener for Google Flow `batchexecute`,
 * `aisandbox-pa-webchannel`, and `/asb/` media asset URLs.
 */
export class NetworkSniffer extends EventEmitter {
  #page = null;
  #onResponse = null;
  #latestRpc = new Map();
  #rpcHistory = new Map();
  #webChannelChunks = [];
  #mediaUrls = [];
  #mediaUrlSet = new Set();

  constructor(page = null) {
    super();
    if (page) {
      this.attach(page);
    }
  }

  /**
   * Attach to a Playwright Page's `response` event.
   */
  attach(page) {
    if (!page || typeof page.on !== 'function') {
      throw new TypeError('NetworkSniffer.attach requires a Playwright Page with .on()');
    }

    if (this.#page === page && this.#onResponse) {
      return this;
    }

    this.detach();
    this.#page = page;
    this.#onResponse = (response) => {
      void this.handleResponse(response);
    };
    this.#page.on('response', this.#onResponse);
    return this;
  }

  /**
   * Detach from the current Playwright Page.
   */
  detach() {
    if (this.#page && this.#onResponse) {
      if (typeof this.#page.off === 'function') {
        this.#page.off('response', this.#onResponse);
      } else if (typeof this.#page.removeListener === 'function') {
        this.#page.removeListener('response', this.#onResponse);
      }
    }
    this.#page = null;
    this.#onResponse = null;
    return this;
  }

  /**
   * Process a single Playwright Response object.
   */
  async handleResponse(response) {
    if (!response || typeof response.url !== 'function') {
      return;
    }

    const url = response.url();
    const timestamp = Date.now();

    this.#recordMediaUrls(extractMediaUrls(url), 'response_url', timestamp);

    const isBatchExecute = url.includes('batchexecute');
    const isWebChannel = url.includes('aisandbox-pa-webchannel');

    if (!isBatchExecute && !isWebChannel) {
      return;
    }

    let bodyText;
    try {
      bodyText = await response.text();
    } catch {
      return;
    }

    if (!bodyText) {
      return;
    }

    if (isBatchExecute) {
      const frames = parseBatchExecute(bodyText);
      for (const frame of frames) {
        const event = {
          rpcId: frame.rpcId,
          type: frame.type,
          payload: frame.payload,
          url,
          timestamp,
        };

        this.#latestRpc.set(frame.rpcId, event);
        const list = this.#rpcHistory.get(frame.rpcId) ?? [];
        list.push(event);
        this.#rpcHistory.set(frame.rpcId, list);

        this.emit('rpc', event);
        this.emit(`rpc:${frame.rpcId}`, event);
        if (frame.type) {
          this.emit(frame.type, event);
        }
      }

      this.#recordMediaUrls(extractMediaUrls(bodyText), 'batchexecute', timestamp);
      return;
    }

    if (isWebChannel) {
      const chunks = parseWebChannel(bodyText);
      const event = { url, chunks, raw: bodyText, timestamp };
      for (const chunk of chunks) {
        this.#webChannelChunks.push({ url, chunk, timestamp });
        this.emit('webchannel:chunk', { url, chunk, timestamp });
      }
      this.emit('webchannel', event);
      this.#recordMediaUrls(extractMediaUrls(bodyText), 'webchannel', timestamp);
    }
  }

  #recordMediaUrls(urls, source, timestamp) {
    for (const url of urls) {
      if (this.#mediaUrlSet.has(url)) {
        continue;
      }
      this.#mediaUrlSet.add(url);
      this.#mediaUrls.push(url);
      const event = { url, source, timestamp };
      this.emit('media:url', event);
    }
  }

  /**
   * Return the most recently captured event for an RPC ID, or null.
   */
  getLatestRpc(rpcId) {
    return this.#latestRpc.get(rpcId) ?? null;
  }

  /**
   * Return all captured events for an RPC ID.
   */
  getRpcHistory(rpcId) {
    return [...(this.#rpcHistory.get(rpcId) ?? [])];
  }

  /**
   * Return all captured WebChannel chunks.
   */
  getWebChannelChunks() {
    return [...this.#webChannelChunks];
  }

  /**
   * Return all captured `/asb/` media URLs.
   */
  getMediaUrls() {
    return [...this.#mediaUrls];
  }

  /**
   * Clear captured `/asb/` media URLs (e.g., before starting a new generation job).
   */
  clearMediaUrls() {
    this.#mediaUrls = [];
    this.#mediaUrlSet.clear();
  }

  /**
   * Wait for the next RPC event matching `rpcId` and optional `predicate`.
   */
  waitForRpc(rpcId, predicate = () => true, timeoutMs = 30000) {
    let check = predicate;
    let timeout = timeoutMs;
    if (typeof predicate === 'number') {
      timeout = predicate;
      check = () => true;
    } else if (typeof check !== 'function') {
      check = () => true;
    }

    return new Promise((resolve, reject) => {
      const eventName = `rpc:${rpcId}`;
      let timer = null;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        this.off(eventName, onEvent);
      };

      const onEvent = (event) => {
        try {
          if (check(event.payload, event)) {
            cleanup();
            resolve(event);
          }
        } catch (err) {
          cleanup();
          reject(err);
        }
      };

      this.on(eventName, onEvent);

      if (timeout > 0) {
        timer = setTimeout(() => {
          cleanup();
          const err = new Error(`Timed out after ${timeout}ms waiting for RPC ${rpcId}`);
          err.code = 'SNIFFER_TIMEOUT';
          reject(err);
        }, timeout);
      }
    });
  }

  /**
   * Wait until at least `minCount` `/asb/` media URLs have been captured.
   */
  waitForMediaUrls(timeoutMs = 60000, options = {}) {
    const minCount = options.minCount ?? 1;
    const sinceIndex = options.sinceIndex ?? 0;

    const current = this.#mediaUrls.slice(sinceIndex);
    if (current.length >= minCount) {
      return Promise.resolve(current);
    }

    return new Promise((resolve, reject) => {
      let timer = null;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        this.off('media:url', onUrl);
      };

      const onUrl = () => {
        const collected = this.#mediaUrls.slice(sinceIndex);
        if (collected.length >= minCount) {
          cleanup();
          resolve(collected);
        }
      };

      this.on('media:url', onUrl);

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          cleanup();
          const err = new Error(`Timed out after ${timeoutMs}ms waiting for ${minCount} media URL(s)`);
          err.code = 'SNIFFER_TIMEOUT';
          reject(err);
        }, timeoutMs);
      }
    });
  }
}

export function waitForRpc(sniffer, rpcId, predicate, timeoutMs) {
  return sniffer.waitForRpc(rpcId, predicate, timeoutMs);
}

export function waitForMediaUrls(sniffer, timeoutMs, options) {
  return sniffer.waitForMediaUrls(timeoutMs, options);
}
