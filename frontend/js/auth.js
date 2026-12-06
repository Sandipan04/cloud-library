/**
 * auth.js — login, one-time first-admin setup and the forced
 * password-change screen.
 *
 * There is deliberately no public registration UI: the Worker only exposes a
 * one-time bootstrap endpoint (409 once an account exists) and admin-managed
 * user creation. Screens are pure DOM built from the design-system classes.
 */

import { authApi, settingsApi } from "./api.js";
import { brandMark, icon } from "./icons.js";
import { escapeHtml } from "./ui.js";

const MIN_PASSWORD_LENGTH = 12;

/* ------------------------------------------------------------------------- */
/* Small helpers                                                             */
/* ------------------------------------------------------------------------- */

function setBusy(button, busy, busyLabel = "Working…") {
  if (!button) return;
  if (busy) {
    button.dataset.idleLabel = button.innerHTML;
    button.disabled = true;
    button.innerHTML = `<span class="spinner" aria-hidden="true"></span><span>${escapeHtml(busyLabel)}</span>`;
  } else {
    button.disabled = false;
    if (button.dataset.idleLabel) button.innerHTML = button.dataset.idleLabel;
  }
}

function showAlert(el, message) {
  if (!el) return;
  if (!message) {
    el.classList.remove("is-visible");
    el.textContent = "";
    return;
  }
  el.textContent = message;
  el.classList.add("is-visible");
}

function brandHeader(subtitle) {
  return `
    <div class="auth-brand">
      ${brandMark(40)}
      <div class="auth-brand-text">
        <strong>Cloud Library</strong>
        <span>${escapeHtml(subtitle)}</span>
      </div>
    </div>`;
}

/* ------------------------------------------------------------------------- */
/* Login + one-time setup                                                    */
/* ------------------------------------------------------------------------- */

/**
 * Render the signed-out experience.
 *
 * @param {HTMLElement} root
 * @param {object} [options]
 * @param {(user: object) => void} [options.onAuthenticated]
 * @param {string} [options.message] optional banner (e.g. "session expired")
 */
