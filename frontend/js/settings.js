/**
 * settings.js — the settings surface with Grimmory's horizontal tabs.
 *
 * Tabs: View, Reader, Authentication for everyone; Users, Metadata, Email and
 * Application are appended only for administrators. Panels are lazily filled
 * the first time they are opened.
 */

import { api, authApi, settingsApi } from "./api.js";
import {
  renderApplicationPanel,
  renderEmailPanel,
  renderMetadataPanel,
  renderUsersPanel,
} from "./admin.js";
import { icon } from "./icons.js";
import { setUser, state } from "./store.js";
import { applyTheme, isOledEnabled, setOledEnabled } from "./theme.js";
import {
  confirmDialog,
  escapeHtml,
  formatDate,
  relativeTime,
  toast,
} from "./ui.js";

const DEFAULT_READER = {
  theme: "light",
  fontSize: 100,
  lineHeight: 1.6,
  fontFamily: "publisher",
  pageFlow: "paginated",
  spread: "auto",
  zoom: 1,
  fitMode: "width",
  sidebarTab: "contents",
  sidebarWidth: 300,
  sidebarOpen: true,
};

const THEME_OPTIONS = [
  { value: "light", label: "Light", icon: "sun" },
  { value: "dark", label: "Dark", icon: "moon" },
  { value: "system", label: "System", icon: "monitor" },
];

const READER_SELECTS = {
  fontFamily: [
    ["publisher", "Publisher default"],
    ["serif", "Serif"],
    ["sans", "Sans-serif"],
    ["dyslexic", "Dyslexic-friendly"],
  ],
  pageFlow: [
    ["paginated", "Paginated"],
    ["scrolled", "Scrolled"],
  ],
  spread: [
    ["auto", "Automatic"],
    ["single", "Single page"],
    ["double", "Two pages"],
  ],
  fitMode: [
    ["width", "Fit width"],
    ["page", "Fit page"],
    ["none", "Actual size"],
  ],
  sidebarTab: [
    ["contents", "Contents"],
    ["thumbnails", "Thumbnails"],
    ["bookmarks", "Bookmarks"],
    ["annotations", "Annotations"],
  ],
};

/* ------------------------------------------------------------------------- */
/* Small form helpers                                                        */
/* ------------------------------------------------------------------------- */

function formRow(label, description, control) {
  return `
    <div class="form-row">
      <div class="form-row-label"><strong>${escapeHtml(label)}</strong><span>${escapeHtml(description)}</span></div>
      <div class="form-row-control">${control}</div>
    </div>`;
}

function selectControl(name, options, value) {
  return `<select class="select" data-reader="${name}">
    ${options
      .map(
        ([optionValue, optionLabel]) =>
          `<option value="${optionValue}"${optionValue === value ? " selected" : ""}>${optionLabel}</option>`,
      )
      .join("")}
  </select>`;
}

function rangeControl(name, { min, max, step, value, suffix }) {
  return `<div style="display:flex;align-items:center;gap:var(--space-3)">
    <input type="range" data-reader="${name}" min="${min}" max="${max}" step="${step}"
      value="${value}" style="flex:1 1 auto;accent-color:var(--color-primary)">
    <span class="settings-note" data-range-output="${name}" style="min-width:52px;text-align:right">
      ${value}${suffix}
    </span>
  </div>`;
}

/* ------------------------------------------------------------------------- */
/* Settings view                                                             */
/* ------------------------------------------------------------------------- */

/**
 * Render the settings view.
 *
 * @param {HTMLElement} container
 * @param {object} [options]
 * @param {object} [options.user]
 * @param {string} [options.initialTab]
 */
