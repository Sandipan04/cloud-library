/**
 * libraries.js — library data, tree helpers and admin dialogs.
 *
 * Libraries are a single level deep: a top-level library may contain child
 * sub-libraries, but a child can never contain another library. The sidebar
 * tree, upload rows and the book-detail form all share the flat → tree helpers
 * here so they stay consistent.
 *
 * Every mutation broadcasts through `setLibraries()` (which emits
 * `libraries:changed`), keeping the sidebar and routed view in sync without
 * direct coupling between modules.
 */

import { librariesApi, metadataApi } from "./api.js";
import { icon } from "./icons.js";
import { createLibraryPriorityOverride } from "./metadata-priority.js";
import { setLibraries, state } from "./store.js";
import {
  confirmDialog,
  escapeHtml,
  openCardMenu,
  openModal,
  toast,
} from "./ui.js";

/** Stable id of the seeded default library. It can never be deleted. */
export const DEFAULT_LIBRARY_ID = "00000000-0000-0000-0000-000000000001";

/* ------------------------------------------------------------------------- */
/* Data                                                                      */
/* ------------------------------------------------------------------------- */

/** Reload libraries from the API and push them into the shared store. */
export async function refreshLibraries() {
  const { data } = await librariesApi.list();
  setLibraries(data || []);
  return data || [];
}

/** Look up a library by id in the shared store. */
export function libraryById(id) {
  if (!id) return null;
  return (state.libraries || []).find((library) => library.id === id) || null;
}

/** Display name for a library id, or "" when unknown. */
export function libraryName(id) {
  return libraryById(id)?.name || "";
}

function byPosition(a, b) {
  return (
    (a.position ?? 0) - (b.position ?? 0) ||
    String(a.name || "").localeCompare(String(b.name || ""))
  );
}

/**
 * Group the flat API list into ordered top-level nodes with their children.
 * @returns {Array<{library: object, children: object[]}>}
 */
export function libraryTree(libraries = state.libraries) {
  const list = Array.isArray(libraries) ? libraries : [];
  const childrenOf = new Map();
  for (const library of list) {
    const key = library.parentId || "";
    if (!childrenOf.has(key)) childrenOf.set(key, []);
    childrenOf.get(key).push(library);
  }

  return (childrenOf.get("") || [])
    .slice()
    .sort(byPosition)
    .map((library) => ({
      library,
      children: (childrenOf.get(library.id) || []).slice().sort(byPosition),
    }));
}

/** Flatten parent → child into rows carrying their indent depth. */
export function flattenedLibraries(libraries = state.libraries) {
  const rows = [];
  for (const { library, children } of libraryTree(libraries)) {
    rows.push({ library, depth: 0 });
    for (const child of children) rows.push({ library: child, depth: 1 });
  }
  return rows;
}

/**
 * `<option>` markup for a library `<select>`, indenting child libraries.
 *
 * @param {string} [selectedId]
 * @param {object} [options]
 * @param {string} [options.placeholder] optional empty leading option
 */
export function libraryOptionsHtml(selectedId, { placeholder = "" } = {}) {
  const rows = flattenedLibraries();
  const parts = [];
  if (placeholder) parts.push(`<option value="">${escapeHtml(placeholder)}</option>`);

  if (!rows.length) {
    // Before the first load, still offer the stable default so uploads work.
    parts.push(
      `<option value="${DEFAULT_LIBRARY_ID}"${selectedId === DEFAULT_LIBRARY_ID ? " selected" : ""}>Default library</option>`,
    );
    return parts.join("");
  }

  for (const { library, depth } of rows) {
    const prefix = depth ? "&nbsp;&nbsp;&nbsp;&nbsp;" : "";
    const selected = library.id === selectedId ? " selected" : "";
    parts.push(
      `<option value="${escapeHtml(library.id)}"${selected}>${prefix}${escapeHtml(library.name)}</option>`,
    );
  }
  return parts.join("");
}

/* ------------------------------------------------------------------------- */
/* Dialogs                                                                   */
/* ------------------------------------------------------------------------- */

