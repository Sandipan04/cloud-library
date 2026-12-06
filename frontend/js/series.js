/**
 * series.js — the `#/series` overview and `#/series/:name` detail page.
 *
 * The overview renders one card per series with a fanned, three-layer cover
 * stack (from `coverBookIds`), progress and a "Read Next" shortcut. The detail
 * page lists the series' books ordered by `series_index` and reuses the shared
 * `book-card` styles via `book-cards.js`.
 *
 * Both renderers return `{ destroy }` so the router can abort in-flight loads.
 */

import { booksApi, seriesApi } from "./api.js";
import { bindBookGrid, bindCoverFallbacks, bookGridMarkup } from "./book-cards.js";
import { icon } from "./icons.js";
import { escapeHtml, gradientFor } from "./ui.js";

const PER_PAGE = 100;

/* ------------------------------------------------------------------------- */
/* Shared helpers                                                            */
/* ------------------------------------------------------------------------- */

function normalizeSeriesList(payload) {
  const data = payload?.data;
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.series)) return data.series;
  return [];
}

function normalizeBooks(payload) {
  return Array.isArray(payload?.data) ? payload.data : [];
}

function isFinished(book) {
  if (book?.progress?.finished === true) return true;
  const pct = Number(book?.progress?.percentage ?? 0);
  return Number.isFinite(pct) && pct >= 100;
}

function percent(read, total) {
  if (!total) return 0;
  return Math.min(100, Math.max(0, Math.round((read / total) * 100)));
}

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function skeletonGrid(count = 8, modifier = "") {
  return `<div class="series-grid ${modifier}">
    ${Array.from(
      { length: count },
      () => `
      <div class="series-card" aria-hidden="true">
        <div class="skeleton-cover"></div>
        <div class="skeleton-line" style="width:75%"></div>
        <div class="skeleton-line skeleton-line--short" style="width:45%"></div>
      </div>`,
    ).join("")}
  </div>`;
}

/* ------------------------------------------------------------------------- */
/* Series overview                                                           */
/* ------------------------------------------------------------------------- */

function coverLayersMarkup(series) {
  const name = String(series?.name || "");
  const ids = Array.isArray(series?.coverBookIds) ? series.coverBookIds.slice(0, 3) : [];

  if (ids.length === 0) {
    const gradient = gradientFor(`series|${name}`);
    return `
      <span class="series-stack-layer series-stack-layer--empty"
        style="--grad-start:${gradient.start};--grad-end:${gradient.end}">
        ${icon("layers", 28)}
      </span>`;
  }

  return ids
    .map((id, index) => {
      const gradient = gradientFor(`series|${name}|${index}`);
      return `
        <span class="series-stack-layer"
          style="--grad-start:${gradient.start};--grad-end:${gradient.end}">
          <img src="/api/books/${encodeURIComponent(id)}/cover" alt="" loading="lazy"
            data-series-cover>
        </span>`;
    })
    .join("");
}

function seriesCardMarkup(series) {
  const name = String(series?.name || "Untitled series");
  const count = Number(series?.count) || 0;
  const readCount = Number(series?.readCount) || 0;
  const pct = percent(readCount, count);
  const href = `#/series/${encodeURIComponent(name)}`;
  const nextBookId = series?.nextBookId || "";

  const nextAction = nextBookId
    ? `<a class="btn btn--primary btn--sm" href="reader.html?id=${encodeURIComponent(nextBookId)}">
         ${icon("bookOpen", 14)} Read Next
       </a>`
    : `<span class="btn btn--secondary btn--sm is-disabled" aria-disabled="true">
         ${icon("check", 14)} All read
       </span>`;

  return `
    <article class="series-card" data-series-name="${escapeHtml(name)}">
      <a class="series-card-cover" href="${href}" aria-label="Open ${escapeHtml(name)}">
        <span class="series-stack">${coverLayersMarkup(series)}</span>
      </a>
      <div class="series-card-body">
        <a class="series-card-title" href="${href}" title="${escapeHtml(name)}">${escapeHtml(name)}</a>
        <div class="series-card-meta">
          ${plural(count, "book")} · ${readCount} read
        </div>
        <div class="series-progress" role="progressbar" aria-label="Reading progress"
          aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}">
          <span style="width:${pct}%"></span>
        </div>
        <div class="series-card-actions">
          ${nextAction}
          <a class="btn btn--ghost btn--sm" href="${href}">View series</a>
        </div>
      </div>
    </article>`;
}

