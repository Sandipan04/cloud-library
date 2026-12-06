/**
 * admin.js — admin-only settings panels.
 *
 * Users management, metadata-provider toggles, email relay settings and the
 * application/stats panel. Each panel renders into a `.settings-panel` and
 * talks to `/api/admin/*`. Non-admins never reach this code (settings.js only
 * mounts these tabs for admins).
 */

import { adminApi } from "./api.js";
import { icon } from "./icons.js";
import { renderProviderPriorityGrid } from "./metadata-priority.js";
import { state } from "./store.js";
import {
  confirmDialog,
  debounce,
  escapeHtml,
  formatBytes,
  initials,
  openModal,
  relativeTime,
  toast,
} from "./ui.js";

/* ------------------------------------------------------------------------- */
/* Shared helpers                                                            */
/* ------------------------------------------------------------------------- */

function panelError(container, message, retry) {
  container.innerHTML = `
    <div class="settings-panel-inner">
      <div class="settings-section">
        <div class="error-state" style="padding-block:2rem">
          <div class="empty-state-icon">${icon("alert", 26)}</div>
          <div class="empty-state-title">Something went wrong</div>
          <div class="empty-state-desc">${escapeHtml(message || "Please try again.")}</div>
          ${retry ? `<button type="button" class="btn btn--secondary" data-retry>${icon("refresh", 16)} Retry</button>` : ""}
        </div>
      </div>
    </div>`;
  if (retry) container.querySelector("[data-retry]")?.addEventListener("click", retry);
}

function loading(container, label = "Loading…") {
  container.innerHTML = `
    <div class="settings-panel-inner">
      <div class="settings-section">
        <div class="empty-state" style="padding-block:2rem">
          <span class="spinner" aria-hidden="true"></span>
          <div class="empty-state-title">${escapeHtml(label)}</div>
        </div>
      </div>
    </div>`;
}

function toggleRow({ name, title, description, checked, dataAttr }) {
  return `
    <div class="form-row">
      <div class="form-row-label"><strong>${escapeHtml(title)}</strong><span>${escapeHtml(description)}</span></div>
      <div class="form-row-control">
        <label class="toggle">
          <input type="checkbox" ${dataAttr}="${escapeHtml(name)}" ${checked ? "checked" : ""}>
          <span class="toggle-track"></span>
          <span class="toggle-label">${checked ? "Enabled" : "Disabled"}</span>
        </label>
      </div>
    </div>`;
}

/* ------------------------------------------------------------------------- */
/* Users                                                                     */
/* ------------------------------------------------------------------------- */

