import { isDeepStrictEqual } from 'node:util';
import { expect } from '@playwright/test';
import { history, multiSearch, postId, query, tooltipId, tooltipSearch } from '../fixtures/responses.js';

const operations = new Map([
  ['/wp/v2/settings', 'settings'],
  ['/newfold-multi-search/v1/multi_search', 'search'],
  ['/newfold-multi-search/v1/tooltip_search', 'tooltip'],
  ['/nfd-help-center/v1/feedback', 'feedback'],
  ['/newfold-ai/v1/search', 'ai'],
  ['/newfold-data/v1/events', 'event'],
  ['/newfold-data/v1/events/batch', 'batch'],
]);
const helpEvents = new Set(['help_sidebar_opened', 'help_search', 'help_feedback_submitted']);
const methods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

export function parseOperation(raw, baseURL, wire, override) {
  const url = new URL(raw);
  const base = new URL(baseURL);
  const prefix = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
  const relative = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : null;
  const routes = url.searchParams.getAll('rest_route');
  const pretty = relative?.startsWith('wp-json/') ? relative.slice(7) : null;
  const route = `/${(pretty ?? routes[0] ?? '').replace(/^\/|\/$/g, '')}`;
  const operation = operations.get(route);
  if (!operation) {
    // Reject malformed aliases of monitored REST endpoints, not unrelated host traffic.
    const candidates = [pretty, ...routes, url.pathname.replace(/^.*\/wp-json\//, '')];
    if (candidates.some(value => {
      try {
        return operations.has(`/${decodeURIComponent(value ?? '').replace(/^\/+|\/+$/g, '')}`);
      } catch {
        return false;
      }
    })) throw new Error('Malformed Help Center REST route');
    return null;
  }
  if (url.origin !== base.origin || relative === null ||
      (pretty === null && relative !== '' && relative !== 'index.php') ||
      routes.length > 1 || (pretty !== null && routes.length)) {
    throw new Error(`Unexpected REST target for ${operation}`);
  }
  for (const key of url.searchParams.keys()) {
    if (!['rest_route', '_locale'].includes(key) || url.searchParams.getAll(key).length !== 1) {
      throw new Error(`Ambiguous REST parameters for ${operation}`);
    }
  }
  const method = override ? override.trim().toUpperCase() : wire;
  if (!methods.has(method)) throw new Error(`Invalid method override for ${operation}`);
  return { operation, method, wire };
}

function assertEqual(actual, expected, message) {
  if (!isDeepStrictEqual(actual, expected)) throw new Error(message);
}

function checkedJson(status, body) {
  if (status < 200 || status >= 300 || body?.error ||
      (typeof body?.code === 'string' && Number(body?.data?.status) >= 400) ||
      body?.success === false) throw new Error(`REST operation failed (HTTP ${status})`);
  return body;
}

export async function auditNetwork(context, baseURL, scenario = 'smoke') {
  const entries = new Map();
  let sequence = 0;
  const errors = [];
  const pending = new Set();
  const allowed = {
    smoke: { search: 0, tooltip: 0, feedback: 0, save: 0 },
    search: { search: 1, tooltip: 0, feedback: 0, save: 1 },
    dislike: { search: 1, tooltip: 0, feedback: 1, save: 2 },
    tooltip: { search: 0, tooltip: 1, feedback: 0, save: 0 },
  }[scenario];
  const matching = kind => [...entries.values()].filter(entry => entry.kind === kind);
  function track(task) {
    pending.add(task);
    task.catch(error => errors.push(error.message)).finally(() => pending.delete(task));
    return task;
  }
  const finished = request => {
    const entry = entries.get(request);
    if (!entry) return;
    track((async () => {
      const response = await request.response();
      if (!response) throw new Error(`No response for ${entry.kind}`);
      entry.status = response.status();
      const error = await response.finished();
      if (error) throw error;
      checkedJson(entry.status);
      entry.completed = true;
    })());
  };
  const failed = request => {
    const entry = entries.get(request);
    if (entry) errors.push(`Request failed: ${entry.kind} #${entry.id}`);
  };
  context.on('requestfinished', finished);
  context.on('requestfailed', failed);
  const handler = route => track((async () => {
    const request = route.request();
    try {
      const op = parseOperation(request.url(), baseURL, request.method(),
        await request.headerValue('x-http-method-override'));
      if (!op) return await route.fallback();
      const { operation, method, wire } = op;
      const kind = operation === 'settings' ? (method === 'GET' && wire === 'GET' ? 'read' : 'save') : operation;
      const { origin, pathname } = new URL(request.url());
      const entry = {
        id: ++sequence, kind, method, wire, url: origin + pathname,
        startedAt: new Date().toISOString(), mock: false, completed: false,
      };
      entries.set(request, entry);
      if (kind === 'ai' || (Object.hasOwn(allowed, kind) && matching(kind).length > allowed[kind])) {
        throw new Error(`Unexpected ${kind} request`);
      }
      const settings = async expected => {
        const upstream = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 10_000 });
        entry.upstreamStatus = upstream.status();
        const body = checkedJson(upstream.status(), await upstream.json());
        if (typeof body?.nfd_helpcenter_data !== 'string') throw new Error('Help Center settings field missing');
        if (expected) assertEqual(JSON.parse(body.nfd_helpcenter_data), expected, 'Unexpected settings response');
        if (kind !== 'read' || scenario !== 'smoke') return route.fulfill({ response: upstream });
        entry.mock = true;
        const headers = { ...upstream.headers() };
        for (const key of ['content-length', 'content-encoding', 'transfer-encoding', 'etag']) delete headers[key];
        return route.fulfill({ status: upstream.status(), headers, json: { ...body, nfd_helpcenter_data: '[]' } });
      };
      if (kind === 'read') return await settings();
      if (wire !== 'POST' || method !== 'POST') throw new Error(`Unexpected method for ${kind}`);
      const body = request.postDataJSON();
      let payload;
      if (kind === 'save') {
        const expected = history(matching(kind).length === 2 ? false : null);
        assertEqual(Object.keys(body), ['nfd_helpcenter_data'], 'Unrelated settings write');
        assertEqual(JSON.parse(body.nfd_helpcenter_data), expected, 'Unexpected search history payload');
        return await settings(expected);
      } else if (kind === 'search') {
        assertEqual(body, { query, brand: 'bluehost' }, 'Unexpected search request');
        payload = multiSearch;
      } else if (kind === 'tooltip') {
        assertEqual(body, { postId: tooltipId }, 'Unexpected tooltip request');
        payload = tooltipSearch;
      } else if (kind === 'feedback') {
        assertEqual(body, { post_id: postId, status: 'notHelpful' }, 'Unexpected feedback request');
        payload = true;
      } else {
        const events = kind === 'batch' ? body?.events : [body];
        if (!Array.isArray(events) || !events.some(event => helpEvents.has(event?.action))) {
          entries.delete(request);
          return await route.fallback();
        }
        if (events.some(event => !helpEvents.has(event?.action))) throw new Error('Mixed telemetry batch');
        entry.events = events.map(event => event.action);
        payload = kind === 'batch' ? { accepted: events.length } : {
          category: body.category, action: body.action, data: body.data,
        };
      }
      entry.mock = true;
      await route.fulfill({ status: kind === 'event' || kind === 'batch' ? 202 : 200, json: payload });
    } catch (error) {
      errors.push(error.message);
      await route.abort();
    }
  })());
  await context.route(url => {
    try {
      return parseOperation(url.href, baseURL, 'GET') !== null;
    } catch {
      return true; // The handler records and rejects malformed aliases.
    }
  }, handler);

  function checkErrors() {
    if (errors.length) throw new Error(errors.join('\n'));
  }
  async function waitFor(kind, count, { atLeast = false } = {}) {
    const poll = expect.poll(() => {
      checkErrors();
      return matching(kind).filter(entry => entry.completed).length;
    }, { message: `Completed ${kind} requests` });
    if (atLeast) await poll.toBeGreaterThanOrEqual(count);
    else await poll.toBe(count);
  }
  return {
    waitFor,
    async verify() {
      for (const [kind, count] of Object.entries(allowed)) await waitFor(kind, count);
      await expect.poll(() => {
        checkErrors();
        return pending.size + [...entries.values()].filter(entry => !entry.completed).length;
      }, { message: 'Help Center request ledger drained' }).toBe(0);
    },
    async close(info) {
      try {
        await context.close();
        await Promise.allSettled([...pending]);
        checkErrors();
        if ([...entries.values()].some(entry => !entry.completed)) throw new Error('Requests pending at close');
      } finally {
        await info.attach('help-center-requests', {
          body: JSON.stringify({ entries: [...entries.values()], errors }, null, 2),
          contentType: 'application/json',
        });
      }
    },
  };
}
