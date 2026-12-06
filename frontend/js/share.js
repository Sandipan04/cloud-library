/**
 * share.js — expiring share links for Slice 3B.
 *
 * Lists a book's existing links (`GET /api/books/:id/shares`), lets the owner
 * revoke them, and creates new time-limited links (`POST /api/books/:id/share`)
 * with an optional download cap. Each link can be copied, opened in WhatsApp
 * (`whatsappUrl`) or emailed (`POST /api/shares/:id/email`, with a `mailto:`
 * fallback when the server has no mail relay configured).
 */

import { booksApi, sharesApi } from "./api.js";
import { icon } from "./icons.js";
import { confirmDialog, escapeHtml, formatDate, openModal, toast } from "./ui.js";

const EXPIRY_OPTIONS = [
  { label: "1 hour", seconds: 3600 },
  { label: "1 day", seconds: 86_400 },
  { label: "7 days", seconds: 604_800 },
  { label: "30 days", seconds: 2_592_000 },
  { label: "90 days", seconds: 7_776_000 },
];
const DEFAULT_EXPIRY = 604_800;

export function initShare() {
  window.addEventListener("slice3b:share", (event) => {
    event.preventDefault();
    const bookIds = Array.isArray(event.detail?.bookIds) ? event.detail.bookIds : [];
    const bookId = bookIds.find(Boolean);
    if (!bookId) {
      toast("Choose a book to share first.", "info");
      return;
    }
    openShareDialog(bookId);
  });
}