export function renderUsersPanel(container) {
  container.innerHTML = `
    <div class="settings-panel-inner">
      <div class="settings-section">
        <div class="settings-section-head">
          <div class="settings-section-title">Users</div>
          <div class="settings-section-desc">Create accounts and manage access to this library.</div>
        </div>

        <div class="users-toolbar">
          <div class="search-field" style="flex:1 1 220px;max-width:320px">
            ${icon("search", 15)}
            <input class="input" type="search" data-user-search placeholder="Search name or email…"
              aria-label="Search users" autocomplete="off">
          </div>
          <select class="select" data-role-filter aria-label="Filter by role" style="width:auto;min-width:130px">
            <option value="">All roles</option>
            <option value="admin">Admins</option>
            <option value="user">Readers</option>
          </select>
          <select class="select" data-status-filter aria-label="Filter by status" style="width:auto;min-width:130px">
            <option value="">All statuses</option>
            <option value="true">Active</option>
            <option value="false">Disabled</option>
          </select>
          <span class="toolbar-spacer"></span>
          <button type="button" class="btn btn--primary" data-new-user>
            ${icon("plus", 16)} New user
          </button>
        </div>

        <div data-users-list></div>
        <div class="users-pagination" data-users-pagination hidden>
          <span data-page-label></span>
          <span class="toolbar-spacer"></span>
          <button type="button" class="btn btn--sm btn--secondary" data-prev disabled>Previous</button>
          <button type="button" class="btn btn--sm btn--secondary" data-next disabled>Next</button>
        </div>
      </div>
    </div>`;

  const listEl = container.querySelector("[data-users-list]");
  const paginationEl = container.querySelector("[data-users-pagination]");
  const pageLabel = container.querySelector("[data-page-label]");
  const prevButton = container.querySelector("[data-prev]");
  const nextButton = container.querySelector("[data-next]");
  const searchInput = container.querySelector("[data-user-search]");
  const roleFilter = container.querySelector("[data-role-filter]");
  const statusFilter = container.querySelector("[data-status-filter]");

  let page = 1;
  const perPage = 20;
  let totalPages = 1;
  let requestId = 0;
  let currentUsers = [];

  function userRow(user) {
    const isSelf = state.user?.id === user.id;
    const roleBadge =
      user.role === "admin"
        ? `<span class="badge badge--primary">${icon("shield", 11)} Admin</span>`
        : `<span class="badge">Reader</span>`;
    const statusBadge = user.isActive
      ? `<span class="badge badge--success">Active</span>`
      : `<span class="badge badge--danger">Disabled</span>`;
    const mustChange = user.mustChangePassword
      ? `<span class="badge">Must change password</span>`
      : "";

    return `
      <tr data-user-id="${escapeHtml(user.id)}">
        <td>
          <div class="user-cell">
            <span class="sidebar-avatar" aria-hidden="true">${escapeHtml(
              initials(user.displayName || user.email),
            )}</span>
            <div class="user-cell-meta">
              <strong>${escapeHtml(user.displayName || user.email)}${isSelf ? " (you)" : ""}</strong>
              <span>${escapeHtml(user.email)}</span>
            </div>
          </div>
        </td>
        <td>${roleBadge}</td>
        <td style="white-space:nowrap">${statusBadge} ${mustChange}</td>
        <td>${user.lastLoginAt ? escapeHtml(relativeTime(user.lastLoginAt)) : "—"}</td>
        <td>
          <div class="user-row-actions">
            <button type="button" class="icon-button" data-toggle-active
              title="${user.isActive ? "Disable account" : "Enable account"}"
              aria-label="${user.isActive ? "Disable" : "Enable"} ${escapeHtml(user.email)}"
              ${isSelf ? "disabled" : ""}>${icon(user.isActive ? "eyeOff" : "eye", 16)}</button>
            <button type="button" class="icon-button" data-reset title="Reset password"
              aria-label="Reset password for ${escapeHtml(user.email)}">${icon("key", 16)}</button>
            <button type="button" class="icon-button" data-delete title="Delete user"
              aria-label="Delete ${escapeHtml(user.email)}" ${isSelf ? "disabled" : ""}>${icon("trash", 16)}</button>
          </div>
        </td>
      </tr>`;
  }

  function renderUsers(users) {
    if (!users.length) {
      listEl.innerHTML = `
        <div class="empty-state" style="padding-block:2.5rem">
          <div class="empty-state-icon">${icon("users", 26)}</div>
          <div class="empty-state-title">No users match</div>
          <div class="empty-state-desc">Adjust the search or filters.</div>
        </div>`;
      return;
    }
    listEl.innerHTML = `
      <div class="users-table-wrap">
        <table class="users-table">
          <thead>
            <tr>
              <th scope="col">User</th>
              <th scope="col">Role</th>
              <th scope="col">Status</th>
              <th scope="col">Last login</th>
              <th scope="col" style="width:120px"></th>
            </tr>
          </thead>
          <tbody>${users.map(userRow).join("")}</tbody>
        </table>
      </div>`;
  }

  async function loadUsers() {
    const id = (requestId += 1);
    listEl.innerHTML = `<div class="settings-note" style="padding:12px 0">Loading users…</div>`;
    try {
      const response = await adminApi.users({
        page,
        perPage,
        q: searchInput.value.trim() || undefined,
        role: roleFilter.value || undefined,
        isActive: statusFilter.value || undefined,
      });
      if (id !== requestId) return;
      const users = Array.isArray(response.data) ? response.data : [];
      currentUsers = users;
      const pagination = response.pagination || {};
      totalPages = pagination.totalPages || 1;
      renderUsers(users);

      if (totalPages > 1) {
        paginationEl.hidden = false;
        pageLabel.textContent = `Page ${pagination.page || page} of ${totalPages}`;
        prevButton.disabled = (pagination.page || page) <= 1;
        nextButton.disabled = (pagination.page || page) >= totalPages;
      } else {
        paginationEl.hidden = true;
      }
    } catch (error) {
      if (id !== requestId) return;
      panelError(container, error.message, () => {
        renderUsersPanel(container);
      });
    }
  }

  /* ---- Create user ------------------------------------------------------ */

  function openCreateUser() {
    const content = document.createElement("div");
    content.innerHTML = `
      <form class="auth-form" data-create-form novalidate>
        <div class="field">
          <label class="field-label" for="nu-name">Display name</label>
          <input class="input" id="nu-name" name="displayName" type="text" placeholder="Optional" autocomplete="off">
        </div>
        <div class="field">
          <label class="field-label" for="nu-email">Email</label>
          <input class="input" id="nu-email" name="email" type="email" required placeholder="person@example.com" autocomplete="off">
        </div>
        <div class="field">
          <label class="field-label" for="nu-password">Temporary password</label>
          <input class="input" id="nu-password" name="password" type="password" required minlength="12" placeholder="At least 12 characters" autocomplete="new-password">
        </div>
        <div class="field">
          <label class="field-label" for="nu-role">Role</label>
          <select class="select" id="nu-role" name="role">
            <option value="user">Reader</option>
            <option value="admin">Administrator</option>
          </select>
        </div>
        <label class="checkbox-field">
          <input type="checkbox" name="mustChangePassword" checked>
          <span>Require a password change at first sign-in</span>
        </label>
        <div class="field-error" data-error hidden></div>
      </form>`;

    const footer = document.createElement("div");
    footer.style.display = "contents";
    footer.innerHTML = `
      <button type="button" class="btn btn--secondary" data-cancel>Cancel</button>
      <button type="button" class="btn btn--primary" data-submit>Create user</button>`;

    const dialog = openModal({ title: "New user", size: "narrow", content, footer });
    const form = content.querySelector("[data-create-form]");
    const errorEl = content.querySelector("[data-error]");
    const submitButton = footer.querySelector("[data-submit]");

    footer.querySelector("[data-cancel]").addEventListener("click", () => dialog.close());

    submitButton.addEventListener("click", async () => {
      errorEl.hidden = true;
      const email = form.elements.email.value.trim();
      const password = form.elements.password.value;
      const displayName = form.elements.displayName.value.trim();

      if (!email || !password) {
        errorEl.textContent = "Email and password are required.";
        errorEl.hidden = false;
        return;
      }
      if (password.length < 12) {
        errorEl.textContent = "Password must be at least 12 characters.";
        errorEl.hidden = false;
        return;
      }

      submitButton.disabled = true;
      const previous = submitButton.innerHTML;
      submitButton.innerHTML = `<span class="spinner" aria-hidden="true"></span>`;
      try {
        await adminApi.createUser({
          email,
          password,
          ...(displayName ? { displayName } : {}),
          role: form.elements.role.value,
          mustChangePassword: form.elements.mustChangePassword.checked,
        });
        toast("User created.", "success");
        dialog.close();
        page = 1;
        loadUsers();
      } catch (error) {
        submitButton.disabled = false;
        submitButton.innerHTML = previous;
        errorEl.textContent = error.message || "Unable to create the user.";
        errorEl.hidden = false;
      }
    });
  }

  /* ---- Reset password --------------------------------------------------- */

  function openResetPassword(user) {
    const content = document.createElement("div");
    content.innerHTML = `
      <p class="settings-note" style="margin-bottom:12px">
        Reset the password for <strong>${escapeHtml(user.email)}</strong>. Leave the field blank to generate a strong temporary password.
      </p>
      <div class="field">
        <label class="field-label" for="rp-password">New password</label>
        <input class="input" id="rp-password" name="password" type="password" autocomplete="new-password"
          minlength="12" placeholder="Leave blank to generate">
      </div>
      <label class="checkbox-field" style="margin-top:12px">
        <input type="checkbox" name="requireChange" checked>
        <span>Require a password change at next sign-in</span>
      </label>
      <div class="field-error" data-error hidden style="margin-top:8px"></div>`;

    const footer = document.createElement("div");
    footer.style.display = "contents";
    footer.innerHTML = `
      <button type="button" class="btn btn--secondary" data-cancel>Cancel</button>
      <button type="button" class="btn btn--primary" data-submit>Reset password</button>`;

    const dialog = openModal({ title: "Reset password", size: "narrow", content, footer });
    const errorEl = content.querySelector("[data-error]");
    const submitButton = footer.querySelector("[data-submit]");
    const passwordInput = content.querySelector('[name="password"]');
    const requireChange = content.querySelector('[name="requireChange"]');

    footer.querySelector("[data-cancel]").addEventListener("click", () => dialog.close());

    submitButton.addEventListener("click", async () => {
      errorEl.hidden = true;
      const value = passwordInput.value;
      if (value && value.length < 12) {
        errorEl.textContent = "Password must be at least 12 characters.";
        errorEl.hidden = false;
        return;
      }

      submitButton.disabled = true;
      const previous = submitButton.innerHTML;
      submitButton.innerHTML = `<span class="spinner" aria-hidden="true"></span>`;
      try {
        const { data } = await adminApi.resetPassword(user.id, {
          ...(value ? { password: value } : {}),
          requireChange: requireChange.checked,
        });
        dialog.close();
        loadUsers();
        if (data?.temporaryPassword) {
          showTemporaryPassword(user, data.temporaryPassword);
        } else {
          toast("Password reset.", "success");
        }
      } catch (error) {
        submitButton.disabled = false;
        submitButton.innerHTML = previous;
        errorEl.textContent = error.message || "Unable to reset the password.";
        errorEl.hidden = false;
      }
    });
  }

  function showTemporaryPassword(user, password) {
    const content = document.createElement("div");
    content.innerHTML = `
      <p class="settings-note">Share this temporary password with
        <strong>${escapeHtml(user.email)}</strong>. It will not be shown again.</p>
      <div class="tag-input-row" style="margin-top:12px">
        <input class="input" readonly value="${escapeHtml(password)}" data-temp-password>
        <button type="button" class="btn btn--secondary" data-copy>Copy</button>
      </div>`;
    const dialog = openModal({ title: "Temporary password", size: "narrow", content });
    const input = content.querySelector("[data-temp-password]");
    content.querySelector("[data-copy]").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(password);
        toast("Password copied.", "success");
      } catch {
        input.select();
        toast("Select and copy the password manually.", "info");
      }
    });
    dialog.root.addEventListener("click", (event) => {
      if (event.target.closest('[data-modal-close]')) dialog.close();
    });
  }

  /* ---- Row actions ------------------------------------------------------ */

  listEl.addEventListener("click", async (event) => {
    const action = event.target.closest("[data-toggle-active], [data-reset], [data-delete]");
    if (!action) return;
    const row = action.closest("[data-user-id]");
    if (!row) return;
    const user = currentUsers.find((item) => item.id === row.dataset.userId);
    if (!user) return;

    try {
      if (action.hasAttribute("data-toggle-active")) {
        await adminApi.updateUser(user.id, { isActive: !user.isActive });
        toast(user.isActive ? "Account disabled." : "Account enabled.", "success");
        loadUsers();
        return;
      }

      if (action.hasAttribute("data-reset")) {
        openResetPassword(user);
        return;
      }

      if (action.hasAttribute("data-delete")) {
        const confirmed = await confirmDialog({
          title: "Delete this user?",
          message: `${user.email} will lose access immediately. This cannot be undone.`,
          confirmLabel: "Delete user",
        });
        if (!confirmed) return;
        await adminApi.deleteUser(user.id);
        toast("User deleted.", "success");
        loadUsers();
      }
    } catch (error) {
      toast(error.message || "Unable to update the user.", "error");
    }
  });

  /* ---- Toolbar wiring --------------------------------------------------- */

  container.querySelector("[data-new-user]").addEventListener("click", openCreateUser);

  const searchUsers = debounce(() => {
    page = 1;
    loadUsers();
  }, 260);
  searchInput.addEventListener("input", searchUsers);
  roleFilter.addEventListener("change", () => {
    page = 1;
    loadUsers();
  });
  statusFilter.addEventListener("change", () => {
    page = 1;
    loadUsers();
  });
  prevButton.addEventListener("click", () => {
    if (page > 1) {
      page -= 1;
      loadUsers();
    }
  });
  nextButton.addEventListener("click", () => {
    if (page < totalPages) {
      page += 1;
      loadUsers();
    }
  });

  loadUsers();
}

