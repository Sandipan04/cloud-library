/**
 * magic-shelves.js — saved boolean book filters ("magic shelves").
 *
 * A magic shelf is `{ name, icon, filter: { match: "all"|"any", rules: [...] } }`
 * evaluated server-side when browsing `#/magic/:id`. This module owns:
 *   - loading shelves into the shared store (`magic-shelves:changed`),
 *   - the create/edit dialog with live preview counts and JSON import/export,
 *   - the sidebar row menu and deletion confirmation.
 *
 * Mutations broadcast through `setMagicShelves()` so the sidebar refreshes and,
 * additionally, a `magic-shelf:changed` / `magic-shelf:deleted` window event so
 * the active library view can reload or redirect itself.
 */

import { magicShelvesApi } from "./api.js";
import { icon } from "./icons.js";
import { setMagicShelves, state } from "./store.js";
import {
  confirmDialog,
  debounce,
  escapeHtml,
  openCardMenu,
  openModal,
  toast,
} from "./ui.js";

/* ------------------------------------------------------------------------- */
/* Rule schema                                                               */
/* ------------------------------------------------------------------------- */

/**
 * Supported rule fields. `kind` drives which value control the editor renders:
 *   enum → fixed option list, library → library picker, date → date input,
 *   boolean → no value, text → free text.
 */
const FIELDS = [
  { value: "format", label: "Format", kind: "enum", options: ["epub", "pdf", "cbz"], ops: ["eq", "neq", "in"] },
  { value: "tag", label: "Tag", kind: "text", ops: ["eq", "neq", "contains", "in", "exists"] },
  { value: "libraryId", label: "Library", kind: "library", ops: ["eq", "neq", "in"] },
  { value: "series", label: "Series", kind: "text", ops: ["eq", "neq", "contains", "exists"] },
  { value: "author", label: "Author", kind: "text", ops: ["eq", "neq", "contains", "exists"] },
  { value: "publisher", label: "Publisher", kind: "text", ops: ["eq", "neq", "contains", "exists"] },
  { value: "progress", label: "Progress", kind: "enum", options: ["none", "in_progress", "finished"], ops: ["eq", "neq", "in"] },
  { value: "hasCover", label: "Has cover", kind: "boolean", ops: ["isTrue", "isFalse"] },
  { value: "hasDescription", label: "Has description", kind: "boolean", ops: ["isTrue", "isFalse"] },
  { value: "addedAfter", label: "Added after", kind: "date", ops: ["gte"] },
  { value: "addedBefore", label: "Added before", kind: "date", ops: ["lte"] },
];

const FIELD_BY_VALUE = Object.fromEntries(FIELDS.map((field) => [field.value, field]));

const OP_LABELS = {
  eq: "is",
  neq: "is not",
  contains: "contains",
  in: "is any of",
  gte: "on or after",
  lte: "on or before",
  isTrue: "is true",
  isFalse: "is false",
  exists: "exists",
};

/** Friendly labels for the enum-style values (format/progress). */
function enumLabel(value) {
  switch (value) {
    case "none":
      return "Not started";
    case "in_progress":
      return "In progress";
    case "finished":
      return "Finished";
    case "epub":
    case "pdf":
    case "cbz":
      return value.toUpperCase();
    default:
      return value;
  }
}

