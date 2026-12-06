/**
 * authors.js — the `#/authors` browser and `#/authors/:idOrKey` detail page.
 *
 * The list is fetched once and filtered/sorted client-side. The detail page
 * renders the author's books plus an editable bio, sort name, links and a
 * direct-to-R2 photo upload:
 *
 *   POST /api/uploads/presign (kind: "author-photo")
 *     → PUT <uploadUrl>
 *     → PATCH /api/authors/:idOrKey { photoUploadId }
 *
 * Every mutation re-fetches the canonical detail so the UI never has to guess
 * whether the PATCH response was a bare author or `{ author, books }`.
 */

import { authorsApi, uploadsApi } from "./api.js";
import { bindBookGrid, bookGridMarkup } from "./book-cards.js";
import { icon } from "./icons.js";
import {
  debounce,
  escapeHtml,
  gradientFor,
  initials,
  toast,
} from "./ui.js";

const SORT_KEY = "cloud-library:authors-sort";
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function normalizeAuthors(payload) {
  const data = payload?.data;
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.authors)) return data.authors;
  return [];
}

function normalizeLinks(links) {
  if (!links) return [];
  if (Array.isArray(links)) {
    return links
      .map((entry) => {
        if (typeof entry === "string") return { label: "", url: entry };
        return {
          label: String(entry?.label || entry?.name || ""),
          url: String(entry?.url || entry?.href || ""),
        };
      })
      .filter((entry) => entry.url);
  }
  if (typeof links === "object") {
    return Object.entries(links)
      .map(([label, url]) => ({ label: String(label || ""), url: String(url ?? "") }))
      .filter((entry) => entry.url);
  }
  return [];
}

function isSafeHref(url) {
  return /^(https?:\/\/|mailto:)/i.test(String(url || "").trim());
}

function sortAuthors(list, mode) {
  const byName = (a, b) =>
    String(a.sortName || a.name || "").localeCompare(String(b.sortName || b.name || ""), undefined, {
      sensitivity: "base",
      numeric: true,
    });

  const sorted = list.slice();
  if (mode === "name-desc") {
    sorted.sort((a, b) => byName(b, a));
  } else if (mode === "books-desc") {
    sorted.sort(
      (a, b) => (Number(b.bookCount) || 0) - (Number(a.bookCount) || 0) || byName(a, b),
    );
  } else {
    sorted.sort(byName);
  }
  return sorted;
}

function readSort() {
  try {
    const stored = localStorage.getItem(SORT_KEY);
    if (["name-asc", "name-desc", "books-desc"].includes(stored)) return stored;
  } catch {
    /* localStorage can be unavailable. */
  }
  return "name-asc";
}

function writeSort(mode) {
  try {
    localStorage.setItem(SORT_KEY, mode);
  } catch {
    /* ignore */
  }
}

function avatarMarkup(name, photoUrl, extraClass = "") {
  const gradient = gradientFor(`author|${name || ""}`);
  return `
    <span class="author-avatar ${extraClass}"
      style="--grad-start:${gradient.start};--grad-end:${gradient.end}">
      <span class="author-avatar-initials">${escapeHtml(initials(name || ""))}</span>
      ${
        photoUrl
          ? `<img src="${escapeHtml(photoUrl)}" alt="" loading="lazy" data-author-avatar>`
          : ""
      }
    </span>`;
}

function bindAuthorAvatars(scope) {
  scope.querySelectorAll("img[data-author-avatar]").forEach((img) => {
    if (img.complete && img.naturalWidth === 0) {
      img.remove();
      return;
    }
    img.addEventListener("error", () => img.remove(), { once: true });
  });
}

function gridSkeleton(count = 8) {
  return `<div class="authors-grid">
    ${Array.from(
      { length: count },
      () => `
      <div class="author-card author-card--skeleton" aria-hidden="true">
        <span class="skeleton-cover" style="width:56px;height:56px;border-radius:50%;aspect-ratio:auto"></span>
        <span class="author-card-body">
          <span class="skeleton-line" style="width:70%;margin:0"></span>
          <span class="skeleton-line skeleton-line--short" style="width:40%"></span>
        </span>
      </div>`,
    ).join("")}
  </div>`;
}

/* ------------------------------------------------------------------------- */
/* Authors list                                                              */
/* ------------------------------------------------------------------------- */

function authorCardMarkup(author) {
  const name = String(author?.name || "Unknown author");
  const key = author?.id || author?.nameKey || name;
  const count = Number(author?.bookCount) || 0;

  return `
    <a class="author-card" href="#/authors/${encodeURIComponent(key)}">
      ${avatarMarkup(name, author?.photoUrl || "")}
      <span class="author-card-body">
        <span class="author-card-name">${escapeHtml(name)}</span>
        <span class="author-card-count">${plural(count, "book")}</span>
      </span>
    </a>`;
}