/* ------------------------------------------------------------------------- */
/* Metadata providers                                                        */
/* ------------------------------------------------------------------------- */

export function renderMetadataPanel(container) {
  loading(container, "Loading metadata settings…");

  adminApi
    .getSettings()
    .then(({ data }) => {
      const providers = data.metadataProviders || {};
      container.innerHTML = `
        <div class="settings-panel-inner">
          <div class="settings-section">
            <div class="settings-section-head">
              <div class="settings-section-title">Metadata providers</div>
              <div class="settings-section-desc">Choose which services are queried when searching for book metadata. Changes save automatically.</div>
            </div>
            ${toggleRow({
              name: "googleBooks",
              title: "Google Books",
              description: "Broad catalogue with quick lookups and covers.",
              checked: Boolean(providers.googleBooks),
              dataAttr: "data-provider",
            })}
            ${toggleRow({
              name: "openLibrary",
              title: "Open Library",
              description: "Internet Archive catalogue, strong for older titles.",
              checked: Boolean(providers.openLibrary),
              dataAttr: "data-provider",
            })}
            ${toggleRow({
              name: "hardcover",
              title: "Hardcover",
              description: "Modern catalogue via the Hardcover GraphQL API.",
              checked: Boolean(providers.hardcover),
              dataAttr: "data-provider",
            })}
            <div class="settings-actions">
              <span class="settings-note" data-provider-note></span>
            </div>
          </div>

          <div class="settings-section">
            <div class="settings-section-head">
              <div class="settings-section-title">Provider priority</div>
              <div class="settings-section-desc">Providers are queried top to bottom. Earlier providers take precedence when results are interleaved and when a library uses the global default.</div>
            </div>
            <div data-priority-host></div>
          </div>
        </div>`;

      container.querySelectorAll("[data-provider]").forEach((input) => {
        input.addEventListener("change", async () => {
          const note = container.querySelector("[data-provider-note]");
          const provider = input.dataset.provider;
          const label = input.closest(".toggle")?.querySelector(".toggle-label");
          input.disabled = true;
          try {
            await adminApi.updateSettings({ metadataProviders: { [provider]: input.checked } });
            if (label) label.textContent = input.checked ? "Enabled" : "Disabled";
            if (note) note.textContent = "Saved just now.";
          } catch (error) {
            input.checked = !input.checked;
            if (label) label.textContent = input.checked ? "Enabled" : "Disabled";
            if (note) note.textContent = error.message || "Unable to save.";
            toast(error.message || "Unable to save metadata settings.", "error");
          } finally {
            input.disabled = false;
          }
        });
      });

      renderProviderPriorityGrid(container.querySelector("[data-priority-host]"));
    })
    .catch((error) => panelError(container, error.message, () => renderMetadataPanel(container)));
}

