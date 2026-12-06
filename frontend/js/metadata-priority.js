/**
 * metadata-priority.js — provider catalog cache and priority ordering UI.
 *
 * The admin "Metadata" settings panel and the per-library edit modal both need
 * the provider list and an ordered chooser. The catalog is fetched once and
 * cached for the lifetime of the page; the reorderable list widget is shared so
 * global and per-library overrides behave identically.
 */

import { metadataApi } from "./api.js";
import { icon } from "./icons.js";
import { escapeHtml, toast } from "./ui.js";

/* ------------------------------------------------------------------------- */
/* Catalog                                                                   */
/* ------------------------------------------------------------------------- */

let catalogPromise = null;

/**
 * Fetch (and memoise) the registered providers.
 * @returns {Promise<Array<{id: string, label: string, enabled: boolean}>>}
 */
export function providerCatalog() {
  if (!catalogPromise) {
    catalogPromise = metadataApi
      .providers()
      .then(({ data }) => (Array.isArray(data) ? data : []))
      .catch((error) => {
        // Allow a retry on the next call instead of caching the failure.
        catalogPromise = null;
        throw error;
      });
  }
  return catalogPromise;
}

/**
 * Order a catalog by an explicit id list, appending any providers missing from
 * that list in their registry order (so newly added providers still show up).
 *
 * @param {string[]|null|undefined} providerIds
 * @param {Array<object>} catalog
 * @returns {Array<object>}
 */
export function mergeOrder(providerIds, catalog) {
  const list = Array.isArray(catalog) ? catalog : [];
  const byId = new Map(list.map((provider) => [provider.id, provider]));
  const seen = new Set();
  const ordered = [];

  for (const id of providerIds || []) {
    const provider = byId.get(id);
    if (provider && !seen.has(id)) {
      seen.add(id);
      ordered.push(provider);
    }
  }
  for (const provider of list) {
    if (!seen.has(provider.id)) {
      seen.add(provider.id);
      ordered.push(provider);
    }
  }
  return ordered;
}

/* ------------------------------------------------------------------------- */
/* Reorderable list                                                          */
/* ------------------------------------------------------------------------- */

/**
 * Build a reorderable provider list supporting up/down buttons and drag/drop.
 *
 * @param {object} options
 * @param {Array<object>} options.providers initial order
 * @param {boolean} [options.disabled]
 * @param {(ids: string[]) => void} [options.onChange]
 * @returns {{element: HTMLElement, getIds: () => string[], setDisabled: (v: boolean) => void}}
 */