/** Split a comma-separated string (or array) into a trimmed list. */
function splitCsv(value) {
  if (Array.isArray(value)) return value.map((entry) => String(entry).trim()).filter(Boolean);
  return String(value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** Coerce any incoming filter into the canonical `{ match, rules }` shape. */
function normalizeFilter(filter) {
  const source = filter && typeof filter === "object" ? filter : {};
  return {
    match: source.match === "any" ? "any" : "all",
    rules: Array.isArray(source.rules)
      ? source.rules.filter((rule) => rule && typeof rule === "object")
      : [],
  };
}

/** Convert a stored filter into editable rule rows (values become strings). */
function rulesFromFilter(filter) {
  return normalizeFilter(filter).rules.map((rule) => {
    const field = FIELD_BY_VALUE[rule.field] ? rule.field : FIELDS[0].value;
    const meta = FIELD_BY_VALUE[field];
    const op = meta.ops.includes(rule.op) ? rule.op : meta.ops[0];
    let value = rule.value;
    if (Array.isArray(value)) value = value.join(", ");
    else if (value === undefined || value === null) value = "";
    else value = String(value);
    return { field, op, value };
  });
}

/* ------------------------------------------------------------------------- */
/* Store helpers                                                             */
/* ------------------------------------------------------------------------- */

/** Reload magic shelves from the API and push them into the shared store. */
export async function refreshMagicShelves() {
  const { data } = await magicShelvesApi.list();
  setMagicShelves(data || []);
  return data || [];
}

/* ------------------------------------------------------------------------- */
/* Create / edit dialog                                                      */
/* ------------------------------------------------------------------------- */

/**
 * Open the create/edit magic shelf dialog.
 * @param {object} [options]
 * @param {object|null} [options.shelf] existing shelf to edit, or null to create
 */
export function openMagicShelfDialog({ shelf = null } = {}) {
  const editing = Boolean(shelf);
  const initialFilter = normalizeFilter(shelf?.filter);
  const rules = rulesFromFilter(initialFilter);
  let match = initialFilter.match;

  let isOpen = true;
  let busy = false;
  let previewToken = 0;

  const content = document.createElement("div");
  content.className = "magic-form";
  content.innerHTML = `
    <div class="magic-form-top">
      <div class="field">
        <label class="field-label" for="magic-name">Name</label>
        <input class="input" id="magic-name" data-name type="text" maxlength="80"
          autocomplete="off" placeholder="e.g. Unread fantasy" autofocus>
      </div>
      <div class="field magic-field-icon">
        <label class="field-label" for="magic-icon">Icon <span class="field-hint">(optional)</span></label>
        <input class="input" id="magic-icon" data-icon type="text" maxlength="16"
          autocomplete="off" placeholder="✨">
      </div>
    </div>

    <div class="magic-match">
      <span class="field-label">Match</span>
      <div class="segmented" role="group" aria-label="Match mode">
        <button type="button" data-match="all" aria-pressed="${match === "all"}">Match ALL</button>
        <button type="button" data-match="any" aria-pressed="${match === "any"}">Match ANY</button>
      </div>
      <span class="field-hint" data-match-hint></span>
    </div>

    <div class="magic-rules-head">
      <span class="field-label">Rules</span>
      <button type="button" class="btn btn--ghost btn--sm" data-add-rule>
        ${icon("plus", 14)}<span>Add rule</span>
      </button>
    </div>
    <div class="magic-rules" data-rules></div>
    <div class="magic-rules-empty" data-rules-empty>No rules yet — this shelf matches every book.</div>

    <div class="magic-form-tools">
      <button type="button" class="btn btn--ghost btn--sm" data-copy-json>
        ${icon("copy", 14)}<span>Copy JSON</span>
      </button>
      <button type="button" class="btn btn--ghost btn--sm" data-import-json>
        ${icon("upload", 14)}<span>Import JSON</span>
      </button>
    </div>

    <div class="magic-json" data-json-panel hidden>
      <label class="field-label" for="magic-json-input">Import JSON</label>
      <textarea class="textarea" id="magic-json-input" data-json-input rows="5"
        spellcheck="false" placeholder='{ "match": "all", "rules": [] }'></textarea>
      <div class="magic-json-actions">
        <button type="button" class="btn btn--secondary btn--sm" data-json-cancel>Cancel</button>
        <button type="button" class="btn btn--primary btn--sm" data-json-apply>Apply JSON</button>
      </div>
    </div>

    <div class="magic-preview magic-preview--idle" data-preview aria-live="polite"></div>
    <div class="field-error" data-error hidden></div>`;

  const footer = document.createElement("div");
  footer.style.display = "contents";
  footer.innerHTML = `
    <button type="button" class="btn btn--secondary" data-cancel>Cancel</button>
    <button type="button" class="btn btn--primary" data-submit>${editing ? "Save changes" : "Create shelf"}</button>`;

  const dialog = openModal({
    title: editing ? "Edit magic shelf" : "New magic shelf",
    subtitle: "Saved filters that stay in sync with your library.",
    size: "wide",
    content,
    footer,
    onClose: () => {
      isOpen = false;
      previewToken += 1;
    },
  });

  const nameInput = content.querySelector("[data-name]");
  const iconInput = content.querySelector("[data-icon]");
  const matchButtons = Array.from(content.querySelectorAll("[data-match]"));
  const matchHint = content.querySelector("[data-match-hint]");
  const rulesEl = content.querySelector("[data-rules]");
  const rulesEmpty = content.querySelector("[data-rules-empty]");
  const previewEl = content.querySelector("[data-preview]");
  const errorEl = content.querySelector("[data-error]");
  const jsonPanel = content.querySelector("[data-json-panel]");
  const jsonInput = content.querySelector("[data-json-input]");
  const addRuleButton = content.querySelector("[data-add-rule]");
  const copyButton = content.querySelector("[data-copy-json]");
  const importButton = content.querySelector("[data-import-json]");
  const submitButton = footer.querySelector("[data-submit]");

  if (editing) {
    nameInput.value = shelf.name || "";
    iconInput.value = shelf.icon || "";
  }

  /* ---- Match toggle ----------------------------------------------------- */

  function syncMatchButtons() {
    for (const button of matchButtons) {
      button.setAttribute("aria-pressed", button.dataset.match === match ? "true" : "false");
    }
    matchHint.textContent =
      match === "any"
        ? "Books may match any one rule."
        : "Books must match every rule.";
  }

  /* ---- Rule rendering --------------------------------------------------- */

  function valueControlHtml(meta, op, value, index) {
    if (meta.kind === "boolean" || op === "exists") {
      return `<span class="magic-rule-novalue" aria-hidden="true">—</span>`;
    }
    if (op === "in") {
      const text = Array.isArray(value) ? value.join(", ") : value ?? "";
      return `<input class="input" data-rule-value data-index="${index}" type="text"
        placeholder="value1, value2" value="${escapeHtml(text)}">`;
    }
    if (meta.kind === "date") {
      return `<input class="input" data-rule-value data-index="${index}" type="date"
        value="${escapeHtml(value ?? "")}">`;
    }
    if (meta.kind === "library") {
      const libraries = state.libraries || [];
      const options = [`<option value="">Select library…</option>`].concat(
        libraries.map(
          (library) =>
            `<option value="${escapeHtml(library.id)}"${library.id === value ? " selected" : ""}>${escapeHtml(library.name)}</option>`,
        ),
      );
      return `<select class="select" data-rule-value data-index="${index}">${options.join("")}</select>`;
    }
    if (meta.kind === "enum") {
      const options = [`<option value="">Select…</option>`].concat(
        meta.options.map(
          (option) =>
            `<option value="${escapeHtml(option)}"${option === value ? " selected" : ""}>${escapeHtml(enumLabel(option))}</option>`,
        ),
      );
      return `<select class="select" data-rule-value data-index="${index}">${options.join("")}</select>`;
    }
    return `<input class="input" data-rule-value data-index="${index}" type="text"
      placeholder="Text" value="${escapeHtml(value ?? "")}">`;
  }

  function ruleRowHtml(rule, index) {
    const meta = FIELD_BY_VALUE[rule.field] || FIELDS[0];
    const op = meta.ops.includes(rule.op) ? rule.op : meta.ops[0];
    const fieldOptions = FIELDS.map(
      (field) =>
        `<option value="${field.value}"${field.value === rule.field ? " selected" : ""}>${escapeHtml(field.label)}</option>`,
    ).join("");
    const opOptions = meta.ops
      .map(
        (option) =>
          `<option value="${option}"${option === op ? " selected" : ""}>${escapeHtml(OP_LABELS[option] || option)}</option>`,
      )
      .join("");

    return `
      <div class="magic-rule">
        <select class="select" data-rule-field data-index="${index}" aria-label="Rule field">${fieldOptions}</select>
        <select class="select" data-rule-op data-index="${index}" aria-label="Rule operator">${opOptions}</select>
        ${valueControlHtml(meta, op, rule.value, index)}
        <button type="button" class="icon-button magic-rule-remove" data-remove-rule data-index="${index}"
          aria-label="Remove rule" title="Remove rule">${icon("trash", 15)}</button>
      </div>`;
  }

  function renderRules() {
    rulesEl.innerHTML = rules.map(ruleRowHtml).join("");
    rulesEmpty.hidden = rules.length > 0;
  }

  /* ---- Filter assembly + completeness ---------------------------------- */

  function buildFilter() {
    const built = [];
    for (const rule of rules) {
      const meta = FIELD_BY_VALUE[rule.field];
      if (!meta) continue;
      const op = meta.ops.includes(rule.op) ? rule.op : meta.ops[0];
      let value = rule.value;
      if (meta.kind === "boolean") {
        value = op === "isTrue";
      } else if (op === "exists") {
        value = undefined;
      } else if (op === "in") {
        value = splitCsv(value);
      } else if (typeof value === "string") {
        value = value.trim();
      }
      built.push({ field: rule.field, op, value });
    }
    return { match, rules: built };
  }

  /** Return the first incomplete-rule message, or "" when everything is set. */
  function ruleProblem() {
    for (const rule of rules) {
      const meta = FIELD_BY_VALUE[rule.field];
      if (!meta) return "Choose a field for every rule.";
      if (!meta.ops.includes(rule.op)) return "Choose an operator for every rule.";
      if (meta.kind === "boolean" || rule.op === "exists") continue;
      if (rule.op === "in") {
        if (splitCsv(rule.value).length === 0) {
          return "Add at least one value for “is any of”.";
        }
      } else if (!String(rule.value ?? "").trim()) {
        return `Add a value for “${meta.label}”.`;
      }
    }
    return "";
  }

  /* ---- Live preview ----------------------------------------------------- */

  function setPreview(kind, message) {
    previewEl.className = `magic-preview magic-preview--${kind}`;
    const iconName =
      kind === "ok" ? "check" : kind === "error" ? "alert" : kind === "idle" ? "info" : "";
    const lead =
      kind === "loading"
        ? `<span class="spinner" aria-hidden="true"></span>`
        : iconName
          ? `<span class="magic-preview-icon">${icon(iconName, 15)}</span>`
          : "";
    previewEl.innerHTML = `${lead}<span class="magic-preview-text">${escapeHtml(message)}</span>`;
  }

  async function runPreview() {
    if (!isOpen) return;
    const problem = ruleProblem();
    if (problem) {
      setPreview("idle", problem);
      return;
    }
    const token = (previewToken += 1);
    setPreview("loading", "Counting matching books…");
    try {
      const { data } = await magicShelvesApi.preview(buildFilter());
      if (!isOpen || token !== previewToken) return;
      const count = Number(data?.count ?? 0);
      setPreview("ok", `${count} ${count === 1 ? "book matches" : "books match"} this shelf.`);
    } catch (error) {
      if (!isOpen || token !== previewToken) return;
      setPreview("error", error.message || "Couldn't preview this filter.");
    }
  }

  const schedulePreview = debounce(runPreview, 350);

  /* ---- JSON import / export -------------------------------------------- */

  function currentJsonPayload() {
    return {
      name: nameInput.value.trim() || "Untitled shelf",
      icon: iconInput.value.trim() || null,
      ...buildFilter(),
    };
  }

  function showJsonPanel(prefill = "") {
    jsonPanel.hidden = false;
    if (prefill) jsonInput.value = prefill;
    jsonInput.focus();
    jsonInput.select?.();
  }

  function hideJsonPanel() {
    jsonPanel.hidden = true;
  }

  async function copyJson() {
    const text = JSON.stringify(currentJsonPayload(), null, 2);
    try {
      await navigator.clipboard.writeText(text);
      toast("Magic shelf JSON copied.", "success");
    } catch {
      // Clipboard can be blocked (insecure context / permissions); fall back to
      // an inline textarea so the user can copy manually.
      showJsonPanel(text);
      toast("Copy unavailable — the JSON is shown below to copy manually.", "info");
    }
  }

  /** Pull a `{ match, rules }` filter out of arbitrary imported JSON. */
  function extractFilter(parsed) {
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.filter && typeof parsed.filter === "object") return parsed.filter;
    if (Array.isArray(parsed.rules) || typeof parsed.match === "string") return parsed;
    return null;
  }

  function applyJson() {
    clearError();
    const raw = jsonInput.value.trim();
    if (!raw) {
      fail("Paste some JSON first.");
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      fail("That isn't valid JSON.");
      return;
    }
    const filter = extractFilter(parsed);
    if (!filter) {
      fail('JSON must contain a filter, e.g. { "match": "all", "rules": [] }.');
      return;
    }

    if (parsed && typeof parsed.name === "string") nameInput.value = parsed.name;
    if (parsed && typeof parsed.icon === "string") iconInput.value = parsed.icon;

    const normalized = normalizeFilter(filter);
    match = normalized.match;
    rules.splice(0, rules.length, ...rulesFromFilter(normalized));
    syncMatchButtons();
    renderRules();
    hideJsonPanel();
    schedulePreview();
    toast("Rules imported.", "success");
  }

  /* ---- Errors + save ---------------------------------------------------- */

  function clearError() {
    errorEl.hidden = true;
    errorEl.textContent = "";
    nameInput.removeAttribute("aria-invalid");
  }

  function fail(message) {
    errorEl.textContent = message;
    errorEl.hidden = false;
  }

  async function submit() {
    if (busy) return;
    clearError();

    const name = nameInput.value.trim();
    if (!name) {
      nameInput.setAttribute("aria-invalid", "true");
      nameInput.focus();
      fail("Give the shelf a name.");
      return;
    }

    const problem = ruleProblem();
    if (problem) {
      fail(problem);
      return;
    }

    busy = true;
    submitButton.disabled = true;
    const previous = submitButton.innerHTML;
    submitButton.innerHTML = `<span class="spinner" aria-hidden="true"></span>`;

    const payload = {
      name,
      icon: iconInput.value.trim() || null,
      filter: buildFilter(),
    };

    try {
      const { data } = editing
        ? await magicShelvesApi.update(shelf.id, payload)
        : await magicShelvesApi.create(payload);
      const saved = data || {};
      const savedId = saved.id || shelf?.id;

      await refreshMagicShelves();
      toast(editing ? "Magic shelf updated." : `Magic shelf “${name}” created.`, "success");
      dialog.close();
      window.dispatchEvent(
        new CustomEvent("magic-shelf:changed", { detail: { id: savedId } }),
      );
    } catch (error) {
      busy = false;
      submitButton.disabled = false;
      submitButton.innerHTML = previous;
      fail(error.message || "Something went wrong.");
    }
  }

  /* ---- Wiring ----------------------------------------------------------- */

  // Field / operator changes rebuild the row (the value control type changes).
  // Value edits only mutate state so the input keeps focus while typing.
  content.addEventListener("change", (event) => {
    const fieldSelect = event.target.closest("[data-rule-field]");
    if (fieldSelect) {
      const index = Number(fieldSelect.dataset.index);
      const meta = FIELD_BY_VALUE[fieldSelect.value];
      if (meta && rules[index]) {
        rules[index] = { field: fieldSelect.value, op: meta.ops[0], value: "" };
        renderRules();
        schedulePreview();
      }
      return;
    }

    const opSelect = event.target.closest("[data-rule-op]");
    if (opSelect) {
      const index = Number(opSelect.dataset.index);
      if (rules[index]) {
        rules[index].op = opSelect.value;
        rules[index].value = "";
        renderRules();
        schedulePreview();
      }
      return;
    }

    const valueControl = event.target.closest("[data-rule-value]");
    if (valueControl) {
      const index = Number(valueControl.dataset.index);
      if (rules[index]) {
        rules[index].value = valueControl.value;
        schedulePreview();
      }
    }
  });

  // Live typing preview for text/date inputs.
  content.addEventListener("input", (event) => {
    const valueControl = event.target.closest("[data-rule-value]");
    if (!valueControl) return;
    const index = Number(valueControl.dataset.index);
    if (rules[index]) {
      rules[index].value = valueControl.value;
      schedulePreview();
    }
  });

  content.addEventListener("click", (event) => {
    const removeButton = event.target.closest("[data-remove-rule]");
    if (removeButton) {
      const index = Number(removeButton.dataset.index);
      rules.splice(index, 1);
      renderRules();
      schedulePreview();
      return;
    }

    const matchButton = event.target.closest("[data-match]");
    if (matchButton) {
      match = matchButton.dataset.match === "any" ? "any" : "all";
      syncMatchButtons();
      schedulePreview();
    }
  });

  addRuleButton.addEventListener("click", () => {
    rules.push({ field: FIELDS[0].value, op: FIELDS[0].ops[0], value: "" });
    renderRules();
    rulesEl.querySelector(".magic-rule:last-child [data-rule-value]")?.focus();
    schedulePreview();
  });

  copyButton.addEventListener("click", copyJson);

  importButton.addEventListener("click", () => {
    if (jsonPanel.hidden) showJsonPanel();
    else hideJsonPanel();
  });

  content.querySelector("[data-json-cancel]")?.addEventListener("click", hideJsonPanel);
  content.querySelector("[data-json-apply]")?.addEventListener("click", applyJson);

  nameInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      submit();
    }
  });

  footer.querySelector("[data-cancel]").addEventListener("click", () => dialog.close());
  submitButton.addEventListener("click", submit);

  /* ---- Initial paint ---------------------------------------------------- */

  syncMatchButtons();
  renderRules();
  runPreview();
}