function textOrNull(value) {
  const trimmed = String(value ?? "").trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Shared create/rename form.
 * @param {object} options
 * @param {string} options.title
 * @param {string} options.submitLabel
 * @param {string} [options.initialName]
 * @param {string} [options.initialDescription]
 * @param {string} [options.initialIcon]
 * @param {string} [options.priorityLibraryId] enable the per-library provider override
 * @param {(values: {name: string, description: string|null, icon: string|null}) => Promise<void>} options.onSubmit
 */
function openLibraryForm({
  title,
  submitLabel,
  initialName = "",
  initialDescription = "",
  initialIcon = "",
  priorityLibraryId = null,
  onSubmit,
}) {
  let busy = false;

  const content = document.createElement("div");
  content.className = "shelf-form";
  content.innerHTML = `
    <div class="field">
      <label class="field-label" for="library-name">Name</label>
      <input class="input" id="library-name" name="name" type="text" maxlength="100"
        required autocomplete="off" placeholder="e.g. Science fiction"
        value="${escapeHtml(initialName)}" autofocus>
    </div>
    <div class="field">
      <label class="field-label" for="library-description">Description
        <span class="field-hint">(optional)</span></label>
      <textarea class="textarea" id="library-description" name="description" maxlength="1000"
        placeholder="What belongs in this library?">${escapeHtml(initialDescription)}</textarea>
    </div>
    <div class="field">
      <label class="field-label" for="library-icon">Icon
        <span class="field-hint">(optional)</span></label>
      <input class="input" id="library-icon" name="icon" type="text" maxlength="40"
        autocomplete="off" placeholder="library" value="${escapeHtml(initialIcon)}">
    </div>
    ${
      priorityLibraryId && state.user?.role === "admin"
        ? `<div class="field">
             <span class="field-label">Provider priority</span>
             <div data-priority-override></div>
           </div>`
        : ""
    }
    <div class="field-error" data-error hidden></div>`;

  const footer = document.createElement("div");
  footer.style.display = "contents";
  footer.innerHTML = `
    <button type="button" class="btn btn--secondary" data-cancel>Cancel</button>
    <button type="button" class="btn btn--primary" data-submit>${escapeHtml(submitLabel)}</button>`;

  const dialog = openModal({ title, size: "narrow", content, footer });
  const nameInput = content.querySelector('[name="name"]');
  const descriptionInput = content.querySelector('[name="description"]');
  const iconInput = content.querySelector('[name="icon"]');
  const errorEl = content.querySelector("[data-error]");
  const submitButton = footer.querySelector("[data-submit]");

  // Provider priority override is available to admins editing an existing library.
  const priorityHost = content.querySelector("[data-priority-override]");
  const priorityHandle =
    priorityHost && priorityLibraryId && state.user?.role === "admin"
      ? createLibraryPriorityOverride(priorityHost, priorityLibraryId)
      : null;

  const fail = (message) => {
    errorEl.textContent = message;
    errorEl.hidden = false;
    nameInput.setAttribute("aria-invalid", "true");
    nameInput.focus();
  };

  async function submit() {
    if (busy) return;
    errorEl.hidden = true;
    nameInput.removeAttribute("aria-invalid");
    const name = nameInput.value.trim();
    if (!name) {
      fail("Give the library a name.");
      return;
    }
    busy = true;
    submitButton.disabled = true;
    const previous = submitButton.innerHTML;
    submitButton.innerHTML = `<span class="spinner" aria-hidden="true"></span>`;
    try {
      await onSubmit({
        name,
        description: textOrNull(descriptionInput.value),
        icon: textOrNull(iconInput.value),
      });
      if (priorityHandle) {
        await priorityHandle.ready;
        const { providerIds } = priorityHandle.getValue();
        await metadataApi.setPriority({ providerIds, libraryId: priorityLibraryId });
      }
      dialog.close();
    } catch (error) {
      busy = false;
      submitButton.disabled = false;
      submitButton.innerHTML = previous;
      fail(error.message || "Something went wrong.");
    }
  }

  footer.querySelector("[data-cancel]").addEventListener("click", () => dialog.close());
  submitButton.addEventListener("click", submit);
  nameInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submit();
    }
  });
}

/**
 * Create a top-level library, or a sub-library when `parentId` is supplied.
 */
export function openCreateLibraryDialog({ parentId = null, onCreated } = {}) {
  const parent = libraryById(parentId);
  openLibraryForm({
    title: parent ? `New sub-library in “${parent.name}”` : "New library",
    submitLabel: parent ? "Create sub-library" : "Create library",
    onSubmit: async ({ name, description, icon }) => {
      const { data } = await librariesApi.create({
        name,
        parentId: parentId || null,
        description,
        icon,
      });
      await refreshLibraries();
      toast(`Library “${name}” created.`, "success");
      onCreated?.(data);
    },
  });
}

/** Rename (and tweak description/icon) of an existing library. */
export function openRenameLibraryDialog(library) {
  openLibraryForm({
    title: "Rename library",
    initialName: library.name,
    initialDescription: library.description || "",
    initialIcon: library.icon || "",
    priorityLibraryId: library.id,
    submitLabel: "Save changes",
    onSubmit: async ({ name, description, icon }) => {
      await librariesApi.update(library.id, { name, description, icon });
      await refreshLibraries();
      toast("Library updated.", "success");
    },
  });
}

