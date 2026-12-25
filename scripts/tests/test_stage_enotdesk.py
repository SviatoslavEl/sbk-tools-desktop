"""Offline Windows shipping checks. Never execute the third-party program."""
from __future__ import annotations

import hashlib
import importlib.util
import io
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("stage_enotdesk", ROOT / "scripts/stage_enotdesk.py")
assert SPEC and SPEC.loader
stage = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(stage)


class EnotDeskPackageTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.cache = self.root / "cache"
        self.cache.mkdir()
        (self.cache / stage.CLIENT).write_bytes(b"fixture")
        license_text = b"fixture-license"
        with tarfile.open(self.cache / stage.SOURCE, "w:gz") as tar:
            for name in ("../unexpected", f"enotdesk-{stage.REVISION}/LICENSE"):
                entry = tarfile.TarInfo(name)
                entry.size = len(license_text)
                tar.addfile(entry, io.BytesIO(license_text))
        def pin(data):
            return len(data), hashlib.sha256(data).hexdigest()
        self.pins = {"LICENSE": pin(license_text), "NOTICE.txt": stage.FILES["NOTICE.txt"]}
        for name in (stage.CLIENT, stage.SOURCE):
            self.pins[name] = pin((self.cache / name).read_bytes())

    def test_pins_agree_across_all_steps(self):
        self.assertEqual(len(stage.FILES), 4)
        self.assertEqual(stage.FILES[stage.CLIENT][0], 94295290)
        self.assertIn(stage.FILES[stage.CLIENT][1], (ROOT / "scripts/generate_sbom.py").read_text())
        self.assertIn(stage.REVISION, (ROOT / "scripts/notices/EnotDesk.txt").read_text("utf-8"))
        self.assertIn(stage.VERSION, (ROOT / "THIRD_PARTY_LICENSES.md").read_text("utf-8"))
        self.assertNotIn("latest", " ".join(stage.URLS.values()))
        self.assertIn(stage.REVISION, stage.URLS[stage.SOURCE])
        with self.assertRaises(ValueError):
            stage.GitHubOnly().redirect_request(None, None, 301, "", {}, "https://invalid.example/file")

    def test_valid_package_is_self_contained_and_never_overwrites(self):
        with patch.object(stage, "FILES", self.pins):
            stage.stage(self.root, self.cache)
            stage.verify(self.root)
            self.assertFalse((self.root / "unexpected").exists())
            with self.assertRaises(FileExistsError):
                stage.stage(self.root, self.cache)
            folder = self.root / "EnotDesk"
            (folder / "test.ini").touch()
            with self.assertRaises(ValueError):
                stage.verify(self.root)
            (folder / "test.ini").unlink()
            (folder / stage.CLIENT).write_bytes(b"tamper!")
            with self.assertRaises(ValueError):
                stage.verify(self.root)

    def test_invalid_archive_is_never_installed(self):
        with patch.object(stage, "FILES", self.pins):
            (self.cache / stage.SOURCE).write_bytes(b"incorrect")
            with self.assertRaises(ValueError):
                stage.stage(self.root, self.cache)
            self.assertEqual(set(self.root.iterdir()), {self.cache})

    def test_oversize_and_wrong_digest_rejected(self):
        with patch.object(stage, "FILES", self.pins):
            for data in (b"tamper!", b"fixtureX", b"", b"fixtur"):
                with self.assertRaises(ValueError):
                    stage.checked_copy(io.BytesIO(data), None, stage.CLIENT)

    def test_only_new_setup_bundles_client_without_autostart(self):
        build = (ROOT / "scripts/package_windows_installed.ps1").read_text("utf-8")
        self.assertLess(build.index("stage_enotdesk.py"), build.index("create_payload_archive.py"))
        self.assertIn("Assert-AsInvoker (Join-Path $Payload 'EnotDesk", build)
        self.assertIn("/DBUNDLE_ENOTDESK", build)
        self.assertNotIn("ENOTDESK", (ROOT / "scripts/repackage_windows_installer.ps1").read_text("utf-8"))
        installer = (ROOT / "scripts/windows-installed.nsi").read_text("utf-8")
        self.assertIn("--check-enotdesk", installer)
        for line in installer.splitlines():
            if line.strip().startswith(("Exec", "CreateShortcut", "WriteReg", "!define MUI_FINISHPAGE_RUN")):
                self.assertNotIn(stage.CLIENT, line)
        self.assertNotIn('RMDir /r "$INSTDIR\\EnotDesk"', installer)
