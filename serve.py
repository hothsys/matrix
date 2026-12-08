#!/usr/bin/env python3
"""
Matrix Travel App — Local Server
Serves the web app and provides a JSON API for auto-saving data to disk.

Usage:
    python3 serve.py [port]
    Default port: 8765

Endpoints:
    GET  /              — serves index.html
    GET  /api/data      — returns matrix-data.json (or 404 if none)
    POST /api/data      — writes request body to matrix-data.json
    POST /api/photos/ID       — saves full-size image for photo ID
    POST /api/photos/ID/thumb — saves thumbnail for photo ID
    DELETE /api/photos/ID     — deletes both image files for photo ID
"""

import argparse
import base64
import contextlib
import hashlib
import json
import logging
import os
import re
import shutil
import socket
import ssl
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

# Remedy shown whenever TLS verification fails: the common macOS case is a
# Python install with no CA bundle, fixed by installing certificates.
_TLS_REMEDY = (
    "Install certificates with: python -m certifi, or run the "
    "'Install Certificates.command' that ships with macOS Python installs."
)


# Create a verified SSL context for downloading vendor files
# (some Python installs on macOS lack default certificates).
# Verification is never skipped: if no verified context can be built,
# downloads fail with an error naming the cause and the fix.
def _make_ssl_ctx():
    try:
        return ssl.create_default_context()
    except Exception as exc:
        # create_default_context() itself failed, so calling it again
        # would fail the same way. certifi ships its own CA bundle.
        try:
            import certifi
        except ImportError:
            raise RuntimeError(
                f"Could not create a verified SSL context ({exc}). {_TLS_REMEDY}"
            ) from exc
        try:
            return ssl.create_default_context(cafile=certifi.where())
        except Exception as certifi_exc:
            raise RuntimeError(
                f"Could not create a verified SSL context with the certifi bundle ({certifi_exc}). "
                f"{_TLS_REMEDY}"
            ) from certifi_exc


def _is_cert_verify_failure(exc):
    """True when a URLError wraps a TLS certificate verification failure.

    Matches only verify failures, so a hostname mismatch or any other
    failure keeps its original error text.
    """
    reason = getattr(exc, "reason", None)
    if not isinstance(reason, ssl.SSLError):
        return False
    message = str(reason).lower()
    return "certificate verify failed" in message and "hostname mismatch" not in message


def _urlopen(url, **kwargs):
    req = kwargs.pop("req", None) or urllib.request.Request(url)
    try:
        return urllib.request.urlopen(req, context=_make_ssl_ctx(), **kwargs)
    except urllib.error.URLError as exc:
        if not _is_cert_verify_failure(exc):
            raise
        target = getattr(req, "full_url", None) or url
        raise RuntimeError(f"Could not download {target}: {exc.reason}. {_TLS_REMEDY}") from exc


def _download(url, dest):
    with _urlopen(url) as resp, open(dest, "wb") as f:
        f.write(resp.read())


def _verify_sha256(path, expected):
    """Check a downloaded file against its pinned sha256, deleting it on mismatch.

    A mismatch means the bytes are not the published release, so the file is
    removed and the caller falls back to the CDN instead of serving it.
    """
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != expected:
        with contextlib.suppress(OSError):
            os.remove(path)
        raise ValueError(f"checksum mismatch for {os.path.basename(path)}: refusing to use it")


APP_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_FILE = os.path.join(APP_DIR, "matrix-data.json")
PHOTOS_DIR = os.path.join(APP_DIR, "matrix-photos")
TILES_DIR = os.path.join(APP_DIR, "matrix-tiles")
VENDOR_DIR = os.path.join(APP_DIR, "vendor")
MAX_TILES_MB = 500

