/**
 * stats.js — the `#/stats` reading statistics page.
 *
 * Fetches `GET /api/stats?range=&tzOffset=` and renders KPI cards plus
 * lightweight, dependency-free visualisations: CSS bar lists for By Format and
 * By Library, an SVG donut for By Status, and a pure-CSS daily activity chart
 * from `sessionsPerDay`.
 *
 * `renderStats(container)` returns `{ destroy }` for the router.
 */

import { statsApi } from "./api.js";
import { icon } from "./icons.js";
import { escapeHtml } from "./ui.js";

const RANGE_KEY = "cloud-library:stats-range";
const RANGES = [
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
  { value: "90d", label: "90d" },
  { value: "1y", label: "1y" },
  { value: "all", label: "All" },
];
const CHART_COLORS = 6;

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

function readRange() {
  try {
    const stored = localStorage.getItem(RANGE_KEY);
    if (RANGES.some((item) => item.value === stored)) return stored;
  } catch {
    /* localStorage can be unavailable; fall back to the default. */
  }
  return "30d";
}

function writeRange(range) {
  try {
    localStorage.setItem(RANGE_KEY, range);
  } catch {
    /* ignore */
  }
}

/** Coerce heterogeneous breakdown shapes into `[{ label, value }]`, sorted desc. */
function toEntries(input) {
  const entries = [];

  const push = (label, rawValue) => {
    const value = Number(rawValue);
    entries.push({ label: String(label ?? "Other"), value: Number.isFinite(value) ? value : 0 });
  };

  if (Array.isArray(input)) {
    for (const item of input) {
      if (Array.isArray(item)) {
        push(item[0], item[1]);
      } else if (item && typeof item === "object") {
        const label =
          item.label ?? item.format ?? item.name ?? item.libraryName ?? item.library ??
          item.status ?? item.key ?? "Other";
        push(label, item.count ?? item.value ?? item.total ?? item.books ?? 0);
      } else {
        push(item, 0);
      }
    }
  } else if (input && typeof input === "object") {
    for (const [key, value] of Object.entries(input)) {
      if (value && typeof value === "object") {
        push(key, value.count ?? value.value ?? value.total ?? 0);
      } else {
        push(key, value);
      }
    }
  }

  return entries.sort((a, b) => b.value - a.value);
}

