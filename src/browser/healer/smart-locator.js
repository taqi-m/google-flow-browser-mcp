import fs from 'node:fs';
import path from 'node:path';
import { FlowApiError, HTTP_STATUS } from '../../state/errors.js';
import { PACKAGE_ROOT } from '../../config.js';

const DEFAULT_REGISTRY_PATH = path.resolve(PACKAGE_ROOT, 'config', 'selectors.registry.json');
const DEFAULT_TIMEOUT_MS = 1500;

/**
 * Replace `{{varName}}` placeholders in a string using provided template variables.
 */
export function interpolateTemplate(value, vars = {}) {
  if (typeof value !== 'string') {
    return value;
  }
  return value.replace(/\{\{(\w+)\}\}/g, (_, name) => (
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : ''
  ));
}

/**
 * Recursively interpolate template variables across a strategy or gate descriptor.
 */
export function interpolateStrategy(strategy, vars = {}) {
  if (!strategy || typeof strategy !== 'object') {
    return strategy;
  }
  if (Array.isArray(strategy)) {
    return strategy.map((item) => interpolateStrategy(item, vars));
  }
  const out = {};
  for (const [k, v] of Object.entries(strategy)) {
    out[k] = typeof v === 'string'
      ? interpolateTemplate(v, vars)
      : interpolateStrategy(v, vars);
  }
  return out;
}

/**
 * Build a Playwright Locator from a tiered strategy descriptor.
 * Supports `role`, `aria`, `css`, `text`, `placeholder`, and `testid`.
 */
export function buildLocator(page, rawStrategy, vars = {}) {
  if (!page) {
    throw new FlowApiError('BAD_REQUEST', 'Playwright page is required', HTTP_STATUS.BAD_REQUEST);
  }
  if (!rawStrategy || typeof rawStrategy !== 'object' || !rawStrategy.type) {
    throw new FlowApiError('BAD_REQUEST', 'Strategy must be an object with a type', HTTP_STATUS.BAD_REQUEST);
  }

  const strategy = interpolateStrategy(rawStrategy, vars);

  switch (strategy.type) {
    case 'role': {
      const options = {};
      if (strategy.name !== undefined) {
        options.name = strategy.name;
      }
      if (strategy.exact !== undefined) {
        options.exact = Boolean(strategy.exact);
      }
      if (typeof page.getByRole === 'function') {
        return page.getByRole(strategy.role, options);
      }
      const nameAttr = strategy.name ? `[aria-label="${strategy.name}"]` : '';
      return page.locator(`[role="${strategy.role}"]${nameAttr}`);
    }

    case 'aria': {
      const label = strategy.label ?? strategy.name ?? '';
      if (typeof page.getByLabel === 'function') {
        const options = strategy.exact !== undefined ? { exact: Boolean(strategy.exact) } : undefined;
        return options ? page.getByLabel(label, options) : page.getByLabel(label);
      }
      return page.locator(`[aria-label="${label}"]`);
    }

    case 'css': {
      return page.locator(strategy.selector);
    }

    case 'text': {
      if (typeof page.getByText === 'function') {
        const options = strategy.exact !== undefined ? { exact: Boolean(strategy.exact) } : undefined;
        return options ? page.getByText(strategy.text, options) : page.getByText(strategy.text);
      }
      return page.locator(`text=${strategy.text}`);
    }

    case 'placeholder': {
      if (typeof page.getByPlaceholder === 'function') {
        const options = strategy.exact !== undefined ? { exact: Boolean(strategy.exact) } : undefined;
        return options ? page.getByPlaceholder(strategy.placeholder, options) : page.getByPlaceholder(strategy.placeholder);
      }
      return page.locator(`[placeholder="${strategy.placeholder}"]`);
    }

    case 'testid': {
      if (typeof page.getByTestId === 'function') {
        return page.getByTestId(strategy.testId ?? strategy.id);
      }
      return page.locator(`[data-testid="${strategy.testId ?? strategy.id}"]`);
    }

    default:
      throw new FlowApiError(
        'BAD_REQUEST',
        `Unsupported locator strategy type: ${strategy.type}`,
        HTTP_STATUS.BAD_REQUEST,
      );
  }
}

/**
 * Check whether a Playwright Locator resolves to at least one visible element.
 */