export function renderSettings(container, { user, initialTab } = {}) {
  const currentUser = user || state.user;
  const isAdmin = currentUser?.role === "admin";

  const tabs = [
    { id: "view", label: "View", icon: "monitor" },
    { id: "reader", label: "Reader", icon: "bookOpen" },
    { id: "authentication", label: "Authentication", icon: "lock" },
    ...(isAdmin
      ? [
          { id: "users", label: "Users", icon: "users" },
          { id: "metadata", label: "Metadata", icon: "database" },
          { id: "email", label: "Email", icon: "mail" },
          { id: "application", label: "Application", icon: "settings" },
        ]
      : []),
  ];

  const tabIds = new Set(tabs.map((tab) => tab.id));
  const activeTab = tabIds.has(initialTab) ? initialTab : "view";

  container.innerHTML = `
    <div class="settings-page">
      <div class="settings-header">
        <div class="page-breadcrumb">Account</div>
        <h1 class="page-title">Settings</h1>
        <div class="page-subtitle">Manage your preferences, security and library configuration.</div>
      </div>

      <div class="settings-tabs" role="tablist" aria-label="Settings sections">
        ${tabs
          .map(
            (tab) => `
            <button type="button" class="settings-tab" role="tab" data-tab="${tab.id}"
              id="settings-tab-${tab.id}" aria-controls="settings-panel-${tab.id}"
              aria-selected="${tab.id === activeTab ? "true" : "false"}"
              style="display:inline-flex;align-items:center;gap:6px">
              ${icon(tab.icon, 15)}<span>${tab.label}</span>
            </button>`,
          )
          .join("")}
      </div>

      <div class="settings-panel-wrap">
        ${tabs
          .map(
            (tab) => `
            <section class="settings-panel${tab.id === activeTab ? " is-active" : ""}"
              role="tabpanel" id="settings-panel-${tab.id}" data-panel="${tab.id}"
              aria-labelledby="settings-tab-${tab.id}" tabindex="0"></section>`,
          )
          .join("")}
      </div>
    </div>`;

  const tabButtons = container.querySelectorAll("[data-tab]");
  const panels = container.querySelectorAll("[data-panel]");
  const rendered = new Set();

  function panelEl(id) {
    return container.querySelector(`[data-panel="${id}"]`);
  }

  function activate(id, { updateHash = true } = {}) {
    const target = tabIds.has(id) ? id : "view";
    tabButtons.forEach((button) => {
      button.setAttribute("aria-selected", button.dataset.tab === target ? "true" : "false");
    });
    panels.forEach((panel) => {
      panel.classList.toggle("is-active", panel.dataset.panel === target);
    });

    if (!rendered.has(target)) {
      rendered.add(target);
      renderPanel(target, panelEl(target));
    }

    if (updateHash) {
      const hash = target === "view" ? "#/settings" : `#/settings/${target}`;
      if (window.location.hash !== hash) {
        history.replaceState(null, "", hash);
      }
    }
  }

  function renderPanel(id, el) {
    if (!el) return;
    if (id === "view") return renderViewPanel(el);
    if (id === "reader") return renderReaderPanel(el);
    if (id === "authentication") return renderAuthenticationPanel(el);
    if (id === "users") return renderUsersPanel(el);
    if (id === "metadata") return renderMetadataPanel(el);
    if (id === "email") return renderEmailPanel(el);
    if (id === "application") return renderApplicationPanel(el);
    el.innerHTML = "";
  }

  tabButtons.forEach((button) => {
    button.addEventListener("click", () => activate(button.dataset.tab));
  });

  activate(activeTab, { updateHash: false });
}

/* ------------------------------------------------------------------------- */
/* View preferences                                                          */
/* ------------------------------------------------------------------------- */

