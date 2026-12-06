/** Per-user preferences and global (admin-managed) settings. */

import type {
  AdminSettingsDto,
  AppSettingRow,
  DashboardLayout,
  Env,
  ReaderSettings,
  ShellTheme,
  UserPreferenceRow,
  UserSettingsDto,
} from "../types";
import { iso } from "./response";

export const DEFAULT_READER_SETTINGS: ReaderSettings = {
  theme: "light",
  fontSize: 100,
  lineHeight: 1.6,
  fontFamily: "publisher",
  pageFlow: "paginated",
  spread: "auto",
  zoom: 1,
  fitMode: "width",
  sidebarTab: "contents",
  sidebarWidth: 300,
  sidebarOpen: true,
};

const SHELL_THEMES: readonly ShellTheme[] = ["light", "dark", "system"];

/** Known home-dashboard sections; unknown ids are dropped on save/read. */
export const DASHBOARD_SECTION_IDS = [
  "continueReading",
  "recentlyAdded",
  "discover",
  "libraries",
] as const;

const DASHBOARD_SECTION_SET = new Set<string>(DASHBOARD_SECTION_IDS);

/** Default scroller order for users who have never customised the dashboard. */
export const DEFAULT_DASHBOARD_LAYOUT: DashboardLayout = {
  order: [...DASHBOARD_SECTION_IDS],
  hidden: [],
};

function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed === null || typeof parsed !== "object" ? fallback : (parsed as T);
  } catch {
    return fallback;
  }
}

function normalizeSectionList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Coerce arbitrary stored JSON into a complete, valid dashboard layout.
 * Missing sections are appended in their default order so future sections keep
 * working without a migration.
 */
export function normalizeDashboardLayout(value: unknown): DashboardLayout {
  const source =
    value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const requested = normalizeSectionList(source.order).filter((id) =>
    DASHBOARD_SECTION_SET.has(id),
  );
  const order = [...requested];
  for (const id of DASHBOARD_SECTION_IDS) {
    if (!order.includes(id)) order.push(id);
  }
  const hidden = normalizeSectionList(source.hidden).filter((id) =>
    DASHBOARD_SECTION_SET.has(id),
  );
  return { order, hidden };
}

function parseUiSettings(value: string | null | undefined): Record<string, unknown> {
  return parseJson<Record<string, unknown>>(value, {});
}

function buildUserSettings(row: UserPreferenceRow | null): UserSettingsDto {
  if (!row) {
    return {
      theme: "system",
      reader: { ...DEFAULT_READER_SETTINGS },
      dashboard: normalizeDashboardLayout(undefined),
      updatedAt: new Date().toISOString(),
    };
  }
  const reader = parseJson<Partial<ReaderSettings>>(row.reader_settings, {});
  const ui = parseUiSettings(row.ui_settings);
  const theme = SHELL_THEMES.includes(ui.theme as ShellTheme)
    ? (ui.theme as ShellTheme)
    : "system";
  return {
    theme,
    reader: { ...DEFAULT_READER_SETTINGS, ...reader },
    dashboard: normalizeDashboardLayout(ui.dashboard),
    updatedAt: iso(row.updated_at) as string,
  };
}

export async function loadUserSettings(
  env: Env,
  userId: string,
): Promise<UserSettingsDto> {
  const row = await env.DB.prepare(
    "SELECT user_id, reader_settings, ui_settings, updated_at FROM user_preferences WHERE user_id = ?",
  )
    .bind(userId)
    .first<UserPreferenceRow>();
  return buildUserSettings(row);
}

export interface UserSettingsPatch {
  theme?: ShellTheme;
  reader?: Partial<ReaderSettings>;
  ui?: {
    dashboard?: { order?: string[]; hidden?: string[] };
  };
}

export async function updateUserSettings(
  env: Env,
  userId: string,
  patch: UserSettingsPatch,
): Promise<UserSettingsDto> {
  const existing = await env.DB.prepare(
    "SELECT user_id, reader_settings, ui_settings, updated_at FROM user_preferences WHERE user_id = ?",
  )
    .bind(userId)
    .first<UserPreferenceRow>();

  const currentReader = parseJson<Partial<ReaderSettings>>(
    existing?.reader_settings,
    {},
  );
  const currentUi = parseUiSettings(existing?.ui_settings);
  const reader = { ...DEFAULT_READER_SETTINGS, ...currentReader, ...patch.reader };

  const currentTheme = SHELL_THEMES.includes(currentUi.theme as ShellTheme)
    ? (currentUi.theme as ShellTheme)
    : "system";
  const theme = patch.theme ?? currentTheme;

  // Merge a partial dashboard patch over the stored layout, then normalize so
  // the persisted JSON is always complete and valid.
  const currentDashboard = normalizeDashboardLayout(currentUi.dashboard);
  const dashboardPatch = patch.ui?.dashboard;
  const dashboard = dashboardPatch
    ? normalizeDashboardLayout({
        order: dashboardPatch.order ?? currentDashboard.order,
        hidden: dashboardPatch.hidden ?? currentDashboard.hidden,
      })
    : currentDashboard;

  // Preserve any unrelated ui_settings keys (e.g. future preferences).
  const uiSettings = { ...currentUi, theme, dashboard };
  const now = Date.now();

  await env.DB.prepare(
    `INSERT INTO user_preferences (user_id, reader_settings, ui_settings, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       reader_settings = excluded.reader_settings,
       ui_settings = excluded.ui_settings,
       updated_at = excluded.updated_at`,
  )
    .bind(userId, JSON.stringify(reader), JSON.stringify(uiSettings), now)
    .run();

  return loadUserSettings(env, userId);
}

