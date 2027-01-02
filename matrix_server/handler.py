"""MatrixHandler: routing plus the data, photo, tile, overpass and video endpoints."""

import base64
import contextlib
import json
import os
import re
import shutil
import tempfile
import threading
import urllib.error
import urllib.request
import uuid
from http.server import SimpleHTTPRequestHandler

from . import config, security, tiles, vendor, video

# Match /api/photos/{id} and /api/photos/{id}/thumb
PHOTO_RE = re.compile(r"^/api/photos/([a-zA-Z0-9_-]+)(/thumb)?$")


def ensure_photos_dir():
    os.makedirs(config.PHOTOS_DIR, exist_ok=True)


def atomic_write(path, data):
    """Write data to path via a unique temp file in the same directory.

    Concurrent writers never share a temp path, and os.replace keeps the
    swap atomic. The temp file is removed if the write fails.
    """
    directory = os.path.dirname(path) or "."
    fd, tmp = tempfile.mkstemp(dir=directory, prefix=os.path.basename(path) + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


class MatrixHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=config.APP_DIR, **kwargs)

    # Paths that browsers request automatically; return 204 to suppress 404 noise
    _SILENT_PATHS = frozenset(
        {"/favicon.ico", "/apple-touch-icon.png", "/apple-touch-icon-precomposed.png"}
    )

    def parse_request(self):
        # Runs before any method is dispatched, so every endpoint and static file is covered.
        if not super().parse_request():
            return False
        if security.allows_request(self.command, self.headers, self.server.server_address[1]):
            return True
        self.close_connection = True
        self.send_error(403, "Forbidden")
        return False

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
            elif self.path == "/api/overpass/prefetch":
                self._overpass_query(prefetch=True)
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
        config._req_logger.exception("unhandled error in %s %s", where, self.path)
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
        if not os.path.exists(config.DATA_FILE):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b"{}")
            return
        with open(config.DATA_FILE, "rb") as f:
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
        body = self._read_body(config.MAX_DATA_BODY_BYTES)
        if body is None:
            return
        try:
            json.loads(body)
        except json.JSONDecodeError:
            self._send_json_error(400, "invalid JSON")
            return
        atomic_write(config.DATA_FILE, body)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"ok":true}')

    def _save_photo(self, photo_id, is_thumb=False):
        ensure_photos_dir()
        body = self._read_body(config.MAX_PHOTO_BODY_BYTES)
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
        filepath = os.path.join(config.PHOTOS_DIR, filename)
        atomic_write(filepath, image_bytes)

        # Remove old files with different extensions (e.g. _thumb.jpg when saving _thumb.webp)
        prefix = f"{photo_id}{suffix}."
        for fname in os.listdir(config.PHOTOS_DIR):
            if fname.startswith(prefix) and fname != filename and not fname.endswith(".tmp"):
                os.remove(os.path.join(config.PHOTOS_DIR, fname))

        rel_path = f"matrix-photos/{filename}"
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True, "path": rel_path}).encode())

    def _delete_photo(self, photo_id):
        removed = []
        if os.path.exists(config.PHOTOS_DIR):
            for fname in os.listdir(config.PHOTOS_DIR):
                if fname.startswith(f"{photo_id}.") or fname.startswith(f"{photo_id}_thumb."):
                    fpath = os.path.join(config.PHOTOS_DIR, fname)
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

    def _overpass_query(self, *, prefetch=False):
        """Proxy Overpass API queries through serve.py to bypass network-level browser restrictions."""
        body = self._read_body(config.MAX_OVERPASS_BODY_BYTES)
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
            # A socket timeout protects the proxy from a stalled upstream. The browser's
            # AbortController also sets an overall deadline for the background lookup.
            options = {"timeout": 10} if prefetch else {}
            with vendor._urlopen(req.full_url, req=req, **options) as resp:
                data = resp.read()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(data)
        except Exception as e:
            if not prefetch:
                print(f"Overpass proxy error: {e}")
                self._send_json_error(502, "upstream request failed")
                return
            self._overpass_prefetch_error(e)

    def _overpass_prefetch_error(self, error):
        """Distinguish transient failures without logging request or upstream text."""
        upstream_status = None
        status = 502
        category = "network"
        if isinstance(error, urllib.error.HTTPError):
            upstream_status = error.code
            error.close()
            category = "http"
            if 400 <= upstream_status < 500:
                status = upstream_status
        elif isinstance(error, TimeoutError) or (
            isinstance(error, urllib.error.URLError) and isinstance(error.reason, TimeoutError)
        ):
            category = "timeout"
            status = 504
        config._req_logger.warning(
            "Overpass prefetch failed: category=%s upstream_status=%s",
            category,
            upstream_status if upstream_status is not None else "none",
        )
        self._send_json_error(status, "upstream request failed")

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
        if parsed.hostname not in tiles.TILE_ALLOWED_HOSTS:
            self.send_error(403, "Origin not allowed")
            return
        tile_path = tiles._tile_cache_path(url)
        if tile_path is None:
            self.send_error(403, "Tile path escapes the cache directory")
            return
        ext = os.path.splitext(tile_path)[1]
        content_type = tiles.TILE_CONTENT_TYPES.get(ext, "application/octet-stream")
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
        if parsed.hostname not in tiles.TILE_ALLOWED_HOSTS:
            self.send_error(403, "Origin not allowed")
            return
        tile_path = tiles._tile_cache_path(url)
        if tile_path is None:
            self.send_error(403, "Tile path escapes the cache directory")
            return
        data = self._read_body(config.MAX_TILE_BODY_BYTES)
        if data is None:
            return
        try:
            if not os.path.isdir(tile_path):
                os.makedirs(os.path.dirname(tile_path), exist_ok=True)
                atomic_write(tile_path, data)
        except OSError:
            pass
        threading.Thread(target=tiles._evict_tiles_if_needed, daemon=True).start()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"ok":true}')

    def _video_start(self):
        """Start a new video export session, return session ID."""

        body = self._read_body(config.MAX_VIDEO_START_BODY_BYTES)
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
        path = os.path.join(config.APP_DIR, f"matrix-video-{session_id}.{ext}")
        with video._video_lock:
            video._video_sessions[session_id] = {
                "path": path,
                "file": open(path, "wb"),  # noqa: SIM115 (kept open across chunks)
                "mime": mime,
            }
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"ok": True, "id": session_id}).encode())

    def _video_chunk(self):
        """Append a video chunk to the session file."""
        from urllib.parse import parse_qs

        qs = parse_qs(self.path.split("?", 1)[1])
        session_id = qs.get("id", [None])[0]
        data = self._read_body(config.MAX_VIDEO_CHUNK_BODY_BYTES)
        if data is None:
            return
        with video._video_lock:
            session = video._video_sessions.get(session_id)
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
        with video._video_lock:
            session = video._video_sessions.get(session_id)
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
        with video._video_lock:
            session = video._video_sessions.get(session_id)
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
        with video._video_lock:
            video._video_sessions.pop(session_id, None)
        with contextlib.suppress(OSError):
            os.remove(path)

    def _video_abort(self):
        """Abort a video session and delete the temp file."""
        from urllib.parse import parse_qs

        qs = parse_qs(self.path.split("?", 1)[1])
        session_id = qs.get("id", [None])[0]
        with video._video_lock:
            session = video._video_sessions.pop(session_id, None)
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
        if os.path.isdir(config.TILES_DIR):
            for root, _, fnames in os.walk(config.TILES_DIR):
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
            json.dumps({"bytes": total, "files": count, "limitMB": config.MAX_TILES_MB}).encode()
        )

    def _clear_tile_cache(self):
        """Wipe the entire matrix-tiles directory and recreate it empty for a clean state."""
        try:
            removed = 0
            if os.path.isdir(config.TILES_DIR):
                # Count files before wiping (excluding hidden files)
                for _root, _, fnames in os.walk(config.TILES_DIR):
                    removed += sum(1 for f in fnames if not f.startswith("."))
                shutil.rmtree(config.TILES_DIR)
            os.makedirs(config.TILES_DIR, exist_ok=True)
            config._req_logger.info(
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
        config._req_logger.info(format % args)
