"""CI preflight must distinguish verified assets from missing or optional files."""

import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from matrix_server import vendor

GOOD_CONTENT = b"synthetic valid vendor file\n"
GOOD_DIGEST = hashlib.sha256(GOOD_CONTENT).hexdigest()


class RequiredVendorAssetTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.cache = root / "vendor"
        self.cache.mkdir()
        self.manifest = root / "dependencies.json"
        self.dep = {
            "name": "fixture",
            "version": "1.0.0",
            "files": {
                "required.js": "https://example.invalid/required.js",
                "optional.js.map": "https://example.invalid/optional.js.map",
            },
            "sha256": {"required.js": GOOD_DIGEST, "optional.js.map": GOOD_DIGEST},
            "required_for_ui_tests": ["required.js"],
        }
        self.write_manifest()
        path_patch = mock.patch.object(vendor, "DEPS_FILE", self.manifest)
        cache_patch = mock.patch.object(vendor.config, "VENDOR_DIR", self.cache)
        for patch in (path_patch, cache_patch):
            patch.start()
            self.addCleanup(patch.stop)

    def write_manifest(self):
        self.manifest.write_text(json.dumps({"vendor": [self.dep]}))

    def test_missing_required_file_names_the_asset(self):
        with self.assertRaisesRegex(ValueError, r"required\.js: missing"):
            vendor.verify_required_ui_assets()

    def test_bad_existing_cache_fails_checksum_without_deleting_it(self):
        path = self.cache / "required.js"
        path.write_bytes(b"corrupt cache fixture")
        with self.assertRaisesRegex(ValueError, r"required\.js: checksum mismatch"):
            vendor.verify_required_ui_assets()
        self.assertEqual(path.read_bytes(), b"corrupt cache fixture")

    def test_verified_file_passes_without_optional_source_map(self):
        (self.cache / "required.js").write_bytes(GOOD_CONTENT)
        self.assertFalse((self.cache / "optional.js.map").exists())
        vendor.verify_required_ui_assets()

    def test_required_file_without_pin_cannot_pass(self):
        (self.cache / "required.js").write_bytes(GOOD_CONTENT)
        del self.dep["sha256"]["required.js"]
        self.write_manifest()
        with self.assertRaisesRegex(ValueError, r"required\.js: .*SHA-256 pin"):
            vendor.verify_required_ui_assets()

    def test_no_required_files_is_a_configuration_error(self):
        self.dep["required_for_ui_tests"] = []
        self.write_manifest()
        with self.assertRaisesRegex(ValueError, "No required UI test assets declared"):
            vendor.verify_required_ui_assets()