function formatDuration(minutes) {
  const total = Math.round(Number(minutes) || 0);
  if (total < 60) return `${total}m`;
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

function shortDate(value) {
  if (!value) return "";
  const text = String(value);
  const date = new Date(text.length === 10 ? `${text}T00:00:00` : text);
  if (Number.isNaN(date.getTime())) return text;
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function titleCase(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/_/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

/* ------------------------------------------------------------------------- */
/* Renderer                                                                  */
/* ------------------------------------------------------------------------- */

export function renderStats(container) {
  const controller = new AbortController();
  let destroyed = false;
  let range = readRange();
  let data = null;

  container.innerHTML = `
    <div class="stats-page">
      <header class="stats-header">
        <div class="home-header-main">
          <h1 class="page-title">Stats</h1>
          <div class="page-subtitle">Your reading, measured over time.</div>
        </div>
        <div class="segmented" role="group" aria-label="Date range">
          ${RANGES.map(
            (item) => `
            <button type="button" data-range="${item.value}"
              aria-pressed="${item.value === range ? "true" : "false"}">${item.label}</button>`,
          ).join("")}
        </div>
      </header>
      <div data-stats-body></div>
    </div>`;

  const bodyEl = container.querySelector("[data-stats-body]");

  container.querySelectorAll("[data-range]").forEach((button) => {
    button.addEventListener("click", () => {
      const next = button.dataset.range;
      if (next === range) return;
      range = next;
      writeRange(range);
      container.querySelectorAll("[data-range]").forEach((item) => {
        item.setAttribute("aria-pressed", item.dataset.range === range ? "true" : "false");
      });
      load();
    });
  });

  showSkeleton();
  load();

  async function load() {
    try {
      const response = await statsApi.get({
        range,
        tzOffset: new Date().getTimezoneOffset(),
        signal: controller.signal,
      });
      if (destroyed) return;
      data = response?.data || {};
      renderBody();
    } catch (error) {
      if (destroyed || error?.name === "AbortError") return;
      showError(error);
    }
  }

  /* ---- Skeleton / error ------------------------------------------------- */

  function showSkeleton() {
    bodyEl.innerHTML = `
      <div class="stats-kpi-grid">
        ${Array.from({ length: 4 }, () => `<div class="stat-card"><div class="skeleton-line" style="width:60%;margin:0"></div><div class="skeleton-line" style="width:40%;height:20px"></div></div>`).join("")}
      </div>
      <div class="stats-panels">
        ${Array.from({ length: 3 }, () => `<div class="stats-panel"><div class="skeleton-line" style="width:80px;margin:0 0 16px"></div><div class="skeleton-line" style="width:100%"></div><div class="skeleton-line" style="width:90%"></div><div class="skeleton-line" style="width:70%"></div></div>`).join("")}
        <div class="stats-panel stats-panel--wide"><div class="skeleton-line" style="width:140px;margin:0 0 16px"></div><div class="skeleton-line" style="width:100%;height:120px;border-radius:8px"></div></div>
      </div>`;
  }

  function showError(error) {
    bodyEl.innerHTML = `
      <div class="error-state">
        <div class="empty-state-icon">${icon("alert", 26)}</div>
        <div class="empty-state-title">Couldn’t load your stats</div>
        <div class="empty-state-desc">${escapeHtml(error?.message || "Please try again.")}</div>
        <button type="button" class="btn btn--secondary" data-retry>${icon("refresh", 16)} Retry</button>
      </div>`;
    bodyEl.querySelector("[data-retry]")?.addEventListener("click", () => {
      showSkeleton();
      load();
    });
  }

  /* ---- Body ------------------------------------------------------------- */

  function renderBody() {
    const totals = data?.totals || {};
    const byFormat = toEntries(data?.byFormat);
    const byLibrary = toEntries(data?.byLibrary);
    const byStatus = toEntries(data?.byStatus);
    const sessionsPerDay = Array.isArray(data?.sessionsPerDay) ? data.sessionsPerDay : [];

    bodyEl.innerHTML = `
      <div class="stats-kpi-grid">
        ${kpiCard({ label: "Total books", value: formatNumber(totals.totalBooks), iconName: "library" })}
        ${kpiCard({ label: "Finished this year", value: formatNumber(totals.finishedThisYear), iconName: "check" })}
        ${kpiCard({
          label: "Minutes read",
          value: formatDuration(totals.minutesRead),
          iconName: "clock",
          sub: `${formatNumber(totals.sessionsCount)} sessions`,
        })}
        ${kpiCard({
          label: "Current streak",
          value: `${formatNumber(totals.currentStreakDays)}d`,
          iconName: "star",
          sub: `Longest ${formatNumber(totals.longestStreakDays)}d`,
        })}
      </div>

      <div class="stats-panels">
        <section class="stats-panel">
          <div class="stats-panel-title">By Format <span>${byFormat.length} formats</span></div>
          ${barList(byFormat, (label) => String(label).toUpperCase())}
        </section>

        <section class="stats-panel">
          <div class="stats-panel-title">By Library <span>${byLibrary.length} libraries</span></div>
          ${barList(byLibrary, titleCase)}
        </section>

        <section class="stats-panel">
          <div class="stats-panel-title">By Status</div>
          ${donut(byStatus)}
        </section>

        <section class="stats-panel stats-panel--wide">
          <div class="stats-panel-title">Daily Reading Activity <span>${rangeLabel()}</span></div>
          ${activityChart(sessionsPerDay)}
        </section>
      </div>`;
  }

  function kpiCard({ label, value, sub = "", iconName }) {
    return `
      <div class="stat-card stats-kpi">
        <span class="stats-kpi-icon">${icon(iconName, 18)}</span>
        <span class="stats-kpi-body">
          <span class="stat-label">${escapeHtml(label)}</span>
          <span class="stat-value">${escapeHtml(value)}</span>
          ${sub ? `<span class="stat-sub">${escapeHtml(sub)}</span>` : ""}
        </span>
      </div>`;
  }

  function barList(entries, transform) {
    if (!entries.length || entries.every((entry) => entry.value <= 0)) {
      return `<div class="stats-empty">No data for this range.</div>`;
    }
    const max = Math.max(...entries.map((entry) => entry.value), 1);
    return `
      <div class="stats-bar-list">
        ${entries
          .map((entry, index) => {
            const width = Math.max(3, (entry.value / max) * 100);
            const color = `var(--chart-${(index % CHART_COLORS) + 1})`;
            return `
            <div class="stats-bar-row">
              <span class="stats-bar-label" title="${escapeHtml(transform(entry.label))}">${escapeHtml(transform(entry.label))}</span>
              <span class="stats-bar-track">
                <span class="stats-bar-fill" style="width:${width.toFixed(1)}%;--bar-color:${color}"></span>
              </span>
              <span class="stats-bar-value">${formatNumber(entry.value)}</span>
            </div>`;
          })
          .join("")}
      </div>`;
  }

  function donut(entries) {
    const filtered = entries.filter((entry) => entry.value > 0);
    const total = filtered.reduce((sum, entry) => sum + entry.value, 0);
    if (!total) return `<div class="stats-empty">No data for this range.</div>`;

    const radius = 52;
    const circumference = 2 * Math.PI * radius;
    let offset = 0;
    const segments = filtered
      .map((entry, index) => {
        const fraction = entry.value / total;
        const dash = fraction * circumference;
        const color = `var(--chart-${(index % CHART_COLORS) + 1})`;
        const segment = `<circle cx="66" cy="66" r="${radius}" stroke="${color}"
          stroke-dasharray="${dash.toFixed(2)} ${(circumference - dash).toFixed(2)}"
          stroke-dashoffset="${(-offset).toFixed(2)}"
          transform="rotate(-90 66 66)"><title>${escapeHtml(titleCase(entry.label))}: ${formatNumber(entry.value)}</title></circle>`;
        offset += dash;
        return segment;
      })
      .join("");

    const legend = filtered
      .map((entry, index) => {
        const color = `var(--chart-${(index % CHART_COLORS) + 1})`;
        return `
          <div class="stats-legend-item">
            <span class="stats-legend-swatch" style="background:${color}"></span>
            <span class="stats-legend-label">${escapeHtml(titleCase(entry.label))}</span>
            <span class="stats-legend-value">${formatNumber(entry.value)}</span>
          </div>`;
      })
      .join("");

    return `
      <div class="stats-donut-wrap">
        <svg class="stats-donut" viewBox="0 0 132 132" role="img" aria-label="Books by status">
          <circle cx="66" cy="66" r="${radius}" stroke="color-mix(in srgb, var(--color-text) 8%, transparent)"></circle>
          ${segments}
          <text x="66" y="64" text-anchor="middle" class="stats-donut-center">${formatNumber(total)}</text>
          <text x="66" y="80" text-anchor="middle" class="stats-donut-center-sub">books</text>
        </svg>
        <div class="stats-legend">${legend}</div>
      </div>`;
  }

  function activityChart(days) {
    const clean = days
      .map((day) => ({
        date: day?.date || "",
        minutes: Number(day?.minutes) || 0,
        sessions: Number(day?.sessions) || 0,
      }))
      .filter((day) => day.date);

    if (!clean.length) return `<div class="stats-empty">No reading sessions in this range.</div>`;

    // Keep the chart readable: bucket long ranges down to ~60 columns.
    let series = clean;
    if (clean.length > 60) {
      const bucketSize = Math.ceil(clean.length / 60);
      series = [];
      for (let i = 0; i < clean.length; i += bucketSize) {
        const chunk = clean.slice(i, i + bucketSize);
        series.push({
          date: chunk[0].date,
          endDate: chunk[chunk.length - 1].date,
          minutes: chunk.reduce((sum, day) => sum + day.minutes, 0),
          sessions: chunk.reduce((sum, day) => sum + day.sessions, 0),
        });
      }
    }

    const max = Math.max(...series.map((day) => day.minutes), 1);
    const totalMinutes = series.reduce((sum, day) => sum + day.minutes, 0);
    const totalSessions = series.reduce((sum, day) => sum + day.sessions, 0);

    const bars = series
      .map((day) => {
        const height = day.minutes > 0 ? Math.max(4, (day.minutes / max) * 100) : 2;
        const label = day.endDate
          ? `${shortDate(day.date)} – ${shortDate(day.endDate)}`
          : shortDate(day.date);
        const tooltip = `${label} · ${day.minutes} min · ${day.sessions} sessions`;
        return `
          <div class="stats-activity-col" title="${escapeHtml(tooltip)}">
            <div class="stats-activity-bar${day.minutes > 0 ? "" : " is-empty"}" style="height:${height.toFixed(1)}%"></div>
          </div>`;
      })
      .join("");

    const first = series[0];
    const last = series[series.length - 1];
    return `
      <div class="stats-activity">
        <div class="stats-activity-bars">${bars}</div>
        <div class="stats-activity-caption">
          <span>${escapeHtml(shortDate(first.date))} → ${escapeHtml(shortDate(last.endDate || last.date))}</span>
          <span>${formatDuration(totalMinutes)} · ${formatNumber(totalSessions)} sessions</span>
        </div>
      </div>`;
  }

  function rangeLabel() {
    const found = RANGES.find((item) => item.value === range);
    return found ? `Last ${found.label}` : "";
  }

  return {
    destroy() {
      destroyed = true;
      controller.abort();
    },
  };
}

function formatNumber(value) {
  return (Number(value) || 0).toLocaleString();
}
