/**
 * home.js — the `#/` Home dashboard.
 *
 * Renders Grimmory-style horizontal scrollers (Continue Reading, Recently Added,
 * Discover), the Your Libraries grid, and a Reading Snapshot strip, all from a
 * single `GET /api/dashboard` payload. Row visibility and ordering are
 * user-configurable and persisted to `settings.ui.dashboard`.
 *
 * `renderHome(container)` returns `{ destroy }` so the router can abort any
 * in-flight fetch and detach listeners when the route changes.
 */

import { dashboardApi, settingsApi } from "./api.js";
import { openBookDetail } from "./book-detail.js";
import { icon } from "./icons.js";
import { state } from "./store.js";
import {
  coverFallbackHtml,
  escapeHtml,
  openModal,
  requestSlice3b,
  toast,
} from "./ui.js";

/** The three default scroller rows, in canonical order. */
const SCROLLERS = [
  {
    key: "continueReading",
    title: "Continue Reading",
    sub: "Pick up where you left off",
  },
  { key: "recentlyAdded", title: "Recently Added", sub: "Newest in your library" },
  { key: "discover", title: "Discover Something New", sub: "Fresh picks from your collection" },
];

const SCROLLER_KEYS = SCROLLERS.map((row) => row.key);
const SCROLLER_BY_KEY = new Map(SCROLLERS.map((row) => [row.key, row]));

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

function formatCount(value) {
  const number = Number(value) || 0;
  return number.toLocaleString();
}

/** Normalize a persisted layout, dropping unknown keys and appending missing ones. */
function normalizeLayout(layout) {
  const order = [];
  if (Array.isArray(layout?.order)) {
    for (const key of layout.order) {
      if (SCROLLER_KEYS.includes(key) && !order.includes(key)) order.push(key);
    }
  }
  for (const key of SCROLLER_KEYS) {
    if (!order.includes(key)) order.push(key);
  }
  const hidden = new Set(
    Array.isArray(layout?.hidden) ? layout.hidden.filter((key) => SCROLLER_KEYS.includes(key)) : [],
  );
  return { order, hidden };
}

function coverMarkup(book) {
  if (book?.coverUrl) {
    return `<img class="book-cover" src="${escapeHtml(book.coverUrl)}" alt="" loading="lazy">`;
  }
  return coverFallbackHtml(book || {});
}

function formatPill(book) {
  const format = String(book?.format || "").toUpperCase();
  return format ? `<div class="book-cover-badges"><span class="book-format-pill">${escapeHtml(format)}</span></div>` : "";
}

/* ------------------------------------------------------------------------- */
/* Renderer                                                                  */
/* ------------------------------------------------------------------------- */

