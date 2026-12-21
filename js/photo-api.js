// ═══════════════════════════════════════
// DND + UPLOAD
// ═══════════════════════════════════════
const uz = document.getElementById("upload-zone");
uz.addEventListener("dragover", (e) => {
  e.preventDefault();
  uz.classList.add("drag-over");
});
uz.addEventListener("dragleave", () => uz.classList.remove("drag-over"));
uz.addEventListener("drop", (e) => {
  e.preventDefault();
  uz.classList.remove("drag-over");
  processFiles(e.dataTransfer.files);
});
document.getElementById("file-input").addEventListener("change", (e) => {
  processFiles(e.target.files);
  e.target.value = "";
});
document.getElementById("map").addEventListener("dragover", (e) => e.preventDefault());
document.getElementById("map").addEventListener("drop", (e) => {
  e.preventDefault();
  processFiles(e.dataTransfer.files);
});

async function fetchAsDataUrl(url) {
  const r = await fetch(url);
  const blob = await r.blob();
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result);
    reader.readAsDataURL(blob);
  });
}

async function uploadPhotoFile(photo) {
  if (_savedPhotoDisk.has(photo.id)) return;
  if (photo.isEmptyPin) {
    _savedPhotoDisk.add(photo.id);
    return;
  }
  // Upload full-size image
  if (photo.dataUrl?.startsWith("data:")) {
    const response = await fetch(`/api/photos/${photo.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dataUrl: photo.dataUrl }),
    });
    if (!response.ok) throw new Error(`Photo upload failed (${response.status})`);
  }
  // Upload thumbnail
  if (photo.thumbUrl?.startsWith("data:")) {
    const response = await fetch(`/api/photos/${photo.id}/thumb`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dataUrl: photo.thumbUrl }),
    });
    if (!response.ok) throw new Error(`Thumbnail upload failed (${response.status})`);
  }
  _savedPhotoDisk.add(photo.id);
}

async function deletePhotoFiles(photoId) {
  if (!_autoSaveAvailable) return;
  try {
    await fetch(`/api/photos/${photoId}`, { method: "DELETE" });
    _savedPhotoDisk.delete(photoId);
  } catch {
    /* ignore */
  }
}