function createOrderList({ providers, disabled = false, onChange }) {
  const element = document.createElement("ul");
  element.className = "priority-list";
  element.setAttribute("role", "list");

  let items = Array.isArray(providers) ? providers.slice() : [];
  let isDisabled = Boolean(disabled);
  let dragIndex = null;

  function ids() {
    return items.map((provider) => provider.id);
  }

  function move(from, to) {
    if (to < 0 || to >= items.length || from === to) return;
    const [moved] = items.splice(from, 1);
    items.splice(to, 0, moved);
    render();
    onChange?.(ids());
  }

  function render() {
    if (!items.length) {
      element.innerHTML = `<li class="priority-empty settings-note">No providers available.</li>`;
      return;
    }
    element.innerHTML = items
      .map(
        (provider, index) => `
        <li class="priority-item" draggable="${isDisabled ? "false" : "true"}"
          data-index="${index}" data-id="${escapeHtml(provider.id)}">
          <span class="priority-grip" aria-hidden="true">${icon("menu", 14)}</span>
          <span class="priority-rank">${index + 1}</span>
          <span class="priority-name">${escapeHtml(provider.label || provider.id)}</span>
          ${provider.enabled === false ? `<span class="badge">Disabled</span>` : ""}
          <span class="priority-controls">
            <button type="button" class="icon-button priority-move" data-move-up="${index}"
              aria-label="Move ${escapeHtml(provider.label || provider.id)} up"
              ${isDisabled || index === 0 ? "disabled" : ""}>${icon("arrowUp", 14)}</button>
            <button type="button" class="icon-button priority-move" data-move-down="${index}"
              aria-label="Move ${escapeHtml(provider.label || provider.id)} down"
              ${isDisabled || index === items.length - 1 ? "disabled" : ""}>${icon("arrowDown", 14)}</button>
          </span>
        </li>`,
      )
      .join("");
  }

  element.addEventListener("click", (event) => {
    if (isDisabled) return;
    const up = event.target.closest("[data-move-up]");
    if (up) {
      const index = Number(up.dataset.moveUp);
      if (Number.isInteger(index)) move(index, index - 1);
      return;
    }
    const down = event.target.closest("[data-move-down]");
    if (down) {
      const index = Number(down.dataset.moveDown);
      if (Number.isInteger(index)) move(index, index + 1);
    }
  });

  /* ---- Drag and drop ---------------------------------------------------- */

  element.addEventListener("dragstart", (event) => {
    if (isDisabled) return;
    const item = event.target.closest(".priority-item");
    if (!item) return;
    dragIndex = Number(item.dataset.index);
    item.classList.add("is-dragging");
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      try {
        event.dataTransfer.setData("text/plain", String(dragIndex));
      } catch {
        /* Some browsers reject custom data; index is tracked in memory. */
      }
    }
  });

  element.addEventListener("dragover", (event) => {
    if (isDisabled) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    const item = event.target.closest(".priority-item");
    if (item && Number(item.dataset.index) !== dragIndex) item.classList.add("is-drop-target");
  });

  element.addEventListener("dragleave", (event) => {
    const item = event.target.closest(".priority-item");
    if (item) item.classList.remove("is-drop-target");
  });

  element.addEventListener("drop", (event) => {
    if (isDisabled) return;
    event.preventDefault();
    const item = event.target.closest(".priority-item");
    if (!item) return;
    item.classList.remove("is-drop-target");
    const to = Number(item.dataset.index);
    if (Number.isInteger(dragIndex) && Number.isInteger(to) && to !== dragIndex) {
      move(dragIndex, to);
    }
    dragIndex = null;
  });

  element.addEventListener("dragend", () => {
    dragIndex = null;
    element.querySelectorAll(".is-dragging, .is-drop-target").forEach((node) => {
      node.classList.remove("is-dragging", "is-drop-target");
    });
  });

  render();

  return {
    element,
    getIds: ids,
    setDisabled(next) {
      isDisabled = Boolean(next);
      render();
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Global priority grid (admin)                                              */
/* ------------------------------------------------------------------------- */

/**
 * Render the global provider-priority grid into `host`.
 * @param {HTMLElement} host
 */
export function renderProviderPriorityGrid(host) {
  if (!host) return;
  host.innerHTML = `<div class="priority-loading"><span class="spinner" aria-hidden="true"></span></div>`;

  Promise.all([providerCatalog(), metadataApi.getPriority()])
    .then(([catalog, { data }]) => {
      const initial = mergeOrder(data?.providerIds || data?.globalProviderIds || [], catalog);

      host.innerHTML = `
        <div class="priority-grid">
          <div class="priority-list-host" data-list-host></div>
          <div class="settings-actions">
            <span class="settings-note" data-priority-note>Drag a provider or use the arrows to reorder.</span>
            <button type="button" class="btn btn--primary btn--sm" data-save-priority>
              ${icon("check", 14)} Save order
            </button>
          </div>
        </div>`;

      const note = host.querySelector("[data-priority-note]");
      const saveButton = host.querySelector("[data-save-priority]");
      const list = createOrderList({
        providers: initial,
        onChange: () => {
          if (note) note.textContent = "Unsaved changes.";
        },
      });
      host.querySelector("[data-list-host]").appendChild(list.element);

      saveButton?.addEventListener("click", async () => {
        saveButton.disabled = true;
        const previous = saveButton.innerHTML;
        saveButton.innerHTML = `<span class="spinner" aria-hidden="true"></span><span>Saving…</span>`;
        try {
          await metadataApi.setPriority({ providerIds: list.getIds(), libraryId: null });
          if (note) note.textContent = "Saved just now.";
          toast("Provider priority saved.", "success");
        } catch (error) {
          if (note) note.textContent = error.message || "Unable to save.";
          toast(error.message || "Unable to save provider priority.", "error");
        } finally {
          saveButton.disabled = false;
          saveButton.innerHTML = previous;
        }
      });
    })
    .catch((error) => {
      host.innerHTML = `<div class="settings-note">${escapeHtml(
        error.message || "Unable to load provider priority.",
      )}</div>`;
    });
}

/* ------------------------------------------------------------------------- */
/* Per-library override (edit library modal)                                 */
/* ------------------------------------------------------------------------- */

/**
 * Mount a per-library provider-priority override with a "Use global default"
 * toggle. Returns a synchronous handle whose `getValue()` can be read when the
 * form submits (the list loads asynchronously underneath).
 *
 * @param {HTMLElement} host
 * @param {string} libraryId
 * @returns {{getValue: () => {providerIds: string[]|null}, destroy: () => void}}
 */
export function createLibraryPriorityOverride(host, libraryId) {
  const state = { useGlobal: true, ids: [], destroyed: false };

  if (host) {
    host.innerHTML = `
      <div class="priority-override">
        <label class="checkbox-field priority-override-toggle">
          <input type="checkbox" data-use-global checked>
          <span>Use global default</span>
        </label>
        <div class="priority-list-host" data-list-host>
          <div class="priority-loading"><span class="spinner" aria-hidden="true"></span></div>
        </div>
        <span class="field-hint">Turn this off to give the library its own provider order.</span>
      </div>`;
  }

  const toggle = host?.querySelector("[data-use-global]");
  const listHost = host?.querySelector("[data-list-host]");
  let list = null;

  const applyDisabled = () => {
    list?.setDisabled(state.useGlobal);
    listHost?.classList.toggle("is-disabled", state.useGlobal);
  };

  toggle?.addEventListener("change", () => {
    state.useGlobal = !toggle.checked;
    applyDisabled();
  });

  const ready = Promise.all([providerCatalog(), metadataApi.getPriority(libraryId)])
    .then(([catalog, { data }]) => {
      if (state.destroyed || !listHost) return;
      state.useGlobal = data?.source !== "library";
      const ids = state.useGlobal
        ? data?.globalProviderIds || data?.providerIds || []
        : data?.providerIds || [];
      state.ids = ids;
      listHost.innerHTML = "";
      list = createOrderList({ providers: mergeOrder(ids, catalog) });
      listHost.appendChild(list.element);
      if (toggle) toggle.checked = state.useGlobal;
      applyDisabled();
    })
    .catch(() => {
      if (listHost) {
        listHost.innerHTML = `<span class="settings-note">Provider priority unavailable.</span>`;
      }
    });

  return {
    /** Resolves once the current order has loaded; await before reading getValue(). */
    ready,
    getValue() {
      return { providerIds: state.useGlobal ? null : list ? list.getIds() : state.ids };
    },
    destroy() {
      state.destroyed = true;
    },
  };
}