function renderViewPanel(el) {
  const currentTheme = state.settings?.theme || "system";

  el.innerHTML = `
    <div class="settings-panel-inner">
      <div class="settings-section">
        <div class="settings-section-head">
          <div class="settings-section-title">Appearance</div>
          <div class="settings-section-desc">Choose how the library looks on this device.</div>
        </div>

        <div class="theme-options" data-theme-options>
          ${THEME_OPTIONS.map(
            (option) => `
            <button type="button" class="theme-option${option.value === currentTheme ? " is-active" : ""}"
              data-theme="${option.value}" aria-pressed="${option.value === currentTheme ? "true" : "false"}">
              ${icon(option.icon, 20)}<span>${option.label}</span>
            </button>`,
          ).join("")}
        </div>

        <div style="margin-top:var(--space-4)">
          <label class="toggle">
            <input type="checkbox" data-oled ${isOledEnabled() ? "checked" : ""}>
            <span class="toggle-track"></span>
            <span class="toggle-label">Use true black in dark mode (OLED)</span>
          </label>
          <div class="settings-note" style="margin-top:6px">OLED mode is stored on this device.</div>
        </div>
      </div>
    </div>`;

  const options = el.querySelectorAll("[data-theme]");
  options.forEach((button) => {
    button.addEventListener("click", async () => {
      const theme = button.dataset.theme;
      const previous = state.settings?.theme || "system";
      options.forEach((item) => {
        const isActive = item === button;
        item.classList.toggle("is-active", isActive);
        item.setAttribute("aria-pressed", isActive ? "true" : "false");
      });
      try {
        await settingsApi.patch({ theme });
        state.settings = { ...(state.settings || {}), theme };
        applyTheme(theme);
        toast("Theme updated.", "success");
      } catch (error) {
        state.settings = { ...(state.settings || {}), theme: previous };
        applyTheme(previous);
        options.forEach((item) => {
          const isActive = item.dataset.theme === previous;
          item.classList.toggle("is-active", isActive);
          item.setAttribute("aria-pressed", isActive ? "true" : "false");
        });
        toast(error.message || "Unable to update the theme.", "error");
      }
    });
  });

  el.querySelector("[data-oled]").addEventListener("change", (event) => {
    setOledEnabled(event.target.checked);
  });
}

/* ------------------------------------------------------------------------- */
/* Reader defaults                                                           */
/* ------------------------------------------------------------------------- */

