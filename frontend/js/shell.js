/**
 * shell.js — the persistent application frame: Grimmory-style sidebar,
 * resizable/collapsible desktop rail, mobile topbar + drawer, and the routed
 * content outlet.
 *
 * The shell owns layout state only. Views are rendered into `outlet` by app.js.
 */

import { brandMark, icon } from "./icons.js";
import { libraryTree, openCreateLibraryDialog, openLibraryRowMenu } from "./libraries.js";
import { openMagicShelfDialog, openMagicShelfRowMenu } from "./magic-shelves.js";
import { on, state } from "./store.js";
import { escapeHtml, initials, openCardMenu, requestSlice3b } from "./ui.js";
import { openCreateShelfDialog, openShelfRowMenu } from "./shelves.js";

const COLLAPSE_KEY = "cloud-library:sidebar-collapsed";
const WIDTH_KEY = "cloud-library:sidebar-width";
const EXPANDED_KEY = "cloud-library:libraries-expanded";
/* Intentionally distinct from COLLAPSE_KEY, which stores the rail's "true"/"false". */
const SECTIONS_KEY = "cloud-library:sidebar-section-collapsed";
const MIN_WIDTH = 200;
const MAX_WIDTH = 380;

/** Remember which top-level libraries are expanded across re-renders/sessions. */
function readExpandedLibraries() {
  try {
    const raw = JSON.parse(localStorage.getItem(EXPANDED_KEY) || "[]");
    return new Set(Array.isArray(raw) ? raw.filter((id) => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

function writeExpandedLibraries(expanded) {
  try {
    localStorage.setItem(EXPANDED_KEY, JSON.stringify(Array.from(expanded)));
  } catch {
    /* localStorage can be unavailable; expansion just won't persist. */
  }
}

/** Remember which sidebar sections are collapsed across re-renders/sessions. */
function readCollapsedSections() {
  try {
    const raw = JSON.parse(localStorage.getItem(SECTIONS_KEY) || "[]");
    return new Set(Array.isArray(raw) ? raw.filter((id) => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

function writeCollapsedSections(collapsed) {
  try {
    localStorage.setItem(SECTIONS_KEY, JSON.stringify(Array.from(collapsed)));
  } catch {
    /* localStorage can be unavailable; collapse state just won't persist. */
  }
}

function navItem({ key, href, iconName, label, count = null }) {
  return `
    <button type="button" class="sidebar-item" data-route="${escapeHtml(key)}"
      data-href="${escapeHtml(href)}" title="${escapeHtml(label)}">
      <span class="sidebar-item-icon">${icon(iconName, 18)}</span>
      <span class="sidebar-item-text">${escapeHtml(label)}</span>
      ${count != null ? `<span class="sidebar-item-count">${count}</span>` : ""}
    </button>`;
}

/**
 * Compact icon-only footer action. The label is exposed via `title`,
 * `aria-label`, and a CSS tooltip so three actions fit on one row.
 */
function footerAction({ action = null, route = null, href = null, iconName, label }) {
  const hook = action
    ? `data-slice3b="${escapeHtml(action)}"`
    : `data-route="${escapeHtml(route)}" data-href="${escapeHtml(href)}"`;
  return `
    <button type="button" class="sidebar-footer-action" ${hook}
      title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}"
      data-tooltip="${escapeHtml(label)}">
      ${icon(iconName, 18)}
    </button>`;
}

/**
 * One collapsible sidebar section. Headers are buttons so the whole row toggles
 * the section; the trailing per-section action (e.g. "New shelf") stays outside
 * the button to keep the markup valid.
 */
function sectionMarkup({ id, title, action = "", body, collapsed = false }) {
  return `
    <div class="sidebar-section" data-section="${escapeHtml(id)}"
      data-collapsed="${collapsed ? "true" : "false"}">
      <div class="sidebar-section-heading">
        <button type="button" class="sidebar-section-toggle" data-section-toggle="${escapeHtml(id)}"
          aria-expanded="${collapsed ? "false" : "true"}"
          aria-controls="sidebar-section-${escapeHtml(id)}"
          title="${collapsed ? "Expand" : "Collapse"} ${escapeHtml(title)}">
          <span class="sidebar-section-label">${escapeHtml(title)}</span>
          <span class="sidebar-section-chevron" aria-hidden="true">${icon("chevronDown", 12)}</span>
        </button>
        ${action}
      </div>
      <div class="sidebar-section-body" id="sidebar-section-${escapeHtml(id)}"
        data-section-body="${escapeHtml(id)}"${collapsed ? " hidden" : ""}>
        ${body}
      </div>
    </div>`;
}

/**
 * Mount the application shell.
 *
 * @param {HTMLElement} root
 * @param {object} options
 * @param {object} options.user
 * @param {() => void} [options.onLogout]
 */
export function renderShell(root, { user, onLogout } = {}) {
  let currentUser = user || state.user;
  let activeKey = "home";
  let expandedWidth = Number(localStorage.getItem(WIDTH_KEY)) || 0;
  let mobileWasCollapsed = false;
  const expandedLibraries = readExpandedLibraries();
  const collapsedSections = readCollapsedSections();

  root.innerHTML = `
    <div class="app-shell" data-collapsed="false" data-drawer="closed">
      <aside class="app-sidebar" aria-label="Primary navigation">
        <button type="button" class="app-sidebar-resize" aria-label="Resize sidebar"
          title="Drag to resize"></button>
        <div class="sidebar" data-sidebar></div>
      </aside>
      <div class="app-main">
        <header class="mobile-topbar">
          <button type="button" class="icon-button mobile-topbar-button" data-drawer-toggle
            aria-label="Toggle navigation">${icon("menu", 20)}</button>
          <a class="mobile-topbar-brand" href="#/" aria-label="Cloud Library home">
            ${brandMark(24)}
            <span>Cloud Library</span>
          </a>
          <div class="mobile-topbar-spacer"></div>
          <button type="button" class="icon-button mobile-topbar-button" data-mobile-settings
            aria-label="Settings">${icon("settings", 18)}</button>
        </header>
        <div class="app-main-scroll" data-main-scroll>
          <div class="app-page" data-outlet></div>
        </div>
      </div>
      <div class="app-scrim" data-scrim></div>
    </div>`;

  const shellEl = root.querySelector(".app-shell");
  const sidebarEl = root.querySelector("[data-sidebar]");
  const outlet = root.querySelector("[data-outlet]");
  const mainScrollEl = root.querySelector("[data-main-scroll]");
  const scrimEl = root.querySelector("[data-scrim]");
  const resizeEl = root.querySelector(".app-sidebar-resize");

  /* ---- Layout state ----------------------------------------------------- */

  function applyExpandedWidth() {
    const collapsed = shellEl.dataset.collapsed === "true";
    if (!collapsed && expandedWidth >= MIN_WIDTH) {
      shellEl.style.setProperty("--sidebar-width", `${Math.round(expandedWidth)}px`);
    } else {
      shellEl.style.removeProperty("--sidebar-width");
    }
  }

  function setCollapsed(collapsed) {
    shellEl.dataset.collapsed = collapsed ? "true" : "false";
    localStorage.setItem(COLLAPSE_KEY, collapsed ? "true" : "false");
    applyExpandedWidth();
    updateCollapseButton();
  }

  function updateCollapseButton() {
    const button = sidebarEl.querySelector("[data-collapse]");
    if (!button) return;
    const collapsed = shellEl.dataset.collapsed === "true";
    button.innerHTML = icon(collapsed ? "chevronsRight" : "chevronsLeft", 18);
    const label = collapsed ? "Expand sidebar" : "Collapse sidebar";
    button.setAttribute("aria-label", label);
    button.title = label;
    button.setAttribute("aria-expanded", collapsed ? "false" : "true");
  }

  function openMobile() {
    // The desktop rail may be collapsed; the drawer always shows full labels.
    if (shellEl.dataset.collapsed === "true") {
      mobileWasCollapsed = true;
      shellEl.dataset.collapsed = "false";
      applyExpandedWidth();
    }
    shellEl.dataset.drawer = "open";
  }

  function closeMobile() {
    shellEl.dataset.drawer = "closed";
    if (mobileWasCollapsed) {
      mobileWasCollapsed = false;
      shellEl.dataset.collapsed = "true";
      applyExpandedWidth();
      updateCollapseButton();
    }
  }

  function navigate(href) {
    closeMobile();
    if (window.location.hash === href) {
      // Re-render the same route (e.g. clicking Home twice).
      window.dispatchEvent(new Event("hashchange"));
    } else {
      window.location.hash = href;
    }
  }

  /* ---- Sidebar rendering ------------------------------------------------ */

  function isAdmin() {
    return currentUser?.role === "admin";
  }

  /** Local alias so section markup always reflects the persisted collapse set. */
  function section(options) {
    return sectionMarkup({ ...options, collapsed: collapsedSections.has(options.id) });
  }

  function libraryMenuMarkup(library) {
    return `<button type="button" class="sidebar-shelf-menu sidebar-library-menu"
      data-library-menu="${escapeHtml(library.id)}"
      aria-label="Options for ${escapeHtml(library.name)}">${icon("ellipsis", 14)}</button>`;
  }

  function libraryChildMarkup(child) {
    return `
      <div class="sidebar-library-row sidebar-library-row--child">
        <span class="sidebar-tree-toggle" aria-hidden="true"></span>
        <button type="button" class="sidebar-item sidebar-item--child"
          data-route="library:${escapeHtml(child.id)}"
          data-href="#/library/${escapeHtml(child.id)}"
          title="${escapeHtml(child.name)}">
          <span class="sidebar-item-icon">${icon("folder", 16)}</span>
          <span class="sidebar-item-text">${escapeHtml(child.name)}</span>
          <span class="sidebar-item-count">${child.bookCount ?? 0}</span>
        </button>
        ${isAdmin() ? libraryMenuMarkup(child) : ""}
      </div>`;
  }

  function libraryNodeMarkup(library, children) {
    const hasChildren = children.length > 0;
    const expanded = hasChildren && expandedLibraries.has(library.id);
    const toggleIcon = expanded ? "chevronDown" : "chevronRight";
    const toggleLabel = `${expanded ? "Collapse" : "Expand"} ${library.name}`;

    return `
      <div class="sidebar-library-node" data-library-node="${escapeHtml(library.id)}"
        data-expanded="${expanded ? "true" : "false"}">
        <div class="sidebar-library-row">
          ${
            hasChildren
              ? `<button type="button" class="sidebar-tree-toggle"
                   data-library-toggle="${escapeHtml(library.id)}"
                   aria-expanded="${expanded ? "true" : "false"}"
                   aria-label="${escapeHtml(toggleLabel)}">${icon(toggleIcon, 14)}</button>`
              : `<span class="sidebar-tree-toggle" aria-hidden="true"></span>`
          }
          <button type="button" class="sidebar-item sidebar-item--library"
            data-route="library:${escapeHtml(library.id)}"
            data-href="#/library/${escapeHtml(library.id)}"
            title="${escapeHtml(library.name)}">
            <span class="sidebar-item-icon">${icon("library", 18)}</span>
            <span class="sidebar-item-text">${escapeHtml(library.name)}</span>
            <span class="sidebar-item-count">${library.totalBookCount ?? 0}</span>
          </button>
          ${isAdmin() ? libraryMenuMarkup(library) : ""}
        </div>
        ${
          hasChildren
            ? `<div class="sidebar-library-children" data-library-children="${escapeHtml(library.id)}"${expanded ? "" : " hidden"}>
                 ${children.map(libraryChildMarkup).join("")}
               </div>`
            : ""
        }
      </div>`;
  }

  function libraryRowsMarkup() {
    const rows = libraryTree()
      .map(({ library, children }) => libraryNodeMarkup(library, children))
      .join("");
    if (!rows) {
      return `<div class="settings-note" style="padding:2px 8px">No libraries yet</div>`;
    }
    return `<div class="sidebar-library-tree">${rows}</div>`;
  }

  function sidebarMarkup() {
    const shelves = state.shelves || [];
    const name = currentUser?.displayName || currentUser?.email || "Reader";
    const role = currentUser?.role === "admin" ? "Administrator" : "Reader";

    const shelfRows = shelves.length
      ? shelves
          .map(
            (shelf) => `
              <div class="sidebar-shelf-row">
                <button type="button" class="sidebar-item" data-route="shelf:${escapeHtml(shelf.id)}"
                  data-href="#/shelf/${escapeHtml(shelf.id)}" title="${escapeHtml(shelf.name)}">
                  <span class="sidebar-item-icon">${icon("shelves", 18)}</span>
                  <span class="sidebar-item-text">${escapeHtml(shelf.name)}</span>
                  <span class="sidebar-item-count">${shelf.bookCount ?? 0}</span>
                </button>
                <button type="button" class="sidebar-shelf-menu" data-shelf-menu="${escapeHtml(shelf.id)}"
                  aria-label="Options for ${escapeHtml(shelf.name)}">${icon("ellipsis", 14)}</button>
              </div>`,
          )
          .join("")
      : `<div class="settings-note" style="padding:2px 8px">No shelves yet</div>`;

    const magicShelves = state.magicShelves || [];
    const magicRows = magicShelves.length
      ? magicShelves
          .map((shelf) => {
            const glyph = shelf.icon
              ? `<span class="sidebar-item-icon sidebar-item-emoji" aria-hidden="true">${escapeHtml(shelf.icon)}</span>`
              : `<span class="sidebar-item-icon">${icon("star", 18)}</span>`;
            return `
              <div class="sidebar-shelf-row">
                <button type="button" class="sidebar-item" data-route="magic:${escapeHtml(shelf.id)}"
                  data-href="#/magic/${escapeHtml(shelf.id)}" title="${escapeHtml(shelf.name)}">
                  ${glyph}
                  <span class="sidebar-item-text">${escapeHtml(shelf.name)}</span>
                  <span class="sidebar-item-count">${shelf.bookCount ?? 0}</span>
                </button>
                <button type="button" class="sidebar-shelf-menu" data-magic-menu="${escapeHtml(shelf.id)}"
                  aria-label="Options for ${escapeHtml(shelf.name)}">${icon("ellipsis", 14)}</button>
              </div>`;
          })
          .join("")
      : `<div class="settings-note" style="padding:2px 8px">No magic shelves yet</div>`;

    return `
      <div class="sidebar-header">
        <a class="sidebar-brand" href="#/" aria-label="Cloud Library home">
          ${brandMark(28)}
          <span class="sidebar-brand-wordmark">
            <span class="sidebar-brand-name">Cloud Library</span>
            <span class="sidebar-brand-sub">Private</span>
          </span>
        </a>
      </div>

      <button type="button" class="sidebar-search" data-search-trigger title="Search library">
        ${icon("search", 18)}
        <span>Search</span>
        <kbd>/</kbd>
      </button>

      <nav class="sidebar-nav">
        ${section({
          id: "home",
          title: "Home",
          body: [
            navItem({ key: "home", href: "#/", iconName: "home", label: "Dashboard" }),
            navItem({ key: "books", href: "#/books", iconName: "bookOpen", label: "All books" }),
            navItem({ key: "series", href: "#/series", iconName: "layers", label: "Series" }),
            navItem({ key: "authors", href: "#/authors", iconName: "users", label: "Authors" }),
            navItem({ key: "stats", href: "#/stats", iconName: "clock", label: "Stats" }),
            navItem({ key: "notebook", href: "#/notebook", iconName: "bookmark", label: "Notebook" }),
          ].join(""),
        })}

        ${section({
          id: "libraries",
          title: "Libraries",
          action: isAdmin()
            ? `<button type="button" class="sidebar-section-action" data-add-library
                 aria-label="New library" title="New library">${icon("plus", 14)}</button>`
            : "",
          body: libraryRowsMarkup(),
        })}

        ${section({
          id: "shelves",
          title: "Shelves",
          action: `<button type="button" class="sidebar-section-action sidebar-shelf-add" data-add-shelf
            aria-label="Create shelf" title="Create shelf">${icon("plus", 14)}</button>`,
          body: shelfRows,
        })}

        ${section({
          id: "magic-shelves",
          title: "Magic Shelves",
          action: `<button type="button" class="sidebar-section-action sidebar-shelf-add" data-add-magic-shelf
            aria-label="New magic shelf" title="New magic shelf">${icon("plus", 14)}</button>`,
          body: magicRows,
        })}

        ${section({
          id: "tools",
          title: "Tools",
          body: [
            navItem({ key: "tools", href: "#/tools", iconName: "tools", label: "Tools" }),
            isAdmin()
              ? navItem({
                  key: "metadata-manager",
                  href: "#/metadata-manager",
                  iconName: "database",
                  label: "Metadata Manager",
                })
              : "",
            isAdmin()
              ? navItem({
                  key: "duplicates",
                  href: "#/duplicates",
                  iconName: "copy",
                  label: "Duplicates",
                })
              : "",
          ].join(""),
        })}
      </nav>

      <div class="sidebar-footer">
        <div class="sidebar-footer-actions">
          ${footerAction({ action: "upload", iconName: "upload", label: "Upload" })}
          ${footerAction({ action: "bulk-download", iconName: "download", label: "Bulk download" })}
          ${footerAction({ route: "settings", href: "#/settings", iconName: "settings", label: "Settings" })}
        </div>
        <div class="sidebar-footer-bottom">
          <button type="button" class="sidebar-user" data-user-menu title="Account menu">
            <span class="sidebar-avatar" aria-hidden="true">${escapeHtml(initials(name))}</span>
            <span class="sidebar-user-meta">
              <span class="sidebar-user-name">${escapeHtml(name)}</span>
              <span class="sidebar-user-role">${escapeHtml(role)}</span>
            </span>
          </button>
          <button type="button" class="sidebar-collapse" data-collapse aria-label="Collapse sidebar"></button>
        </div>
      </div>`;
  }

  function applyActive() {
    let activeLibraryId = "";
    sidebarEl.querySelectorAll("[data-route]").forEach((button) => {
      const isActive = button.dataset.route === activeKey;
      button.classList.toggle("is-active", isActive);
      if (isActive) {
        button.setAttribute("aria-current", "page");
        if (button.dataset.route.startsWith("library:")) {
          activeLibraryId = button.dataset.route.slice("library:".length);
        }
      } else {
        button.removeAttribute("aria-current");
      }
    });

    // Reveal the children of the active sub-library's parent.
    const activeLibrary = (state.libraries || []).find((item) => item.id === activeLibraryId);
    if (activeLibrary?.parentId && !expandedLibraries.has(activeLibrary.parentId)) {
      setLibraryExpanded(activeLibrary.parentId, true);
    }
  }

  function setSectionCollapsed(id, collapsed) {
    if (collapsed) collapsedSections.add(id);
    else collapsedSections.delete(id);
    writeCollapsedSections(collapsedSections);

    const node = sidebarEl.querySelector(`[data-section="${id}"]`);
    if (!node) return;
    node.dataset.collapsed = collapsed ? "true" : "false";

    const body = node.querySelector(`[data-section-body="${id}"]`);
    if (body) body.hidden = collapsed;

    const toggle = node.querySelector("[data-section-toggle]");
    if (toggle) {
      toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
      const title = toggle.querySelector(".sidebar-section-label")?.textContent?.trim() || "";
      toggle.title = `${collapsed ? "Expand" : "Collapse"} ${title}`.trim();
    }
  }

  function setLibraryExpanded(id, expanded) {
    if (expanded) expandedLibraries.add(id);
    else expandedLibraries.delete(id);
    writeExpandedLibraries(expandedLibraries);

    const node = sidebarEl.querySelector(`[data-library-node="${id}"]`);
    if (!node) return;
    node.dataset.expanded = expanded ? "true" : "false";
    const childrenEl = node.querySelector("[data-library-children]");
    if (childrenEl) childrenEl.hidden = !expanded;
    const toggle = node.querySelector("[data-library-toggle]");
    if (toggle) {
      const library = (state.libraries || []).find((item) => item.id === id);
      toggle.innerHTML = icon(expanded ? "chevronDown" : "chevronRight", 14);
      toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
      if (library) {
        toggle.setAttribute("aria-label", `${expanded ? "Collapse" : "Expand"} ${library.name}`);
      }
    }
  }

  function bindSidebar() {
    sidebarEl.querySelectorAll("[data-route]").forEach((button) => {
      button.addEventListener("click", () => navigate(button.dataset.href));
    });

    sidebarEl.querySelectorAll("[data-section-toggle]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        const id = button.dataset.sectionToggle;
        const node = button.closest("[data-section]");
        const collapsed = node ? node.dataset.collapsed === "true" : collapsedSections.has(id);
        setSectionCollapsed(id, !collapsed);
      });
    });

    sidebarEl.querySelectorAll("[data-add-shelf]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        openCreateShelfDialog();
      });
    });

    sidebarEl.querySelectorAll("[data-shelf-menu]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        const shelf = (state.shelves || []).find((item) => item.id === button.dataset.shelfMenu);
        if (shelf) openShelfRowMenu(button, shelf);
      });
    });

    sidebarEl.querySelectorAll("[data-add-magic-shelf]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        openMagicShelfDialog({});
      });
    });

    sidebarEl.querySelectorAll("[data-magic-menu]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        const shelf = (state.magicShelves || []).find(
          (item) => item.id === button.dataset.magicMenu,
        );
        if (shelf) openMagicShelfRowMenu(button, shelf);
      });
    });

    sidebarEl.querySelectorAll("[data-add-library]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        openCreateLibraryDialog();
      });
    });

    sidebarEl.querySelectorAll("[data-library-toggle]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        const id = button.dataset.libraryToggle;
        const node = button.closest("[data-library-node]");
        const expanded = node ? node.dataset.expanded === "true" : expandedLibraries.has(id);
        setLibraryExpanded(id, !expanded);
      });
    });

    sidebarEl.querySelectorAll("[data-library-menu]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        const library = (state.libraries || []).find(
          (item) => item.id === button.dataset.libraryMenu,
        );
        if (library) openLibraryRowMenu(button, library);
      });
    });

    sidebarEl.querySelector("[data-search-trigger]")?.addEventListener("click", () => {
      navigate("#/library");
      setTimeout(() => window.dispatchEvent(new Event("library:focus-search")), 80);
    });

    sidebarEl.querySelector("[data-user-menu]")?.addEventListener("click", (event) => {
      openCardMenu(event.currentTarget, [
        {
          label: "Settings",
          icon: "settings",
          onSelect: () => navigate("#/settings"),
        },
        { divider: true },
        {
          label: "Sign out",
          icon: "logOut",
          danger: true,
          onSelect: () => onLogout?.(),
        },
      ]);
    });

    sidebarEl.querySelector("[data-collapse]")?.addEventListener("click", () => {
      setCollapsed(shellEl.dataset.collapsed !== "true");
    });

    sidebarEl.querySelectorAll("[data-slice3b]").forEach((button) => {
      button.addEventListener("click", () => {
        requestSlice3b(button.dataset.slice3b, { source: "sidebar" });
      });
    });

    updateCollapseButton();
    applyActive();
  }

  function refreshSidebar() {
    sidebarEl.innerHTML = sidebarMarkup();
    bindSidebar();
  }

  /* ---- Resize handle ---------------------------------------------------- */

  let resize = null;

  resizeEl.addEventListener("pointerdown", (event) => {
    if (shellEl.dataset.collapsed === "true") return;
    event.preventDefault();
    resize = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: sidebarEl.getBoundingClientRect().width,
    };
    document.body.classList.add("is-resizing-sidebar");
    resizeEl.setPointerCapture?.(event.pointerId);
  });

  resizeEl.addEventListener("pointermove", (event) => {
    if (!resize || event.pointerId !== resize.pointerId) return;
    const raw = resize.startWidth + (event.clientX - resize.startX);
    const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, raw));
    expandedWidth = width;
    shellEl.style.setProperty("--sidebar-width", `${Math.round(width)}px`);
  });

  function endResize(event) {
    if (!resize) return;
    if (event && event.pointerId !== resize.pointerId) return;
    try {
      resizeEl.releasePointerCapture?.(resize.pointerId);
    } catch {
      // ignore
    }
    resize = null;
    document.body.classList.remove("is-resizing-sidebar");
    localStorage.setItem(WIDTH_KEY, String(Math.round(expandedWidth)));
  }

  resizeEl.addEventListener("pointerup", endResize);
  resizeEl.addEventListener("pointercancel", endResize);

  /* ---- Mobile drawer ---------------------------------------------------- */

  root.querySelectorAll("[data-drawer-toggle]").forEach((button) => {
    button.addEventListener("click", () => {
      if (shellEl.dataset.drawer === "open") closeMobile();
      else openMobile();
    });
  });

  scrimEl.addEventListener("click", closeMobile);

  root.querySelector("[data-mobile-settings]")?.addEventListener("click", () => navigate("#/settings"));

  // Any sidebar navigation closes the mobile drawer (bindSidebar handles views).
  sidebarEl.addEventListener("click", (event) => {
    if (event.target.closest("[data-route]")) closeMobile();
  });

  // Brand link on mobile should also close the drawer.
  sidebarEl.addEventListener("click", (event) => {
    if (event.target.closest(".sidebar-brand")) closeMobile();
  });

  /* ---- Store subscriptions --------------------------------------------- */

  const unbindShelves = on("shelves:changed", refreshSidebar);
  const unbindLibraries = on("libraries:changed", refreshSidebar);
  const unbindMagicShelves = on("magic-shelves:changed", refreshSidebar);
  const unbindUser = on("user:changed", (next) => {
    currentUser = next;
    refreshSidebar();
  });

  /* ---- Initial paint ---------------------------------------------------- */

  const startCollapsed = localStorage.getItem(COLLAPSE_KEY) === "true";
  shellEl.dataset.collapsed = startCollapsed ? "true" : "false";
  applyExpandedWidth();
  refreshSidebar();

  /* ---- Public handle ---------------------------------------------------- */

  return {
    element: shellEl,
    outlet,
    mainScrollEl,

    /** Mark the active nav route, e.g. { view: "shelf", shelfId }. */
    setActive(route) {
      if (route?.view === "shelf") {
        activeKey = `shelf:${route.shelfId}`;
      } else if (route?.view === "magic") {
        activeKey = `magic:${route.magicShelfId}`;
      } else if (route?.view === "library") {
        activeKey = route.libraryId ? `library:${route.libraryId}` : "books";
      } else if (route?.view === "series-detail") {
        activeKey = "series";
      } else if (route?.view === "author-detail") {
        activeKey = "authors";
      } else {
        activeKey = route?.view || "home";
      }
      applyActive();
    },

    /** Refresh shelf rows from shared state. */
    refreshShelves: refreshSidebar,

    /** Update the footer identity. */
    setUser(next) {
      currentUser = next;
      refreshSidebar();
    },

    openMobile,
    closeMobile,

    /** Render a view into the routed outlet. */
    setPage(content) {
      outlet.innerHTML = "";
      if (content instanceof Node) outlet.appendChild(content);
      else outlet.innerHTML = content;
    },

    /** Reset scroll between routes. */
    scrollToTop() {
      mainScrollEl.scrollTop = 0;
    },

    destroy() {
      unbindShelves?.();
      unbindLibraries?.();
      unbindMagicShelves?.();
      unbindUser?.();
      endResize();
    },
  };
}