# Per-endpoint request body caps in bytes. Photo uploads and video chunks
# carry binary payloads, so they get more headroom than JSON data saves.
MAX_DATA_BODY_BYTES = 64 * 1024 * 1024
MAX_PHOTO_BODY_BYTES = 128 * 1024 * 1024
MAX_TILE_BODY_BYTES = 16 * 1024 * 1024
MAX_VIDEO_CHUNK_BODY_BYTES = 128 * 1024 * 1024
MAX_VIDEO_START_BODY_BYTES = 1024 * 1024
MAX_OVERPASS_BODY_BYTES = 1024 * 1024
LOG_FILE = os.path.join(APP_DIR, "matrix-requests.log")

# Set up file logger for tile/GET requests
MAX_LOG_LINES = 10000
_req_logger = logging.getLogger("requests")
_req_logger.setLevel(logging.INFO)
_req_handler = logging.FileHandler(LOG_FILE)
_req_handler.setFormatter(logging.Formatter("%(asctime)s %(message)s", datefmt="%Y-%m-%d %H:%M:%S"))
_req_logger.addHandler(_req_handler)
_req_logger.propagate = False


def _rotate_log():
    """Keep only the last MAX_LOG_LINES lines in the request log."""
    try:
        if not os.path.exists(LOG_FILE):
            return
        size = os.path.getsize(LOG_FILE)
        if size < 1_000_000:  # Only rotate above 1MB
            return
        with open(LOG_FILE) as f:
            lines = f.readlines()
        if len(lines) > MAX_LOG_LINES:
            with open(LOG_FILE, "w") as f:
                f.writelines(lines[-MAX_LOG_LINES:])
    except OSError:
        pass


DEPS_FILE = os.path.join(APP_DIR, "dependencies.json")

# Google Fonts to download (woff2 for modern browsers)
GOOGLE_FONTS_CSS_URL = (
    "https://fonts.googleapis.com/css2?family=Josefin+Sans:wght@300;400;500;600;700&display=swap"
)


def _load_dependencies():
    """Load vendor dependencies from dependencies.json."""
    deps_file = os.path.join(APP_DIR, "dependencies.json")
    with open(deps_file) as f:
        deps = json.load(f)
    vendor_files = {}
    vendor_sha256 = {}
    for dep in deps["vendor"]:
        version = dep["version"]
        for filename, url_template in dep["files"].items():
            vendor_files[filename] = url_template.replace("{{version}}", version)
        for filename, expected in dep.get("sha256", {}).items():
            vendor_sha256[filename] = expected
    return deps["vendor"], vendor_files, vendor_sha256


def setup_vendor():
    """Download external dependencies to vendor/ for offline use."""
    os.makedirs(VENDOR_DIR, exist_ok=True)

    deps, vendor_files, vendor_sha256 = _load_dependencies()

    # Print dependency versions
    print("  Dependencies:")
    for dep in deps:
        print(f"    {dep['name']} v{dep['version']}")
    print()

    needed = []
    for name, url in vendor_files.items():
        if not os.path.exists(os.path.join(VENDOR_DIR, name)):
            needed.append((name, url))

    fonts_css_path = os.path.join(VENDOR_DIR, "fonts.css")
    fonts_dir = os.path.join(VENDOR_DIR, "fonts")
    need_fonts = not os.path.exists(fonts_css_path)

    if not needed and not need_fonts:
        return  # Everything already downloaded

    print("  Downloading vendor dependencies for offline support...")

    for name, url in needed:
        dest = os.path.join(VENDOR_DIR, name)
        try:
            print(f"    Fetching {name}...")
            _download(url, dest)
            expected = vendor_sha256.get(name)
            if expected:
                _verify_sha256(dest, expected)
        except Exception as e:
            print(f"    Warning: Could not download {name}: {e}")
            print("    The app will fall back to CDN URLs when online.")

    if need_fonts:
        try:
            print("    Fetching Google Fonts...")
            os.makedirs(fonts_dir, exist_ok=True)
            # Request with woff2 user-agent to get woff2 format
            req = urllib.request.Request(
                GOOGLE_FONTS_CSS_URL,
                headers={
                    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"
                },
            )
            with _urlopen(GOOGLE_FONTS_CSS_URL, req=req) as resp:
                css_text = resp.read().decode("utf-8")

            # Download each font file referenced in the CSS
            font_urls = re.findall(r"url\((https://fonts\.gstatic\.com/[^)]+)\)", css_text)
            for i, font_url in enumerate(font_urls):
                font_filename = f"font_{i}.woff2"
                font_path = os.path.join(fonts_dir, font_filename)
                try:
                    _download(font_url, font_path)
                    css_text = css_text.replace(font_url, f"fonts/{font_filename}")
                except Exception:
                    pass  # Keep original URL as fallback

            with open(fonts_css_path, "w") as f:
                f.write(css_text)
            print(f"    Downloaded {len(font_urls)} font files.")
        except Exception as e:
            print(f"    Warning: Could not download fonts: {e}")

    print("  Vendor setup complete.")