function renderReaderPanel(el) {
  const reader = { ...DEFAULT_READER, ...(state.settings?.reader || {}) };

  el.innerHTML = `
    <div class="settings-panel-inner">
      <div class="settings-section">
        <div class="settings-section-head">
          <div class="settings-section-title">Reader defaults</div>
          <div class="settings-section-desc">Starting preferences for every book you open.</div>
        </div>

        <div data-reader-form>
          ${formRow(
            "Text size",
            "Base font size of the book text.",
            rangeControl("fontSize", { min: 50, max: 300, step: 5, value: reader.fontSize, suffix: "%" }),
          )}
          ${formRow(
            "Line spacing",
            "Vertical rhythm between lines.",
            rangeControl("lineHeight", { min: 1, max: 3, step: 0.1, value: reader.lineHeight, suffix: "×" }),
          )}
          ${formRow("Font family", "Typeface used for body text.", selectControl("fontFamily", READER_SELECTS.fontFamily, reader.fontFamily))}
          ${formRow("Page flow", "How pages advance.", selectControl("pageFlow", READER_SELECTS.pageFlow, reader.pageFlow))}
          ${formRow("Page spread", "Single or facing pages.", selectControl("spread", READER_SELECTS.spread, reader.spread))}
          ${formRow("Fit mode", "How the page scales to the screen.", selectControl("fitMode", READER_SELECTS.fitMode, reader.fitMode))}
          ${formRow("Sidebar tab", "Default panel shown beside the book.", selectControl("sidebarTab", READER_SELECTS.sidebarTab, reader.sidebarTab))}
          ${formRow(
            "Sidebar width",
            "Width of the reader sidebar in pixels.",
            rangeControl("sidebarWidth", { min: 240, max: 420, step: 10, value: reader.sidebarWidth, suffix: "px" }),
          )}
          ${formRow(
            "Open sidebar by default",
            "Show the navigation sidebar when a book opens.",
            `<label class="toggle">
               <input type="checkbox" data-reader="sidebarOpen" ${reader.sidebarOpen ? "checked" : ""}>
               <span class="toggle-track"></span>
               <span class="toggle-label">${reader.sidebarOpen ? "Enabled" : "Disabled"}</span>
             </label>`,
          )}
        </div>

        <div class="field-error" data-error hidden></div>

        <div class="settings-actions">
          <button type="button" class="btn btn--ghost" data-reset>Reset to defaults</button>
          <button type="button" class="btn btn--primary" data-save>${icon("check", 16)} Save changes</button>
        </div>
      </div>
    </div>`;

  const errorEl = el.querySelector("[data-error]");
  const saveButton = el.querySelector("[data-save]");

  function updateOutputs() {
    el.querySelectorAll("[data-reader]").forEach((input) => {
      const output = el.querySelector(`[data-range-output="${input.dataset.reader}"]`);
      if (!output) return;
      if (input.dataset.reader === "fontSize") output.textContent = `${input.value}%`;
      else if (input.dataset.reader === "lineHeight") output.textContent = `${input.value}×`;
      else if (input.dataset.reader === "sidebarWidth") output.textContent = `${input.value}px`;
    });
    const toggle = el.querySelector('[data-reader="sidebarOpen"]');
    if (toggle) {
      const label = toggle.closest(".toggle")?.querySelector(".toggle-label");
      if (label) label.textContent = toggle.checked ? "Enabled" : "Disabled";
    }
  }

  el.querySelector("[data-reader-form]").addEventListener("input", updateOutputs);
  el.querySelector("[data-reader-form]").addEventListener("change", updateOutputs);

  el.querySelector("[data-reset]").addEventListener("click", () => {
    applyReaderValues(el, DEFAULT_READER);
    updateOutputs();
    toast("Defaults restored in the form. Save to apply.", "info");
  });

  saveButton.addEventListener("click", async () => {
    errorEl.hidden = true;
    const next = { ...reader };
    el.querySelectorAll("[data-reader]").forEach((input) => {
      const key = input.dataset.reader;
      if (input.type === "checkbox") next[key] = input.checked;
      else if (input.type === "range" || input.type === "number") next[key] = Number(input.value);
      else next[key] = input.value;
    });

    saveButton.disabled = true;
    const previous = saveButton.innerHTML;
    saveButton.innerHTML = `<span class="spinner" aria-hidden="true"></span>`;
    try {
      await settingsApi.patch({ reader: next });
      state.settings = { ...(state.settings || {}), reader: next };
      toast("Reader defaults saved.", "success");
    } catch (error) {
      errorEl.textContent = error.message || "Unable to save reader defaults.";
      errorEl.hidden = false;
    } finally {
      saveButton.disabled = false;
      saveButton.innerHTML = previous;
    }
  });
}

function applyReaderValues(el, values) {
  el.querySelectorAll("[data-reader]").forEach((input) => {
    const key = input.dataset.reader;
    if (!(key in values)) return;
    if (input.type === "checkbox") input.checked = Boolean(values[key]);
    else input.value = values[key];
  });
}

/* ------------------------------------------------------------------------- */
/* Authentication                                                            */
/* ------------------------------------------------------------------------- */