export function renderHome(container) {
  const controller = new AbortController();
  let destroyed = false;
  let data = null;
  let layoutLoaded = false;
  let order = SCROLLER_KEYS.slice();
  let hidden = new Set();

  container.innerHTML = `
    <div class="home-page">
      <header class="home-header">
        <div class="home-header-main">
          <h1 class="page-title">Home</h1>
          <div class="home-welcome">${escapeHtml(welcomeText())}</div>
        </div>
        <div class="home-header-actions">
          <button type="button" class="btn btn--secondary btn--sm" data-customize>
            ${icon("settings", 15)} Customize
          </button>
        </div>
      </header>
      <div data-home-body></div>
    </div>`;

  const bodyEl = container.querySelector("[data-home-body]");
  container
    .querySelector("[data-customize]")
    ?.addEventListener("click", () => openCustomize());

  showSkeleton();
  load();

  /* ---- Data loading ----------------------------------------------------- */

  async function load() {
    try {
      const response = await dashboardApi.get({ signal: controller.signal });
      if (destroyed) return;
      data = response?.data || {};
      if (!layoutLoaded) {
        const normalized = normalizeLayout(data.layout);
        order = normalized.order;
        hidden = normalized.hidden;
        layoutLoaded = true;
      }
      renderBody();
    } catch (error) {
      if (destroyed || error?.name === "AbortError") return;
      showError(error);
    }
  }

  async function refresh() {
    try {
      const response = await dashboardApi.get({ signal: controller.signal });
      if (destroyed) return;
      data = response?.data || {};
      renderBody();
    } catch {
      /* silent — keep the current view on a background refresh failure */
    }
  }

  /* ---- Skeletons / errors ---------------------------------------------- */

  function showSkeleton() {
    bodyEl.innerHTML = `
      ${[0, 1].map(() => scrollerSkeleton()).join("")}
      <section class="home-section">
        <div class="home-section-head">
          <div class="skeleton-line" style="width:160px;height:15px;margin:0"></div>
        </div>
        <div class="home-scroller-track">
          ${Array.from({ length: 4 }, () => librarySkeleton()).join("")}
        </div>
      </section>`;
  }

  function scrollerSkeleton() {
    return `
      <section class="home-section">
        <div class="home-section-head">
          <div class="skeleton-line" style="width:180px;height:15px;margin:0"></div>
        </div>
        <div class="home-scroller-track">
          ${Array.from({ length: 6 }, () => cardSkeleton()).join("")}
        </div>
      </section>`;
  }

  function cardSkeleton() {
    return `
      <div class="skeleton-card">
        <div class="skeleton-cover"></div>
        <div class="skeleton-line"></div>
        <div class="skeleton-line skeleton-line--short"></div>
      </div>`;
  }

  function librarySkeleton() {
    return `
      <div class="home-library-card">
        <div class="skeleton-line" style="width:42px;height:42px;border-radius:10px;margin:0"></div>
        <div class="home-library-body">
          <div class="skeleton-line" style="width:70%;height:11px;margin:0"></div>
          <div class="skeleton-line skeleton-line--short" style="margin-top:6px"></div>
        </div>
      </div>`;
  }

  function showError(error) {
    bodyEl.innerHTML = `
      <div class="error-state">
        <div class="empty-state-icon">${icon("alert", 26)}</div>
        <div class="empty-state-title">Couldn’t load your dashboard</div>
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
    const stats = data?.stats || {};
    const totalBooks = Number(stats.totalBooks) || 0;

    const parts = [];
    if (totalBooks === 0) parts.push(emptyHero());
    parts.push(rowsMarkup());
    const libraries = Array.isArray(data?.libraries) ? data.libraries : [];
    if (libraries.length) parts.push(librariesMarkup(libraries));
    parts.push(snapshotMarkup(stats));

    bodyEl.innerHTML = parts.join("");
    bindBody();
  }

  function emptyHero() {
    return `
      <div class="empty-state">
        <div class="empty-state-icon">${icon("bookOpen", 26)}</div>
        <div class="empty-state-title">Your library is empty</div>
        <div class="empty-state-desc">Upload your first book to start building your collection.</div>
        <button type="button" class="btn btn--primary" data-upload>${icon("upload", 16)} Upload books</button>
      </div>`;
  }

  function rowsMarkup() {
    const visible = order.filter((key) => !hidden.has(key));
    const html = visible
      .map((key) => {
        const items = Array.isArray(data?.[key]) ? data[key] : [];
        // Continue Reading is omitted entirely when there's nothing to resume.
        if (key === "continueReading" && items.length === 0) return "";
        return scrollerMarkup(key, items);
      })
      .join("");
    return html;
  }

  function scrollerMarkup(key, items) {
    const config = SCROLLER_BY_KEY.get(key);
    const cards = items.length
      ? items
          .map((item) => (key === "continueReading" ? continueCard(item) : bookCard(item)))
          .join("")
      : `<div class="home-row-empty">${icon("info", 16)} Nothing here yet.</div>`;

    return `
      <section class="home-section home-scroller" data-row="${escapeHtml(key)}">
        <div class="home-section-head">
          <div class="home-section-title">
            ${escapeHtml(config.title)}
            <span class="home-section-sub">${escapeHtml(config.sub)}</span>
          </div>
        </div>
        <div class="home-scroller-wrap">
          <button type="button" class="home-scroller-btn home-scroller-btn--prev" data-scroll="-1"
            aria-label="Scroll ${escapeHtml(config.title)} left">${icon("chevronLeft", 16)}</button>
          <div class="home-scroller-track">${cards}</div>
          <button type="button" class="home-scroller-btn home-scroller-btn--next" data-scroll="1"
            aria-label="Scroll ${escapeHtml(config.title)} right">${icon("chevronRight", 16)}</button>
        </div>
      </section>`;
  }

  function continueCard(item) {
    const book = item?.book || {};
    const progress = item?.progress || book.progress || {};
    const pct = Math.max(0, Math.min(100, Math.round(Number(progress?.percentage) || 0)));
    return `
      <a class="book-card home-card home-continue-card" href="reader.html?id=${encodeURIComponent(book.id || progress.bookId || "")}"
        title="Continue ${escapeHtml(book.title || "reading")}">
        <div class="book-card-cover-wrap">
          ${coverMarkup(book)}
          ${formatPill(book)}
          <div class="book-progress"><i style="width:${pct}%"></i></div>
          <div class="home-continue-badge">${icon("bookOpen", 12)} Continue · ${pct}%</div>
        </div>
        <div class="book-meta">
          <div class="book-title">${escapeHtml(book.title || "Untitled")}</div>
          <div class="book-author">${escapeHtml((book.authors || []).join(", ") || "Unknown author")}</div>
        </div>
      </a>`;
  }

  function bookCard(book) {
    return `
      <button type="button" class="book-card home-card" data-open="${escapeHtml(book.id)}"
        title="${escapeHtml(book.title || "Untitled")}">
        <div class="book-card-cover-wrap">
          ${coverMarkup(book)}
          ${formatPill(book)}
        </div>
        <div class="book-meta">
          <div class="book-title">${escapeHtml(book.title || "Untitled")}</div>
          <div class="book-author">${escapeHtml((book.authors || []).join(", ") || "Unknown author")}</div>
        </div>
      </button>`;
  }

  function librariesMarkup(libraries) {
    return `
      <section class="home-section">
        <div class="home-section-head">
          <div class="home-section-title">Your Libraries</div>
        </div>
        <div class="home-libraries-grid">
          ${libraries.map(libraryCard).join("")}
        </div>
      </section>`;
  }

  function libraryCard(library) {
    const count = Number(library.totalBookCount ?? library.bookCount ?? 0);
    const covers = Array.isArray(library.coverUrls) ? library.coverUrls.slice(0, 4) : [];
    const tiles = Array.from({ length: 4 }, (_, index) => {
      const url = covers[index];
      if (url) {
        return `<span class="home-library-tile"><img src="${escapeHtml(url)}" alt="" loading="lazy"></span>`;
      }
      return `<span class="home-library-tile">${icon("bookOpen", 12)}</span>`;
    }).join("");

    const label = `${count} ${count === 1 ? "book" : "books"}`;
    return `
      <a class="home-library-card" href="#/library/${encodeURIComponent(library.id)}">
        <span class="home-library-icon">${icon(library.icon || "library", 20)}</span>
        <span class="home-library-body">
          <span class="home-library-name">${escapeHtml(library.name || "Library")}</span>
          <span class="home-library-count">${escapeHtml(label)}</span>
        </span>
        <span class="home-library-mosaic" aria-hidden="true">${tiles}</span>
      </a>`;
  }

  function snapshotMarkup(stats) {
    const items = [
      { value: formatCount(stats.inProgress), label: "In progress" },
      { value: formatCount(stats.finishedThisYear), label: "Finished this year" },
      { value: formatCount(stats.totalBooks), label: "Total books" },
      {
        value: formatCount(stats.currentStreakDays),
        label: "Current streak",
        sub: "day streak",
      },
    ];
    return `
      <section class="home-section">
        <div class="home-section-head">
          <div class="home-section-title">Reading Snapshot</div>
          <a class="btn btn--ghost btn--sm" href="#/stats">More stats ${icon("arrowRight", 14)}</a>
        </div>
        <div class="home-snapshot">
          ${items
            .map(
              (item) => `
            <a class="home-snapshot-item" href="#/stats">
              <span class="home-snapshot-value">${escapeHtml(item.value)}</span>
              <span class="home-snapshot-label">${escapeHtml(item.label)}</span>
              ${item.sub ? `<span class="home-snapshot-sub">${escapeHtml(item.sub)}</span>` : ""}
            </a>`,
            )
            .join("")}
        </div>
      </section>`;
  }

  /* ---- Event wiring ----------------------------------------------------- */

  function bindBody() {
    bodyEl.querySelector("[data-upload]")?.addEventListener("click", () => {
      requestSlice3b("upload", { source: "home" });
    });

    bodyEl.querySelectorAll("[data-open]").forEach((button) => {
      button.addEventListener("click", () => {
        openBookDetail(button.dataset.open, { onChanged: refresh });
      });
    });

    bodyEl.querySelectorAll(".home-scroller").forEach(bindScroller);
  }

  function bindScroller(section) {
    const track = section.querySelector(".home-scroller-track");
    if (!track) return;

    const prev = section.querySelector('[data-scroll="-1"]');
    const next = section.querySelector('[data-scroll="1"]');

    const updateArrows = () => {
      const maxScroll = track.scrollWidth - track.clientWidth;
      if (prev) prev.disabled = track.scrollLeft <= 1;
      if (next) next.disabled = track.scrollLeft >= maxScroll - 1;
      // Hide both arrows when the row doesn't overflow.
      if (prev && next && maxScroll <= 1) {
        prev.disabled = true;
        next.disabled = true;
      }
    };

    prev?.addEventListener("click", () => {
      track.scrollBy({ left: -track.clientWidth * 0.8, behavior: "smooth" });
    });
    next?.addEventListener("click", () => {
      track.scrollBy({ left: track.clientWidth * 0.8, behavior: "smooth" });
    });

    track.addEventListener("scroll", updateArrows, { passive: true });
    updateArrows();
  }

  /* ---- Customize dialog ------------------------------------------------- */

  function openCustomize() {
    let draftOrder = order.slice();
    let draftHidden = new Set(hidden);

    const listEl = document.createElement("div");
    listEl.className = "home-customize-list";

    const footer = document.createElement("div");
    footer.style.display = "contents";
    footer.innerHTML = `
      <button type="button" class="btn btn--secondary" data-cancel>Cancel</button>
      <button type="button" class="btn btn--primary" data-save>Save</button>`;

    const dialog = openModal({
      title: "Customize Home",
      subtitle: "Choose which rows appear and their order.",
      content: listEl,
      footer,
      size: "narrow",
    });

    const renderList = () => {
      listEl.innerHTML = draftOrder
        .map((key, index) => {
          const config = SCROLLER_BY_KEY.get(key);
          const isHidden = draftHidden.has(key);
          const isFirst = index === 0;
          const isLast = index === draftOrder.length - 1;
          return `
            <div class="home-customize-row${isHidden ? " is-hidden" : ""}" data-key="${escapeHtml(key)}">
              <span class="home-customize-title">${escapeHtml(config.title)}</span>
              <label class="toggle" title="Show ${escapeHtml(config.title)}">
                <input type="checkbox" data-toggle ${isHidden ? "" : "checked"}>
                <span class="toggle-track"></span>
              </label>
              <span class="home-customize-order">
                <button type="button" class="icon-button" data-move="up"
                  aria-label="Move ${escapeHtml(config.title)} up" ${isFirst ? "disabled" : ""}>
                  ${icon("arrowUp", 15)}
                </button>
                <button type="button" class="icon-button" data-move="down"
                  aria-label="Move ${escapeHtml(config.title)} down" ${isLast ? "disabled" : ""}>
                  ${icon("arrowDown", 15)}
                </button>
              </span>
            </div>`;
        })
        .join("");

      listEl.querySelectorAll(".home-customize-row").forEach((row) => {
        const key = row.dataset.key;
        row.querySelector("[data-toggle]")?.addEventListener("change", (event) => {
          if (event.target.checked) draftHidden.delete(key);
          else draftHidden.add(key);
          row.classList.toggle("is-hidden", draftHidden.has(key));
        });
        row.querySelectorAll("[data-move]").forEach((button) => {
          button.addEventListener("click", () => {
            const index = draftOrder.indexOf(key);
            const delta = button.dataset.move === "up" ? -1 : 1;
            const target = index + delta;
            if (target < 0 || target >= draftOrder.length) return;
            [draftOrder[index], draftOrder[target]] = [draftOrder[target], draftOrder[index]];
            renderList();
          });
        });
      });
    };

    renderList();

    footer.querySelector("[data-cancel]")?.addEventListener("click", () => dialog.close());
    footer.querySelector("[data-save]")?.addEventListener("click", () => {
      dialog.close();
      applyLayout(draftOrder.slice(), new Set(draftHidden));
    });
  }

  async function applyLayout(nextOrder, nextHidden) {
    const previousOrder = order;
    const previousHidden = hidden;

    order = nextOrder;
    hidden = nextHidden;
    renderBody();

    const dashboard = { order, hidden: Array.from(hidden) };
    try {
      await settingsApi.patch({ ui: { dashboard } });
      state.settings = state.settings || {};
      state.settings.ui = { ...(state.settings.ui || {}), dashboard };
      toast("Home layout saved.", "success");
    } catch (error) {
      // Revert the optimistic view if the server rejected the change.
      order = previousOrder;
      hidden = previousHidden;
      renderBody();
      toast(error?.message || "Could not save your layout.", "error");
    }
  }

  /* ---- Lifecycle -------------------------------------------------------- */

  return {
    destroy() {
      destroyed = true;
      controller.abort();
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Misc                                                                      */
/* ------------------------------------------------------------------------- */

function welcomeText() {
  const name = state.user?.displayName || state.user?.email || "Reader";
  return `Welcome back, ${name}`;
}
