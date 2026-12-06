/**
 * app.js — application boot and hash router.
 *
 * Flow: resolve the session → one-time setup / login / forced password change
 * as needed → load user settings, shelves and tags → mount the shell → render
 * the routed view. All data access goes through the shared API client.
 */

import {
  UNAUTHORIZED_EVENT,
  authApi,
  booksApi,
  librariesApi,
  magicShelvesApi,
  settingsApi,
  shelvesApi,
} from "./api.js";
import {
  logout,
  renderAuthScreen,
  renderForcedPasswordChange,
} from "./auth.js";
import { icon } from "./icons.js";
import { renderHome } from "./home.js";
import { renderLibrary } from "./library.js";
import { renderNotebook } from "./notebook.js";
import { renderMetadataManager } from "./metadata-manager.js";
import { renderDuplicates } from "./duplicates.js";
import { initDownload } from "./download.js";
import { renderSettings } from "./settings.js";
import { renderStats } from "./stats.js";
import { renderSeries, renderSeriesDetail } from "./series.js";
import { renderAuthors, renderAuthorDetail } from "./authors.js";
import { renderShell } from "./shell.js";
import { initShare } from "./share.js";
import {
  setLibraries,
  setMagicShelves,
  setShelves,
  setTags,
  setUser,
  state,
} from "./store.js";
import { applyTheme, initTheme } from "./theme.js";
import { escapeHtml, requestSlice3b } from "./ui.js";
import { initUpload } from "./upload.js";

const appRoot = document.getElementById("app");

let shell = null;
let viewHandle = null;
let authShowing = false;

/* ------------------------------------------------------------------------- */
/* Routing                                                                   */
/* ------------------------------------------------------------------------- */

function parseHash() {
  const raw = window.location.hash.replace(/^#/, "");
  const parts = raw
    .replace(/^\/+/, "")
    .split("/")
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });

  if (parts.length === 0) return { view: "home" };
  if (parts[0] === "books") return { view: "books" };
  if (parts[0] === "stats") return { view: "stats" };
  if (parts[0] === "shelf" && parts[1]) return { view: "shelf", shelfId: parts[1] };
  if (parts[0] === "notebook") return { view: "notebook" };
  if (parts[0] === "magic" && parts[1]) return { view: "magic", magicShelfId: parts[1] };
  if (parts[0] === "library") return { view: "library", libraryId: parts[1] || "" };
  if (parts[0] === "tools") return { view: "tools" };
  if (parts[0] === "metadata-manager") return { view: "metadata-manager" };
  if (parts[0] === "duplicates") return { view: "duplicates" };
  if (parts[0] === "settings") return { view: "settings", tab: parts[1] || "view" };
  if (parts[0] === "series") {
    return parts[1] ? { view: "series-detail", seriesName: parts[1] } : { view: "series" };
  }
  if (parts[0] === "authors") {
    return parts[1] ? { view: "author-detail", authorId: parts[1] } : { view: "authors" };
  }
  return { view: "home" };
}

function renderAdminsOnly(outlet) {
  outlet.innerHTML = `
    <div class="library-page">
      <div class="library-page-header">
        <div class="page-header-main">
          <div class="page-breadcrumb">Admin</div>
          <h1 class="page-title">Admins only</h1>
          <div class="page-subtitle">This area is restricted to administrators.</div>
        </div>
      </div>
      <div class="empty-state">
        <div class="empty-state-icon">${icon("lock", 24)}</div>
        <div class="empty-state-title">You don’t have access</div>
        <div class="empty-state-desc">Ask an administrator if you need access to the metadata tools.</div>
        <a class="btn btn--primary" href="#/">Back to Home</a>
      </div>
    </div>`;
}

