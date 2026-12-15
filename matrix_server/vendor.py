"""Vendor downloads and the TLS helpers behind them.

Downloads always verify TLS; when the install has no CA bundle the error names
the cause and the fix. Dependencies and their pinned sha256 live in
dependencies.json.
"""

import contextlib
import hashlib
import json
import os
import re
import ssl
import urllib.error
import urllib.request

from . import config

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


def _verify_sha256(path, expected, *, remove_invalid=True):
    """Check a downloaded file against its pinned sha256, deleting it on mismatch.

    A mismatch means the bytes are not the published release, so the file is
    removed and the caller falls back to the CDN instead of serving it.
    """
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != expected:
        if remove_invalid:
            with contextlib.suppress(OSError):
                os.remove(path)
        raise ValueError(f"checksum mismatch for {os.path.basename(path)}: refusing to use it")


DEPS_FILE = os.path.join(config.APP_DIR, "dependencies.json")

# Google Fonts to download (woff2 for modern browsers)
GOOGLE_FONTS_CSS_URL = (
    "https://fonts.googleapis.com/css2?family=Josefin+Sans:wght@300;400;500;600;700&display=swap"
)


def _load_dependencies():
    """Load vendor dependencies from dependencies.json."""
    with open(DEPS_FILE) as f:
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
    os.makedirs(config.VENDOR_DIR, exist_ok=True)

    deps, vendor_files, vendor_sha256 = _load_dependencies()

    # Print dependency versions
    print("  Dependencies:")
    for dep in deps:
        print(f"    {dep['name']} v{dep['version']}")
    print()

    needed = []
    for name, url in vendor_files.items():
        if not os.path.exists(os.path.join(config.VENDOR_DIR, name)):
            needed.append((name, url))

    fonts_css_path = os.path.join(config.VENDOR_DIR, "fonts.css")
    fonts_dir = os.path.join(config.VENDOR_DIR, "fonts")
    need_fonts = not os.path.exists(fonts_css_path)

    if not needed and not need_fonts:
        return  # Everything already downloaded

    print("  Downloading vendor dependencies for offline support...")

    for name, url in needed:
        dest = os.path.join(config.VENDOR_DIR, name)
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


def verify_required_ui_assets():
    """Fail before browser tests if any required local asset cannot be verified."""
    deps, _, _ = _load_dependencies()
    required = set()
    failures = []
    for dep in deps:
        flagged = dep.get("required_for_ui_tests", [])
        if not isinstance(flagged, list):
            failures.append(f"{dep['name']}: required_for_ui_tests must list file names")
            continue
        for name in flagged:
            if (
                not isinstance(name, str)
                or not name
                or os.path.basename(name) != name
                or name in {".", ".."}
            ):
                failures.append(f"{dep['name']}: invalid required file name")
                continue
            if name in required:
                failures.append(f"{name}: duplicate required asset")
                continue
            required.add(name)
            expected = dep.get("sha256", {}).get(name)
            if (
                name not in dep.get("files", {})
                or not isinstance(expected, str)
                or not re.fullmatch(r"[0-9a-f]{64}", expected)
            ):
                failures.append(f"{name}: required asset is missing its source or SHA-256 pin")
                continue
            path = os.path.join(config.VENDOR_DIR, name)
            try:
                if not os.path.isfile(path):
                    raise FileNotFoundError("missing from the local vendor cache")
                _verify_sha256(path, expected, remove_invalid=False)
            except (OSError, ValueError) as exc:
                failures.append(f"{name}: {exc}")
    if not required:
        failures.append("No required UI test assets declared")
    if failures:
        raise ValueError("Required Matrix UI assets did not verify:\n  " + "\n  ".join(failures))


if __name__ == "__main__":
    setup_vendor()
    try:
        verify_required_ui_assets()
    except (OSError, ValueError) as exc:
        raise SystemExit(str(exc)) from exc
