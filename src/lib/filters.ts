// ============================================================================
// Message filter parsing
// Shared by the messages list endpoint and saved searches.
// ============================================================================

import type { SavedSearchParams } from '../types';
import { parseDate } from './idempotency';

// Minimal shape of the Hono request accessors used here
interface QuerySource {
  req: {
    query: (key: string) => string | undefined;
    queries: (key: string) => string[] | undefined;
  };
}

// Repeatable query params: "to=a&to=b" or "to=a,b"
export function splitList(values: string[] | undefined): string[] {
  return (values ?? [])
    .flatMap(value => value.split(','))
    .map(value => value.trim())
    .filter(Boolean);
}

// Epoch milliseconds from a number or an ISO date string
export function parseTimestamp(value: string | number | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  const asNumber = Number(value);
  if (!Number.isNaN(asNumber)) return asNumber;
  return parseDate(value);
}

function parseList(value: string | string[] | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const list = (Array.isArray(value) ? value : [value])
    .flatMap(entry => entry.split(','))
    .map(entry => entry.trim())
    .filter(Boolean);
  return list.length ? list : undefined;
}

function parseDateParam(
  params: SavedSearchParams,
  key: 'before' | 'after',
  value: string | number | undefined
): string | undefined {
  if (value === undefined) return undefined;
  const ts = parseTimestamp(value);
  if (ts === undefined) return `${key} must be an ISO date or epoch milliseconds`;
  params[key] = ts;
  return undefined;
}

// Filters from query parameters: q, labels, from, to, subject, before,
// after and thread_id (all repeatable ones accept comma-separated values).
export function filtersFromQuery(c: QuerySource): { params: SavedSearchParams; error?: string } {
  const params: SavedSearchParams = {};

  const query = c.req.query('q');
  if (query) params.query = query;

  const labels = splitList(c.req.queries('labels'));
  if (labels.length) params.labels = labels;

  const from = splitList(c.req.queries('from'));
  if (from.length) params.from = from;

  const to = splitList(c.req.queries('to'));
  if (to.length) params.to = to;

  const subject = splitList(c.req.queries('subject'));
  if (subject.length) params.subject = subject;

  const threadId = c.req.query('thread_id');
  if (threadId) params.threadId = threadId;

  for (const key of ['before', 'after'] as const) {
    const error = parseDateParam(params, key, c.req.query(key));
    if (error) return { params, error };
  }

  return { params };
}

// Filters from a saved-search request body (camelCase, dates as ISO or ms).
export function filtersFromBody(body: {
  query?: unknown;
  labels?: unknown;
  from?: unknown;
  to?: unknown;
  subject?: unknown;
  before?: unknown;
  after?: unknown;
  threadId?: unknown;
}): { params: SavedSearchParams; error?: string } {
  const params: SavedSearchParams = {};

  if (body.query !== undefined) {
    if (typeof body.query !== 'string') return { params, error: 'query must be a string' };
    if (body.query.trim()) params.query = body.query.trim();
  }

  for (const key of ['labels', 'from', 'to', 'subject'] as const) {
    const value = body[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' && !(Array.isArray(value) && value.every(v => typeof v === 'string'))) {
      return { params, error: `${key} must be a string or an array of strings` };
    }
    const list = parseList(value as string | string[]);
    if (list) params[key] = list;
  }

  if (body.threadId !== undefined) {
    if (typeof body.threadId !== 'string') return { params, error: 'threadId must be a string' };
    params.threadId = body.threadId;
  }

  for (const key of ['before', 'after'] as const) {
    const value = body[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' && typeof value !== 'number') {
      return { params, error: `${key} must be an ISO date or epoch milliseconds` };
    }
    const error = parseDateParam(params, key, value);
    if (error) return { params, error };
  }

  return { params };
}
