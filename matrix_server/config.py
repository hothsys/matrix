"""Paths, size limits and request-log setup shared by the Matrix server modules.

APP_DIR is the repo root (the parent of this package), so data, photos, tiles
and vendor/ resolve exactly where the single-file serve.py put them. The entry
point and the test runner rebind DATA_FILE, PHOTOS_DIR and LOG_FILE at runtime,
so other modules must read them as attributes of this module, never from-imports.
"""

import logging
import os

APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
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
