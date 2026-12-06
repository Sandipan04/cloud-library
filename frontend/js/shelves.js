/**
 * shelves.js — shelf CRUD dialogs and the "add books to shelf" flow.
 *
 * All mutations broadcast through `setShelves()` (which emits
 * `shelves:changed`) so the sidebar and library stay in sync without any
 * direct coupling between modules.
 */

import { shelvesApi } from "./api.js";
import { icon } from "./icons.js";
import { setShelves, state } from "./store.js";
import {
  confirmDialog,
  escapeHtml,
  openCardMenu,
  openModal,
  toast,
} from "./ui.js";

/** Reload shelves from the API and push them into the shared store. */
export async function refreshShelves() {
  const { data } = await shelvesApi.list();
  setShelves(data || []);
  return data || [];
}

/**
 * Shared create/rename dialog.
 * @param {object} options
 * @param {string} options.title
 * @param {string} [options.initialName]
 * @param {string} [options.initialDescription]
 * @param {string} options.submitLabel
 * @param {(values: {name: string, description: string}) => Promise<void>} options.onSubmit
 */
function openShelfForm({ title, initialName = "", initialDescription = "", submitLabel, onSubmit }) {
  let busy = false;

  const content = document.createElement("div");
  content.className = "shelf-form";
  content.innerHTML = `
    <div class="field">
      <label class="field-label" for="shelf-name">Name</label>
      <input class="input" id="shelf-name" name="name" type="text" maxlength="100"
        required autocomplete="off" placeholder="e.g. Want to read" value="${escapeHtml(initialName)}" autofocus>
    </div>
    <div class="field">
      <label class="field-label" for="shelf-description">Description <span class="field-hint">(optional)</span></label>
      <textarea class="textarea" id="shelf-description" name="description" maxlength="1000"
        placeholder="What belongs in this shelf?">${escapeHtml(initialDescription)}</textarea>
    </div>
    <div class="field-error" data-error hidden></div>`;

  const footer = document.createElement("div");
  footer.style.display = "contents";
  footer.innerHTML = `
    <button type="button" class="btn btn--secondary" data-cancel>Cancel</button>
    <button type="button" class="btn btn--primary" data-submit>${escapeHtml(submitLabel)}</button>`;

  const dialog = openModal({ title, size: "narrow", content, footer });
  const nameInput = content.querySelector('[name="name"]');
  const descriptionInput = content.querySelector('[name="description"]');
  const errorEl = content.querySelector("[data-error]");
  const submitButton = footer.querySelector("[data-submit]");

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
      fail("Give the shelf a name.");
      return;
    }
    busy = true;
    submitButton.disabled = true;
    const previous = submitButton.innerHTML;
    submitButton.innerHTML = `<span class="spinner" aria-hidden="true"></span>`;
    try {
      await onSubmit({ name, description: descriptionInput.value.trim() });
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

/** Open the "New shelf" dialog. */
export function openCreateShelfDialog({ onCreated } = {}) {
  openShelfForm({
    title: "New shelf",
    submitLabel: "Create shelf",
    onSubmit: async ({ name, description }) => {
      const { data } = await shelvesApi.create({ name, description });
      await refreshShelves();
      toast(`Shelf “${name}” created.`, "success");
      onCreated?.(data);
    },
  });
}

/** Open the rename dialog for a shelf. */
export function openRenameShelfDialog(shelf) {
  openShelfForm({
    title: "Rename shelf",
    initialName: shelf.name,
    initialDescription: shelf.description || "",
    submitLabel: "Save changes",
    onSubmit: async ({ name, description }) => {
      await shelvesApi.update(shelf.id, { name, description });
      await refreshShelves();
      toast("Shelf updated.", "success");
    },
  });
}

/** Confirm + delete a shelf (books stay in the library). */
export async function confirmDeleteShelf(shelf) {
  const confirmed = await confirmDialog({
    title: `Delete “${shelf.name}”?`,
    message: "This removes the shelf only. The books remain in your library.",
    confirmLabel: "Delete shelf",
  });
  if (!confirmed) return;

  try {
    await shelvesApi.remove(shelf.id);
    await refreshShelves();
    toast("Shelf deleted.", "success");
    window.dispatchEvent(new CustomEvent("shelf:deleted", { detail: { id: shelf.id } }));
  } catch (error) {
    toast(error.message || "Unable to delete the shelf.", "error");
  }
}

/** Context menu for a shelf row in the sidebar. */
export function openShelfRowMenu(anchor, shelf) {
  openCardMenu(anchor, [
    { label: "Rename shelf", icon: "pencil", onSelect: () => openRenameShelfDialog(shelf) },
    { divider: true },
    {
      label: "Delete shelf",
      icon: "trash",
      danger: true,
      onSelect: () => confirmDeleteShelf(shelf),
    },
  ]);
}

/**
 * Let the user pick a shelf to add one or more books to.
 * @param {string[]} bookIds
 */
export function promptAddToShelf(bookIds) {
  const ids = Array.from(new Set(bookIds || []));
  if (ids.length === 0) return;

  const shelves = state.shelves || [];
  if (shelves.length === 0) {
    toast("Create a shelf first, then add books to it.", "info");
    openCreateShelfDialog();
    return;
  }

  let busy = false;
  const content = document.createElement("div");
  content.className = "shelf-picker";
  content.innerHTML = shelves
    .map(
      (shelf) => `
        <button type="button" class="menu-item" data-shelf-id="${escapeHtml(shelf.id)}">
          <span class="sidebar-item-icon">${icon("shelves", 15)}</span>
          <span class="sidebar-item-text">${escapeHtml(shelf.name)}</span>
          <span class="sidebar-item-count">${shelf.bookCount ?? 0}</span>
        </button>`,
    )
    .join("");

  const dialog = openModal({
    title: ids.length === 1 ? "Add book to shelf" : `Add ${ids.length} books to shelf`,
    size: "narrow",
    content,
  });

  content.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-shelf-id]");
    if (!button || busy) return;
    const shelfId = button.dataset.shelfId;
    const shelf = shelves.find((item) => item.id === shelfId);
    busy = true;
    buttons_SetDisabled(true);
    try {
      const { data } = await shelvesApi.addBooks(shelfId, ids);
      const added = data?.added ?? ids.length;
      const present = data?.alreadyPresent ?? 0;
      const parts = [];
      if (added > 0) parts.push(`${added} added`);
      if (present > 0) parts.push(`${present} already there`);
      toast(`${shelf?.name || "Shelf"}: ${parts.join(", ") || "no change"}.`, "success");
      dialog.close();
      await refreshShelves();
    } catch (error) {
      busy = false;
      buttons_SetDisabled(false);
      toast(error.message || "Unable to add to the shelf.", "error");
    }
  });

  function buttons_SetDisabled(disabled) {
    content.querySelectorAll("[data-shelf-id]").forEach((button) => {
      button.disabled = disabled;
    });
  }
}
