import { ValidationError } from '@/lib/errors/validation-error';

/**
 * Offset pagination for the `/api/v1` read surface (spec T3 / S1b).
 *
 * Every list read states its window explicitly — `page` plus `limit` — and the
 * answer carries the full offset meta, so a client never has to guess whether
 * a short page means "done". `limit` is capped: an external client cannot ask
 * for an unbounded dump.
 */

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

export interface PageRequest {
  /** 1-based page index (offset = (page - 1) * limit). */
  page: number;
  limit: number;
}

export interface PageMeta {
  page: number;
  limit: number;
  offset: number;
  total: number;
  totalPages: number;
  hasMore: boolean;
  nextPage: number | null;
}

function readInteger(
  searchParams: URLSearchParams,
  name: string,
  fallback: number
): number {
  const raw = searchParams.get(name);

  if (raw === null || raw.trim() === '') {
    return fallback;
  }

  const parsed = Number(raw.trim());

  if (!Number.isInteger(parsed)) {
    throw new ValidationError(`${name} must be an integer`, { field: name });
  }

  return parsed;
}

/** Parses `?page=&limit=` into a bounded page request. */
export function parsePageRequest(searchParams: URLSearchParams): PageRequest {
  const page = readInteger(searchParams, 'page', 1);
  const limit = readInteger(searchParams, 'limit', DEFAULT_PAGE_SIZE);

  if (page < 1) {
    throw new ValidationError('page must be at least 1', { field: 'page' });
  }

  if (limit < 1) {
    throw new ValidationError('limit must be at least 1', { field: 'limit' });
  }

  if (limit > MAX_PAGE_SIZE) {
    throw new ValidationError(`limit must be at most ${MAX_PAGE_SIZE}`, {
      field: 'limit',
      maxLimit: MAX_PAGE_SIZE,
    });
  }

  return { page, limit };
}

/** Builds the pagination block returned next to every list payload. */
export function toPageMeta(page: PageRequest, total: number): PageMeta {
  const totalPages = total === 0 ? 0 : Math.ceil(total / page.limit);
  const hasMore = page.page < totalPages;

  return {
    page: page.page,
    limit: page.limit,
    offset: (page.page - 1) * page.limit,
    total,
    totalPages,
    hasMore,
    nextPage: hasMore ? page.page + 1 : null,
  };
}