# Match /api/photos/{id} and /api/photos/{id}/thumb
PHOTO_RE = re.compile(r"^/api/photos/([a-zA-Z0-9_-]+)(/thumb)?$")

# Allowed tile origins for the proxy
TILE_ALLOWED_HOSTS = {"tiles.openfreemap.org", "tiles.maps.eox.at"}

# Video export streaming state: session_id -> {path, file, mime}
_video_sessions = {}
_video_lock = threading.Lock()


# Content-Type by extension
TILE_CONTENT_TYPES = {
    ".pbf": "application/x-protobuf",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".json": "application/json",
}


def ensure_photos_dir():
    os.makedirs(PHOTOS_DIR, exist_ok=True)


_evict_lock = threading.Lock()


def _evict_tiles_if_needed(force=False):
    """Remove oldest tiles when disk cache exceeds MAX_TILES_MB.
    When force=True, removes all tiles regardless of size (manual cache clear)."""
    if not _evict_lock.acquire(blocking=False):
        return 0  # Another eviction is running
    try:
        if not os.path.isdir(TILES_DIR):
            return 0
        files = []
        total = 0
        for root, _, fnames in os.walk(TILES_DIR):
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
        limit = MAX_TILES_MB * 1024 * 1024
        if not force and total <= limit:
            return 0
        before_mb = total / (1024 * 1024)
        if force:
            _req_logger.info(
                f"TILE EVICTION: forced cache clear, removing all {len(files)} files ({before_mb:.1f}MB)"
            )
        else:
            _req_logger.info(
                f"TILE EVICTION: cache at {before_mb:.1f}MB exceeds {MAX_TILES_MB}MB limit, beginning eviction"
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
            _req_logger.info(
                f"TILE EVICTION: removed {evicted} files, {before_mb:.1f}MB → {after_mb:.1f}MB (limit {MAX_TILES_MB}MB)"
            )
        # Remove empty directories left behind after eviction (e.g. old versioned tile sets
        # like 20260422_001001_pt that are no longer needed after their tiles were evicted).
        # Walk bottom-up so child dirs are removed before parents.
        for root, dirs, fnames in os.walk(TILES_DIR, topdown=False):
            if root == TILES_DIR:
                continue  # Never remove TILES_DIR itself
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


class MatrixHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=APP_DIR, **kwargs)

    # Paths that browsers request automatically; return 204 to suppress 404 noise
    _SILENT_PATHS = frozenset(
        {"/favicon.ico", "/apple-touch-icon.png", "/apple-touch-icon-precomposed.png"}
    )

    def end_headers(self):
        # Prevent browser from caching app files and fonts so edits/swaps take effect immediately.
        # Vendor libs (MapLibre, Supercluster, exif-js) are versioned and safe to cache.
        path = self.path.split("?")[0]
        is_vendor_lib = path.startswith("/vendor/") and not path.startswith("/vendor/fonts")
        if not is_vendor_lib and not path.startswith("/api/"):
            self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
        self._headers_sent = True  # see _unhandled_error
        super().end_headers()

    def do_GET(self):
        self._headers_sent = False
        try:
            if self.path == "/api/data":
                self._serve_data()
            elif self.path == "/api/tiles/size":
                self._tile_cache_size()
            elif self.path.startswith("/api/tiles/proxy?"):
                self._proxy_tile()
            elif self.path.startswith("/api/video/download?"):
                self._download_video()
            elif self.path in self._SILENT_PATHS:
                self.send_response(204)
                self.end_headers()
            else:
                super().do_GET()
        except (ConnectionResetError, BrokenPipeError):
            pass  # Client disconnected mid-response (refresh, SW abort, etc.)
        except Exception:
            self._unhandled_error("do_GET")

    def do_POST(self):
        self._headers_sent = False
        try:
            if self.path == "/api/data":
                self._save_data()
            elif self.path == "/api/overpass":
                self._overpass_query()
            elif self.path.startswith("/api/tiles/cache?"):
                self._cache_tile()
            elif self.path == "/api/video/start":
                self._video_start()
            elif self.path.startswith("/api/video/chunk?"):
                self._video_chunk()
            elif self.path.startswith("/api/video/finalize?"):
                self._video_finalize()
            elif self.path.startswith("/api/video/abort?"):
                self._video_abort()
            else:
                m = PHOTO_RE.match(self.path)
                if m:
                    self._save_photo(m.group(1), is_thumb=bool(m.group(2)))
                else:
                    self.send_error(404)
        except (ConnectionResetError, BrokenPipeError):
            pass
        except Exception:
            self._unhandled_error("do_POST")

    def _unhandled_error(self, where):
        """A raised handler still gets a response instead of dropping the connection
        (same guard as docucloak#22). The client gets a fixed message; the details go
        to the request log only, so paths and internals never leak to the client.
        When the response headers already went out (a streamed download), a second
        response would corrupt it, so the connection is closed instead."""
        _req_logger.exception("unhandled error in %s %s", where, self.path)
        if self._headers_sent:
            self.close_connection = True
            return
        with contextlib.suppress(Exception):
            self._send_json_error(500, "internal error")

    def do_DELETE(self):
        self._headers_sent = False
        try:
            if self.path.rstrip("/") == "/api/tiles/clear":
                self._clear_tile_cache()
                return
            m = PHOTO_RE.match(self.path)
            if m and not m.group(2):
                self._delete_photo(m.group(1))
            else:
                self.send_error(404)
        except (ConnectionResetError, BrokenPipeError):
            pass
        except Exception:
            self._unhandled_error("do_DELETE")

    def _serve_data(self):
        if not os.path.exists(DATA_FILE):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b"{}")
            return
        with open(DATA_FILE, "rb") as f:
            data = f.read()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _send_json_error(self, status, message):
        """Send a JSON error response, silently ignoring client disconnects."""
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"error": message}).encode())
        except (ConnectionResetError, BrokenPipeError):
            pass  # Client disconnected before reading the error

    def _read_body(self, max_bytes):
        """Read the request body, validating Content-Length and the size cap.

        Returns the body bytes, or None after sending a 400/413 JSON error.
        A missing, non-numeric or negative Content-Length is a 400; a body
        over max_bytes is a 413. An oversized body is drained in bounded
        chunks so the 413 reaches the client, and is never held in memory.
        """
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            self._send_json_error(400, "missing Content-Length")
            return None
        try:
            length = int(raw_length)
        except ValueError:
            self._send_json_error(400, "invalid Content-Length")
            return None
        if length < 0:
            self._send_json_error(400, "invalid Content-Length")
            return None
        if length > max_bytes:
            # Drain the body first: closing with unread bytes pending
            # resets the connection, and the client would never see the
            # 413. Draining in fixed-size chunks keeps memory bounded.
            self._drain_body(length)
            self._send_json_error(413, "request body too large")
            return None
        return self.rfile.read(length)

    def _drain_body(self, length):
        """Discard length bytes from the request body in bounded chunks."""
        remaining = length
        try:
            while remaining > 0:
                chunk = self.rfile.read(min(65536, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
        except (ConnectionResetError, BrokenPipeError):
            pass  # Client went away mid-upload; nothing left to drain

    def _save_data(self):
        body = self._read_body(MAX_DATA_BODY_BYTES)
        if body is None:
            return
        try:
            json.loads(body)
        except json.JSONDecodeError:
            self._send_json_error(400, "invalid JSON")
            return
        tmp = DATA_FILE + ".tmp"
        with open(tmp, "wb") as f:
            f.write(body)
        os.replace(tmp, DATA_FILE)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"ok":true}')

    def _save_photo(self, photo_id, is_thumb=False):
        ensure_photos_dir()
        body = self._read_body(MAX_PHOTO_BODY_BYTES)
        if body is None:
            return
        content_type = self.headers.get("Content-Type", "")

        if "json" in content_type:
            # Expect {"dataUrl": "data:image/jpeg;base64,..."}
            try:
                obj = json.loads(body)
                data_url = obj.get("dataUrl", "")
            except json.JSONDecodeError:
                self._send_json_error(400, "invalid JSON")
                return
            # Parse data URL
            match = re.match(r"data:image/(\w+);base64,(.+)", data_url, re.DOTALL)
            if not match:
                self._send_json_error(400, "invalid data URL")
                return
            ext = match.group(1)
            if ext == "jpeg":
                ext = "jpg"
            try:
                # validate=True rejects non-alphabet characters and bad
                # padding instead of silently discarding them.
                image_bytes = base64.b64decode(match.group(2), validate=True)
            except ValueError:
                self._send_json_error(400, "invalid base64")
                return
        else:
            # Raw binary upload
            image_bytes = body
            ext = "jpg"

        suffix = "_thumb" if is_thumb else ""
        filename = f"{photo_id}{suffix}.{ext}"
        filepath = os.path.join(PHOTOS_DIR, filename)
        tmp = filepath + ".tmp"
        with open(tmp, "wb") as f:
            f.write(image_bytes)
        os.replace(tmp, filepath)

        # Remove old files with different extensions (e.g. _thumb.jpg when saving _thumb.webp)
        prefix = f"{photo_id}{suffix}."
        for fname in os.listdir(PHOTOS_DIR):
            if fname.startswith(prefix) and fname != filename and not fname.endswith(".tmp"):
                os.remove(os.path.join(PHOTOS_DIR, fname))

        rel_path = f"matrix-photos/{filename}"
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True, "path": rel_path}).encode())

    def _delete_photo(self, photo_id):
        removed = []
        if os.path.exists(PHOTOS_DIR):
            for fname in os.listdir(PHOTOS_DIR):
                if fname.startswith(f"{photo_id}.") or fname.startswith(f"{photo_id}_thumb."):
                    fpath = os.path.join(PHOTOS_DIR, fname)
                    os.remove(fpath)
                    removed.append(fname)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True, "removed": removed}).encode())

    def _send_tile(self, data, content_type):
        """Send tile response, silently ignoring client disconnects."""
        try:
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "public, max-age=31536000, immutable")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(data)
        except (ConnectionResetError, BrokenPipeError):
            pass  # Client disconnected (e.g. user panned away, SW timeout)

    def _overpass_query(self):
        """Proxy Overpass API queries through serve.py to bypass network-level browser restrictions."""
        body = self._read_body(MAX_OVERPASS_BODY_BYTES)
        if body is None:
            return
        try:
            req = urllib.request.Request(
                "https://overpass-api.de/api/interpreter",
                data=body,
                headers={
                    "Content-Type": "application/x-www-form-urlencoded",
                    "User-Agent": "Matrix-travel-app/1.0",
                },
            )
            with _urlopen(req.full_url, req=req) as resp:
                data = resp.read()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(data)
        except Exception as e:
            print(f"Overpass proxy error: {e}")
            self._send_json_error(502, "upstream request failed")

    def _tile_cache_path(self, url):
        """Resolve the on-disk cache path for a tile URL, or None if it escapes the cache dir."""
        from urllib.parse import unquote, urlparse

        parsed = urlparse(url)
        rel_path = parsed.hostname + unquote(parsed.path)
        tile_path = os.path.realpath(os.path.join(TILES_DIR, rel_path))
        if not tile_path.startswith(os.path.realpath(TILES_DIR) + os.sep):
            return None
        return tile_path

    def _proxy_tile(self):
        """Serve tile from disk cache only. Returns 404 if not cached."""
        from urllib.parse import parse_qs, urlparse

        qs_start = self.path.index("?")
        params = parse_qs(self.path[qs_start + 1 :])
        url = params.get("url", [None])[0]
        if not url:
            self.send_error(400, "Missing url parameter")
            return
        parsed = urlparse(url)
        if parsed.hostname not in TILE_ALLOWED_HOSTS:
            self.send_error(403, "Origin not allowed")
            return
        tile_path = self._tile_cache_path(url)
        if tile_path is None:
            self.send_error(403, "Tile path escapes the cache directory")
            return
        ext = os.path.splitext(tile_path)[1]
        content_type = TILE_CONTENT_TYPES.get(ext, "application/octet-stream")
        if os.path.isfile(tile_path):
            with open(tile_path, "rb") as f:
                data = f.read()
            self._send_tile(data, content_type)
            return
        # Not on disk — return 404 so SW fetches directly from origin
        self.send_response(404)
        self.end_headers()

    def _cache_tile(self):
        """Save tile data to disk cache (called by SW after fetching from origin)."""
        from urllib.parse import parse_qs, urlparse

        qs_start = self.path.index("?")
        params = parse_qs(self.path[qs_start + 1 :])
        url = params.get("url", [None])[0]
        if not url:
            self.send_error(400, "Missing url parameter")
            return
        parsed = urlparse(url)
        if parsed.hostname not in TILE_ALLOWED_HOSTS:
            self.send_error(403, "Origin not allowed")
            return
        tile_path = self._tile_cache_path(url)
        if tile_path is None:
            self.send_error(403, "Tile path escapes the cache directory")
            return
        data = self._read_body(MAX_TILE_BODY_BYTES)
        if data is None:
            return
        try:
            if not os.path.isdir(tile_path):
                os.makedirs(os.path.dirname(tile_path), exist_ok=True)
                tmp = tile_path + ".tmp"
                with open(tmp, "wb") as f:
                    f.write(data)
                os.replace(tmp, tile_path)
        except OSError:
            pass
        threading.Thread(target=_evict_tiles_if_needed, daemon=True).start()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"ok":true}')

    def _video_start(self):
        """Start a new video export session, return session ID."""

        body = self._read_body(MAX_VIDEO_START_BODY_BYTES)
        if body is None:
            return
        try:
            parsed = json.loads(body) if body else {}
        except json.JSONDecodeError:
            self._send_json_error(400, "invalid JSON")
            return
        mime = parsed.get("mime", "video/webm")
        ext = "webm" if "webm" in mime else "mp4"
        session_id = f"vid_{uuid.uuid4().hex}"
        path = os.path.join(APP_DIR, f"matrix-video-{session_id}.{ext}")
        with _video_lock:
            _video_sessions[session_id] = {"path": path, "file": open(path, "wb"), "mime": mime}  # noqa: SIM115 (kept open across chunks)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True, "id": session_id}).encode())

    def _video_chunk(self):
        """Append a video chunk to the session file."""
        from urllib.parse import parse_qs

        qs = parse_qs(self.path.split("?", 1)[1])
        session_id = qs.get("id", [None])[0]
        data = self._read_body(MAX_VIDEO_CHUNK_BODY_BYTES)
        if data is None:
            return
        with _video_lock:
            session = _video_sessions.get(session_id)
            if not session:
                status, message = 404, "Session not found"
            elif not session.get("file"):
                status, message = 409, "Session already finalized"
            else:
                session["file"].write(data)
                status = 200
        if status != 200:
            self._send_json_error(status, message)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"ok":true}')

    def _video_finalize(self):
        """Close the video file and prepare it for download."""
        from urllib.parse import parse_qs

        qs = parse_qs(self.path.split("?", 1)[1])
        session_id = qs.get("id", [None])[0]
        with _video_lock:
            session = _video_sessions.get(session_id)
            if not session:
                self.send_error(404, "Session not found")
                return
            if session.get("file"):
                session["file"].close()
                session["file"] = None
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True, "id": session_id}).encode())

    def _download_video(self):
        """Stream the completed video file to the browser for download."""
        from urllib.parse import parse_qs

        qs = parse_qs(self.path.split("?", 1)[1])
        session_id = qs.get("id", [None])[0]
        with _video_lock:
            session = _video_sessions.get(session_id)
        if not session or not os.path.isfile(session["path"]):
            self.send_error(404, "Video not found")
            return
        path = session["path"]
        size = os.path.getsize(path)
        filename = os.path.basename(path).replace(f"-{session_id}", "")
        self.send_response(200)
        self.send_header("Content-Type", session["mime"])
        self.send_header("Content-Length", str(size))
        self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.end_headers()
        with open(path, "rb") as f:
            while chunk := f.read(1024 * 1024):
                self.wfile.write(chunk)
        # Cleanup session and temp file
        with _video_lock:
            _video_sessions.pop(session_id, None)
        with contextlib.suppress(OSError):
            os.remove(path)

    def _video_abort(self):
        """Abort a video session and delete the temp file."""
        from urllib.parse import parse_qs

        qs = parse_qs(self.path.split("?", 1)[1])
        session_id = qs.get("id", [None])[0]
        with _video_lock:
            session = _video_sessions.pop(session_id, None)
        if session:
            if session.get("file"):
                with contextlib.suppress(BaseException):
                    session["file"].close()
            with contextlib.suppress(BaseException):
                os.remove(session["path"])
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"ok":true}')

    def _tile_cache_size(self):
        total = 0
        count = 0
        if os.path.isdir(TILES_DIR):
            for root, _, fnames in os.walk(TILES_DIR):
                for fn in fnames:
                    if fn.startswith("."):
                        continue
                    try:
                        total += os.stat(os.path.join(root, fn)).st_size
                        count += 1
                    except OSError:
                        pass
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(
            json.dumps({"bytes": total, "files": count, "limitMB": MAX_TILES_MB}).encode()
        )

    def _clear_tile_cache(self):
        """Wipe the entire matrix-tiles directory and recreate it empty for a clean state."""
        try:
            removed = 0
            if os.path.isdir(TILES_DIR):
                # Count files before wiping (excluding hidden files)
                for _root, _, fnames in os.walk(TILES_DIR):
                    removed += sum(1 for f in fnames if not f.startswith("."))
                shutil.rmtree(TILES_DIR)
            os.makedirs(TILES_DIR, exist_ok=True)
            _req_logger.info(
                f"TILE CACHE CLEARED: wiped matrix-tiles directory ({removed} files removed)"
            )
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"ok": True, "removed": removed}).encode())
        except Exception as e:
            print(f"Error clearing tile cache: {e}")
            try:
                self.send_response(500)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"ok": False, "error": "internal error"}).encode())
            except Exception:
                pass

    def log_message(self, format, *args):
        _req_logger.info(format % args)


