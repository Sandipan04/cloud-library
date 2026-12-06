/**
 * theme.js — shell theme application.
 *
 * The server persists `light | dark | system` per user. OLED is purely a
 * client preference (the backend does not store it), so it lives in
 * localStorage and is applied as [data-oled-dark-mode="true"].
 */

const OLED_KEY = "cloud-library:oled-dark";
const THEME_KEY = "cloud-library:theme";
const MEDIA = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

let currentTheme = "system";
let systemListenerBound = false;

export function getStoredTheme() {
  const value = localStorage.getItem(THEME_KEY);
  return value === "light" || value === "dark" || value === "system" ? value : "system";
}

export function isOledEnabled() {
  return localStorage.getItem(OLED_KEY) === "true";
}

export function setOledEnabled(enabled) {
  localStorage.setItem(OLED_KEY, enabled ? "true" : "false");
  applyOled(enabled);
}

export function applyOled(enabled) {
  document.documentElement.setAttribute("data-oled-dark-mode", enabled ? "true" : "false");
}

function effectiveDark(theme) {
  if (theme === "dark") return true;
  if (theme === "light") return false;
  return MEDIA ? MEDIA.matches : false;
}

/**
 * Apply a shell theme. Always keeps `data-app-theme="grimmory"` so the
 * orange/stone palette is active, toggling `.dark` for the dark variant.
 * @param {"light"|"dark"|"system"} theme
 */
export function applyTheme(theme) {
  currentTheme = theme === "light" || theme === "dark" ? theme : "system";
  localStorage.setItem(THEME_KEY, currentTheme);

  const root = document.documentElement;
  root.setAttribute("data-app-theme", "grimmory");
  root.classList.toggle("dark", effectiveDark(currentTheme));
  applyOled(isOledEnabled());
}

/** Initialise the theme before first paint (called from app.js boot). */
export function initTheme(theme = getStoredTheme()) {
  applyTheme(theme);
  if (!systemListenerBound && MEDIA) {
    MEDIA.addEventListener("change", () => {
      if (currentTheme === "system") applyTheme("system");
    });
    systemListenerBound = true;
  }
}

export function getCurrentTheme() {
  return currentTheme;
}
