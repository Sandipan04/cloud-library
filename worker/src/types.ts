/** Shared domain/API types for the Cloud Library Worker. */

import type { Context } from "hono";

export type UserRole = "admin" | "user";
export type BookFormat = "epub" | "pdf" | "cbz";
export type ReaderTheme = "light" | "sepia" | "dark";
export type ShellTheme = "light" | "dark" | "system";

/** Public user shape returned by the API (never contains password material). */
export interface PublicUser {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  isActive: boolean;
  mustChangePassword: boolean;
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
}

export interface TagDto {
  id: string;
  name: string;
  color: string | null;
  createdAt: string;
}

export interface ShelfSummaryDto {
  id: string;
  name: string;
}

export interface ReadingProgressDto {
  bookId: string;
  location: string | null;
  locationType: "page" | "cfi";
  page: number | null;
  percentage: number;
  lastReadAt: string;
  updatedAt: string;
  device: string | null;
}

export type MetadataProviderName =
  | "google_books"
  | "open_library"
  | "hardcover"
  | "crossref"
  | "openalex"
  | "gutendex"
  | "loc";

/** Open union: the built-in provider names plus any custom provider id. */
export type ProviderId = MetadataProviderName | (string & {});

export interface BookmarkDto {
  id: string;
  bookId: string;
  location: string;
  locationType: "page" | "cfi";
  page: number | null;
  label: string | null;
  note: string | null;
  color: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AnnotationRectDto {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface AnnotationDto {
  id: string;
  bookId: string;
  type: "highlight" | "note";
  location: string;
  endLocation: string | null;
  locationType: "page" | "cfi";
  page: number | null;
  selectedText: string | null;
  note: string | null;
  color: string | null;
  rects: AnnotationRectDto[] | null;
  createdAt: string;
  updatedAt: string;
}

/** Common shape produced by every metadata provider (and the merged result). */
export interface NormalizedMetadataDto {
  provider: MetadataProviderName | "merged";
  providerId: string | null;
  title: string;
  subtitle: string | null;
  authors: string[];
  isbn: string | null;
  publisher: string | null;
  publishedDate: string | null;
  description: string | null;
  language: string | null;
  pageCount: number | null;
  series: string | null;
  seriesIndex: number | null;
  categories: string[];
  coverUrl: string | null;
  score: number;
}

/** Per-provider status reported alongside aggregated metadata. */
export interface MetadataProviderStatus {
  provider: ProviderId;
  ok: boolean;
  count: number;
  error: string | null;
}

/**
 * A normalized provider result enriched with the display fields the metadata
 * picker needs (provider label, stable external id and tag list).
 */
export interface MetadataCandidateDto extends NormalizedMetadataDto {
  providerLabel: string;
  externalId: string | null;
  tags: string[];
}

/** Lifecycle state of a provider within a single aggregation. */
export type MetadataProviderState =
  | "ok"
  | "timeout"
  | "not_configured"
  | "disabled"
  | "error";

/** Per-provider status keyed by provider id, as returned to the client. */
export type MetadataProviderStatusMap = Record<
  string,
  {
    label: string;
    status: MetadataProviderState;
    count: number;
    error?: string;
  }
>;

export interface ShareLinkDto {
  id: string;
  bookId: string;
  token: string;
  url: string;
  expiresAt: string;
  maxDownloads: number | null;
  downloadCount: number;
  revokedAt: string | null;
  recipientEmail: string | null;
  createdAt: string;
  whatsappUrl: string;
  mailtoUrl: string;
}

export interface BookSummaryDto {
  id: string;
  title: string;
  subtitle: string | null;
  authors: string[];
  isbn: string | null;
  publisher: string | null;
  format: BookFormat;
  fileSize: number;
  coverUrl: string | null;
  series: string | null;
  seriesIndex: number | null;
  tags: TagDto[];
  createdAt: string;
  updatedAt: string;
  uploadedBy: string | null;
  libraryId: string | null;
  /** Metadata field names pinned against automatic overwrites. */
  lockedFields: string[];
  progress: ReadingProgressDto | null;
}

export interface BookDto extends BookSummaryDto {
  description: string | null;
  publishedDate: string | null;
  language: string | null;
  pageCount: number | null;
  contentType: string;
  originalFilename: string;
  fileHash: string | null;
  sourceProvider: "google_books" | "open_library" | "hardcover" | "manual" | null;
  sourceId: string | null;
  shelves: ShelfSummaryDto[];
  bookmarkCount: number;
  annotationCount: number;
}

export interface ShelfDto {
  id: string;
  name: string;
  description: string | null;
  position: number;
  bookCount: number;
  coverUrls: string[];
  createdAt: string;
  updatedAt: string;
}

/** A flat magic shelf rule; nested groups are intentionally unsupported. */
export type MagicShelfMatch = "all" | "any";

export type MagicShelfField =
  | "format"
  | "tag"
  | "libraryId"
  | "series"
  | "author"
  | "publisher"
  | "progress"
  | "hasCover"
  | "hasDescription"
  | "addedAfter"
  | "addedBefore";

export type MagicShelfOp =
  | "eq"
  | "neq"
  | "contains"
  | "in"
  | "gte"
  | "lte"
  | "isTrue"
  | "isFalse"
  | "exists";

export interface MagicShelfRule {
  field: MagicShelfField;
  op: MagicShelfOp;
  value?: string | number | boolean | string[] | null;
  /** `libraryId` only: also match books in the library's direct children. */
  includeChildren?: boolean;
}

export interface MagicShelfFilter {
  match: MagicShelfMatch;
  rules: MagicShelfRule[];
}

export interface MagicShelfDto {
  id: string;
  name: string;
  icon: string | null;
  filter: MagicShelfFilter;
  position: number;
  bookCount: number;
  createdAt: string;
  updatedAt: string;
}

/** One entry in the unified notebook feed (highlight, note or bookmark). */
export interface NotebookItemDto {
  type: "highlight" | "note" | "bookmark";
  id: string;
  bookId: string;
  bookTitle: string;
  authors: string[];
  location: string;
  locationType: "page" | "cfi";
  page: number | null;
  text: string | null;
  note: string | null;
  color: string | null;
  createdAt: string;
}

/** One grouped series, derived from non-null `books.series` values. */
export interface SeriesSummaryDto {
  name: string;
  /** Total books in the series. */
  count: number;
  /** Books the current user has finished (progress >= 99.5%). */
  readCount: number;
  /** Up to three book ids ordered by series_index (NULLs last, then title). */
  coverBookIds: string[];
  /** Next unfinished book (lowest series_index), or null when all are read. */
  nextBookId: string | null;
}

/** Author card shape; derived from books and optionally a persisted overlay row. */
export interface AuthorSummaryDto {
  /** Persisted author id, or the normalized name key when not yet saved. */
  id: string;
  name: string;
  nameKey: string;
  sortName: string | null;
  bookCount: number;
  bio: string | null;
  photoUrl: string | null;
}

/** A persisted or derived author with editable overlay fields. */
export interface AuthorDto {
  id: string;
  name: string;
  nameKey: string;
  sortName: string | null;
  bio: string | null;
  photoUrl: string | null;
  links: Record<string, string>;
}

/** Author profile plus the books attributed to them. */
export interface AuthorDetailDto {
  author: AuthorDto;
  books: BookSummaryDto[];
}

/** A single library node (top-level or one level of sub-library). */
export interface LibraryDto {
  id: string;
  parentId: string | null;
  name: string;
  description: string | null;
  icon: string | null;
  position: number;
  /** Books assigned directly to this library. */
  bookCount: number;
  /** Direct books plus those in this library's direct children. */
  totalBookCount: number;
}

export interface ReaderSettings {
  theme: ReaderTheme;
  fontSize: number;
  lineHeight: number;
  fontFamily: "publisher" | "serif" | "sans" | "dyslexic";
  pageFlow: "paginated" | "scrolled";
  spread: "auto" | "single" | "double";
  zoom: number;
  fitMode: "width" | "page" | "none";
  sidebarTab: "contents" | "thumbnails" | "bookmarks" | "annotations";
  sidebarWidth: number;
  sidebarOpen: boolean;
}

export interface DashboardLayout {
  /** Section ids in display order, e.g. `continueReading`, `recentlyAdded`. */
  order: string[];
  /** Section ids the user has hidden. */
  hidden: string[];
}

export interface UserSettingsDto {
  theme: ShellTheme;
  reader: ReaderSettings;
  dashboard: DashboardLayout;
  updatedAt: string;
}

export interface AdminSettingsDto {
  library: { name: string };
  metadataProviders: {
    googleBooks: boolean;
    openLibrary: boolean;
    hardcover: boolean;
  };
  emailRelay: {
    enabled: boolean;
    fromName: string;
    webhookConfigured: boolean;
  };
  sharing: {
    defaultExpiryDays: number;
    maxExpiryDays: number;
  };
  uploads: { bulkMaxFiles: number };
  updatedAt: string;
}

/** Cloudflare bindings/secrets available to the Worker. */
export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;

  APP_ORIGIN?: string;
  SESSION_TTL_DAYS?: string;
  PBKDF2_ITERATIONS?: string;
  MAX_BOOK_BYTES?: string;
  MAX_COVER_BYTES?: string;
  MAX_BULK_BYTES?: string;

  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  /** Preferred name; R2_BUCKET is accepted as a fallback for older deployments. */
  R2_BUCKET_NAME?: string;
  R2_BUCKET?: string;

  EMAIL_WEBHOOK_URL?: string;
  EMAIL_WEBHOOK_SECRET?: string;

  /** Optional Google Books API key; raises the anonymous quota. */
  GOOGLE_BOOKS_API_KEY?: string;
  /** Required for the Hardcover GraphQL provider; never exposed to clients. */
  HARDCOVER_API_TOKEN?: string;
  /** Optional OpenAlex API key; raises the polite pool rate limits. */
  OPENALEX_API_KEY?: string;

  /** Optional outbound User-Agent for metadata provider requests. */
  METADATA_USER_AGENT?: string;
  /** Optional contact address appended to the metadata User-Agent. */
  METADATA_CONTACT_EMAIL?: string;
}

export interface AuthContextSession {
  id: string;
  expiresAt: number;
}

/** Hono context variables set by the auth middleware. */
export interface Variables {
  user: PublicUser;
  session: AuthContextSession;
  requestId: string;
}

export type AppEnv = { Bindings: Env; Variables: Variables };

/* ------------------------------------------------------------------------- */
/* D1 row shapes                                                              */
/* ------------------------------------------------------------------------- */

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  password_salt: string;
  password_iterations: number;
  password_algorithm: string;
  display_name: string;
  role: UserRole;
  is_active: number;
  must_change_password: number;
  created_at: number;
  updated_at: number;
  last_login_at: number | null;
}