function renderTools(outlet) {
  outlet.innerHTML = `
    <div class="library-page">
      <div class="library-page-header">
        <div class="page-header-main">
          <div class="page-breadcrumb">Tools</div>
          <h1 class="page-title">Tools</h1>
          <div class="page-subtitle">Utilities for bringing books in and getting them out.</div>
        </div>
      </div>
      <div class="settings-panel-inner">
        <div class="settings-section">
          <div class="settings-section-head">
            <div class="settings-section-title">Quick actions</div>
            <div class="settings-section-desc">Uploading, bulk downloads and sharing are wired to the Slice 3B modules.</div>
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:var(--space-3)">
            <button type="button" class="stat-card" style="text-align:left;cursor:pointer" data-slice3b="upload">
              <span class="stat-label">Upload books</span>
              <span style="color:var(--color-primary);margin:2px 0">${icon("upload", 24)}</span>
              <span class="stat-sub">Add EPUB, PDF or CBZ files, with metadata and covers.</span>
            </button>
            <button type="button" class="stat-card" style="text-align:left;cursor:pointer" data-slice3b="bulk-download">
              <span class="stat-label">Bulk download</span>
              <span style="color:var(--color-primary);margin:2px 0">${icon("download", 24)}</span>
              <span class="stat-sub">Package a selection of books into a single ZIP.</span>
            </button>
            <button type="button" class="stat-card" style="text-align:left;cursor:pointer" data-slice3b="share">
              <span class="stat-label">Share a book</span>
              <span style="color:var(--color-primary);margin:2px 0">${icon("share", 24)}</span>
              <span class="stat-sub">Create a time-limited link for email or WhatsApp.</span>
            </button>
          </div>
        </div>
      </div>
    </div>`;

  outlet.querySelectorAll("[data-slice3b]").forEach((button) => {
    button.addEventListener("click", () => {
      requestSlice3b(button.dataset.slice3b, { source: "tools" });
    });
  });
}

function renderRoute() {
  if (!shell) return;

  viewHandle?.destroy?.();
  viewHandle = null;

  const route = parseHash();
  state.route = route;
  shell.setActive(route);
  shell.closeMobile();
  shell.scrollToTop();

  const outlet = shell.outlet;

  if (route.view === "settings") {
    outlet.className = "app-page app-page--flush";
    outlet.style.height = "100%";
    renderSettings(outlet, { user: state.user, initialTab: route.tab });
    return;
  }

  outlet.className = "app-page";
  outlet.style.height = "";

  if (route.view === "tools") {
    renderTools(outlet);
    return;
  }

  // Admin tools — both routes are restricted to administrators.
  if (route.view === "metadata-manager" || route.view === "duplicates") {
    if (state.user?.role !== "admin") {
      renderAdminsOnly(outlet);
      return;
    }
    viewHandle =
      route.view === "duplicates" ? renderDuplicates(outlet) : renderMetadataManager(outlet);
    return;
  }

  if (route.view === "home") {
    viewHandle = renderHome(outlet);
    return;
  }

  if (route.view === "stats") {
    viewHandle = renderStats(outlet);
    return;
  }

  if (route.view === "series") {
    viewHandle = renderSeries(outlet);
    return;
  }

  if (route.view === "series-detail") {
    viewHandle = renderSeriesDetail(outlet, route.seriesName);
    return;
  }

  if (route.view === "authors") {
    viewHandle = renderAuthors(outlet);
    return;
  }

  if (route.view === "author-detail") {
    viewHandle = renderAuthorDetail(outlet, route.authorId);
    return;
  }

  if (route.view === "notebook") {
    viewHandle = renderNotebook(outlet);
    return;
  }

  // "books" (all books), "library", "shelf" and "magic" all share the library view.
  viewHandle = renderLibrary(outlet, {
    shelfId: route.view === "shelf" ? route.shelfId : "",
    libraryId: route.view === "library" ? route.libraryId : "",
    magicShelfId: route.view === "magic" ? route.magicShelfId : "",
  });
}

/* ------------------------------------------------------------------------- */
/* Session lifecycle                                                         */
/* ------------------------------------------------------------------------- */

function teardown() {
  viewHandle?.destroy?.();
  viewHandle = null;
  if (shell) {
    shell.destroy();
    shell = null;
  }
}

function showAuth(message = "") {
  teardown();
  authShowing = true;
  renderAuthScreen(appRoot, {
    message,
    onAuthenticated: handleAuthenticated,
  });
}

function showForcedPasswordChange(user) {
  teardown();
  authShowing = true;
  renderForcedPasswordChange(appRoot, user, {
    onDone: (updated) => {
      setUser(updated);
      authShowing = false;
      afterAuth();
    },
  });
}

function handleAuthenticated(user) {
  authShowing = false;
  setUser(user);
  if (user?.mustChangePassword) {
    showForcedPasswordChange(user);
  } else {
    afterAuth();
  }
}