function renderAuthenticationPanel(el) {
  el.innerHTML = `
    <div class="settings-panel-inner">
      <div class="settings-section">
        <div class="settings-section-head">
          <div class="settings-section-title">Change password</div>
          <div class="settings-section-desc">Changing your password signs out other sessions.</div>
        </div>

        <form data-password-form novalidate>
          ${formRow(
            "Current password",
            "Confirm it’s really you.",
            `<input class="input" type="password" name="currentPassword" autocomplete="current-password" required>`,
          )}
          ${formRow(
            "New password",
            "At least 12 characters.",
            `<input class="input" type="password" name="newPassword" autocomplete="new-password" minlength="12" required>`,
          )}
          ${formRow(
            "Confirm new password",
            "Repeat the new password.",
            `<input class="input" type="password" name="confirm" autocomplete="new-password" required>`,
          )}
          <div class="field-error" data-password-error hidden></div>
          <div class="settings-actions">
            <button type="submit" class="btn btn--primary">${icon("lock", 16)} Update password</button>
          </div>
        </form>
      </div>

      <div class="settings-section">
        <div class="settings-section-head">
          <div class="settings-section-title">Active sessions</div>
          <div class="settings-section-desc">Devices currently signed in to your account.</div>
        </div>
        <div class="session-list" data-sessions>
          <div class="settings-note">Loading sessions…</div>
        </div>
        <div class="settings-actions">
          <button type="button" class="btn btn--danger-outline btn--sm" data-logout-all>
            ${icon("logOut", 14)} Sign out other sessions
          </button>
        </div>
      </div>
    </div>`;

  const form = el.querySelector("[data-password-form]");
  const passwordError = el.querySelector("[data-password-error]");

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    passwordError.hidden = true;
    const submit = form.querySelector('button[type="submit"]');
    const currentPassword = form.elements.currentPassword.value;
    const newPassword = form.elements.newPassword.value;
    const confirm = form.elements.confirm.value;

    if (!currentPassword || !newPassword) {
      passwordError.textContent = "Fill in all password fields.";
      passwordError.hidden = false;
      return;
    }
    if (newPassword.length < 12) {
      passwordError.textContent = "New password must be at least 12 characters.";
      passwordError.hidden = false;
      return;
    }
    if (newPassword !== confirm) {
      passwordError.textContent = "New passwords do not match.";
      passwordError.hidden = false;
      return;
    }

    submit.disabled = true;
    const previous = submit.innerHTML;
    submit.innerHTML = `<span class="spinner" aria-hidden="true"></span><span>Updating…</span>`;
    try {
      const { data } = await settingsApi.changePassword(currentPassword, newPassword);
      if (data?.user) setUser(data.user);
      toast("Password updated.", "success");
      form.reset();
    } catch (error) {
      passwordError.textContent = error.message || "Unable to update the password.";
      passwordError.hidden = false;
    } finally {
      submit.disabled = false;
      submit.innerHTML = previous;
    }
  });

  const sessionsEl = el.querySelector("[data-sessions]");

  async function loadSessions() {
    sessionsEl.innerHTML = `<div class="settings-note">Loading sessions…</div>`;
    try {
      const { data } = await authApi.sessions();
      const sessions = Array.isArray(data) ? data : [];
      if (!sessions.length) {
        sessionsEl.innerHTML = `<div class="settings-note">No active sessions.</div>`;
        return;
      }
      sessionsEl.innerHTML = sessions
        .map(
          (session) => `
          <div class="session-row">
            <div class="session-info">
              <strong>${escapeHtml(session.userAgent || "Unknown device")}
                ${session.current ? '<span class="badge badge--success">This device</span>' : ""}</strong>
              <span>Signed in ${escapeHtml(formatDate(session.createdAt, true))} ·
                last active ${escapeHtml(relativeTime(session.lastSeenAt))}</span>
            </div>
            ${session.current ? "" : `<button type="button" class="btn btn--danger-outline btn--sm"
              data-revoke="${escapeHtml(session.id)}">Revoke</button>`}
          </div>`,
        )
        .join("");
    } catch (error) {
      sessionsEl.innerHTML = `<div class="settings-note">${escapeHtml(
        error.message || "Unable to load sessions.",
      )}</div>`;
    }
  }

  sessionsEl.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-revoke]");
    if (!button) return;
    button.disabled = true;
    try {
      await authApi.revokeSession(button.dataset.revoke);
      toast("Session revoked.", "success");
      loadSessions();
    } catch (error) {
      button.disabled = false;
      toast(error.message || "Unable to revoke the session.", "error");
    }
  });

  el.querySelector("[data-logout-all]").addEventListener("click", async () => {
    const confirmed = await confirmDialog({
      title: "Sign out other sessions?",
      message: "Every other device will need to sign in again.",
      confirmLabel: "Sign out others",
    });
    if (!confirmed) return;
    try {
      await api.post("/auth/logout-all");
      toast("Other sessions signed out.", "success");
      loadSessions();
    } catch (error) {
      toast(error.message || "Unable to sign out other sessions.", "error");
    }
  });

  loadSessions();
}