export interface SessionUserRow extends UserRow {
  session_id: string;
  session_expires_at: number;
  session_last_seen_at: number;
  session_revoked_at: number | null;
}

export interface BookRow {
  id: string;
  title: string;
  subtitle: string | null;
  sort_title: string | null;
  authors: string;
  isbn: string | null;
  publisher: string | null;
  description: string | null;
  published_date: string | null;
  language: string | null;
  page_count: number | null;
  series: string | null;
  series_index: number | null;
  cover_r2_key: string | null;
  cover_content_type: string | null;
  cover_size: number | null;
  file_r2_key: string;
  original_filename: string;
  format: BookFormat;
  content_type: string;
  file_size: number;
  file_hash: string | null;
  uploaded_by: string | null;
  library_id: string | null;
  source_provider: "google_books" | "open_library" | "hardcover" | "manual" | null;
  source_id: string | null;
  locked_fields: string;
  metadata: string;
  created_at: number;
  updated_at: number;
}

export interface BookListRow extends BookRow {
  progress_user_id: string | null;
  progress_location: string | null;
  progress_location_type: "page" | "cfi" | null;
  progress_page: number | null;
  progress_percentage: number | null;
  progress_device: string | null;
  progress_last_read_at: number | null;
  progress_updated_at: number | null;
}