function showBootError(message) {
  teardown();
  authShowing = true;
  appRoot.innerHTML = `
    <div class="auth-screen">
      <div class="auth-card">
        <div class="auth-brand">
          <span class="auth-brand-mark" style="display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;border-radius:12px;background:color-mix(in srgb,var(--color-danger) 14%,transparent);color:var(--color-danger)">
            ${icon("alert", 22)}
          </span>
          <div class="auth-brand-text">
            <strong>Cloud Library</strong>
            <span>Connection</span>
          </div>
        </div>
        <div class="auth-title">Can’t reach the library</div>
        <div class="auth-subtitle">${escapeHtml(message || "Check your connection and try again.")}</div>
        <button type="button" class="btn btn--primary btn--block" data-boot-retry>
          ${icon("refresh", 16)} Retry
        </button>
      </div>
    </div>`;
  appRoot.querySelector("[data-boot-retry]").addEventListener("click", boot);
}

async function afterAuth() {
  authShowing = false;
  try {
    const [
      settingsResponse,
      shelvesResponse,
      tagsResponse,
      librariesResponse,
      magicShelvesResponse,
    ] = await Promise.all([
      settingsApi.get(),
      shelvesApi.list(),
      booksApi.tags(),
      // Libraries and magic shelves are additive; a failure here must not block boot.
      librariesApi.list().catch(() => ({ data: [] })),
      magicShelvesApi.list().catch(() => ({ data: [] })),
    ]);

    state.settings = settingsResponse.data;
    setShelves(shelvesResponse.data || []);
    setTags(tagsResponse.data || []);
    setLibraries(librariesResponse.data || []);
    setMagicShelves(magicShelvesResponse.data || []);
    applyTheme(state.settings?.theme || "system");

    mountShell();
  } catch (error) {
    if (error?.status === 401) {
      showAuth("Your session expired. Please sign in again.");
      return;
    }
    showBootError(error?.message);
  }
}

function mountShell() {
  teardown();
  shell = renderShell(appRoot, {
    user: state.user,
    onLogout: handleLogout,
  });
  renderRoute();
}

async function handleLogout() {
  teardown();
  await logout();
  setUser(null);
  state.shelves = [];
  setMagicShelves([]);
  setLibraries([]);
  state.tags = [];
  state.settings = null;
  if (window.location.hash && window.location.hash !== "#/") {
    window.location.hash = "#/";
  }
  showAuth("You have been signed out.");
}

/* ------------------------------------------------------------------------- */
/* Boot                                                                      */
/* ------------------------------------------------------------------------- */

async function boot() {
  initTheme();
  try {
    const { data } = await authApi.me();
    setUser(data.user);
    if (data.user?.mustChangePassword) {
      showForcedPasswordChange(data.user);
      return;
    }
    await afterAuth();
  } catch (error) {
    if (error?.status === 401) {
      showAuth();
    } else {
      showBootError(error?.message);
    }
  }
}

window.addEventListener("hashchange", () => {
  if (shell) renderRoute();
});

window.addEventListener("shelf:deleted", (event) => {
  const id = event.detail?.id;
  if (state.route.view === "shelf" && state.route.shelfId === id) {
    window.location.hash = "#/";
  }
});

window.addEventListener("library:deleted", (event) => {
  const id = event.detail?.id;
  if (state.route.view === "library" && state.route.libraryId === id) {
    window.location.hash = "#/";
  }
});

window.addEventListener("magic-shelf:deleted", (event) => {
  const id = event.detail?.id;
  if (state.route.view === "magic" && state.route.magicShelfId === id) {
    window.location.hash = "#/";
  }
});

window.addEventListener(UNAUTHORIZED_EVENT, () => {
  if (!shell || authShowing) return;
  showAuth("Your session has expired. Please sign in again.");
});

/**
 * Attach the Slice 3B feature modules. They listen on `window` for the
 * `slice3b:*` events dispatched by the library toolbar and card menus, and a
 * `library:refresh` event re-renders the current route after an upload.
 */
function initSlice3b() {
  initUpload();
  initDownload();
  initShare();

  window.addEventListener("library:refresh", () => {
    if (!shell) return;
    renderRoute();
  });
}

initSlice3b();
boot();
