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

// Where a photo's image belongs on disk: the path it was already saved under,
// or the name the server gives an upload of this data URL.
function photoDiskPath(photo, url, suffix) {
  if (url?.startsWith("matrix-photos/")) return url;
  const type = url?.match(/^data:image\/(\w+)/)?.[1] || "jpg";
  return `matrix-photos/${photo.id}${suffix}.${type === "jpeg" ? "jpg" : type}`;
}

async function isFileOnDisk(path) {
  try {
    return (await fetch(`/${path}`, { method: "HEAD" })).ok;
  } catch {
    return false;
  }
}

// After a reload, only photos whose files are really there count as saved.
// The rest go through uploadPhotoFile on the next save.
async function markPhotosOnDisk(list) {
  const BATCH = 8;
  for (let i = 0; i < list.length; i += BATCH) {
    await Promise.all(
      list.slice(i, i + BATCH).map(async (p) => {
        if (!p.isEmptyPin) {
          if (!(await isFileOnDisk(photoDiskPath(p, p.dataUrl, "")))) return;
          if (p.thumbUrl && !(await isFileOnDisk(photoDiskPath(p, p.thumbUrl, "_thumb")))) return;
        }
        _savedPhotoDisk.add(p.id);
      }),
    );
  }
}

async function uploadPhotoFile(photo) {
  if (_savedPhotoDisk.has(photo.id)) return;
  if (photo.isEmptyPin) {
    _savedPhotoDisk.add(photo.id);
    return;
  }
  // A part kept only as a path cannot be uploaded again, so it must be there
  for (const url of [photo.dataUrl, photo.thumbUrl]) {
    if (url?.startsWith("matrix-photos/") && !(await isFileOnDisk(url))) {
      throw new Error("Photo file is missing from disk");
    }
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