export function renderAuthScreen(root, { onAuthenticated, message = "" } = {}) {
  root.innerHTML = `
    <div class="auth-screen">
      <div class="auth-card" data-auth-card>
        ${brandHeader("Private collection")}
        <div>
          <div class="auth-title" data-auth-title>Welcome back</div>
          <div class="auth-subtitle" data-auth-subtitle>Sign in to continue to your library.</div>
        </div>
        <div class="auth-alert${message ? " is-visible" : ""}" data-auth-alert role="alert">${escapeHtml(message)}</div>

        <form class="auth-form" data-login-form novalidate>
          <div class="field">
            <label class="field-label" for="auth-login-email">Email</label>
            <input class="input" id="auth-login-email" name="email" type="email"
              autocomplete="username" required placeholder="you@example.com" autofocus>
          </div>
          <div class="field">
            <label class="field-label" for="auth-login-password">Password</label>
            <input class="input" id="auth-login-password" name="password" type="password"
              autocomplete="current-password" required placeholder="Your password">
          </div>
          <button class="btn btn--primary btn--lg btn--block" type="submit">${icon("arrowRight", 16)} Sign in</button>
        </form>

        <form class="auth-form" data-setup-form hidden novalidate>
          <div class="field">
            <label class="field-label" for="auth-setup-name">Display name</label>
            <input class="input" id="auth-setup-name" name="displayName" type="text"
              autocomplete="name" placeholder="Jane Reader">
          </div>
          <div class="field">
            <label class="field-label" for="auth-setup-email">Email</label>
            <input class="input" id="auth-setup-email" name="email" type="email"
              autocomplete="username" required placeholder="you@example.com">
          </div>
          <div class="field">
            <label class="field-label" for="auth-setup-password">Password</label>
            <input class="input" id="auth-setup-password" name="password" type="password"
              autocomplete="new-password" required minlength="${MIN_PASSWORD_LENGTH}"
              placeholder="At least ${MIN_PASSWORD_LENGTH} characters">
            <span class="auth-password-hint">Use at least ${MIN_PASSWORD_LENGTH} characters.</span>
          </div>
          <div class="field">
            <label class="field-label" for="auth-setup-confirm">Confirm password</label>
            <input class="input" id="auth-setup-confirm" name="confirm" type="password"
              autocomplete="new-password" required placeholder="Repeat the password">
          </div>
          <button class="btn btn--primary btn--lg btn--block" type="submit">${icon("shield", 16)} Create admin account</button>
        </form>

        <div class="auth-footer" data-auth-footer>
          <span data-login-footer>First time here?
            <button type="button" class="auth-link" data-mode="setup">Set up the first admin</button>
          </span>
          <span data-setup-footer hidden>Already configured?
            <button type="button" class="auth-link" data-mode="login">Back to sign in</button>
          </span>
        </div>
      </div>
    </div>`;

  const alertEl = root.querySelector("[data-auth-alert]");
  const titleEl = root.querySelector("[data-auth-title]");
  const subtitleEl = root.querySelector("[data-auth-subtitle]");
  const loginForm = root.querySelector("[data-login-form]");
  const setupForm = root.querySelector("[data-setup-form]");
  const loginFooter = root.querySelector("[data-login-footer]");
  const setupFooter = root.querySelector("[data-setup-footer]");

  let mode = "login";

  function setMode(next) {
    mode = next === "setup" ? "setup" : "login";
    const setup = mode === "setup";
    loginForm.hidden = setup;
    setupForm.hidden = !setup;
    loginFooter.hidden = setup;
    setupFooter.hidden = !setup;
    titleEl.textContent = setup ? "Set up your library" : "Welcome back";
    subtitleEl.textContent = setup
      ? "Create the first administrator account. This screen is available only until an account exists."
      : "Sign in to continue to your library.";
    showAlert(alertEl, "");
    const focusTarget = setup
      ? root.querySelector("#auth-setup-name")
      : root.querySelector("#auth-login-email");
    focusTarget?.focus();
  }

  root.querySelectorAll("[data-mode]").forEach((button) => {
    button.addEventListener("click", () => setMode(button.dataset.mode));
  });

  loginForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = loginForm.querySelector('button[type="submit"]');
    const email = loginForm.elements.email.value.trim();
    const password = loginForm.elements.password.value;
    if (!email || !password) {
      showAlert(alertEl, "Enter your email and password.");
      return;
    }
    setBusy(submit, true, "Signing in…");
    showAlert(alertEl, "");
    try {
      const { data } = await authApi.login(email, password);
      setBusy(submit, false);
      onAuthenticated?.(data.user);
    } catch (error) {
      setBusy(submit, false);
      showAlert(alertEl, error.message || "Unable to sign in.");
    }
  });

  setupForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = setupForm.querySelector('button[type="submit"]');
    const displayName = setupForm.elements.displayName.value.trim();
    const email = setupForm.elements.email.value.trim();
    const password = setupForm.elements.password.value;
    const confirm = setupForm.elements.confirm.value;

    if (!email) {
      showAlert(alertEl, "Enter an email address.");
      return;
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      showAlert(alertEl, `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      return;
    }
    if (password !== confirm) {
      showAlert(alertEl, "Passwords do not match.");
      return;
    }

    setBusy(submit, true, "Creating account…");
    showAlert(alertEl, "");
    try {
      const { data } = await authApi.setup({
        email,
        password,
        ...(displayName ? { displayName } : {}),
      });
      setBusy(submit, false);
      onAuthenticated?.(data.user);
    } catch (error) {
      setBusy(submit, false);
      if (error.code === "BOOTSTRAP_COMPLETE") {
        // Setup already happened elsewhere — fall back to login.
        setMode("login");
        showAlert(alertEl, error.message || "Setup is already complete. Please sign in.");
      } else {
        showAlert(alertEl, error.message || "Unable to create the account.");
      }
    }
  });

  if (mode === "login") {
    root.querySelector("#auth-login-email")?.focus();
  }
}

/* ------------------------------------------------------------------------- */
/* Forced password change                                                    */
/* ------------------------------------------------------------------------- */

/**
 * Shown when the current user has `mustChangePassword === true`.
 *
 * @param {HTMLElement} root
 * @param {object} user
 * @param {(user: object) => void} [options.onDone]
 */
export function renderForcedPasswordChange(root, user, { onDone } = {}) {
  const name = user?.displayName || user?.email || "there";
  root.innerHTML = `
    <div class="auth-screen">
      <div class="auth-card">
        <div class="auth-brand">
          <span class="auth-brand-mark" style="display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;border-radius:12px;background:color-mix(in srgb,var(--color-primary) 14%,transparent);color:var(--color-primary-text)">
            ${icon("key", 22)}
          </span>
          <div class="auth-brand-text">
            <strong>Cloud Library</strong>
            <span>Security</span>
          </div>
        </div>
        <div>
          <div class="auth-title">Update your password</div>
          <div class="auth-subtitle">
            Hi ${escapeHtml(name)} — your account requires a new password before you can continue.
          </div>
        </div>
        <div class="auth-alert" data-auth-alert role="alert"></div>
        <form class="auth-form" data-password-form novalidate>
          <div class="field">
            <label class="field-label" for="pw-current">Current password</label>
            <input class="input" id="pw-current" name="currentPassword" type="password"
              autocomplete="current-password" required autofocus placeholder="Your current password">
          </div>
          <div class="field">
            <label class="field-label" for="pw-new">New password</label>
            <input class="input" id="pw-new" name="newPassword" type="password"
              autocomplete="new-password" required minlength="${MIN_PASSWORD_LENGTH}"
              placeholder="At least ${MIN_PASSWORD_LENGTH} characters">
            <span class="auth-password-hint">At least ${MIN_PASSWORD_LENGTH} characters.</span>
          </div>
          <div class="field">
            <label class="field-label" for="pw-confirm">Confirm new password</label>
            <input class="input" id="pw-confirm" name="confirm" type="password"
              autocomplete="new-password" required placeholder="Repeat the new password">
          </div>
          <button class="btn btn--primary btn--lg btn--block" type="submit">${icon("check", 16)} Update password</button>
        </form>
      </div>
    </div>`;

  const alertEl = root.querySelector("[data-auth-alert]");
  const form = root.querySelector("[data-password-form]");

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = form.querySelector('button[type="submit"]');
    const currentPassword = form.elements.currentPassword.value;
    const newPassword = form.elements.newPassword.value;
    const confirm = form.elements.confirm.value;

    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      showAlert(alertEl, `New password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      return;
    }
    if (newPassword !== confirm) {
      showAlert(alertEl, "New passwords do not match.");
      return;
    }

    setBusy(submit, true, "Updating…");
    showAlert(alertEl, "");
    try {
      const { data } = await settingsApi.changePassword(currentPassword, newPassword);
      setBusy(submit, false);
      onDone?.(data.user || { ...user, mustChangePassword: false });
    } catch (error) {
      setBusy(submit, false);
      showAlert(alertEl, error.message || "Unable to update the password.");
    }
  });

  root.querySelector("#pw-current")?.focus();
}

/* ------------------------------------------------------------------------- */
/* Session helpers                                                           */
/* ------------------------------------------------------------------------- */

/** Clear the current session (used by the sidebar user menu). */
export async function logout() {
  try {
    await authApi.logout();
  } catch {
    // Logging out is best-effort; the caller re-renders the auth screen anyway.
  }
}