/* ------------------------------------------------------------------------- */
/* Global settings                                                           */
/* ------------------------------------------------------------------------- */

interface AppSettingsMap {
  values: Record<string, unknown>;
  updatedAt: number;
}

async function loadAppSettingsMap(env: Env): Promise<AppSettingsMap> {
  const rows = await env.DB.prepare(
    "SELECT key, value, updated_at FROM app_settings",
  ).all<AppSettingRow>();
  const values: Record<string, unknown> = {};
  let updatedAt = 0;
  for (const row of rows.results) {
    values[row.key] = parseJson<unknown>(row.value, null);
    if (row.updated_at > updatedAt) updatedAt = row.updated_at;
  }
  return { values, updatedAt };
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

export async function loadAdminSettings(env: Env): Promise<AdminSettingsDto> {
  const { values, updatedAt } = await loadAppSettingsMap(env);
  const providers = (values["metadata.providers"] ?? {}) as Record<string, unknown>;
  const relay = (values["email.relay"] ?? {}) as Record<string, unknown>;

  return {
    library: {
      name: asString(values["library.name"], "Cloud Library"),
    },
    metadataProviders: {
      googleBooks: asBoolean(providers.google_books, true),
      openLibrary: asBoolean(providers.open_library, true),
      hardcover: asBoolean(providers.hardcover, true),
    },
    emailRelay: {
      enabled: asBoolean(relay.enabled, false),
      fromName: asString(relay.from_name, "Cloud Library"),
      webhookConfigured: Boolean(env.EMAIL_WEBHOOK_URL),
    },
    sharing: {
      defaultExpiryDays: asNumber(values["sharing.default_expiry_days"], 7),
      maxExpiryDays: asNumber(values["sharing.max_expiry_days"], 90),
    },
    uploads: {
      bulkMaxFiles: asNumber(values["uploads.bulk_max_files"], 50),
    },
    updatedAt: updatedAt ? (iso(updatedAt) as string) : new Date().toISOString(),
  };
}

export interface AdminSettingsPatch {
  library?: { name?: string };
  metadataProviders?: Partial<AdminSettingsDto["metadataProviders"]>;
  emailRelay?: { enabled?: boolean; fromName?: string };
  sharing?: { defaultExpiryDays?: number; maxExpiryDays?: number };
  uploads?: { bulkMaxFiles?: number };
}

export async function updateAdminSettings(
  env: Env,
  adminId: string,
  patch: AdminSettingsPatch,
): Promise<AdminSettingsDto> {
  const current = await loadAdminSettings(env);
  const now = Date.now();

  const libraryName = patch.library?.name ?? current.library.name;
  const providers = {
    google_books: patch.metadataProviders?.googleBooks ?? current.metadataProviders.googleBooks,
    open_library: patch.metadataProviders?.openLibrary ?? current.metadataProviders.openLibrary,
    hardcover: patch.metadataProviders?.hardcover ?? current.metadataProviders.hardcover,
  };
  const relay = {
    enabled: patch.emailRelay?.enabled ?? current.emailRelay.enabled,
    from_name: patch.emailRelay?.fromName ?? current.emailRelay.fromName,
  };
  const defaultExpiryDays =
    patch.sharing?.defaultExpiryDays ?? current.sharing.defaultExpiryDays;
  const maxExpiryDays = patch.sharing?.maxExpiryDays ?? current.sharing.maxExpiryDays;
  const bulkMaxFiles = patch.uploads?.bulkMaxFiles ?? current.uploads.bulkMaxFiles;

  if (defaultExpiryDays > maxExpiryDays) {
    throw new Error("DEFAULT_EXPIRY_EXCEEDS_MAX");
  }
  if (relay.enabled && !env.EMAIL_WEBHOOK_URL) {
    throw new Error("EMAIL_RELAY_NOT_CONFIGURED");
  }

  const entries: Array<[string, unknown]> = [
    ["library.name", libraryName],
    ["metadata.providers", providers],
    ["email.relay", relay],
    ["sharing.default_expiry_days", defaultExpiryDays],
    ["sharing.max_expiry_days", maxExpiryDays],
    ["uploads.bulk_max_files", bulkMaxFiles],
  ];

  const statements = entries.map(([key, value]) =>
    env.DB.prepare(
      `INSERT INTO app_settings (key, value, updated_by, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
    ).bind(key, JSON.stringify(value), adminId, now),
  );

  await env.DB.batch(statements);
  return loadAdminSettings(env);
}
