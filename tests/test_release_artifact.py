"""Keep the launcher and the file it executes in both artifact manifests."""

import re
import stat
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def manifest(workflow):
    source = (ROOT / ".github" / "workflows" / f"{workflow}.yml").read_text()
    match = re.search(r"(?m)^      artifact-path: \|\n((?:^        \S.*\n)+)", source)
    if not match:
        raise AssertionError(f"Could not read {workflow}'s artifact list")
    return match[1].split()


class ReleaseArtifactTests(unittest.TestCase):
    def test_build_and_release_include_executable_launcher_files(self):
        build, release = manifest("build"), manifest("release")
        self.assertEqual(build, release)
        self.assertEqual(len(build), len(set(build)))
        for name in ("start.command", "server.sh"):
            with self.subTest(launcher=name):
                self.assertIn(name, build)
                self.assertTrue((ROOT / name).stat().st_mode & stat.S_IXUSR)
        self.assertIn("exec ./server.sh start", (ROOT / "start.command").read_text())