/* ------------------------------------------------------------------------- */
/* Email relay                                                               */
/* ------------------------------------------------------------------------- */

export function renderEmailPanel(container) {
  loading(container, "Loading email settings…");

  adminApi
    .getSettings()
    .then(({ data }) => {
      const relay = data.emailRelay || {};
      container.innerHTML = `
        <div class="settings-panel-inner">
          <div class="settings-section">
            <div class="settings-section-head">
              <div class="settings-section-title">Email relay</div>
              <div class="settings-section-desc">Send share links and notifications through your webhook relay.</div>
            </div>

            ${toggleRow({
              name: "enabled",
              title: "Enable email relay",
              description: "Allow the library to send email through the configured webhook.",
              checked: Boolean(relay.enabled),
              dataAttr: "data-relay-enabled",
            })}

            <div class="form-row">
              <div class="form-row-label">
                <strong>From name</strong>
                <span>Shown as the sender name on outgoing email.</span>
              </div>
              <div class="form-row-control">
                <input class="input" data-relay-from maxlength="100"
                  value="${escapeHtml(relay.fromName || "Cloud Library")}" placeholder="Cloud Library">
              </div>
            </div>

            <div class="settings-note" data-webhook-note>
              ${
                relay.webhookConfigured
                  ? "A webhook is configured on the Worker."
                  : "No email webhook is configured. Set EMAIL_WEBHOOK_URL in the Worker environment before enabling the relay."
              }
            </div>
            <div class="field-error" data-error hidden></div>

            <div class="settings-actions">
              <button type="button" class="btn btn--primary" data-save>${icon("check", 16)} Save</button>
            </div>
          </div>
        </div>`;

      const enabledInput = container.querySelector("[data-relay-enabled]");
      const fromInput = container.querySelector("[data-relay-from]");
      const errorEl = container.querySelector("[data-error]");
      const saveButton = container.querySelector("[data-save]");

      enabledInput.addEventListener("change", () => {
        const label = enabledInput.closest(".toggle")?.querySelector(".toggle-label");
        if (label) label.textContent = enabledInput.checked ? "Enabled" : "Disabled";
      });

      saveButton.addEventListener("click", async () => {
        errorEl.hidden = true;
        saveButton.disabled = true;
        const previous = saveButton.innerHTML;
        saveButton.innerHTML = `<span class="spinner" aria-hidden="true"></span>`;
        try {
          await adminApi.updateSettings({
            emailRelay: {
              enabled: enabledInput.checked,
              fromName: fromInput.value.trim() || "Cloud Library",
            },
          });
          toast("Email settings saved.", "success");
        } catch (error) {
          errorEl.textContent =
            error.code === "EMAIL_RELAY_NOT_CONFIGURED"
              ? "Configure EMAIL_WEBHOOK_URL before enabling the relay."
              : error.message || "Unable to save email settings.";
          errorEl.hidden = false;
        } finally {
          saveButton.disabled = false;
          saveButton.innerHTML = previous;
        }
      });
    })
    .catch((error) => panelError(container, error.message, () => renderEmailPanel(container)));
}

