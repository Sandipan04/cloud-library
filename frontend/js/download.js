/**
 * download.js — bulk ZIP download for Slice 3B.
 *
 * The Worker only signs short-lived R2 GET URLs (`POST /api/books/download-manifest`).
 * This module fetches those files directly from R2 (3 at a time), streams them
 * into a stored (no deflate) ZIP with fflate, and writes the archive straight to
 * disk via the File System Access API when available — falling back to a Blob
 * download. Nothing is buffered in the Worker.
 */

import { booksApi } from "./api.js";
import { icon } from "./icons.js";
import { formatBytes, openModal, toast } from "./ui.js";
import { loadFflate } from "./vendor.js";

const FETCH_CONCURRENCY = 3;

export function initDownload() {
  window.addEventListener("slice3b:bulk-download", (event) => {
    event.preventDefault();
    const bookIds = Array.isArray(event.detail?.bookIds) ? event.detail.bookIds : [];
    const unique = [...new Set(bookIds.filter(Boolean))];
    if (!unique.length) {
      toast("Select at least one book first.", "info");
      return;
    }
    startBulkDownload(unique);
  });
}

async function startBulkDownload(bookIds) {
  // Ask for a destination *before* any await so the browser keeps the user
  // activation required by showSaveFilePicker.
  let writable = null;
  let savedName = defaultArchiveName();
  if (typeof window.showSaveFilePicker === "function") {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: savedName,
        types: [{ description: "ZIP archive", accept: { "application/zip": [".zip"] } }],
      });
      writable = await handle.createWritable();
      savedName = handle.name || savedName;
    } catch (error) {
      if (error?.name === "AbortError") return;
      writable = null;
    }
  }

  const controller = new AbortController();
  let canceled = false;

  const content = document.createElement("div");
  content.className = "dl";
  content.innerHTML = `
    <div class="dl-summary" data-summary>Preparing the download…</div>
    <div class="progress dl-progress"><div class="progress-bar" data-bar style="width:0%"></div></div>
    <div class="dl-meta">
      <span data-count>0 / 0 files</span>
      <span data-size>0 B / 0 B</span>
    </div>
    <div class="dl-current" data-current></div>`;

  const footer = document.createElement("div");
  footer.style.display = "contents";
  footer.innerHTML = `<button type="button" class="btn btn--secondary" data-cancel>
    ${icon("x", 14)} Cancel
  </button>`;

  const dialog = openModal({
    title: "Download books",
    subtitle: "Packaging your selection into a single ZIP archive.",
    content,
    footer,
    dismissible: false,
  });

  // `dismissible` only guards Escape/scrim; drop the header close button so the
  // only way out is the explicit Cancel button (which aborts the download).
  dialog.root.querySelector("[data-modal-close]")?.remove();

  const bar = content.querySelector("[data-bar]");
  const countEl = content.querySelector("[data-count]");
  const sizeEl = content.querySelector("[data-size]");
  const currentEl = content.querySelector("[data-current]");
  const summaryEl = content.querySelector("[data-summary]");

  footer.querySelector("[data-cancel]").addEventListener("click", () => {
    canceled = true;
    controller.abort();
  });

  let files = [];
  let totalBytes = 0;
  let completed = 0;
  let bytes = 0;

  const updateProgress = (currentName = "") => {
    const percent = totalBytes > 0 ? Math.min(100, (bytes / totalBytes) * 100) : 0;
    bar.style.width = `${percent.toFixed(1)}%`;
    countEl.textContent = `${completed} / ${files.length} files`;
    sizeEl.textContent = `${formatBytes(bytes)} / ${formatBytes(totalBytes)}`;
    if (currentName) currentEl.textContent = currentName;
  };

  const cleanupWritable = async (abort) => {
    if (!writable) return;
    try {
      if (abort) await writable.abort();
      else await writable.close();
    } catch {
      /* already closed/aborted */
    }
    writable = null;
  };

  try {
    const { data } = await booksApi.manifest(bookIds);
    files = Array.isArray(data?.files) ? data.files : [];
    if (!files.length) throw new Error("No downloadable files were returned.");
    totalBytes = Number(data?.totalSize) || files.reduce((sum, file) => sum + (file.size || 0), 0);

    summaryEl.textContent = `Downloading ${files.length} book${files.length === 1 ? "" : "s"}…`;
    updateProgress();

    const { Zip, ZipPassThrough } = await loadFflate();

    const used = new Set();
    const chunks = [];
    let writeChain = Promise.resolve();
    let zipError = null;

    // Stream archive bytes straight to disk when possible, otherwise collect.
    const sink = writable
      ? (chunk) => {
          writeChain = writeChain.then(() => writable.write(chunk));
        }
      : (chunk) => {
          chunks.push(chunk);
        };

    const zip = new Zip((error, chunk) => {
      if (error) {
        zipError = error;
        return;
      }
      if (chunk && chunk.length) sink(chunk);
    });

    // Prefetch a few files so R2 latency overlaps with ZIP writing.
    const prefetch = new Map();
    const prefetchAt = (index) => {
      if (index >= files.length || prefetch.has(index)) return;
      const promise = fetch(files[index].url, { signal: controller.signal });
      // Avoid an unhandled rejection if the loop aborts before consuming it.
      promise.catch(() => {});
      prefetch.set(index, promise);
    };
    for (let index = 0; index < FETCH_CONCURRENCY; index += 1) prefetchAt(index);

    for (let index = 0; index < files.length; index += 1) {
      if (canceled) throw abortError();

      const file = files[index];
      currentEl.textContent = file.filename || file.title || "";
      const response = await prefetch.get(index);
      prefetch.delete(index);
      prefetchAt(index + FETCH_CONCURRENCY);

      if (!response.ok) {
        throw new Error(`Could not download “${file.title || file.filename}” (HTTP ${response.status}).`);
      }

      const entry = new ZipPassThrough(uniqueName(file.filename || file.title || "book", used));
      zip.add(entry);

      if (!response.body) {
        const buffer = new Uint8Array(await response.arrayBuffer());
        entry.push(buffer, false);
        bytes += buffer.length;
      } else {
        const reader = response.body.getReader();
        try {
          for (;;) {
            if (canceled) {
              await reader.cancel();
              throw abortError();
            }
            const { done, value } = await reader.read();
            if (done) break;
            entry.push(value, false);
            bytes += value.length;
            updateProgress(file.filename);
            if (zipError) throw zipError;
          }
        } finally {
          reader.releaseLock?.();
        }
      }

      entry.push(new Uint8Array(0), true);
      completed += 1;
      updateProgress(file.filename);
      if (zipError) throw zipError;
    }

    zip.end();
    await writeChain;
    if (zipError) throw zipError;

    summaryEl.textContent = "Finishing archive…";

    if (writable) {
      await cleanupWritable(false);
      toast(`Saved ${files.length} book${files.length === 1 ? "" : "s"} to ${savedName}.`, "success");
    } else {
      const blob = new Blob(chunks, { type: "application/zip" });
      triggerBlobDownload(blob, savedName);
      toast(`Downloaded ${files.length} book${files.length === 1 ? "" : "s"} as a ZIP.`, "success");
    }
    dialog.close();
  } catch (error) {
    await cleanupWritable(true);
    if (canceled || error?.name === "AbortError") {
      toast("Download canceled.", "info");
    } else {
      toast(error?.message || "Bulk download failed.", "error");
    }
    dialog.close();
  }
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

/** Add a ` (1)`, ` (2)` suffix when a filename is already taken. */
function uniqueName(name, used) {
  const cleaned =
    String(name || "book")
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
      .trim() || "book";
  const dot = cleaned.lastIndexOf(".");
  const base = dot > 0 ? cleaned.slice(0, dot) : cleaned;
  const extension = dot > 0 ? cleaned.slice(dot) : "";

  let candidate = cleaned;
  let counter = 1;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${base} (${counter})${extension}`;
    counter += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Give the browser a moment to start the download before revoking.
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function defaultArchiveName() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `cloud-library-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours(),
  )}${pad(now.getMinutes())}.zip`;
}

function abortError() {
  const error = new Error("Download canceled.");
  error.name = "AbortError";
  return error;
}
