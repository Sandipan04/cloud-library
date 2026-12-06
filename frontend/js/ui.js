/**
 * ui.js — shared DOM helpers, formatting, modals, toasts and download actions.
 * Kept framework-free: everything builds real DOM nodes and real buttons.
 */

import { icon } from "./icons.js";
import { booksApi } from "./api.js";

/* ---- DOM helpers -------------------------------------------------------- */

export function qs(selector, scope = document) {
  return scope.querySelector(selector);
}

export function qsa(selector, scope = document) {
  return Array.from(scope.querySelectorAll(selector));
}

/** Escape a string for safe interpolation into innerHTML templates. */
export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return char;
    }
  });
}

export function initials(name) {
  const parts = String(name || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

/* ---- Formatting --------------------------------------------------------- */

export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const exponent = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  const scaled = value / 1024 ** exponent;
  const digits = scaled >= 100 || exponent === 0 ? 0 : scaled >= 10 ? 1 : 2;
  return `${scaled.toFixed(digits)} ${units[exponent]}`;
}

export function formatDate(value, withTime = false) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    ...(withTime ? { hour: "2-digit", minute: "2-digit" } : {}),
  });
}

export function relativeTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const diff = Date.now() - date.getTime();
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (diff < minute) return "just now";
  if (diff < hour) return `${Math.floor(diff / minute)}m ago`;
  if (diff < day) return `${Math.floor(diff / hour)}h ago`;
  if (diff < 30 * day) return `${Math.floor(diff / day)}d ago`;
  return formatDate(value);
}

export function debounce(fn, wait = 250) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

/* ---- Deterministic cover fallback --------------------------------------- */