/* ------------------------------------------------------------------------- */
/* Application + stats                                                       */
/* ------------------------------------------------------------------------- */

function statCard(label, value, sub = "") {
  return `
    <div class="stat-card">
      <span class="stat-label">${escapeHtml(label)}</span>
      <span class="stat-value">${escapeHtml(String(value))}</span>
      ${sub ? `<span class="stat-sub">${escapeHtml(sub)}</span>` : ""}
    </div>`;
}

function renderStats(stats) {
  const byFormat = stats.books?.byFormat || {};
  return `
    <div class="stats-grid">
      ${statCard("Books", stats.books?.total ?? 0,
        `EPUB ${byFormat.epub ?? 0} · PDF ${byFormat.pdf ?? 0} · CBZ ${byFormat.cbz ?? 0}`)}
      ${statCard("Storage", formatBytes(stats.storageBytes ?? 0))}
      ${statCard("Users", stats.users?.total ?? 0,
        `${stats.users?.active ?? 0} active · ${stats.users?.admins ?? 0} admin`)}
      ${statCard("Shelves", stats.shelves ?? 0)}
      ${statCard("Active shares", stats.activeShares ?? 0)}
      ${statCard("Pending uploads", stats.pendingUploads ?? 0)}
      ${statCard("Annotations", stats.annotations ?? 0)}
      ${statCard("Bookmarks", stats.bookmarks ?? 0)}
    </div>`;
}

