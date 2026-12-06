/**
 * book-cards.js — shared book grid/card markup for the Series and Authors
 * views.
 *
 * The main library (`library.js`) has its own private card templates because it
 * also supports selection, table rows and card menus. These helpers are a
 * slimmer subset: a cover with a gradient fallback, metadata and a stretched
 * link that opens the book detail modal. Both views bind them with
 * `bindBookGrid`, so the click and cover-fallback wiring lives in one place.
 */

import { openBookDetail } from "./book-detail.js";
import { icon } from "./icons.js";
import { coverFallbackHtml, escapeHtml, formatBytes } from "./ui.js";

/** Progress bar pinned to the bottom of the cover, or "" when unread. */
function progressMarkup(book) {
  const pct = Number(book?.progress?.percentage ?? 0);
  if (!Number.isFinite(pct) || pct <= 0) return "";
  const width = Math.min(100, Math.max(0, pct));
  return `<div class="book-progress"><i style="width:${width}%"></i></div>`;
}

/**
 * Single book card, compatible with the existing `.book-card` styles.
 *
 * @param {object} book BookSummary
 * @param {object} [options]
 * @param {boolean} [options.showSeries=true] render the series badge
 */
export function bookCardMarkup(book, { showSeries = true } = {}) {
  const title = book?.title || "Untitled";
  const authors = (book?.authors || []).join(", ") || "Unknown author";
  const format = String(book?.format || "").toUpperCase();
  const seriesLabel =
    showSeries && book?.series
      ? `${book.series}${book.seriesIndex != null ? ` #${book.seriesIndex}` : ""}`
      : "";
  const coverUrl = book?.coverUrl || "";

  return `
    <article class="book-card" data-book-id="${escapeHtml(book?.id)}">
      <div class="book-card-cover-wrap">
        ${coverFallbackHtml(book)}
        ${
          coverUrl
            ? `<img class="book-cover book-cover--overlay" src="${escapeHtml(coverUrl)}" alt=""
                 loading="lazy" data-cover-id="${escapeHtml(book?.id)}">`
            : ""
        }
        <div class="book-cover-badges">
          ${format ? `<span class="book-format-pill">${escapeHtml(format)}</span>` : ""}
          ${seriesLabel ? `<span class="book-series-badge">${escapeHtml(seriesLabel)}</span>` : ""}
        </div>
        ${progressMarkup(book)}
        <div class="book-overlay">
          <a class="book-overlay-action book-overlay-action--read"
            href="reader.html?id=${encodeURIComponent(book?.id)}">
            ${icon("bookOpen", 14)} Read
          </a>
        </div>
        <button type="button" class="book-card-link" data-open-book="${escapeHtml(book?.id)}"
          aria-label="Open ${escapeHtml(title)}"></button>
      </div>
      <div class="book-meta">
        <div class="book-title">${escapeHtml(title)}</div>
        <div class="book-author">${escapeHtml(authors)}</div>
        <div class="book-detail-line">${escapeHtml(format)} · ${formatBytes(book?.fileSize)}</div>
      </div>
    </article>`;
}

/**
 * A `.book-grid` containing one card per book.
 *
 * @param {object[]} books
 * @param {object} [options] forwarded to `bookCardMarkup`
 */
export function bookGridMarkup(books, options = {}) {
  const list = Array.isArray(books) ? books : [];
  return `<div class="book-grid">${list
    .map((book) => bookCardMarkup(book, options))
    .join("")}</div>`;
}

/**
 * Replace cover images that fail to load so the gradient fallback underneath
 * becomes visible. Safe to call repeatedly after re-rendering a grid.
 */
export function bindCoverFallbacks(scope) {
  if (!scope) return;
  scope.querySelectorAll("img[data-cover-id]").forEach((img) => {
    // The request may have failed before the listener was attached.
    if (img.complete && img.naturalWidth === 0) {
      img.remove();
      return;
    }
    img.addEventListener("error", () => img.remove(), { once: true });
  });
}

/**
 * Bind card interactions for a rendered grid. Attach once to a stable
 * container: the delegated click handler covers cards added later, while
 * `bindCoverFallbacks` is re-run by callers after appending.
 *
 * @param {HTMLElement} scope
 * @param {object} [options]
 * @param {() => void} [options.onChanged] refresh callback for the detail modal
 */
export function bindBookGrid(scope, { onChanged } = {}) {
  if (!scope) return;
  bindCoverFallbacks(scope);

  scope.addEventListener("click", (event) => {
    // The overlay "Read" link must keep its default navigation.
    if (event.target.closest(".book-overlay-action--read")) return;

    const link = event.target.closest("[data-open-book]");
    if (!link) return;
    event.preventDefault();
    openBookDetail(link.dataset.openBook, {
      onChanged: typeof onChanged === "function" ? onChanged : undefined,
    });
  });
}
