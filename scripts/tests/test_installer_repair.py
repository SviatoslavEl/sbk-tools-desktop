"""Small cross-platform checks for the pinned installer-only workflow."""
from __future__ import annotations

import ast
import importlib.util
import json
from pathlib import Path
import re
import sys
import textwrap
import unittest


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("extract_installed", ROOT / "scripts/extract_installed_smoke_step.py")
assert SPEC and SPEC.loader
smoke = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(smoke)
REPAIR = (ROOT / ".github/workflows/installer-repair.yml").read_text("utf-8")
PS = (ROOT / "scripts/repackage_windows_installer.ps1").read_text("utf-8")
RELEASE = (ROOT / ".github/workflows/release.yml").read_text("utf-8")
STEP = RELEASE.split(f"      - name: {smoke.STEP_NAME}\n", 1)[1].split("\n      - ", 1)[0]
BODY = textwrap.dedent(STEP.split("        run: |\n", 1)[1])


def extract(body: str, **extra) -> str:
    step = {"name": smoke.STEP_NAME, "shell": "pwsh", "run": body, **extra}
    return smoke.extract_smoke_body({"jobs": {"build-installed-windows": {"steps": [step]}}})


class InstallerRepairTests(unittest.TestCase):
    def test_test_tags_only_run_the_read_only_job(self):
        repair, publish = REPAIR.split("\n  publish-installer-only:\n")
        self.assertIn('tags: ["installer-v3.1.1-r2", "installer-test-3.1.1-*"]', repair)
        self.assertNotIn("contents: write", repair)
        self.assertNotIn("secrets.", repair)
        self.assertIn("needs: repair", publish)
        self.assertIn("github.ref == 'refs/tags/installer-v3.1.1-r2'", publish)
        self.assertIn("--latest=false", publish)
        self.assertIn("verify_assets published", publish)
        self.assertNotIn("gh release delete", publish)
        self.assertIn("needs.repair.outputs.artifact_name", publish)
        self.assertLess(repair.index("test_windows_installer_regressions.ps1"), repair.index("repackage_windows_installer.ps1"))
        self.assertLess(repair.index("did not pass the production installed smoke"), repair.index("actions/upload-artifact"))

    def test_pin_original_exe_and_its_zstd_frame_in_both_jobs(self):
        for value in (
            "https://github.com/SviatoslavEl/sbk-tools-desktop/releases/download/v3.1.1/SBK-Tools-Fast-Setup-3.1.1-x64.exe",
            "9c1b7b510cb3c3efceb0938900a18998abf0e08c657f361cd67eb2abee171c19",
            "ca4efc70086d680e86e5c06951cf73b67ca8f8751930a39aa8b739e3dba70a9b",
            "666252723", "665607956", "3.1.1-r2", "3.1.1.2",
        ):
            self.assertIn(value, PS)
            self.assertIn(value, REPAIR)
        self.assertIn("$newPayloadHash -ne $payloadHash", PS)
        self.assertIn("$newPayloadSize -ne $payloadSize", PS)
        self.assertNotIn("build_scanner_worker.py", REPAIR + PS)
        self.assertNotIn("package_windows_installed.ps1", REPAIR + PS)

    def test_real_smoke_cannot_silently_drop_scanner_checks_or_require_secrets(self):
        self.assertEqual(extract(BODY), BODY)
        for script in ("smoke_intelligence_extraction.py", "smoke_proposals.py", "smoke_preview_preparation.py", "AssertDeleteAccessBlocked"):
            with self.subTest(script=script), self.assertRaises(ValueError):
                extract(BODY.replace(script, "missing"))
        with self.assertRaises(ValueError):
            extract(BODY + "${{ secrets.EXAMPLE }}")
        with self.assertRaises(ValueError):
            extract(BODY, env={"EXAMPLE": "value"})

    def test_fixture_files_and_third_party_python_imports_are_covered(self):
        for fixture in re.findall(r"--config (scanner-worker/tests/fixtures/[^ ]+\.json)", BODY):
            settings = json.loads((ROOT / fixture).read_text("utf-8"))
            self.assertTrue((ROOT / settings["inputPath"]).is_file())
            if "facsimile" in settings:
                self.assertTrue((ROOT / settings["facsimile"]["imagePath"]).is_file())
        self.assertTrue((ROOT / "scanner-worker/tests/fixtures/iphone-orientation.heic").is_file())
        self.assertTrue((ROOT / "scanner-worker/resources/proposals/designs/catalog.json").is_file())
        self.assertTrue((ROOT / "src-tauri/icons/icon.ico").is_file())
        self.assertTrue((ROOT / "scripts/tests/InstallerRegressionLocks.cs").is_file())
        self.assertIn(r"src-tauri\icons\icon.ico", PS)
        scripts = re.findall(r"python (scripts/\w+\.py)", BODY)
        scripts.extend(["scripts/create_installer_smoke_payload.py", "scripts/extract_installed_smoke_step.py"])
        installed = set(re.findall(r"([a-zA-Z-]+)==", REPAIR))
        names = {"docx": "python-docx", "PIL": "Pillow", "yaml": "PyYAML"}
        for path in scripts:
            for node in ast.walk(ast.parse((ROOT / path).read_text("utf-8"))):
                if isinstance(node, ast.Import):
                    imports = [alias.name for alias in node.names]
                elif isinstance(node, ast.ImportFrom):
                    imports = [node.module]
                else:
                    continue
                for module in imports:
                    key = module.split(".")[0]
                    if key not in sys.stdlib_module_names:
                        self.assertIn(names.get(key, key), installed, path)