def open_browser():
    time.sleep(0.8)
    webbrowser.open(f"http://localhost:{PORT}")


def _run_tests(port):
    """Start server with isolated temp data dir, run Playwright tests, cleanup."""
    global DATA_FILE, PHOTOS_DIR, LOG_FILE

    test_dir = tempfile.mkdtemp(prefix="matrix-test-")
    DATA_FILE = os.path.join(test_dir, "matrix-data.json")
    PHOTOS_DIR = os.path.join(test_dir, "matrix-photos")
    LOG_FILE = os.path.join(test_dir, "matrix-requests.log")

    print("\n  Matrix — Test Runner")
    print(f"  Test data dir: {test_dir}")

    # Generate test fixture images
    fixture_script = os.path.join(APP_DIR, "tests", "fixtures", "generate-test-images.py")
    if os.path.exists(fixture_script):
        subprocess.run([sys.executable, fixture_script], check=True)

    # Setup vendor deps
    with contextlib.suppress(Exception):
        setup_vendor()

    try:
        # Check port availability before starting
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if s.connect_ex(("127.0.0.1", port)) == 0:
                print(f"  ERROR: Port {port} is already in use.")
                print("  Stop your other server first, then re-run tests.")
                sys.exit(1)

        # Start server in background
        server = ThreadingHTTPServer(("127.0.0.1", port), MatrixHandler)
        server_thread = threading.Thread(target=server.serve_forever, daemon=True)
        server_thread.start()
        print(f"  Test server running on http://localhost:{port}")

        tests_dir = os.path.join(APP_DIR, "tests")

        # Install dependencies if needed
        if not os.path.exists(os.path.join(tests_dir, "node_modules")):
            print("  Installing Playwright...")
            subprocess.run(["npm", "install"], cwd=tests_dir, check=True)
            subprocess.run(["npx", "playwright", "install", "chromium"], cwd=tests_dir, check=True)

        # Run tests (PLAYWRIGHT_PROJECT limits the run to one browser
        # project, e.g. chromium in CI; unset runs every project).
        test_cmd = ["npx", "playwright", "test"]
        project = os.environ.get("PLAYWRIGHT_PROJECT", "").strip()
        if project:
            test_cmd.append(f"--project={project}")
        print()
        result = subprocess.run(test_cmd, cwd=tests_dir)

    finally:
        with contextlib.suppress(Exception):
            server.shutdown()
        shutil.rmtree(test_dir, ignore_errors=True)

    sys.exit(result.returncode)


