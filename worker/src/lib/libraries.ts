/**
 * Library helpers shared by the libraries and books routes.
 *
 * The default library uses a stable id (see migration 0002) so the backfill, the
 * books route default and the delete-reassignment target all agree.
 */

import type { Env, LibraryDto, LibraryRow } from "../types";
import { ApiError } from "./errors";

/** Stable id of the seeded default library. */
export const DEFAULT_LIBRARY_ID = "00000000-0000-0000-0000-000000000001";

/** Only one level of nesting is allowed: a parent must be top-level. */
export const MAX_LIBRARY_DEPTH = 1;

export interface LibraryCountRow extends LibraryRow {
  book_count: number;
}

/** Load a library row or throw the standard 404. */
export async function requireLibrary(env: Env, id: string): Promise<LibraryRow> {
  const row = await env.DB.prepare("SELECT * FROM libraries WHERE id = ?")
    .bind(id)
    .first<LibraryRow>();
  if (!row) throw new ApiError(404, "LIBRARY_NOT_FOUND", "Library not found.");
  return row;
}

/** Map a library row and its counts to the API DTO. */
export function toLibraryDto(
  row: LibraryRow,
  bookCount: number,
  totalBookCount: number = bookCount,
): LibraryDto {
  return {
    id: row.id,
    parentId: row.parent_id,
    name: row.name,
    description: row.description,
    icon: row.icon,
    position: row.position,
    bookCount,
    totalBookCount,
  };
}