export function renderAuthors(container) {
  const controller = new AbortController();
  let destroyed = false;

  let all = [];
  let query = "";
  let sortMode = readSort();

  container.innerHTML = `
    <div class="library-page authors-page">
      <div class="library-page-header">
        <div class="page-header-main">
          <div class="page-breadcrumb">Library</div>
          <h1 class="page-title">Authors <span class="page-count" data-count></span></h1>
          <div class="page-subtitle">Browse everyone who writes in your library.</div>
        </div>
        <div class="page-actions author-toolbar">
          <div class="search-field authors-search">
            ${icon("search", 15)}
            <input class="input" type="search" placeholder="Search authors…" aria-label="Search authors"
              data-author-search autocomplete="off">
          </div>
          <select class="select author-sort" data-author-sort aria-label="Sort authors">
            <option value="name-asc"${sortMode === "name-asc" ? " selected" : ""}>Name A–Z</option>
            <option value="name-desc"${sortMode === "name-desc" ? " selected" : ""}>Name Z–A</option>
            <option value="books-desc"${sortMode === "books-desc" ? " selected" : ""}>Most books</option>
          </select>
        </div>
      </div>
      <div data-authors-body>${gridSkeleton()}</div>
    </div>`;

  const bodyEl = container.querySelector("[data-authors-body]");
  const countEl = container.querySelector("[data-count]");
  const searchEl = container.querySelector("[data-author-search]");
  const sortEl = container.querySelector("[data-author-sort]");

  const onSearch = debounce(() => {
    query = searchEl.value.trim().toLowerCase();
    renderList();
  }, 140);

  searchEl.addEventListener("input", onSearch);
  sortEl.addEventListener("change", () => {
    sortMode = sortEl.value;
    writeSort(sortMode);
    renderList();
  });

  load();

  async function load() {
    try {
      const response = await authorsApi.list({ signal: controller.signal });
      if (destroyed) return;
      all = normalizeAuthors(response);
      renderList();
    } catch (error) {
      if (destroyed || error?.name === "AbortError") return;
      showError(error);
    }
  }

  function matches(author) {
    if (!query) return true;
    return [author.name, author.nameKey, author.sortName]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(query));
  }

  function renderList() {
    const filtered = sortAuthors(all.filter(matches), sortMode);
    countEl.textContent = query
      ? `${filtered.length} / ${all.length}`
      : String(all.length);

    if (all.length === 0) {
      bodyEl.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">${icon("users", 26)}</div>
          <div class="empty-state-title">No authors yet</div>
          <div class="empty-state-desc">Authors appear here as soon as books are added to your library.</div>
          <a class="btn btn--secondary" href="#/books">${icon("bookOpen", 16)} Browse all books</a>
        </div>`;
      return;
    }

    if (filtered.length === 0) {
      bodyEl.innerHTML = `
        <div class="empty-state">
          <div class="empty-state-icon">${icon("search", 26)}</div>
          <div class="empty-state-title">No matches</div>
          <div class="empty-state-desc">No authors match “${escapeHtml(searchEl.value.trim())}”.</div>
          <button type="button" class="btn btn--secondary" data-clear-search>Clear search</button>
        </div>`;
      bodyEl.querySelector("[data-clear-search]")?.addEventListener("click", () => {
        searchEl.value = "";
        query = "";
        renderList();
        searchEl.focus();
      });
      return;
    }

    bodyEl.innerHTML = `<div class="authors-grid">${filtered.map(authorCardMarkup).join("")}</div>`;
    bindAuthorAvatars(bodyEl);
  }

  function showError(error) {
    countEl.textContent = "";
    bodyEl.innerHTML = `
      <div class="error-state">
        <div class="empty-state-icon">${icon("alert", 26)}</div>
        <div class="empty-state-title">Couldn’t load authors</div>
        <div class="empty-state-desc">${escapeHtml(error?.message || "Please try again.")}</div>
        <button type="button" class="btn btn--secondary" data-retry>${icon("refresh", 16)} Retry</button>
      </div>`;
    bodyEl.querySelector("[data-retry]")?.addEventListener("click", () => {
      bodyEl.innerHTML = gridSkeleton();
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
/* Author detail                                                             */
/* ------------------------------------------------------------------------- */

function normalizeAuthorResponse(payload) {
  const data = payload?.data ?? {};
  if (data?.author) {
    return {
      author: data.author,
      books: Array.isArray(data.books) ? data.books : [],
    };
  }
  // Defensive: some responses may be a bare author DTO.
  return {
    author: data?.name ? data : null,
    books: Array.isArray(data?.books) ? data.books : [],
  };
}

function linksViewMarkup(links) {
  if (!links.length) return "";
  return `
    <div class="author-links">
      ${links
        .map(({ label, url }) => {
          if (!isSafeHref(url)) return "";
          return `<a class="author-link-chip" href="${escapeHtml(url)}"
            target="_blank" rel="noopener noreferrer">
            ${icon("link", 13)}<span>${escapeHtml(label || url)}</span>
          </a>`;
        })
        .join("")}
    </div>`;
}

function linkRowElement(entry = {}) {
  const row = document.createElement("div");
  row.className = "author-link-row";
  row.innerHTML = `
    <input class="input" type="text" data-link-label placeholder="Label"
      value="${escapeHtml(entry.label || "")}" aria-label="Link label">
    <input class="input" type="url" data-link-url placeholder="https://example.com"
      value="${escapeHtml(entry.url || "")}" aria-label="Link URL">
    <button type="button" class="icon-button" data-remove-link aria-label="Remove link">
      ${icon("x", 16)}
    </button>`;
  return row;
}

function detailSkeleton() {
  return `
    <div class="library-page author-detail-page">
      <div class="author-detail-header">
        <div class="skeleton-line" style="width:90px;margin:0 0 16px"></div>
        <div class="author-hero">
          <span class="skeleton-cover"
            style="width:104px;height:104px;border-radius:50%;aspect-ratio:auto;flex-shrink:0"></span>
          <div style="flex:1;min-width:0">
            <div class="skeleton-line" style="width:220px;height:20px;margin:6px 0 10px"></div>
            <div class="skeleton-line" style="width:120px"></div>
            <div class="skeleton-line" style="width:100%;margin-top:20px"></div>
            <div class="skeleton-line" style="width:85%"></div>
          </div>
        </div>
      </div>
      <div class="book-grid">
        ${Array.from(
          { length: 6 },
          () => `
          <div class="skeleton-card">
            <div class="skeleton-cover"></div>
            <div class="skeleton-line"></div>
            <div class="skeleton-line skeleton-line--short"></div>
          </div>`,
        ).join("")}
      </div>
    </div>`;
}

export function renderAuthorDetail(container, idOrKey) {
  const controller = new AbortController();
  let destroyed = false;
  let current = null;
  let photoBust = 0;

  container.innerHTML = detailSkeleton();

  load();

  async function load() {
    try {
      const response = await authorsApi.get(idOrKey, { signal: controller.signal });
      if (destroyed) return;
      const normalized = normalizeAuthorResponse(response);
      if (!normalized.author) {
        throw new Error("This author could not be found.");
      }
      current = {
        ...normalized,
        key: normalized.author.id || normalized.author.nameKey || idOrKey,
      };
      mount();
    } catch (error) {
      if (destroyed || error?.name === "AbortError") return;
      showError(error);
    }
  }

  function photoSrc() {
    const url = current?.author?.photoUrl || "";
    if (!url || !photoBust) return url;
    return `${url}${url.includes("?") ? "&" : "?"}v=${photoBust}`;
  }

  /* ---- Render ----------------------------------------------------------- */

  function mount() {
    const { author, books } = current;
    const name = author.name || "Author";
    const links = normalizeLinks(author.links);
    const bookCount = books.length || Number(author.bookCount) || 0;
    const bio = String(author.bio || "");

    container.innerHTML = `
      <div class="library-page author-detail-page">
        <div class="author-detail-header">
          <a class="page-breadcrumb" href="#/authors">← All authors</a>
          <div class="author-hero">
            <div class="author-hero-photo">
              <button type="button" class="author-photo" data-photo-trigger
                aria-label="${author.photoUrl ? "Replace author photo" : "Add author photo"}">
                ${avatarMarkup(name, photoSrc(), "author-avatar--lg")}
                <span class="author-photo-overlay">
                  ${icon("image", 18)}<span>${author.photoUrl ? "Replace" : "Add photo"}</span>
                </span>
              </button>
              <input type="file" accept="image/png,image/jpeg,image/webp,image/gif"
                data-photo-input hidden>
            </div>
            <div class="author-hero-main">
              <div class="author-hero-title-row">
                <h1 class="page-title">${escapeHtml(name)}</h1>
                <button type="button" class="btn btn--secondary btn--sm" data-edit-toggle>
                  ${icon("pencil", 14)} Edit
                </button>
              </div>
              <div class="page-subtitle">${plural(bookCount, "book")}</div>
              <div class="author-bio" data-bio-view>${
                bio ? escapeHtml(bio) : `<span class="text-muted">No bio yet.</span>`
              }</div>
              <div data-links-view>${linksViewMarkup(links)}</div>

              <form class="author-edit" data-author-form hidden>
                <div class="field">
                  <label class="field-label" for="author-sort-name">Sort name</label>
                  <input class="input" id="author-sort-name" type="text" data-edit-sort
                    placeholder="e.g. Tolkien, J.R.R." value="${escapeHtml(author.sortName || "")}">
                </div>
                <div class="field">
                  <label class="field-label" for="author-bio">Bio</label>
                  <textarea class="textarea" id="author-bio" data-edit-bio rows="5"
                    placeholder="A short biography…">${escapeHtml(bio)}</textarea>
                </div>
                <div class="field">
                  <span class="field-label">Links</span>
                  <div class="author-links-editor" data-links-editor></div>
                  <div>
                    <button type="button" class="btn btn--ghost btn--sm" data-add-link>
                      ${icon("plus", 14)} Add link
                    </button>
                  </div>
                  <span class="field-hint">Links must start with https://, http:// or mailto:.</span>
                </div>
                <div class="author-edit-actions">
                  <button type="submit" class="btn btn--primary">${icon("check", 15)} Save</button>
                  <button type="button" class="btn btn--secondary" data-edit-cancel>Cancel</button>
                </div>
              </form>
            </div>
          </div>
        </div>

        <section class="author-books">
          <div class="home-section-head">
            <div class="home-section-title">Books</div>
          </div>
          ${
            books.length
              ? bookGridMarkup(books)
              : `<div class="empty-state">
                   <div class="empty-state-icon">${icon("bookOpen", 26)}</div>
                   <div class="empty-state-title">No books yet</div>
                   <div class="empty-state-desc">Books by ${escapeHtml(name)} will appear here.</div>
                 </div>`
          }
        </section>
      </div>`;

    bindAuthorAvatars(container);

    const booksSection = container.querySelector(".author-books");
    if (books.length) {
      bindBookGrid(booksSection, { onChanged: () => load() });
    }

    bindPhoto();
    bindEdit();
  }

  /* ---- Photo upload ----------------------------------------------------- */

  function bindPhoto() {
    const trigger = container.querySelector("[data-photo-trigger]");
    const input = container.querySelector("[data-photo-input]");
    if (!trigger || !input) return;

    trigger.addEventListener("click", () => input.click());
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      input.value = "";
      if (file) uploadPhoto(file);
    });
  }

  async function uploadPhoto(file) {
    if (!file.type.startsWith("image/")) {
      toast("Choose an image file for the author photo.", "error");
      return;
    }
    if (file.size > MAX_PHOTO_BYTES) {
      toast(`Author photos must be under ${Math.round(MAX_PHOTO_BYTES / (1024 * 1024))} MB.`, "error");
      return;
    }

    const trigger = container.querySelector("[data-photo-trigger]");
    trigger?.classList.add("is-uploading");
    if (trigger) trigger.disabled = true;

    try {
      const presign = await uploadsApi.presign({
        kind: "author-photo",
        contentType: file.type,
        sizeBytes: file.size,
      });
      if (destroyed) return;

      const data = presign?.data || {};
      if (!data.uploadUrl) throw new Error("Upload could not be started.");

      await putToR2(data.uploadUrl, file, data.headers, controller.signal);
      if (destroyed) return;

      await authorsApi.update(current.key, { photoUploadId: data.uploadId });
      if (destroyed) return;

      photoBust = Date.now();
      toast("Author photo updated.", "success");
      await load();
    } catch (error) {
      if (destroyed || error?.name === "AbortError") return;
      toast(error?.message || "Couldn’t upload the author photo.", "error");
      trigger?.classList.remove("is-uploading");
      if (trigger) trigger.disabled = false;
    }
  }

  /* ---- Inline edit ------------------------------------------------------ */

  function bindEdit() {
    const form = container.querySelector("[data-author-form]");
    const toggle = container.querySelector("[data-edit-toggle]");
    const bioView = container.querySelector("[data-bio-view]");
    const linksView = container.querySelector("[data-links-view]");
    const sortInput = form?.querySelector("[data-edit-sort]");
    const bioInput = form?.querySelector("[data-edit-bio]");
    const editor = form?.querySelector("[data-links-editor]");
    const addLink = form?.querySelector("[data-add-link]");
    const cancel = form?.querySelector("[data-edit-cancel]");
    if (!form || !toggle || !editor) return;

    const existing = normalizeLinks(current.author.links);
    editor.innerHTML = "";
    existing.forEach((entry) => editor.appendChild(linkRowElement(entry)));

    function openEditor() {
      form.hidden = false;
      if (bioView) bioView.hidden = true;
      if (linksView) linksView.hidden = true;
      toggle.hidden = true;
      bioInput?.focus();
    }

    function closeEditor() {
      form.hidden = true;
      if (bioView) bioView.hidden = false;
      if (linksView) linksView.hidden = false;
      toggle.hidden = false;
    }

    toggle.addEventListener("click", openEditor);
    cancel?.addEventListener("click", closeEditor);

    addLink?.addEventListener("click", () => {
      const row = linkRowElement();
      editor.appendChild(row);
      row.querySelector("[data-link-label]")?.focus();
    });

    editor.addEventListener("click", (event) => {
      const remove = event.target.closest("[data-remove-link]");
      if (remove) remove.closest(".author-link-row")?.remove();
    });

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      await save(sortInput, bioInput, editor, form);
    });
  }

  async function save(sortInput, bioInput, editor, form) {
    const links = {};
    let invalid = false;

    editor.querySelectorAll("[data-link-url][aria-invalid]").forEach((input) => {
      input.removeAttribute("aria-invalid");
    });

    editor.querySelectorAll(".author-link-row").forEach((row) => {
      const label = row.querySelector("[data-link-label]")?.value.trim() || "";
      const url = row.querySelector("[data-link-url]")?.value.trim() || "";
      if (!url) return;
      if (!isSafeHref(url)) {
        invalid = true;
        row.querySelector("[data-link-url]")?.setAttribute("aria-invalid", "true");
        return;
      }
      let key = label || url;
      let suffix = 2;
      while (Object.prototype.hasOwnProperty.call(links, key)) {
        key = `${label || url} (${suffix})`;
        suffix += 1;
      }
      links[key] = url;
    });

    if (invalid) {
      toast("Links must start with https://, http:// or mailto:.", "error");
      return;
    }

    const submit = form.querySelector('button[type="submit"]');
    if (submit) submit.disabled = true;

    try {
      await authorsApi.update(current.key, {
        bio: bioInput?.value.trim() || "",
        sortName: sortInput?.value.trim() || "",
        links,
      });
      if (destroyed) return;
      toast("Author details saved.", "success");
      await load();
    } catch (error) {
      if (destroyed || error?.name === "AbortError") return;
      toast(error?.message || "Couldn’t save the author details.", "error");
      if (submit) submit.disabled = false;
    }
  }

  /* ---- Error ------------------------------------------------------------ */

  function showError(error) {
    container.innerHTML = `
      <div class="library-page author-detail-page">
        <div class="author-detail-header">
          <a class="page-breadcrumb" href="#/authors">← All authors</a>
        </div>
        <div class="error-state">
          <div class="empty-state-icon">${icon("alert", 26)}</div>
          <div class="empty-state-title">Couldn’t load this author</div>
          <div class="empty-state-desc">${escapeHtml(error?.message || "Please try again.")}</div>
          <button type="button" class="btn btn--secondary" data-retry>${icon("refresh", 16)} Retry</button>
          <a class="btn btn--ghost" href="#/authors">${icon("arrowLeft", 16)} All authors</a>
        </div>
      </div>`;
    container.querySelector("[data-retry]")?.addEventListener("click", () => {
      container.innerHTML = detailSkeleton();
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
/* Direct-to-R2 PUT                                                          */
/* ------------------------------------------------------------------------- */

/**
 * Upload a blob to a presigned R2 URL. Mirrors the XHR helper in `upload.js`
 * but is kept local so this module has no dependency on the upload modal.
 */
function putToR2(url, blob, headers, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url, true);

    for (const [key, value] of Object.entries(headers || {})) {
      try {
        xhr.setRequestHeader(key, value);
      } catch {
        /* The presign only signs Content-Type, which is safe to set. */
      }
    }

    const onAbort = () => xhr.abort();
    signal?.addEventListener("abort", onAbort, { once: true });

    const settle = (fn, value) => {
      signal?.removeEventListener("abort", onAbort);
      fn(value);
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        settle(resolve);
      } else {
        settle(reject, new Error(`Photo upload failed (${xhr.status}).`));
      }
    };
    xhr.onerror = () => settle(reject, new Error("Photo upload failed. Check your connection."));
    xhr.onabort = () => settle(reject, new DOMException("Aborted", "AbortError"));

    xhr.send(blob);
  });
}
