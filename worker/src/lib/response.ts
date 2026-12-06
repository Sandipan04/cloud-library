import type { AppContext } from "../types";

/** Convert epoch milliseconds (or null) to an ISO-8601 UTC string. */
export function iso(value: number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return new Date(value).toISOString();
}

export function isoNow(): string {
  return new Date().toISOString();
}

export function ok(c: AppContext, data: unknown, status: 200 | 201 = 200) {
  return c.json({ data }, status);
}

export function created(c: AppContext, data: unknown) {
  return c.json({ data }, 201);
}

export interface Pagination {
  page: number;
  perPage: number;
  total: number;
  totalPages: number;
  hasMore: boolean;
}

export function makePagination(
  page: number,
  perPage: number,
  total: number,
): Pagination {
  const totalPages = total === 0 ? 0 : Math.ceil(total / perPage);
  return {
    page,
    perPage,
    total,
    totalPages,
    hasMore: page * perPage < total,
  };
}

export function paginated(
  c: AppContext,
  data: unknown,
  page: number,
  perPage: number,
  total: number,
) {
  return c.json({ data, pagination: makePagination(page, perPage, total) }, 200);
}

export function noContent(c: AppContext) {
  return c.body(null, 204);
}