/**
 * Move a library under another top-level library (or back to the top level).
 *
 * Only top-level libraries qualify as parents — moving a library that already
 * has children is disabled in the row menu because it would create a third
 * level, which the backend rejects.
 */
export function openReparentLibraryDialog(library) {
  const candidates = flattenedLibraries()
    .filter(({ library: item }) => !item.parentId && item.id !== library.id)
    .map(({ library: item }) => item);

  let busy = false;
  const content = document.createElement("div");
  content.innerHTML = `
    <div class="field">
      <label class="field-label" for="library-parent">Parent library</label>
      <select class="select" id="library-parent" data-parent>
        <option value="">Top level (no parent)</option>
        ${candidates
          .map(
            (item) =>
              `<option value="${escapeHtml(item.id)}"${item.id === library.parentId ? " selected" : ""}>${escapeHtml(item.name)}</option>`,
          )
          .join("")}
      </select>
    </div>
    <p class="field-hint">Sub-libraries are one level deep.</p>
    <div class="field-error" data-error hidden></div>`;

  const footer = document.createElement("div");
  footer.style.display = "contents";
  footer.innerHTML = `
    <button type="button" class="btn btn--secondary" data-cancel>Cancel</button>
    <button type="button" class="btn btn--primary" data-submit>Move library</button>`;

  const dialog = openModal({ title: "Reparent library", size: "narrow", content, footer });
  const select = content.querySelector("[data-parent]");
  const errorEl = content.querySelector("[data-error]");
  const submitButton = footer.querySelector("[data-submit]");

  footer.querySelector("[data-cancel]").addEventListener("click", () => dialog.close());

  submitButton.addEventListener("click", async () => {
    if (busy) return;
    errorEl.hidden = true;
    const parentId = select.value || null;
    if (parentId === (library.parentId || null)) {
      dialog.close();
      return;
    }
    busy = true;
    submitButton.disabled = true;
    const previous = submitButton.innerHTML;
    submitButton.innerHTML = `<span class="spinner" aria-hidden="true"></span>`;
    try {
      await librariesApi.update(library.id, { parentId });
      await refreshLibraries();
      toast("Library moved.", "success");
      dialog.close();
    } catch (error) {
      busy = false;
      submitButton.disabled = false;
      submitButton.innerHTML = previous;
      errorEl.textContent = error.message || "Unable to move the library.";
      errorEl.hidden = false;
    }
  });
}

/** Confirm + delete a library (the backend reassigns its contents first). */
export async function confirmDeleteLibrary(library) {
  if (library.id === DEFAULT_LIBRARY_ID) {
    toast("The default library can’t be deleted.", "info");
    return;
  }

  const confirmed = await confirmDialog({
    title: `Delete “${library.name}”?`,
    message:
      "Books and sub-libraries are moved out of this library before it is removed. This can’t be undone.",
    confirmLabel: "Delete library",
  });
  if (!confirmed) return;

  try {
    await librariesApi.remove(library.id);
    await refreshLibraries();
    toast("Library deleted.", "success");
    window.dispatchEvent(new CustomEvent("library:deleted", { detail: { id: library.id } }));
  } catch (error) {
    toast(error.message || "Unable to delete the library.", "error");
  }
}

/**
 * Context menu for a library row in the sidebar.
 * @param {HTMLElement} anchor
 * @param {object} library
 */
export function openLibraryRowMenu(anchor, library) {
  const isDefault = library.id === DEFAULT_LIBRARY_ID;
  const isTopLevel = !library.parentId;
  const hasChildren = (state.libraries || []).some((item) => item.parentId === library.id);

  const items = [
    {
      label: "Rename",
      icon: "pencil",
      onSelect: () => openRenameLibraryDialog(library),
    },
  ];

  // Sub-libraries can only be created under a top-level library.
  if (isTopLevel) {
    items.push({
      label: "New sub-library",
      icon: "plus",
      onSelect: () => openCreateLibraryDialog({ parentId: library.id }),
    });
  }

  items.push({
    label: "Reparent",
    icon: "folder",
    // A parent with children can't move without creating a third level.
    disabled: isTopLevel && hasChildren,
    onSelect: () => openReparentLibraryDialog(library),
  });

  items.push({ divider: true });

  items.push({
    label: "Delete",
    icon: "trash",
    danger: true,
    disabled: isDefault,
    onSelect: () => confirmDeleteLibrary(library),
  });

  openCardMenu(anchor, items);
}
