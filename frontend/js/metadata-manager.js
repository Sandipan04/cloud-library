/**
 * metadata-manager.js — admin maintenance of Authors / Tags / Series /
 * Publishers across the whole library.
 *
 * Route: `#/metadata-manager` (gated to admins in `app.js`).
 *
 * The page loads distinct facet values (with their book counts) for each of the
 * four metadata types, offers an inline rename per row, a multi-select merge
 * flow and a destructive delete flow that can either strip a value or reassign
 * its books to another value.
 *
 * Mutations hit the admin metadata API and we apply an optimistic local update
 * for instant feedback, then silently reload the affected type so the counts
 * settle against the server's authoritative numbers.
 */

import { adminMetadataApi } from "./api.js";
import { icon } from "./icons.js";
import { debounce, escapeHtml, openModal, toast } from "./ui.js";

const TYPES = [
  { key: "author", label: "Authors", noun: "author" },
  { key: "tag", label: "Tags", noun: "tag" },
  { key: "series", label: "Series", noun: "series" },
  { key: "publisher", label: "Publishers", noun: "publisher" },
];

function typeMeta(key) {
  return TYPES.find((type) => type.key === key) || TYPES[0];
}

function plural(count, singular, pluralForm = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function sortByName(list) {
  return list.slice().sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

/**
 * Render the metadata manager into `container`.
 * @param {HTMLElement} container
 * @returns {{destroy: Function}}
 */
export function renderMetadataManager(container) {
  /* ---- State ------------------------------------------------------------ */
  const cache = new Map(); // type -> [{ name, count }]
  const errors = new Map(); // type -> message
  const loading = new Set(); // types currently loading a non-silent fetch
  const seq = new Map(); // type -> latest request token

  let activeType = "author";
  let search = "";
  const selected = new Set();
  let editing = null; // the value currently shown as an inline rename form
  let destroyed = false;

  /* ---- Markup ----------------------------------------------------------- */
  container.innerHTML = `
    <div class="library-page admin-tools-page metadata-manager-page">
      <div class="library-page-header">
        <div class="page-header-main">
          <div class="page-breadcrumb">Tools</div>
          <h1 class="page-title">Metadata Manager</h1>
          <div class="page-subtitle">Rename, merge and clean up authors, tags, series and publishers across the whole library.</div>
        </div>
        <div class="page-actions">
          <a class="btn btn--secondary" href="#/duplicates">
            ${icon("copy", 16)} Duplicate Scanner
          </a>
        </div>
      </div>

      <div class="admin-tools-body">
        <div class="settings-tabs admin-tabs" role="tablist" aria-label="Metadata type">
          ${TYPES.map(
            (type) => `
            <button type="button" class="settings-tab" role="tab" data-type="${type.key}"
              aria-selected="${type.key === activeType ? "true" : "false"}">
              ${escapeHtml(type.label)}
              <span class="admin-tab-count" data-tab-count="${type.key}" aria-hidden="true"></span>
            </button>`,
          ).join("")}
        </div>

        <div class="admin-tools-toolbar">
          <div class="search-field admin-search">
            ${icon("search", 15)}
            <input class="input" type="search" placeholder="Filter values…"
              data-search aria-label="Filter metadata values" autocomplete="off" />
          </div>
          <span class="admin-tools-note" data-note></span>
        </div>

        <div class="admin-bulk" data-bulk hidden>
          <span class="admin-bulk-count"><strong data-selected-count>0</strong> selected</span>
          <div class="toolbar-spacer"></div>
          <button type="button" class="btn btn--ghost btn--sm" data-clear>Clear</button>
          <button type="button" class="btn btn--primary btn--sm" data-merge-selected disabled>
            ${icon("layers", 14)} Merge selected
          </button>
        </div>

        <div class="admin-rows" data-rows></div>
      </div>
    </div>`;

  /* ---- Element refs ----------------------------------------------------- */
  const rowsEl = container.querySelector("[data-rows]");
  const searchInput = container.querySelector("[data-search]");
  const noteEl = container.querySelector("[data-note]");
  const bulkEl = container.querySelector("[data-bulk]");
  const selectedCountEl = container.querySelector("[data-selected-count]");
  const mergeSelectedBtn = container.querySelector("[data-merge-selected]");
  const clearBtn = container.querySelector("[data-clear]");
  const tabButtons = Array.from(container.querySelectorAll("[data-type]"));

  /* ---- Data loading ----------------------------------------------------- */

  /** Fetch facets for one type. `silent` keeps the current rows on screen. */
  async function loadType(type, { silent = false } = {}) {
    const token = (seq.get(type) || 0) + 1;
    seq.set(type, token);

    if (!silent) {
      loading.add(type);
      errors.delete(type);
      if (type === activeType) renderRows();
    }

    try {
      const { data } = await adminMetadataApi.facets(type);
      if (destroyed || token !== seq.get(type)) return;
      cache.set(type, Array.isArray(data) ? data : []);
      errors.delete(type);
    } catch (error) {
      if (destroyed || token !== seq.get(type)) return;
      // A silent refresh should never clobber good data with an error banner.
      if (!silent) errors.set(type, error?.message || "Could not load values.");
    } finally {
      if (!destroyed && token === seq.get(type)) {
        loading.delete(type);
        renderBadges();
        if (type === activeType) renderRows();
      }
    }
  }

  /** Warm the other tab badges after the first load without blocking the UI. */
  function prefetchOthers() {
    TYPES.forEach((type) => {
      if (type.key === activeType) return;
      if (cache.has(type.key) || loading.has(type.key)) return;
      loadType(type.key, { silent: true });
    });
  }

  /* ---- Rendering -------------------------------------------------------- */

  function renderBadges() {
    TYPES.forEach((type) => {
      const badge = container.querySelector(`[data-tab-count="${type.key}"]`);
      if (!badge) return;
      const list = cache.get(type.key);
      badge.textContent = Array.isArray(list) ? String(list.length) : "";
    });
  }

  function updateTabs() {
    tabButtons.forEach((button) => {
      button.setAttribute("aria-selected", button.dataset.type === activeType ? "true" : "false");
    });
  }

  function filteredList(type) {
    const list = cache.get(type) || [];
    if (!search) return sortByName(list);
    const needle = search.toLowerCase();
    return sortByName(list.filter((item) => String(item.name).toLowerCase().includes(needle)));
  }

  function countFor(name) {
    const found = (cache.get(activeType) || []).find((item) => item.name === name);
    return found ? Number(found.count) || 0 : 0;
  }

  function rowMarkup(item) {
    const name = escapeHtml(item.name);

    if (editing === item.name) {
      return `
        <div class="admin-row is-editing" data-name="${name}">
          <form class="admin-rename-form" data-rename-form>
            <input class="input" name="value" value="${name}" aria-label="New value"
              autocomplete="off" spellcheck="false" />
            <button type="submit" class="btn btn--primary btn--sm">Save</button>
            <button type="button" class="btn btn--ghost btn--sm" data-cancel-rename>Cancel</button>
          </form>
        </div>`;
    }

    const checked = selected.has(item.name) ? "checked" : "";
    return `
      <div class="admin-row" data-name="${name}">
        <label class="admin-row-check">
          <input type="checkbox" data-select ${checked} aria-label="Select ${name}" />
        </label>
        <span class="admin-row-name" title="${name}">${name}</span>
        <span class="admin-row-count badge">${plural(Number(item.count) || 0, "book")}</span>
        <div class="admin-row-actions">
          <button type="button" class="icon-button" data-rename title="Rename"
            aria-label="Rename ${name}">${icon("pencil", 15)}</button>
          <button type="button" class="icon-button" data-delete title="Delete"
            aria-label="Delete ${name}">${icon("trash", 15)}</button>
        </div>
      </div>`;
  }

  function renderRows() {
    if (destroyed) return;
    const type = activeType;

    if (loading.has(type)) {
      rowsEl.innerHTML = `<div class="admin-loading"><span class="spinner" aria-hidden="true"></span> Loading ${escapeHtml(
        typeMeta(type).label.toLowerCase(),
      )}…</div>`;
      noteEl.textContent = "";
      return;
    }

    if (errors.has(type)) {
      rowsEl.innerHTML = `
        <div class="error-state">
          <div class="empty-state-title">Couldn’t load values</div>
          <div class="empty-state-desc">${escapeHtml(errors.get(type))}</div>
          <button type="button" class="btn btn--secondary btn--sm" data-retry>${icon("refresh", 14)} Retry</button>
        </div>`;
      noteEl.textContent = "";
      return;
    }

    const list = filteredList(type);
    const total = (cache.get(type) || []).length;

    noteEl.textContent = search
      ? `${list.length} of ${total} matching`
      : plural(total, "value");

    if (list.length === 0) {
      rowsEl.innerHTML = search
        ? `<div class="empty-state">
             <div class="empty-state-title">No matches</div>
             <div class="empty-state-desc">Nothing matches “${escapeHtml(search)}”.</div>
           </div>`
        : `<div class="empty-state">
             <div class="empty-state-title">Nothing here yet</div>
             <div class="empty-state-desc">No ${escapeHtml(typeMeta(type).label.toLowerCase())} have been recorded.</div>
           </div>`;
      return;
    }

    rowsEl.innerHTML = list.map(rowMarkup).join("");
    if (editing != null) focusRenameInput();
  }

  function focusRenameInput() {
    const input = rowsEl.querySelector("[data-rename-form] input[name='value']");
    if (input instanceof HTMLInputElement) {
      input.focus();
      input.select();
    }
  }

  function updateBulk() {
    const count = selected.size;
    bulkEl.hidden = count === 0;
    selectedCountEl.textContent = String(count);
    mergeSelectedBtn.disabled = count < 2;
  }

  function resetSelection() {
    selected.clear();
    editing = null;
    updateBulk();
  }

  /* ---- Optimistic local mutations --------------------------------------- */

  /** Apply a pure transform to the active type's cache, then refresh it. */
  function commitLocal(transform) {
    cache.set(activeType, sortByName(transform(cache.get(activeType) || [])));
    renderBadges();
    renderRows();
    loadType(activeType, { silent: true });
  }

  function localRename(from, to) {
    return (list) => {
      const source = list.find((item) => item.name === from);
      if (!source) return list.slice();
      const target = list.find((item) => item.name === to);
      if (target) {
        return list
          .filter((item) => item.name !== from)
          .map((item) =>
            item.name === to
              ? { ...item, count: (Number(item.count) || 0) + (Number(source.count) || 0) }
              : item,
          );
      }
      return list.map((item) => (item.name === from ? { ...item, name: to } : item));
    };
  }

  function localMerge(sources, target) {
    const sourceSet = new Set(sources);
    return (list) => {
      let total = 0;
      const rest = [];
      for (const item of list) {
        if (sourceSet.has(item.name)) total += Number(item.count) || 0;
        else rest.push({ ...item });
      }
      const existing = rest.find((item) => item.name === target);
      if (existing) existing.count = (Number(existing.count) || 0) + total;
      else rest.push({ name: target, count: total });
      return rest;
    };
  }

  function localDelete(name, mode, target) {
    return (list) => {
      const removed = list.find((item) => item.name === name);
      const rest = list.filter((item) => item.name !== name).map((item) => ({ ...item }));
      if (mode === "reassign" && target && removed) {
        const existing = rest.find((item) => item.name === target);
        if (existing) existing.count = (Number(existing.count) || 0) + (Number(removed.count) || 0);
      }
      return rest;
    };
  }

  /* ---- Rename ----------------------------------------------------------- */

  async function doRename(from, to) {
    try {
      const { data } = await adminMetadataApi.rename({ type: activeType, from, to });
      const updated = Number(data?.updated) || 0;
      editing = null;
      selected.delete(from);
      updateBulk();
      toast(`Renamed in ${plural(updated, "book")}.`, "success");
      commitLocal(localRename(from, to));
    } catch (error) {
      toast(error?.message || "Rename failed.", "error");
    }
  }

  /* ---- Merge modal ------------------------------------------------------ */

  function openMergeModal() {
    const sources = Array.from(selected);
    if (sources.length < 2) {
      toast("Select at least two values to merge.", "info");
      return;
    }

    const meta = typeMeta(activeType);
    const options = sources
      .map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`)
      .join("");

    const content = `
      <div class="admin-merge">
        <p class="admin-modal-desc">
          Merge <strong>${sources.length}</strong> ${escapeHtml(meta.noun)} values into one.
          Every book pointing at a source value will be updated to the target.
        </p>
        <div class="field">
          <label class="field-label" for="merge-target">Target value</label>
          <select class="select" id="merge-target" data-merge-target>${options}</select>
        </div>
        <div class="field">
          <label class="field-label" for="merge-new">New target name (optional)</label>
          <input class="input" id="merge-new" data-merge-new
            placeholder="Leave blank to use the selected value" autocomplete="off" />
          <span class="field-hint">A typed name overrides the dropdown selection.</span>
        </div>
        <ul class="admin-merge-list">
          ${sources.map((name) => `<li>${escapeHtml(name)}</li>`).join("")}
        </ul>
        <div class="field-error" data-merge-error hidden></div>
      </div>`;

    const footer = document.createElement("div");
    footer.style.display = "contents";
    footer.innerHTML = `
      <button type="button" class="btn btn--secondary" data-cancel>Cancel</button>
      <button type="button" class="btn btn--primary" data-confirm>Merge selected</button>`;

    const dialog = openModal({ title: "Merge values", content, footer, size: "wide" });

    const confirmBtn = footer.querySelector("[data-confirm]");
    const targetSelect = dialog.body.querySelector("[data-merge-target]");
    const newInput = dialog.body.querySelector("[data-merge-new]");
    const errorEl = dialog.body.querySelector("[data-merge-error]");

    const showError = (message) => {
      errorEl.textContent = message;
      errorEl.hidden = false;
    };

    footer.querySelector("[data-cancel]").addEventListener("click", () => dialog.close());

    confirmBtn.addEventListener("click", async () => {
      errorEl.hidden = true;
      const typed = newInput.value.trim();
      const target = typed || targetSelect.value;
      if (!target) {
        showError("Choose or type a target value.");
        return;
      }

      confirmBtn.disabled = true;
      confirmBtn.textContent = "Merging…";
      try {
        const { data } = await adminMetadataApi.merge({ type: activeType, sources, target });
        const updated = Number(data?.updated) || 0;
        toast(`Merged into “${target}” — ${plural(updated, "book")} updated.`, "success");
        resetSelection();
        commitLocal(localMerge(sources, target));
        dialog.close();
      } catch (error) {
        showError(error?.message || "Merge failed.");
        confirmBtn.disabled = false;
        confirmBtn.textContent = "Merge selected";
      }
    });
  }

  /* ---- Delete modal ----------------------------------------------------- */

  function openDeleteModal(name, count) {
    const meta = typeMeta(activeType);
    const safeName = escapeHtml(name);

    const content = `
      <div class="admin-delete">
        <p class="admin-modal-desc">
          Remove <strong>“${safeName}”</strong> from <strong>${plural(count, "book")}</strong>.
          This cannot be undone.
        </p>
        <div class="admin-delete-modes">
          <label class="checkbox-field">
            <input type="radio" name="delete-mode" value="strip" checked data-mode-strip />
            Strip from books
          </label>
          <label class="checkbox-field">
            <input type="radio" name="delete-mode" value="reassign" data-mode-reassign />
            Reassign to another value
          </label>
        </div>
        <div class="field admin-reassign" data-reassign hidden>
          <label class="field-label" for="reassign-target">Reassign to</label>
          <input class="input" id="reassign-target" data-reassign-input
            placeholder="Existing value" autocomplete="off" />
          <span class="field-hint">Must differ from “${safeName}”.</span>
        </div>
        <div class="field admin-confirm">
          <label class="field-label" for="confirm-count">
            Type <strong>${count}</strong> to confirm
          </label>
          <input class="input" id="confirm-count" data-confirm-input inputmode="numeric"
            placeholder="${count}" autocomplete="off" />
        </div>
        <div class="field-error" data-delete-error hidden></div>
      </div>`;

    const footer = document.createElement("div");
    footer.style.display = "contents";
    footer.innerHTML = `
      <button type="button" class="btn btn--secondary" data-cancel>Cancel</button>
      <button type="button" class="btn btn--danger" data-confirm disabled>Delete</button>`;

    const dialog = openModal({
      title: `Delete ${meta.noun}`,
      content,
      footer,
      size: "narrow",
    });

    const confirmBtn = footer.querySelector("[data-confirm]");
    const reassignWrap = dialog.body.querySelector("[data-reassign]");
    const reassignInput = dialog.body.querySelector("[data-reassign-input]");
    const confirmInput = dialog.body.querySelector("[data-confirm-input]");
    const errorEl = dialog.body.querySelector("[data-delete-error]");
    const modeInputs = Array.from(dialog.body.querySelectorAll('input[name="delete-mode"]'));

    const currentMode = () => {
      const checked = modeInputs.find((input) => input.checked);
      return checked ? checked.value : "strip";
    };

    const showError = (message) => {
      errorEl.textContent = message;
      errorEl.hidden = false;
    };

    const validate = () => {
      const mode = currentMode();
      const countOk = confirmInput.value.trim() === String(count);
      const target = reassignInput.value.trim();
      const targetOk = mode === "strip" || (target !== "" && target !== name);
      confirmBtn.disabled = !(countOk && targetOk);
    };

    modeInputs.forEach((input) =>
      input.addEventListener("change", () => {
        reassignWrap.hidden = currentMode() !== "reassign";
        validate();
      }),
    );
    confirmInput.addEventListener("input", validate);
    reassignInput.addEventListener("input", validate);

    footer.querySelector("[data-cancel]").addEventListener("click", () => dialog.close());

    confirmBtn.addEventListener("click", async () => {
      errorEl.hidden = true;
      const mode = currentMode();
      const target = reassignInput.value.trim();
      if (mode === "reassign" && (!target || target === name)) {
        showError("Choose a different target value.");
        return;
      }

      confirmBtn.disabled = true;
      confirmBtn.textContent = "Deleting…";
      try {
        const { data } = await adminMetadataApi.remove({
          type: activeType,
          name,
          mode,
          target: mode === "reassign" ? target : undefined,
        });
        const updated = Number(data?.updated) || 0;
        toast(`Removed from ${plural(updated, "book")}.`, "success");
        selected.delete(name);
        updateBulk();
        commitLocal(localDelete(name, mode, target));
        dialog.close();
      } catch (error) {
        showError(error?.message || "Delete failed.");
        confirmBtn.disabled = false;
        confirmBtn.textContent = "Delete";
      }
    });

    validate();
  }

  /* ---- Events ----------------------------------------------------------- */

  tabButtons.forEach((button) =>
    button.addEventListener("click", () => {
      const type = button.dataset.type;
      if (!type || type === activeType) return;
      activeType = type;
      resetSelection();
      updateTabs();
      if (cache.has(type) || loading.has(type)) renderRows();
      else loadType(type);
    }),
  );

  const onSearch = debounce((value) => {
    search = value.trim();
    renderRows();
  }, 180);

  searchInput.addEventListener("input", (event) => onSearch(event.target.value));

  rowsEl.addEventListener("change", (event) => {
    const checkbox = event.target.closest("[data-select]");
    if (!checkbox) return;
    const row = checkbox.closest("[data-name]");
    const name = row?.dataset.name;
    if (name == null) return;
    if (checkbox.checked) selected.add(name);
    else selected.delete(name);
    updateBulk();
  });

  rowsEl.addEventListener("click", (event) => {
    if (event.target.closest("[data-retry]")) {
      loadType(activeType);
      return;
    }

    const renameBtn = event.target.closest("[data-rename]");
    if (renameBtn) {
      const name = renameBtn.closest("[data-name]")?.dataset.name;
      if (name != null) {
        editing = name;
        renderRows();
      }
      return;
    }

    const deleteBtn = event.target.closest("[data-delete]");
    if (deleteBtn) {
      const name = deleteBtn.closest("[data-name]")?.dataset.name;
      if (name != null) openDeleteModal(name, countFor(name));
      return;
    }

    if (event.target.closest("[data-cancel-rename]")) {
      editing = null;
      renderRows();
    }
  });

  rowsEl.addEventListener("submit", (event) => {
    const form = event.target.closest("[data-rename-form]");
    if (!form) return;
    event.preventDefault();

    const from = form.closest("[data-name]")?.dataset.name;
    const to = form.querySelector("input[name='value']")?.value.trim() || "";
    if (from == null) return;
    if (!to) {
      toast("Enter a new name.", "error");
      return;
    }
    if (to === from) {
      editing = null;
      renderRows();
      return;
    }
    doRename(from, to);
  });

  rowsEl.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && editing != null) {
      event.preventDefault();
      editing = null;
      renderRows();
    }
  });

  clearBtn.addEventListener("click", () => {
    resetSelection();
    renderRows();
  });

  mergeSelectedBtn.addEventListener("click", openMergeModal);

  /* ---- Initial load ----------------------------------------------------- */
  updateBulk();
  loadType(activeType).then(prefetchOthers);

  return {
    destroy() {
      destroyed = true;
      seq.forEach((token, type) => seq.set(type, token + 1));
    },
  };
}
