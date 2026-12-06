/**
 * shortcuts.js — global keyboard shortcuts for the Okular reader (SPEC §8.3).
 *
 * The handler accepts a flat map of callbacks so the shell owns the actual
 * behaviour. Shortcuts are ignored while focus is inside an editable control,
 * except for Escape (always closes overlays) and Mod+S (always saves).
 */

/** True when the element is an input, textarea, select or contenteditable. */
function isEditable(element) {
  if (!element) return false;
  const tag = element.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (element.isContentEditable) return true;
  return false;
}

function hasCollapsedSelection() {
  const selection = window.getSelection?.();
  if (!selection || selection.rangeCount === 0) return true;
  return selection.isCollapsed;
}

/**
 * @param {object} handlers
 * @param {()=>void} [handlers.onNext]
 * @param {()=>void} [handlers.onPrev]
 * @param {()=>void} [handlers.onFirst]
 * @param {()=>void} [handlers.onLast]
 * @param {()=>void} [handlers.onNextChapter]
 * @param {()=>void} [handlers.onPrevChapter]
 * @param {()=>void} [handlers.onGoTo]
 * @param {()=>void} [handlers.onZoomIn]
 * @param {()=>void} [handlers.onZoomOut]
 * @param {()=>void} [handlers.onZoomReset]
 * @param {()=>void} [handlers.onFitWidth]
 * @param {()=>void} [handlers.onFitPage]
 * @param {()=>void} [handlers.onToggleSidebar]
 * @param {(tab:string)=>void} [handlers.onTab]
 * @param {()=>void} [handlers.onToggleBookmark]
 * @param {()=>void} [handlers.onHighlight]
 * @param {()=>void} [handlers.onNote]
 * @param {()=>void} [handlers.onSearch]
 * @param {()=>void} [handlers.onSave]
 * @param {()=>void} [handlers.onToggleTheme]
 * @param {()=>void} [handlers.onEscape]
 * @param {()=>void} [handlers.onHelp]
 * @param {()=>void} [handlers.onFullscreen]
 * @returns {{destroy:()=>void}}
 */
export function createShortcuts(handlers = {}) {
  const call = (name, ...args) => {
    const fn = handlers[name];
    if (typeof fn === "function") fn(...args);
  };

  function onKeydown(event) {
    if (event.defaultPrevented) return;

    const key = event.key;
    const mod = event.metaKey || event.ctrlKey;
    const target = event.target;
    const editable = isEditable(target);

    // Escape and save work regardless of focus.
    if (key === "Escape") {
      call("onEscape");
      return;
    }
    if (mod && !event.altKey && key.toLowerCase() === "s") {
      event.preventDefault();
      call("onSave");
      return;
    }

    if (editable) return;

    // --- Modifier shortcuts -------------------------------------------------
    if (mod && !event.altKey) {
      switch (key.toLowerCase()) {
        case "g":
          event.preventDefault();
          call("onGoTo");
          return;
        case "f":
          event.preventDefault();
          call("onSearch");
          return;
        case "b":
          event.preventDefault();
          call("onToggleBookmark");
          return;
        default:
          break;
      }
    }

    // Alt+1..4 jump to sidebar tabs (opening the sidebar if needed).
    if (event.altKey && !mod) {
      const tab = { "1": "contents", "2": "thumbnails", "3": "bookmarks", "4": "annotations" }[key];
      if (tab) {
        event.preventDefault();
        call("onTab", tab);
        return;
      }
    }

    // --- Unmodified shortcuts ----------------------------------------------
    switch (key) {
      case "ArrowRight":
      case "PageDown":
        event.preventDefault();
        call("onNext");
        return;
      case "ArrowLeft":
      case "PageUp":
        event.preventDefault();
        call("onPrev");
        return;
      case " ":
        // Space only advances when there is no active text selection.
        if (event.shiftKey) {
          event.preventDefault();
          call("onPrev");
        } else if (hasCollapsedSelection()) {
          event.preventDefault();
          call("onNext");
        }
        return;
      case "Home":
        event.preventDefault();
        call("onFirst");
        return;
      case "End":
        event.preventDefault();
        call("onLast");
        return;
      case "]":
        event.preventDefault();
        call("onNextChapter");
        return;
      case "[":
        event.preventDefault();
        call("onPrevChapter");
        return;
      case "+":
      case "=":
        event.preventDefault();
        call("onZoomIn");
        return;
      case "-":
        event.preventDefault();
        call("onZoomOut");
        return;
      case "0":
        event.preventDefault();
        call("onZoomReset");
        return;
      case "w":
      case "W":
        event.preventDefault();
        call("onFitWidth");
        return;
      case "p":
      case "P":
        event.preventDefault();
        call("onFitPage");
        return;
      case "b":
      case "B":
        event.preventDefault();
        call("onToggleSidebar");
        return;
      case "h":
      case "H":
        event.preventDefault();
        call("onHighlight");
        return;
      case "n":
      case "N":
        event.preventDefault();
        call("onNote");
        return;
      case "/":
        event.preventDefault();
        call("onSearch");
        return;
      case "?":
        event.preventDefault();
        call("onHelp");
        return;
      case "F11":
        event.preventDefault();
        call("onFullscreen");
        return;
      case "t":
      case "T":
        if (event.shiftKey) {
          event.preventDefault();
          call("onToggleTheme");
        }
        return;
      default:
        break;
    }
  }

  document.addEventListener("keydown", onKeydown);

  return {
    destroy() {
      document.removeEventListener("keydown", onKeydown);
    },
  };
}

/** A small description table used by the `?` help dialog. */
export const SHORTCUT_HELP = [
  ["Next page / scroll down", "→ / PageDown / Space"],
  ["Previous page / scroll up", "← / PageUp / Shift+Space"],
  ["First / last page", "Home / End"],
  ["Next / previous chapter", "] / ["],
  ["Go to page", "Ctrl/Cmd+G"],
  ["Zoom in / out / reset", "+ / - / 0"],
  ["Fit width / fit page", "W / P"],
  ["Toggle sidebar", "B"],
  ["Contents / Thumbnails / Bookmarks / Annotations", "Alt+1..4"],
  ["Add or remove bookmark", "Ctrl/Cmd+B"],
  ["Highlight selection / add note", "H / N"],
  ["Search in document", "Ctrl/Cmd+F or /"],
  ["Save progress now", "Ctrl/Cmd+S"],
  ["Toggle theme", "Shift+T"],
  ["Toggle fullscreen", "F11"],
  ["Close overlay / clear search", "Esc"],
  ["Shortcut help", "?"],
];