export function renderSeries(container) {
  const controller = new AbortController();
  let destroyed = false;

  container.innerHTML = `
    <div class="library-page series-page">
      <div class="library-page-header">
        <div class="page-header-main">
          <div class="page-breadcrumb">Library</div>
          <h1 class="page-title">Series <span class="page-count" data-count></span></h1>
          <div class="page-subtitle">Every series in your library, grouped and ready to continue.</div>
        </div>
      </div>
      <div data-series-body>
        ${skeletonGrid()}
      </div>
    </div>`;

  const bodyEl = container.querySelector("[data-series-body]");
  const countEl = container.querySelector("[data-count]");

  load();

  async function load() {
    try {
      const response = await seriesApi.list({ signal: controller.signal });
      if (destroyed) return;
      renderList(normalizeSeriesList(response));
    } catch (error) {
      if (destroyed || error?.name === "AbortError") return;
      showError(error);
    }
  }

  function renderList(list) {
    countEl.textContent = String(list.length);

    if (list.length === 0) {
      bodyEl.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">${icon("layers", 26)}</div>
          <div class="empty-state-title">No series yet</div>
          <div class="empty-state-desc">Books that share a series name will appear here automatically.</div>
          <a class="btn btn--secondary" href="#/books">${icon("bookOpen", 16)} Browse all books</a>
        </div>`;
      return;
    }

    bodyEl.innerHTML = `<div class="series-grid">${list.map(seriesCardMarkup).join("")}</div>`;
    bindSeriesCovers(bodyEl);
  }

  function bindSeriesCovers(scope) {
    scope.querySelectorAll("img[data-series-cover]").forEach((img) => {
      if (img.complete && img.naturalWidth === 0) {
        img.remove();
        return;
      }
      img.addEventListener("error", () => img.remove(), { once: true });
    });
  }

  function showError(error) {
    countEl.textContent = "";
    bodyEl.innerHTML = `
      <div class="error-state">
        <div class="empty-state-icon">${icon("alert", 26)}</div>
        <div class="empty-state-title">Couldn’t load your series</div>
        <div class="empty-state-desc">${escapeHtml(error?.message || "Please try again.")}</div>
        <button type="button" class="btn btn--secondary" data-retry>${icon("refresh", 16)} Retry</button>
      </div>`;
    bodyEl.querySelector("[data-retry]")?.addEventListener("click", () => {
      bodyEl.innerHTML = skeletonGrid();
      load();
    });
  }

  return {
    destroy() {
      destroyed = true;
      controller.abort();
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Series detail                                                             */
/* ------------------------------------------------------------------------- */

export function renderSeriesDetail(container, seriesName) {
  const name = String(seriesName || "").trim();
  const controller = new AbortController();
  let destroyed = false;

  let summary = null;
  let books = [];
  let page = 0;
  let hasMore = false;
  let loading = false;

  container.innerHTML = `
    <div class="library-page series-detail-page">
      <div class="library-page-header">
        <div class="page-header-main">
          <a class="page-breadcrumb" href="#/series">← All series</a>
          <h1 class="page-title">${escapeHtml(name || "Series")} <span class="page-count" data-count></span></h1>
          <div class="page-subtitle" data-subtitle>Loading…</div>
        </div>
        <div class="page-actions" data-actions></div>
      </div>
      <div data-series-detail-body>${skeletonGrid(10)}</div>
    </div>`;

  const bodyEl = container.querySelector("[data-series-detail-body]");
  const countEl = container.querySelector("[data-count]");
  const subtitleEl = container.querySelector("[data-subtitle]");
  const actionsEl = container.querySelector("[data-actions]");

  // Delegated once; subsequent renders only need fresh cover listeners.
  bindBookGrid(bodyEl, { onChanged: () => load({ reset: true }) });

  load({ reset: true });

  async function load({ reset }) {
    if (loading) return;
    loading = true;
    try {
      if (reset) {
        page = 0;
        books = [];
        bodyEl.innerHTML = skeletonGrid(10);
        subtitleEl.textContent = "Loading…";
        actionsEl.innerHTML = "";
      }

      const nextPage = page + 1;
      const [summaryResponse, booksResponse] = await Promise.all([
        // A failing summary must not block the book list.
        reset
          ? seriesApi.list({ signal: controller.signal }).catch(() => ({ data: [] }))
          : Promise.resolve(null),
        booksApi.list(
          { series: name, sort: "series_index", page: nextPage, per_page: PER_PAGE },
          { signal: controller.signal },
        ),
      ]);
      if (destroyed) return;

      if (reset) {
        const list = normalizeSeriesList(summaryResponse);
        summary = list.find((item) => String(item.name || "").toLowerCase() === name.toLowerCase()) || null;
      }

      const incoming = normalizeBooks(booksResponse);
      books = reset ? incoming : books.concat(incoming);
      page = nextPage;
      hasMore = Boolean(booksResponse?.pagination?.hasMore);

      render();
    } catch (error) {
      if (destroyed || error?.name === "AbortError") return;
      showError(error);
    } finally {
      loading = false;
    }
  }

  function derivedState() {
    const count = Number(summary?.count ?? books.length) || 0;
    const readCount =
      Number(summary?.readCount ?? books.filter(isFinished).length) || 0;
    const nextBookId =
      summary?.nextBookId ||
      (books.find((book) => !isFinished(book))?.id ?? null);
    return { count, readCount, nextBookId };
  }

  function render() {
    const { count, readCount, nextBookId } = derivedState();
    const pct = percent(readCount, count);

    countEl.textContent = String(count);
    subtitleEl.textContent = `${readCount} of ${plural(count, "book")} read · ${pct}% complete`;
    actionsEl.innerHTML = nextBookId
      ? `<a class="btn btn--primary" href="reader.html?id=${encodeURIComponent(nextBookId)}">
           ${icon("bookOpen", 16)} Read Next
         </a>`
      : `<span class="btn btn--secondary is-disabled" aria-disabled="true">
           ${icon("check", 16)} All read
         </span>`;

    if (books.length === 0) {
      bodyEl.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">${icon("bookOpen", 26)}</div>
          <div class="empty-state-title">No books in this series</div>
          <div class="empty-state-desc">The series “${escapeHtml(name)}” has no books right now.</div>
          <a class="btn btn--secondary" href="#/series">${icon("arrowLeft", 16)} Back to series</a>
        </div>`;
      return;
    }

    bodyEl.innerHTML = `
      ${bookGridMarkup(books, { showSeries: false })}
      ${
        hasMore
          ? `<div class="load-more-row">
               <button type="button" class="btn btn--secondary" data-load-more>
                 ${icon("chevronDown", 16)} Load more
               </button>
             </div>`
          : ""
      }`;

    bindCoverFallbacks(bodyEl);
    bodyEl.querySelector("[data-load-more]")?.addEventListener("click", () => {
      load({ reset: false });
    });
  }

  function showError(error) {
    countEl.textContent = "";
    subtitleEl.textContent = "";
    actionsEl.innerHTML = "";
    bodyEl.innerHTML = `
      <div class="error-state">
        <div class="empty-state-icon">${icon("alert", 26)}</div>
        <div class="empty-state-title">Couldn’t load this series</div>
        <div class="empty-state-desc">${escapeHtml(error?.message || "Please try again.")}</div>
        <button type="button" class="btn btn--secondary" data-retry>${icon("refresh", 16)} Retry</button>
        <a class="btn btn--ghost" href="#/series">${icon("arrowLeft", 16)} All series</a>
      </div>`;
    bodyEl.querySelector("[data-retry]")?.addEventListener("click", () => load({ reset: true }));
  }

  return {
    destroy() {
      destroyed = true;
      controller.abort();
    },
  };
}