async function openShareDialog(bookId) {
  let shares;
  try {
    const { data } = await sharesApi.list(bookId);
    shares = Array.isArray(data) ? data : [];
  } catch (error) {
    toast(error?.message || "Could not load share links.", "error");
    return;
  }

  const book = await booksApi
    .detail(bookId)
    .then((response) => response.data)
    .catch(() => null);

  const content = document.createElement("div");
  content.className = "share";
  content.innerHTML = `
    <section class="share-create">
      <div class="share-section-title">Create a share link</div>
      <div class="share-form">
        <div class="field">
          <label class="field-label" for="share-expiry">Expires in</label>
          <select class="select" id="share-expiry" data-expiry>
            ${EXPIRY_OPTIONS.map(
              (option) =>
                `<option value="${option.seconds}"${option.seconds === DEFAULT_EXPIRY ? " selected" : ""}>${option.label}</option>`,
            ).join("")}
          </select>
        </div>
        <div class="field">
          <label class="field-label" for="share-max">Max downloads</label>
          <input class="input" id="share-max" data-max type="number" min="1" max="1000"
            placeholder="Unlimited" inputmode="numeric">
        </div>
        <div class="field">
          <label class="field-label" for="share-email">Recipient email (optional)</label>
          <input class="input" id="share-email" data-email type="email" placeholder="reader@example.com">
        </div>
        <div class="field" style="grid-column:1 / -1">
          <label class="field-label" for="share-message">Message (optional)</label>
          <textarea class="textarea" id="share-message" data-message rows="2"
            placeholder="Add a note to the email"></textarea>
        </div>
      </div>
      <button type="button" class="btn btn--primary" data-create>
        ${icon("link", 16)} Create link
      </button>
    </section>

    <hr class="divider">

    <section class="share-existing">
      <div class="share-section-title">Share links</div>
      <div class="share-list" data-share-list></div>
    </section>`;

  const dialog = openModal({
    title: book?.title ? `Share “${book.title}”` : "Share book",
    subtitle: "Anyone with a link can download this book until it expires.",
    size: "",
    content,
  });

  const listEl = content.querySelector("[data-share-list]");
  const createButton = content.querySelector("[data-create]");
  const expiryEl = content.querySelector("[data-expiry]");
  const maxEl = content.querySelector("[data-max]");
  const emailEl = content.querySelector("[data-email]");
  const messageEl = content.querySelector("[data-message]");

  const state = { shares };

  function renderList() {
    if (!state.shares.length) {
      listEl.innerHTML = `<div class="share-empty">No share links yet. Create one above.</div>`;
      return;
    }
    // Active links first, then revoked/expired ones.
    const sorted = [...state.shares].sort((a, b) => shareStatus(a).rank - shareStatus(b).rank);
    listEl.innerHTML = sorted
      .map((share) => {
        const status = shareStatus(share);
        const downloads =
          share.maxDownloads != null
            ? `${share.downloadCount} / ${share.maxDownloads} downloads`
            : `${share.downloadCount} download${share.downloadCount === 1 ? "" : "s"}`;
        return `
          <div class="share-item${status.active ? "" : " is-inactive"}" data-share-id="${escapeHtml(share.id)}">
            <div class="share-item-main">
              <div class="share-item-url" title="${escapeHtml(share.url)}">${escapeHtml(share.url)}</div>
              <div class="share-item-meta">
                <span class="badge ${status.badgeClass}">${escapeHtml(status.label)}</span>
                <span>Expires ${escapeHtml(formatDate(share.expiresAt, true))}</span>
                <span>${escapeHtml(downloads)}</span>
              </div>
            </div>
            <div class="share-item-actions">
              <button type="button" class="icon-button" data-copy title="Copy link" aria-label="Copy link"
                ${status.active ? "" : "disabled"}>${icon("copy", 15)}</button>
              <button type="button" class="icon-button" data-whatsapp title="Share on WhatsApp"
                aria-label="Share on WhatsApp" ${status.active ? "" : "disabled"}>${icon("whatsapp", 15)}</button>
              <button type="button" class="icon-button" data-email title="Send by email"
                aria-label="Send by email" ${status.active ? "" : "disabled"}>${icon("mail", 15)}</button>
              <button type="button" class="icon-button share-revoke" data-revoke title="Revoke link"
                aria-label="Revoke link" ${status.active ? "" : "disabled"}>${icon("trash", 15)}</button>
            </div>
          </div>`;
      })
      .join("");
  }

  function findShare(shareId) {
    return state.shares.find((share) => share.id === shareId) || null;
  }

  listEl.addEventListener("click", async (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const item = target.closest("[data-share-id]");
    if (!item) return;
    const share = findShare(item.dataset.shareId);
    if (!share) return;

    if (target.closest("[data-copy]")) {
      const copied = await copyText(share.url);
      toast(copied ? "Share link copied." : "Could not copy the link.", copied ? "success" : "error");
      return;
    }
    if (target.closest("[data-whatsapp]")) {
      window.open(share.whatsappUrl, "_blank", "noopener,noreferrer");
      return;
    }
    if (target.closest("[data-email]")) {
      await sendShareEmail(share);
      return;
    }
    if (target.closest("[data-revoke]")) {
      const confirmed = await confirmDialog({
        title: "Revoke this link?",
        message: "The link will stop working immediately for anyone who has it.",
        confirmLabel: "Revoke link",
      });
      if (!confirmed) return;
      try {
        await sharesApi.revoke(share.id);
        share.revokedAt = new Date().toISOString();
        renderList();
        toast("Share link revoked.", "success");
      } catch (error) {
        toast(error?.message || "Could not revoke the link.", "error");
      }
    }
  });

  createButton.addEventListener("click", async () => {
    const seconds = Number(expiryEl.value) || DEFAULT_EXPIRY;
    const payload = { expiresInSeconds: seconds };

    const max = maxEl.value.trim();
    if (max) {
      const maxDownloads = Number.parseInt(max, 10);
      if (!Number.isFinite(maxDownloads) || maxDownloads < 1 || maxDownloads > 1000) {
        toast("Max downloads must be between 1 and 1000.", "error");
        maxEl.focus();
        return;
      }
      payload.maxDownloads = maxDownloads;
    }

    const email = emailEl.value.trim();
    if (email) payload.recipientEmail = email;
    const message = messageEl.value.trim();
    if (message) payload.message = message;

    createButton.disabled = true;
    try {
      const { data } = await sharesApi.create(bookId, payload);
      state.shares.unshift(data);
      renderList();
      expiryEl.value = String(DEFAULT_EXPIRY);
      maxEl.value = "";
      messageEl.value = "";
      toast("Share link created.", "success");
    } catch (error) {
      toast(error?.message || "Could not create the link.", "error");
    } finally {
      createButton.disabled = false;
    }
  });

  renderList();
  // `dialog` is retained so the modal stays open while links are managed.
  void dialog;
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

function shareStatus(share) {
  const now = Date.now();
  const expiresAt = share.expiresAt ? new Date(share.expiresAt).getTime() : Number.POSITIVE_INFINITY;
  const exhausted =
    share.maxDownloads != null && share.downloadCount >= share.maxDownloads;

  if (share.revokedAt) return { active: false, rank: 3, label: "Revoked", badgeClass: "badge--danger" };
  if (Number.isFinite(expiresAt) && expiresAt <= now) {
    return { active: false, rank: 2, label: "Expired", badgeClass: "" };
  }
  if (exhausted) return { active: false, rank: 1, label: "Limit reached", badgeClass: "" };
  return { active: true, rank: 0, label: "Active", badgeClass: "badge--success" };
}

async function sendShareEmail(share) {
  let to = share.recipientEmail || "";
  if (!to) {
    const answer = window.prompt("Send this share link to which email address?");
    if (answer === null) return;
    to = answer.trim();
  }
  if (!to) {
    toast("An email address is required.", "error");
    return;
  }

  try {
    const { data } = await sharesApi.email(share.id, { to });
    if (data?.method === "mailto" && data.mailtoUrl) {
      window.location.href = data.mailtoUrl;
      return;
    }
    toast("Share email sent.", "success");
  } catch (error) {
    toast(error?.message || "Could not send the email.", "error");
  }
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-1000px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}