/** Lazily-created author overlay (bio/photo/links) keyed by normalized name. */
export interface AuthorRow {
  id: string;
  name: string;
  name_key: string;
  sort_name: string | null;
  bio: string | null;
  photo_r2_key: string | null;
  links_json: string;
  created_at: number;
  updated_at: number;
}

export interface TagJoinRow {
  book_id: string;
  id: string;
  name: string;
  color: string | null;
  created_at: number;
}

export interface ShelfRow {
  id: string;
  user_id: string;
  name: string;
  description: string | null;
  position: number;
  created_at: number;
  updated_at: number;
}

export interface MagicShelfRow {
  id: string;
  user_id: string;
  name: string;
  icon: string | null;
  filter_json: string;
  position: number;
  created_at: number;
  updated_at: number;
}

export interface LibraryRow {
  id: string;
  parent_id: string | null;
  name: string;
  description: string | null;
  icon: string | null;
  position: number;
  /** JSON array of provider ids; NULL inherits the global priority. */
  provider_priority: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

export interface UploadIntentRow {
  id: string;
  user_id: string;
  book_id: string;
  kind: "book" | "cover";
  r2_key: string;
  content_type: string;
  expected_size: number;
  expected_sha256: string | null;
  status: "pending" | "committed" | "aborted";
  created_at: number;
  expires_at: number;
  committed_at: number | null;
}

export interface UserPreferenceRow {
  user_id: string;
  reader_settings: string;
  ui_settings: string;
  updated_at: number;
}

export interface AppSettingRow {
  key: string;
  value: string;
  updated_at: number;
}

export interface ProgressRow {
  user_id: string;
  book_id: string;
  location: string | null;
  location_type: "page" | "cfi";
  page: number | null;
  percentage: number;
  device: string | null;
  client_updated_at: number | null;
  last_read_at: number;
  updated_at: number;
}

export interface ReadingSessionRow {
  id: string;
  user_id: string;
  book_id: string;
  started_at: number;
  ended_at: number;
  duration_ms: number;
  pages_read: number | null;
  created_at: number;
}

export interface BookmarkRow {
  id: string;
  user_id: string;
  book_id: string;
  location: string;
  location_type: "page" | "cfi";
  page: number | null;
  label: string | null;
  note: string | null;
  color: string | null;
  created_at: number;
  updated_at: number;
}

export interface AnnotationRow {
  id: string;
  user_id: string;
  book_id: string;
  kind: "highlight" | "note";
  location: string;
  end_location: string | null;
  location_type: "page" | "cfi";
  page: number | null;
  selected_text: string | null;
  note: string | null;
  color: string | null;
  rects: string | null;
  created_at: number;
  updated_at: number;
}

export interface ShareLinkRow {
  id: string;
  token: string;
  book_id: string;
  created_by: string | null;
  expires_at: number;
  max_downloads: number | null;
  download_count: number;
  last_accessed_at: number | null;
  revoked_at: number | null;
  recipient_email: string | null;
  message: string | null;
  created_at: number;
}

export interface MetadataCacheRow {
  cache_key: string;
  provider: MetadataProviderName | "merged";
  payload: string;
  expires_at: number;
  created_at: number;
}

export interface SessionRow {
  id: string;
  user_id: string;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  revoked_at: number | null;
  user_agent: string | null;
  ip_hash: string | null;
}

/** Hono request context bound to the Worker environment and auth variables. */
export type AppContext = Context<AppEnv>;
