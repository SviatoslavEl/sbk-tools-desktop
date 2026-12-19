"""Offline packaging tests. Only inert fixture bytes are used."""
from __future__ import annotations

import base64
import hashlib
import importlib.util
import io
import tarfile
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location(
    "stage_assistant", Path(__file__).parents[1] / "stage_meshcentral_assistant.py"
)
assert SPEC and SPEC.loader
assistant = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(assistant)

EXE = "package/agents/MeshCentralAssistant.exe"
LICENSE = "package/LICENSE"
FILES = {EXE: b"inert fixture", LICENSE: b"test license"}


class InstalledAssistantContractTests(unittest.TestCase):
    def test_build_verifies_both_pinned_files_and_windows_trust_before_packaging(self):
        root = Path(__file__).parents[2]
        package = (root / "scripts/package_windows_installed.ps1").read_text("utf-8")
        verify = (root / "scripts/check_meshcentral_assistant.ps1").read_text("utf-8")
        helper = (root / "windows-installer-helper/src/assistant.rs").read_text("utf-8")
        for marker in ("stage_meshcentral_assistant.py", "check_meshcentral_assistant.ps1", "Assert-AsInvoker (Join-Path $Payload"):
            self.assertLess(package.index(marker), package.index("create_payload_archive.py"))
        for name, (_, size, digest) in assistant.FILES.items():
            self.assertIn(name, helper)
            self.assertIn(str(size), helper.replace("_", ""))
            self.assertIn(digest, helper)
        for marker in (
            "--verify", "Get-AuthenticodeSignature -LiteralPath", "Status -ne 'Valid'",
            "SignatureType -ne 'Authenticode'", "$null -eq $signature.TimeStamperCertificate",
            "$publisher -cne 'Open Source Developer, Ylian Saint-Hilaire'",
        ):
            self.assertIn(marker, verify)
        self.assertNotIn("Start-Process", verify)

    def test_notice_is_only_for_new_distribution_and_installer_never_opens_assistant(self):
        root = Path(__file__).parents[2]
        installer = (root / "scripts/windows-installed.nsi").read_text("utf-8")
        self.assertIn("!ifdef BUNDLE_MESHCENTRAL_ASSISTANT", installer)
        self.assertIn("MeshCentral Assistant для разовой удалённой помощи", installer)
        self.assertIn("/DBUNDLE_MESHCENTRAL_ASSISTANT", (root / "scripts/package_windows_installed.ps1").read_text("utf-8"))
        self.assertNotIn("BUNDLE_MESHCENTRAL_ASSISTANT", (root / "scripts/repackage_windows_installer.ps1").read_text("utf-8"))
        for line in installer.splitlines():
            if line.strip().startswith(("Exec", "CreateShortcut", "WriteReg", "!define MUI_FINISHPAGE_RUN")):
                self.assertNotIn("MeshCentralAssistant", line)
        self.assertNotIn('RMDir /r "$INSTDIR"', installer)
        self.assertIn("MeshCentral Assistant/LICENSE", (root / "THIRD_PARTY_LICENSES.md").read_text("utf-8"))


class StageAssistantTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.target = self.root / "MeshCentral Assistant"
        self.archive = self.root / "release.tgz"
        self.stack.enter_context(patch.object(assistant, "build_opener", side_effect=AssertionError("Unexpected network access")))
        pins = {
            Path(entry).name: (entry, len(content), hashlib.sha256(content).hexdigest())
            for entry, content in FILES.items()
        }
        self.assertEqual({name: pin[0] for name, pin in assistant.FILES.items()},
                         {name: pin[0] for name, pin in pins.items()})
        self.stack.enter_context(patch.object(assistant, "FILES", pins))

    def pack(self, entries):
        with tarfile.open(self.archive, mode="w:gz") as package:
            for name, data in entries:
                member = tarfile.TarInfo(name)
                if data is None:
                    member.type = tarfile.SYMTYPE
                    member.linkname = "../outside"
                    package.addfile(member)
                else:
                    member.size = len(data)
                    package.addfile(member, io.BytesIO(data))
        contents = self.archive.read_bytes()
        integrity = "sha512-" + base64.b64encode(hashlib.sha512(contents).digest()).decode()
        self.stack.enter_context(patch.object(assistant, "ARCHIVE_SIZE", len(contents)))
        self.stack.enter_context(patch.object(assistant, "INTEGRITY", integrity))

    def test_selects_two_files_and_preserves_existing_directory(self):
        self.pack([*FILES.items(), ("package/other.exe", b"ignore"), ("../outside", b"do not extract")])
        assistant.stage(self.root, self.archive)
        self.assertEqual({f.name: f.read_bytes() for f in self.target.iterdir()},
                         {Path(name).name: data for name, data in FILES.items()})
        self.assertFalse((self.root / "outside").exists())
        (self.target / "LICENSE").write_bytes(b"keep")
        with self.assertRaises(FileExistsError):
            assistant.stage(self.root, self.archive)
        self.assertEqual((self.target / "LICENSE").read_bytes(), b"keep")

    def test_bad_tarball_is_rejected_before_parsing(self):
        self.pack(FILES.items())
        self.archive.write_bytes(bytes(self.archive.stat().st_size))
        with self.assertRaisesRegex(ValueError, "integrity"):
            assistant.stage(self.root, self.archive)
        self.assertFalse(self.target.exists())

    def test_missing_duplicate_link_wrong_size_and_changed_bytes_are_rejected(self):
        for entries in (
            [(EXE, FILES[EXE])],
            [*FILES.items(), (EXE, FILES[EXE])],
            [(EXE, None), (LICENSE, FILES[LICENSE])],
            [(EXE, FILES[EXE]), (LICENSE, b"wrong size")],
            [(EXE, FILES[EXE].upper()), (LICENSE, FILES[LICENSE])],
            [(EXE, FILES[EXE]), (LICENSE, FILES[LICENSE].upper())],
        ):
            with self.subTest(entries=entries):
                self.pack(entries)
                with self.assertRaises(ValueError):
                    assistant.stage(self.root, self.archive)
                self.assertFalse(self.target.exists())

    def test_recheck_requires_exact_directory_without_archive_or_network(self):
        self.pack(FILES.items())
        assistant.stage(self.root, self.archive)
        self.archive.unlink()
        assistant.verify(self.root)
        for name in ("additional.ini", "LICENSE", "MeshCentralAssistant.exe"):
            with self.subTest(file=name):
                path = self.target / name
                original = path.read_bytes() if path.exists() else None
                path.write_bytes(original.upper() if original else b"extra")
                with self.assertRaises(ValueError):
                    assistant.verify(self.root)
                if original:
                    path.write_bytes(original)
                else:
                    path.unlink()
        (self.target / "LICENSE").unlink()
        with self.assertRaises(ValueError):
            assistant.verify(self.root)

    def test_links_are_rejected_even_when_target_bytes_match(self):
        self.pack(FILES.items())
        assistant.stage(self.root, self.archive)
        path = self.target / "LICENSE"
        outside = self.root / "LICENSE"
        path.rename(outside)
        try:
            path.symlink_to(outside)
        except OSError as error:
            self.skipTest(f"Symlink unavailable on this system: {error}")
        with self.assertRaisesRegex(ValueError, "link"):
            assistant.verify(self.root)