export function renderApplicationPanel(container) {
  loading(container, "Loading application settings…");

  const settingsPromise = adminApi.getSettings();
  const statsPromise = adminApi.stats().catch(() => null);

  Promise.all([settingsPromise, statsPromise])
    .then(([settingsResponse, statsResponse]) => {
      const data = settingsResponse.data || {};
      const library = data.library || {};
      const sharing = data.sharing || {};
      const uploads = data.uploads || {};
      const stats = statsResponse?.data || null;

      container.innerHTML = `
        <div class="settings-panel-inner">
          <div class="settings-section">
            <div class="settings-section-head">
              <div class="settings-section-title">Application</div>
              <div class="settings-section-desc">Global defaults for every user of this library.</div>
            </div>

            <div class="form-row">
              <div class="form-row-label">
                <strong>Library name</strong>
                <span>Shown in the header and shared links.</span>
              </div>
              <div class="form-row-control">
                <input class="input" data-library-name maxlength="100"
                  value="${escapeHtml(library.name || "Cloud Library")}">
              </div>
            </div>

            <div class="form-row">
              <div class="form-row-label">
                <strong>Default share expiry</strong>
                <span>Expiry applied to new share links, in days.</span>
              </div>
              <div class="form-row-control">
                <input class="input" type="number" min="1" max="3650" data-default-expiry
                  value="${Number(sharing.defaultExpiryDays) || 7}">
              </div>
            </div>

            <div class="form-row">
              <div class="form-row-label">
                <strong>Maximum share expiry</strong>
                <span>The longest expiry a share link may use, in days.</span>
              </div>
              <div class="form-row-control">
                <input class="input" type="number" min="1" max="3650" data-max-expiry
                  value="${Number(sharing.maxExpiryDays) || 30}">
              </div>
            </div>

            <div class="form-row">
              <div class="form-row-label">
                <strong>Bulk upload limit</strong>
                <span>Maximum number of files in one bulk upload.</span>
              </div>
              <div class="form-row-control">
                <input class="input" type="number" min="1" max="200" data-bulk-max
                  value="${Number(uploads.bulkMaxFiles) || 50}">
              </div>
            </div>

            <div class="field-error" data-error hidden></div>

            <div class="settings-actions">
              <button type="button" class="btn btn--primary" data-save>${icon("check", 16)} Save</button>
            </div>
          </div>

          <div class="settings-section">
            <div class="settings-section-head">
              <div class="settings-section-title">Library statistics</div>
              <div class="settings-section-desc">A snapshot of everything stored in this instance.</div>
            </div>
            ${
              stats
                ? renderStats(stats)
                : `<div class="settings-note">Statistics are unavailable right now.</div>`
            }
          </div>
        </div>`;

      const errorEl = container.querySelector("[data-error]");
      const saveButton = container.querySelector("[data-save]");

      saveButton.addEventListener("click", async () => {
        errorEl.hidden = true;
        const name = container.querySelector("[data-library-name]").value.trim();
        const defaultExpiry = Number(container.querySelector("[data-default-expiry]").value);
        const maxExpiry = Number(container.querySelector("[data-max-expiry]").value);
        const bulkMax = Number(container.querySelector("[data-bulk-max]").value);

        if (!name) {
          errorEl.textContent = "Library name is required.";
          errorEl.hidden = false;
          return;
        }
        if (!Number.isFinite(defaultExpiry) || defaultExpiry < 1 || !Number.isFinite(maxExpiry) || maxExpiry < 1) {
          errorEl.textContent = "Share expiry values must be at least 1 day.";
          errorEl.hidden = false;
          return;
        }
        if (defaultExpiry > maxExpiry) {
          errorEl.textContent = "Default expiry cannot exceed the maximum expiry.";
          errorEl.hidden = false;
          return;
        }
        if (!Number.isFinite(bulkMax) || bulkMax < 1 || bulkMax > 200) {
          errorEl.textContent = "Bulk upload limit must be between 1 and 200.";
          errorEl.hidden = false;
          return;
        }

        saveButton.disabled = true;
        const previous = saveButton.innerHTML;
        saveButton.innerHTML = `<span class="spinner" aria-hidden="true"></span>`;
        try {
          await adminApi.updateSettings({
            library: { name },
            sharing: { defaultExpiryDays: defaultExpiry, maxExpiryDays: maxExpiry },
            uploads: { bulkMaxFiles: bulkMax },
          });
          toast("Application settings saved.", "success");
        } catch (error) {
          errorEl.textContent = error.message || "Unable to save application settings.";
          errorEl.hidden = false;
        } finally {
          saveButton.disabled = false;
          saveButton.innerHTML = previous;
        }
      });
    })
    .catch((error) => panelError(container, error.message, () => renderApplicationPanel(container)));
}