/** Stable 32-bit hash (FNV-1a) so a book always gets the same gradient. */
function hashSeed(input) {
  let hash = 0x811c9dc5;
  const text = String(input || "book");
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function gradientFor(seed) {
  const hash = hashSeed(seed);
  const hueA = hash % 360;
  const hueB = (hueA + 28 + ((hash >>> 8) % 60)) % 360;
  const satA = 28 + ((hash >>> 16) % 22);
  const satB = 22 + ((hash >>> 20) % 20);
  const lightA = 34 + ((hash >>> 4) % 14);
  const lightB = 18 + ((hash >>> 12) % 14);
  return {
    start: `hsl(${hueA} ${satA}% ${lightA}%)`,
    end: `hsl(${hueB} ${satB}% ${lightB}%)`,
  };
}

export function coverFallbackHtml(book) {
  const gradient = gradientFor(`${book.title || ""}|${(book.authors || []).join(",")}`);
  const author = (book.authors || []).join(", ") || "Unknown author";
  return `<div class="book-cover--fallback" style="--grad-start:${gradient.start};--grad-end:${gradient.end}">
      <span class="fallback-title">${escapeHtml(book.title || "Untitled")}</span>
      <span class="fallback-author">${escapeHtml(author)}</span>
    </div>`;
}

/* ---- Toast -------------------------------------------------------------- */

function ensureToastRegion() {
  let region = document.getElementById("toast-region");
  if (!region) {
    region = document.createElement("div");
    region.id = "toast-region";
    region.className = "toast-region";
    region.setAttribute("role", "status");
    region.setAttribute("aria-live", "polite");
    document.body.appendChild(region);
  }
  return region;
}

/**
 * Show a transient toast.
 * @param {string} message
 * @param {"success"|"error"|"info"} [type="info"]
 * @param {number} [timeout=4200]
 */
export function toast(message, type = "info", timeout = 4200) {
  const region = ensureToastRegion();
  const node = document.createElement("div");
  node.className = `toast toast--${type}`;
  const iconName = type === "success" ? "check" : type === "error" ? "alert" : "info";
  node.innerHTML = `
    <span class="toast-icon">${icon(iconName, 16)}</span>
    <span class="toast-message">${escapeHtml(message)}</span>
    <button class="toast-close icon-button" type="button" aria-label="Dismiss">${icon("x", 14)}</button>`;
  region.appendChild(node);

  const remove = () => {
    node.classList.add("is-leaving");
    setTimeout(() => node.remove(), 160);
  };
  node.querySelector(".toast-close").addEventListener("click", remove);
  if (timeout > 0) setTimeout(remove, timeout);
  return node;
}

/* ---- Modal -------------------------------------------------------------- */

let modalSequence = 0;

/**
 * Open a modal dialog.
 *
 * @param {object} options
 * @param {string} [options.title]
 * @param {string} [options.subtitle]
 * @param {string|Node} [options.content]
 * @param {string|Node|null} [options.footer]
 * @param {"wide"|"narrow"|""} [options.size]
 * @param {boolean} [options.dismissible]
 * @param {Function} [options.onClose]
 */
export function openModal(options = {}) {
  const {
    title = "",
    subtitle = "",
    content = "",
    footer = null,
    size = "",
    dismissible = true,
    onClose = null,
  } = options;

  const previouslyFocused = document.activeElement;
  const id = `modal-${(modalSequence += 1)}`;

  const root = document.createElement("div");
  root.className = "modal-root";
  root.dataset.modalId = id;
  root.innerHTML = `
    <div class="modal-scrim" data-modal-scrim></div>
    <div class="modal ${size ? `modal--${size}` : ""}" role="dialog" aria-modal="true" aria-labelledby="${id}-title">
      <div class="modal-header">
        <div>
          <div class="modal-title" id="${id}-title">${escapeHtml(title)}</div>
          ${subtitle ? `<div class="modal-subtitle">${escapeHtml(subtitle)}</div>` : ""}
        </div>
        <button class="icon-button modal-close" type="button" data-modal-close aria-label="Close dialog">${icon("x", 18)}</button>
      </div>
      <div class="modal-body"></div>
      ${footer ? '<div class="modal-footer"></div>' : ""}
    </div>`;

  const modalEl = root.querySelector(".modal");
  const bodyEl = root.querySelector(".modal-body");
  const footerEl = root.querySelector(".modal-footer");

  if (content instanceof Node) bodyEl.appendChild(content);
  else bodyEl.innerHTML = content;

  if (footer) {
    if (footer instanceof Node) footerEl.appendChild(footer);
    else footerEl.innerHTML = footer;
  }

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKeydown);
    root.remove();
    if (previouslyFocused instanceof HTMLElement) previouslyFocused.focus();
    if (typeof onClose === "function") onClose();
  };

  function onKeydown(event) {
    if (event.key === "Escape" && dismissible) {
      event.preventDefault();
      close();
    }
    if (event.key === "Tab") {
      const focusables = modalEl.querySelectorAll(
        'a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex="-1"])',
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  root.querySelector("[data-modal-close]")?.addEventListener("click", close);
  root.querySelector("[data-modal-scrim]")?.addEventListener("click", () => {
    if (dismissible) close();
  });
  document.addEventListener("keydown", onKeydown);
  document.body.appendChild(root);

  // Focus the first meaningful control.
  const autoFocus =
    bodyEl.querySelector("[autofocus]") ||
    bodyEl.querySelector("input, select, textarea, button") ||
    modalEl.querySelector("[data-modal-close]");
  autoFocus?.focus();

  return { root, modal: modalEl, body: bodyEl, footer: footerEl, close };
}

/**
 * Destructive confirmation dialog.
 * @returns {Promise<boolean>}
 */
export function confirmDialog({ title, message, confirmLabel = "Confirm", danger = true }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      dialog.close();
      resolve(value);
    };

    const footer = document.createElement("div");
    footer.style.display = "contents";
    footer.innerHTML = `
      <button type="button" class="btn btn--secondary" data-cancel>Cancel</button>
      <button type="button" class="btn ${danger ? "btn--danger" : "btn--primary"}" data-confirm>${escapeHtml(confirmLabel)}</button>`;

    const dialog = openModal({
      title,
      size: "narrow",
      content: `<p class="confirm-body">${escapeHtml(message)}</p>`,
      footer,
      onClose: () => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      },
    });

    footer.querySelector("[data-cancel]").addEventListener("click", () => finish(false));
    footer.querySelector("[data-confirm]").addEventListener("click", () => finish(true));
  });
}

