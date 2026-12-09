"""Tile cache: allowed origins, on-disk path resolution and size-based eviction."""

import contextlib
import os
import threading

from . import config

# Allowed tile origins for the proxy
TILE_ALLOWED_HOSTS = {"tiles.openfreemap.org", "tiles.maps.eox.at"}


# Content-Type by extension
TILE_CONTENT_TYPES = {
    ".pbf": "application/x-protobuf",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".json": "application/json",
}


def _tile_cache_path(url):
    """Resolve the on-disk cache path for a tile URL, or None if it escapes the cache dir."""
    from urllib.parse import unquote, urlparse

    parsed = urlparse(url)
    rel_path = parsed.hostname + unquote(parsed.path)
    tile_path = os.path.realpath(os.path.join(config.TILES_DIR, rel_path))
    if not tile_path.startswith(os.path.realpath(config.TILES_DIR) + os.sep):
        return None
    return tile_path


_evict_lock = threading.Lock()


def _evict_tiles_if_needed(force=False):
    """Remove oldest tiles when disk cache exceeds config.MAX_TILES_MB.
    When force=True, removes all tiles regardless of size (manual cache clear)."""
    if not _evict_lock.acquire(blocking=False):
        return 0  # Another eviction is running
    try:
        if not os.path.isdir(config.TILES_DIR):
            return 0
        files = []
        total = 0
        for root, _, fnames in os.walk(config.TILES_DIR):
            for fn in fnames:
                if fn.endswith(".tmp") or fn.startswith("."):
                    continue
                fp = os.path.join(root, fn)
                try:
                    st = os.stat(fp)
                    total += st.st_size
                    files.append((st.st_mtime, st.st_size, fp))
                except OSError:
                    pass
        limit = config.MAX_TILES_MB * 1024 * 1024
        if not force and total <= limit:
            return 0
        before_mb = total / (1024 * 1024)
        if force:
            config._req_logger.info(
                f"TILE EVICTION: forced cache clear, removing all {len(files)} files ({before_mb:.1f}MB)"
            )
        else:
            config._req_logger.info(
                f"TILE EVICTION: cache at {before_mb:.1f}MB exceeds {config.MAX_TILES_MB}MB limit, beginning eviction"
            )
        # Sort by modification time (oldest first) and evict
        files.sort()
        evicted = 0
        for _mtime, size, fp in files:
            if not force and total <= limit * 0.8:  # Evict down to 80% to avoid thrashing
                break
            try:
                os.remove(fp)
                total -= size
                evicted += 1
            except OSError:
                pass
        after_mb = total / (1024 * 1024)
        if evicted:
            config._req_logger.info(
                f"TILE EVICTION: removed {evicted} files, {before_mb:.1f}MB → {after_mb:.1f}MB (limit {config.MAX_TILES_MB}MB)"
            )
        # Remove empty directories left behind after eviction (e.g. old versioned tile sets
        # like 20260422_001001_pt that are no longer needed after their tiles were evicted).
        # Walk bottom-up so child dirs are removed before parents.
        for root, dirs, fnames in os.walk(config.TILES_DIR, topdown=False):
            if root == config.TILES_DIR:
                continue  # Never remove config.TILES_DIR itself
            real_files = [f for f in fnames if not f.startswith(".")]
            if not real_files and not dirs:
                # Remove hidden files (.DS_Store etc.) before rmdir
                for hf in fnames:
                    with contextlib.suppress(OSError):
                        os.remove(os.path.join(root, hf))
                with contextlib.suppress(OSError):
                    os.rmdir(root)
        return evicted
    finally:
        _evict_lock.release()
