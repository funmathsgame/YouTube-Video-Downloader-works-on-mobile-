/* jshint esversion: 6 */
(function () {
  "use strict";

  // ── Element refs ──────────────────────────────────────────────────────────
  const urlInput      = document.getElementById("urlInput");
  const pasteBtn      = document.getElementById("pasteBtn");
  const fetchBtn      = document.getElementById("fetchBtn");
  const infoSection   = document.getElementById("infoSection");
  const inputSection  = document.getElementById("inputSection");
  const thumbnail     = document.getElementById("thumbnail");
  const videoTitle    = document.getElementById("videoTitle");
  const videoDuration = document.getElementById("videoDuration");
  const formatList    = document.getElementById("formatList");
  const downloadBtn   = document.getElementById("downloadBtn");
  const progressSection = document.getElementById("progressSection");
  const progressLabel   = document.getElementById("progressLabel");
  const progressBar     = document.getElementById("progressBar");
  const progressDetail  = document.getElementById("progressDetail");
  const errorBox        = document.getElementById("errorBox");

  // ── Helpers ───────────────────────────────────────────────────────────────
  function showError(msg) {
    errorBox.textContent = msg;
    errorBox.classList.remove("hidden");
    errorBox.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function clearError() {
    errorBox.classList.add("hidden");
    errorBox.textContent = "";
  }

  function hide(el)  { el.classList.add("hidden"); }
  function show(el)  { el.classList.remove("hidden"); }

  function formatBytes(bytes) {
    if (!bytes) return "";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }

  function formatDuration(seconds) {
    if (!seconds) return "";
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  function selectedFormatId() {
    const checked = document.querySelector('input[name="format"]:checked');
    return checked ? checked.value : null;
  }

  // ── Paste button ──────────────────────────────────────────────────────────
  pasteBtn.addEventListener("click", async () => {
    try {
      if (navigator.clipboard && navigator.clipboard.readText) {
        const text = await navigator.clipboard.readText();
        urlInput.value = text.trim();
      }
    } catch {
      // Clipboard API blocked (e.g. non-HTTPS) – silently ignore
    }
  });

  // ── Fetch video info ──────────────────────────────────────────────────────
  fetchBtn.addEventListener("click", fetchInfo);
  urlInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") fetchInfo();
  });

  async function fetchInfo() {
    clearError();
    const url = urlInput.value.trim();
    if (!url) { showError("Please paste a YouTube URL first."); return; }

    fetchBtn.disabled = true;
    fetchBtn.textContent = "Loading…";
    hide(infoSection);

    try {
      const res = await fetch("/info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const data = await res.json();

      if (!res.ok || data.error) {
        showError(data.error || "Could not fetch video information.");
        return;
      }

      // Populate info card
      thumbnail.src = data.thumbnail || "";
      videoTitle.textContent = data.title || "";
      videoDuration.textContent = formatDuration(data.duration);

      // Build format radio buttons
      formatList.innerHTML = "";
      (data.formats || []).forEach((fmt, i) => {
        const id = "fmt_" + i;
        const option = document.createElement("label");
        option.className = "format-option";
        option.htmlFor = id;
        option.innerHTML = `
          <input type="radio" name="format" id="${id}" value="${escapeHtml(fmt.format_id)}" ${i === 0 ? "checked" : ""} />
          <span class="format-label">${escapeHtml(fmt.label)}</span>
          <span class="format-size">${fmt.filesize ? formatBytes(fmt.filesize) : ""}</span>
        `;
        formatList.appendChild(option);
      });

      show(infoSection);
      infoSection.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (err) {
      showError("Network error – is the server running?");
    } finally {
      fetchBtn.disabled = false;
      fetchBtn.textContent = "Get Video Info";
    }
  }

  // ── Download ──────────────────────────────────────────────────────────────
  downloadBtn.addEventListener("click", startDownload);

  async function startDownload() {
    clearError();
    const url = urlInput.value.trim();
    const formatId = selectedFormatId();
    if (!url) { showError("No URL found."); return; }

    const downloadId = (typeof crypto !== "undefined" && crypto.randomUUID)
      ? crypto.randomUUID()
      : (Date.now().toString(36) + Math.random().toString(36).slice(2));

    downloadBtn.disabled = true;
    show(progressSection);
    progressBar.style.width = "0%";
    progressLabel.textContent = "Downloading…";
    progressDetail.textContent = "";
    progressSection.scrollIntoView({ behavior: "smooth", block: "start" });

    try {
      const res = await fetch("/download", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, format_id: formatId, download_id: downloadId }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        showError(data.error || "Download failed.");
        hide(progressSection);
        return;
      }

      progressLabel.textContent = "Downloading file…";
      progressBar.style.width = "50%";

      // Stream the response as a blob then trigger save
      const blob = await res.blob();
      const contentDisposition = res.headers.get("Content-Disposition") || "";
      const filenameMatch = contentDisposition.match(/filename="?([^"]+)"?/);
      const filename = filenameMatch ? filenameMatch[1] : "video.mp4";

      progressBar.style.width = "100%";
      progressLabel.textContent = "Ready!";

      await triggerSave(blob, filename);
    } catch (err) {
      showError("Download error: " + err.message);
    } finally {
      downloadBtn.disabled = false;
      setTimeout(() => hide(progressSection), 3000);
    }
  }

  /**
   * Save the blob to the user's device.
   * On iOS (Web Share API with files), the system share sheet allows
   * "Save Video" → Photos.  On other platforms we use a normal download link.
   */
  async function triggerSave(blob, filename) {
    // Prefer Web Share API with files when available (iOS 15+, some Android)
    // This enables "Save Video → Photos" on iOS.
    if (navigator.canShare) {
      const file = new File([blob], filename, { type: "video/mp4" });
      if (navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({
            files: [file],
            title: filename.replace(/\.mp4$/i, ""),
          });
          return;
        } catch (err) {
          if (err.name === "AbortError") return; // user dismissed
          // Share failed – fall through to anchor download
        }
      }
    }

    // Standard download (Android, Desktop, and iOS fallback)
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
  }

  // ── XSS helper ───────────────────────────────────────────────────────────
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }
})();
