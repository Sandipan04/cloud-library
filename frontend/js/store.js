/**
 * store.js — tiny shared application state + event bus.
 *
 * Modules avoid importing each other for cross-cutting updates (shelves,
 * tags, user) and instead broadcast through this bus.
 */

export const state = {
  user: null,
  settings: null,
  shelves: [],
  libraries: [],
  tags: [],
  magicShelves: [],
  libraryView: "grid",
  selectionMode: false,
  selectedBookIds: new Set(),
  route: { view: "home", shelfId: null, libraryId: null, magicShelfId: null, tab: null },
};

const handlers = new Map();

/**
 * Subscribe to an app event.
 * @param {string} event
 * @param {(detail:any)=>void} handler
 * @returns {() => void} unsubscribe
 */
export function on(event, handler) {
  if (!handlers.has(event)) handlers.set(event, new Set());
  handlers.get(event).add(handler);
  return () => handlers.get(event)?.delete(handler);
}

export function emit(event, detail) {
  const set = handlers.get(event);
  if (!set) return;
  for (const handler of set) {
    try {
      handler(detail);
    } catch (error) {
      console.error(`[store] handler for "${event}" failed`, error);
    }
  }
}

export function setUser(user) {
  state.user = user;
  emit("user:changed", user);
}

export function setShelves(shelves) {
  state.shelves = shelves;
  emit("shelves:changed", shelves);
}

export function setLibraries(libraries) {
  state.libraries = Array.isArray(libraries) ? libraries : [];
  emit("libraries:changed", state.libraries);
}

export function setTags(tags) {
  state.tags = tags;
  emit("tags:changed", tags);
}

/**
 * Magic shelves are saved boolean book filters. Keeping them in the shared
 * store lets the sidebar and the library header stay in sync without either
 * importing the other's module.
 */
export function setMagicShelves(magicShelves) {
  state.magicShelves = Array.isArray(magicShelves) ? magicShelves : [];
  emit("magic-shelves:changed", state.magicShelves);
}

export function clearSelection() {
  state.selectedBookIds.clear();
  emit("selection:changed", state.selectedBookIds);
}