/* ---- Card context menu positioning ------------------------------------- */

let activeCardMenu = null;

export function closeCardMenu() {
  if (activeCardMenu) {
    activeCardMenu.remove();
    activeCardMenu = null;
  }
}

/**
 * Open a floating card menu anchored to an element.
 * @param {HTMLElement} anchor
 * @param {Array<{label:string, icon?:string, danger?:boolean, divider?:boolean, onSelect:Function}>} items
 */
export function openCardMenu(anchor, items) {
  closeCardMenu();
  const menu = document.createElement("div");
  menu.className = "card-menu";
  menu.setAttribute("role", "menu");

  for (const item of items) {
    if (item.divider) {
      const divider = document.createElement("div");
      divider.className = "menu-divider";
      menu.appendChild(divider);
      continue;
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = `menu-item${item.danger ? " menu-item--danger" : ""}`;
    button.setAttribute("role", "menuitem");
    if (item.disabled) {
      button.disabled = true;
      button.setAttribute("aria-disabled", "true");
    }
    button.innerHTML = `${item.icon ? icon(item.icon, 15) : ""}<span>${escapeHtml(item.label)}</span>`;
    button.addEventListener("click", (event) => {
      event.stopPropagation();
      closeCardMenu();
      item.onSelect?.();
    });
    menu.appendChild(button);
  }

  document.body.appendChild(menu);
  activeCardMenu = menu;

  const rect = anchor.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  let left = rect.right - menuRect.width;
  let top = rect.bottom + 6;
  if (left < 8) left = 8;
  if (left + menuRect.width > window.innerWidth - 8) left = window.innerWidth - menuRect.width - 8;
  if (top + menuRect.height > window.innerHeight - 8) top = rect.top - menuRect.height - 6;
  if (top < 8) top = 8;
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;

  const dismiss = (event) => {
    if (menu.contains(event.target)) return;
    closeCardMenu();
    document.removeEventListener("pointerdown", dismiss, true);
    document.removeEventListener("keydown", onKey, true);
  };
  const onKey = (event) => {
    if (event.key === "Escape") dismiss(event);
  };
  setTimeout(() => {
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("keydown", onKey, true);
  }, 0);

  return menu;
}

/* ---- Download ----------------------------------------------------------- */

/** Resolve a presigned URL and trigger a browser download. */
export async function downloadBook(book) {
  try {
    const { data } = await booksApi.download(book.id);
    const link = document.createElement("a");
    link.href = data.url;
    link.download = data.filename || `${book.title || "book"}`;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
    return true;
  } catch (error) {
    toast(error.message || "Download failed.", "error");
    return false;
  }
}

/* ---- Slice 3B hooks ----------------------------------------------------- */

const SLICE3B_LABELS = {
  upload: "Upload",
  "bulk-download": "Bulk download",
  share: "Sharing",
};

/**
 * Broadcast a request for a Slice 3B feature (upload modal, bulk ZIP download,
 * share dialog). A future module can listen for `slice3b:<action>`, call
 * `preventDefault()` on the event and take over. If nobody handles it we fall
 * back to a friendly info toast so the button never feels broken.
 *
 * @param {"upload"|"bulk-download"|"share"} action
 * @param {object} [detail]
 * @returns {boolean} true when a handler intercepted the request
 */
export function requestSlice3b(action, detail = {}) {
  const event = new CustomEvent(`slice3b:${action}`, {
    detail: { action, ...detail },
    cancelable: true,
  });
  const handled = !window.dispatchEvent(event);
  if (!handled) {
    const label = SLICE3B_LABELS[action] || "This feature";
    toast(`${label} arrives in the next update.`, "info");
  }
  return handled;
}

/* ---- Misc --------------------------------------------------------------- */

export function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