if __name__ == "__main__":
    if os.environ.get("MATRIX_RENAMED") != "1":
        os.environ["MATRIX_RENAMED"] = "1"
        with contextlib.suppress(Exception):
            os.execv(sys.executable, [sys.executable, "-X", "matrix", *sys.argv])
    parser = argparse.ArgumentParser(description="Matrix Local Server")
    parser.add_argument(
        "port", nargs="?", type=int, default=8765, help="Port number (default: 8765)"
    )
    parser.add_argument("--run-tests", action="store_true", help="Run Playwright integration tests")
    args = parser.parse_args()

    PORT = args.port
    DATA_FILE = os.path.join(APP_DIR, "matrix-data.json")
    PHOTOS_DIR = os.path.join(APP_DIR, "matrix-photos")
    LOG_FILE = os.path.join(APP_DIR, "matrix-requests.log")

    if args.run_tests:
        import subprocess

        _run_tests(PORT)
    else:
        print("\n  Matrix Travel App")
        try:
            setup_vendor()
        except Exception as e:
            print(f"  Warning: Vendor setup failed: {e}")
            print("  The app will use CDN URLs when online.")
        ThreadingHTTPServer.allow_reuse_address = True
        server = ThreadingHTTPServer(("0.0.0.0", PORT), MatrixHandler)
        print(f"  Open: http://localhost:{PORT}")
        try:
            lan_ip = socket.gethostbyname(socket.gethostname())
            if lan_ip and not lan_ip.startswith("127."):
                print(f"  LAN:  http://{lan_ip}:{PORT}")
        except Exception:
            pass
        print(f"  Data file: {DATA_FILE}")
        print(f"  Photos dir: {PHOTOS_DIR}")
        print(f"  Tiles cache: {TILES_DIR} (max {MAX_TILES_MB}MB)")
        print(f"  Request log: {LOG_FILE}")
        # Trim tile cache and rotate log on startup
        _rotate_log()
        threading.Thread(target=_evict_tiles_if_needed, daemon=True).start()
        print("  Press Ctrl+C to stop\n")
        threading.Thread(target=open_browser, daemon=True).start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print("\nShutting down.")
            server.server_close()