export async function isLocatorUsable(locator, timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (!locator) {
    return false;
  }

  try {
    if (typeof locator.count === 'function') {
      const count = await locator.count();
      if (count <= 0) {
        return false;
      }
    }

    const target = typeof locator.first === 'function' ? locator.first() : locator;

    if (typeof target.isVisible === 'function') {
      const visible = await target.isVisible();
      if (visible) {
        return true;
      }
      if (timeoutMs > 0 && typeof target.waitFor === 'function') {
        try {
          await target.waitFor({ state: 'visible', timeout: timeoutMs });
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

/**
 * Normalize a single gate descriptor or array of descriptors into an array.
 */
function normalizeGates(gate) {
  if (!gate) {
    return [];
  }
  return Array.isArray(gate) ? gate : [gate];
}

/**
 * Validate `mustNotOpen` and `verifyOpen` gates against the current page state.
 */
export async function validateGates(page, entry, vars = {}, options = {}) {
  const timeoutMs = options.timeoutMs ?? 250;

  for (const gate of normalizeGates(entry?.mustNotOpen)) {
    const gateLocator = buildLocator(page, gate, vars);
    if (await isLocatorUsable(gateLocator, timeoutMs)) {
      return {
        ok: false,
        gate: 'mustNotOpen',
        reason: `mustNotOpen condition matched (${gate.type})`,
      };
    }
  }

  if (!options.skipVerifyOpen) {
    for (const gate of normalizeGates(entry?.verifyOpen)) {
      const gateLocator = buildLocator(page, gate, vars);
      if (!(await isLocatorUsable(gateLocator, timeoutMs))) {
        return {
          ok: false,
          gate: 'verifyOpen',
          reason: `verifyOpen condition not satisfied (${gate.type})`,
        };
      }
    }
  }

  return { ok: true };
}

/**
 * Tiered locator resolver backed by `config/selectors.registry.json`
 * with `verifyOpen` / `mustNotOpen` gate validation and optional AgentHealer fallback.
 */
export class SmartLocator {
  constructor(options = {}) {
    this.registryPath = options.registryPath
      ? path.resolve(options.registryPath)
      : DEFAULT_REGISTRY_PATH;
    this.healer = options.healer ?? null;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this._registry = options.registry ?? null;
  }

  /**
   * Set or replace the AgentHealer instance used on total strategy miss.
   */
  setHealer(healer) {
    this.healer = healer;
  }

  /**
   * Load the selector registry from disk (or return cached in-memory registry).
   */
  loadRegistry(forceReload = false) {
    if (this._registry && !forceReload) {
      return this._registry;
    }

    if (!fs.existsSync(this.registryPath)) {
      throw new FlowApiError(
        'NOT_FOUND',
        `Selector registry not found: ${this.registryPath}`,
        HTTP_STATUS.NOT_FOUND,
      );
    }

    const raw = fs.readFileSync(this.registryPath, 'utf8');
    const parsed = JSON.parse(raw);
    this._registry = parsed;
    return this._registry;
  }

  /**
   * Persist the current registry back to disk.
   */
  saveRegistry(registry = this._registry) {
    if (!registry) {
      return;
    }
    const dir = path.dirname(this.registryPath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.registryPath, `${JSON.stringify(registry, null, 2)}\n`, 'utf8');
    this._registry = registry;
  }

  /**
   * Look up a control entry by key in `controls` or top-level map.
   */
  getEntry(key) {
    const registry = this.loadRegistry();
    const controls = registry.controls ?? registry;
    const entry = controls?.[key];
    if (!entry) {
      throw new FlowApiError(
        'NOT_FOUND',
        `Unknown selector control key: ${key}`,
        HTTP_STATUS.NOT_FOUND,
        { controlKey: key },
      );
    }
    return entry;
  }

  /**
   * Prepend a verified strategy to the control's strategies list and persist to disk.
   */
  prependStrategy(key, strategy) {
    const registry = this.loadRegistry();
    const controls = registry.controls ?? registry;
    const entry = controls[key];
    if (!entry) {
      throw new FlowApiError(
        'NOT_FOUND',
        `Unknown selector control key: ${key}`,
        HTTP_STATUS.NOT_FOUND,
        { controlKey: key },
      );
    }

    const serializedNew = JSON.stringify(strategy);
    const existing = Array.isArray(entry.strategies) ? entry.strategies : [];
    const filtered = existing.filter((item) => JSON.stringify(item) !== serializedNew);
    entry.strategies = [strategy, ...filtered];

    this.saveRegistry(registry);
    return entry.strategies;
  }

  /**
   * Resolve a control key against a Playwright page using tiered strategies
   * and validating `verifyOpen` / `mustNotOpen` gates.
   */
  async resolve(page, key, vars = {}, options = {}) {
    const entry = this.getEntry(key);
    const strategies = Array.isArray(entry.strategies) ? entry.strategies : [];
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    let lastGateFailure = null;

    for (const strategy of strategies) {
      const locator = buildLocator(page, strategy, vars);
      const usable = await isLocatorUsable(locator, timeoutMs);
      if (!usable) {
        continue;
      }

      const gateResult = await validateGates(page, entry, vars, {
        timeoutMs: Math.min(timeoutMs, 250),
        skipVerifyOpen: options.skipVerifyOpen,
      });

      if (!gateResult.ok) {
        lastGateFailure = gateResult;
        continue;
      }

      return typeof locator.first === 'function' ? locator.first() : locator;
    }

    const healer = options.healer ?? this.healer;
    if (healer && !options._afterHeal) {
      const healResult = await healer.heal({
        page,
        key,
        entry,
        vars,
        smartLocator: this,
        jobid: options.jobid,
        dryRunAction: options.dryRunAction,
        lastGateFailure,
      });

      if (healResult?.healed && healResult.strategy) {
        if (typeof options.dryRunAction === 'function') {
          const healedLocator = buildLocator(page, healResult.strategy, vars);
          return typeof healedLocator.first === 'function' ? healedLocator.first() : healedLocator;
        }
        return this.resolve(page, key, vars, {
          ...options,
          _afterHeal: true,
        });
      }
    }

    throw new FlowApiError(
      'HEALING_REQUIRED',
      lastGateFailure
        ? `Control "${key}" failed gate verification: ${lastGateFailure.reason}`
        : `No matching strategy found for control "${key}"`,
      HTTP_STATUS.HEALING_REQUIRED,
      {
        controlKey: key,
        description: entry.description ?? '',
        reason: lastGateFailure?.reason ?? 'all_strategies_missed',
      },
    );
  }
}
