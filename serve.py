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
import contextlib
import os
import shutil
import socket
import sys
import tempfile
import threading
import time
import webbrowser
from http.server import ThreadingHTTPServer

from matrix_server import config, tiles, vendor
from matrix_server.handler import MatrixHandler


def open_browser():
    time.sleep(0.8)
    webbrowser.open(f"http://localhost:{PORT}")


def _run_tests(port):
    """Start server with isolated temp data dir, run Playwright tests, cleanup."""

    test_dir = tempfile.mkdtemp(prefix="matrix-test-")
    config.DATA_FILE = os.path.join(test_dir, "matrix-data.json")
    config.PHOTOS_DIR = os.path.join(test_dir, "matrix-photos")
    config.LOG_FILE = os.path.join(test_dir, "matrix-requests.log")

    print("\n  Matrix — Test Runner")
    print(f"  Test data dir: {test_dir}")

    # Generate test fixture images
    fixture_script = os.path.join(config.APP_DIR, "tests", "fixtures", "generate-test-images.py")
    if os.path.exists(fixture_script):
        subprocess.run([sys.executable, fixture_script], check=True)

    # Setup vendor deps
    with contextlib.suppress(Exception):
        vendor.setup_vendor()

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

        tests_dir = os.path.join(config.APP_DIR, "tests")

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
    config.DATA_FILE = os.path.join(config.APP_DIR, "matrix-data.json")
    config.PHOTOS_DIR = os.path.join(config.APP_DIR, "matrix-photos")
    config.LOG_FILE = os.path.join(config.APP_DIR, "matrix-requests.log")

    if args.run_tests:
        import subprocess

        _run_tests(PORT)
    else:
        print("\n  Matrix Travel App")
        try:
            vendor.setup_vendor()
        except Exception as e:
            print(f"  Warning: Vendor setup failed: {e}")
            print("  The app will use CDN URLs when online.")
        ThreadingHTTPServer.allow_reuse_address = True
        server = ThreadingHTTPServer(("127.0.0.1", PORT), MatrixHandler)
        print(f"  Open: http://localhost:{PORT}")
        print(f"  Data file: {config.DATA_FILE}")
        print(f"  Photos dir: {config.PHOTOS_DIR}")
        print(f"  Tiles cache: {config.TILES_DIR} (max {config.MAX_TILES_MB}MB)")
        print(f"  Request log: {config.LOG_FILE}")
        # Trim tile cache and rotate log on startup
        config._rotate_log()
        threading.Thread(target=tiles._evict_tiles_if_needed, daemon=True).start()
        print("  Press Ctrl+C to stop\n")
        threading.Thread(target=open_browser, daemon=True).start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print("\nShutting down.")