/* ------------------------------------------------------------------------- */
/* Row menu / deletion                                                       */
/* ------------------------------------------------------------------------- */

/** Open the edit dialog for a magic shelf by id (used by the library header). */
export function openMagicShelfById(id) {
  const shelf = (state.magicShelves || []).find((item) => item.id === id);
  if (shelf) openMagicShelfDialog({ shelf });
  else toast("That magic shelf could not be found.", "error");
}

/** Confirm + delete a magic shelf. */
export async function confirmDeleteMagicShelf(shelf) {
  const confirmed = await confirmDialog({
    title: `Delete “${shelf.name}”?`,
    message: "This removes the magic shelf. Your books and annotations stay untouched.",
    confirmLabel: "Delete shelf",
  });
  if (!confirmed) return;

  try {
    await magicShelvesApi.remove(shelf.id);
    await refreshMagicShelves();
    toast("Magic shelf deleted.", "success");
    window.dispatchEvent(new CustomEvent("magic-shelf:deleted", { detail: { id: shelf.id } }));
  } catch (error) {
    toast(error.message || "Unable to delete the magic shelf.", "error");
  }
}

/** Context menu for a magic shelf row in the sidebar. */
export function openMagicShelfRowMenu(anchor, shelf) {
  openCardMenu(anchor, [
    {
      label: "Edit rules",
      icon: "pencil",
      onSelect: () => openMagicShelfDialog({ shelf }),
    },
    { divider: true },
    {
      label: "Delete shelf",
      icon: "trash",
      danger: true,
      onSelect: () => confirmDeleteMagicShelf(shelf),
    },
  ]);
}
