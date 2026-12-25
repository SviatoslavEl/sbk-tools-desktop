from __future__ import annotations

import importlib.util
from pathlib import Path
import shutil
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("worker_build", ROOT / "scripts/build_scanner_worker.py")
assert spec and spec.loader
worker_build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker_build)
spec = importlib.util.spec_from_file_location("proposal_smoke", ROOT / "scripts/smoke_proposals.py")
assert spec and spec.loader
proposal_smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proposal_smoke)


class WorkerPackageDataTests(unittest.TestCase):
    def test_engine_layout_preserves_native_imports_and_manifest_coverage(self) -> None:
        for windows, executable in ((True, "sbk-scanner-worker.exe"), (False, "sbk-scanner-worker.bin")):
            with self.subTest(windows=windows), tempfile.TemporaryDirectory() as temporary:
                dist = Path(temporary) / "worker_cli.dist"
                resources = Path(temporary) / "resources"
                (dist / "pdf").mkdir(parents=True)
                (dist / "pdf" / "data.bin").write_bytes(b"data")
                with self.assertRaises(FileNotFoundError):
                    worker_build.stage_document_engine(dist, resources, windows)
                (dist / executable).write_bytes(b"app")
                (dist / "stale.pyc").write_bytes(b"bad")
                with self.assertRaises(ValueError):
                    worker_build.stage_document_engine(dist, resources, windows)
                (dist / "stale.pyc").unlink()
                engine = worker_build.stage_document_engine(dist, resources, windows)
                self.assertEqual(engine, resources / "engine" / ("sbk-document-engine.exe" if windows else "sbk-document-engine"))
                self.assertEqual(engine.read_bytes(), b"app")
                self.assertEqual((engine.parent / "pdf" / "data.bin").read_bytes(), b"data")
                self.assertFalse((engine.parent / executable).exists())
                self.assertTrue((dist / executable).is_file())

    def test_both_release_jobs_build_from_the_current_checkout_before_smoke(self) -> None:
        workflow = (ROOT / ".github/workflows/release.yml").read_text(encoding="utf-8")
        self.assertNotIn("reuse_verified_windows_worker.ps1", workflow)
        mac, windows = workflow.split("  build-installed-windows:", 1)
        for job, target in ((mac, "${{ matrix.target }}"), (windows, "$env:TARGET")):
            build = f"run: python scripts/build_scanner_worker.py --target {target}"
            self.assertEqual(job.count(build), 1)
            self.assertLess(job.index(build), job.index("python scripts/smoke_intelligence_extraction.py --worker"))
            self.assertEqual(job.count("python scripts/smoke_intelligence_extraction.py --worker"), 2)

    def test_final_mac_checks_use_the_engine_at_the_actual_bundle_path(self) -> None:
        workflow = (ROOT / ".github/workflows/release.yml").read_text(encoding="utf-8")
        final = workflow.split("      - name: Test final macOS app scanner runtime", 1)[1].split("      - name:", 1)[0]
        self.assertIn("СБК Инструменты.app", final)
        self.assertIn('ENGINE="$RUNTIME/resources/engine/sbk-document-engine"', final)
        self.assertIn('python scripts/check_document_engine.py --worker "$WORKER" --runtime "$RUNTIME"', final)
        for script in ("smoke_preview_preparation", "smoke_proposals", "smoke_intelligence_extraction"):
            self.assertIn(f'python scripts/{script}.py --worker "$ENGINE"', final)
        for operation in ("preview", "process"):
            self.assertIn(f'"$ENGINE" {operation} --config', final)
        self.assertEqual(final.count('verify_runtime_manifest.py --root "$RUNTIME" --worker "$WORKER"'), 2)

    def test_fresh_runtime_includes_templates_and_fonts_and_rejects_stale_resources(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            runtime = Path(temporary)
            resources = runtime / "resources"
            worker_build.stage_runtime_resources(ROOT / "scanner-worker", resources, sys.executable)
            assets = proposal_smoke.check_proposal_assets(runtime)
            self.assertIn("starter-company-sbk", assets["templates"])
            self.assertEqual(len([name for name in assets["sha256"] if name.endswith(".ttf")]), 4)
            logo = resources / "proposals/designs/sbk-logo.png"
            logo.write_bytes(b"damaged")
            with self.assertRaisesRegex(ValueError, "sbk-logo.png"):
                proposal_smoke.check_proposal_assets(runtime)
            shutil.copyfile(ROOT / "scanner-worker/resources/proposals/designs/sbk-logo.png", logo)
            (resources / "proposals/fonts/SBKProposalSans-Bold.ttf").unlink()
            with self.assertRaisesRegex(ValueError, "SBKProposalSans-Bold.ttf"):
                proposal_smoke.check_proposal_assets(runtime)

    def test_docx_templates_and_physical_parts_directory_are_shipped(self) -> None:
        arguments = worker_build.package_data_arguments(ROOT / "scanner-worker")
        self.assertIn("--include-package-data=docx", arguments)
        self.assertIn("--include-package-data=pypdfium2", arguments)
        mappings = [item.removeprefix("--include-data-files=") for item in arguments
                    if item.startswith("--include-data-files=")]
        self.assertEqual(len(mappings), 1)
        source, destination = mappings[0].split("=", 1)
        self.assertEqual(destination, "docx/parts/runtime-directory.txt")
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            templates = root / "docx/templates"
            templates.mkdir(parents=True)
            footer = templates / "default-footer.xml"
            footer.write_text("<footer/>", encoding="utf-8")
            # Reproduce the actual python-docx path; a missing intermediate
            # directory fails despite the target template being present.
            library_path = root / "docx/parts/../templates/default-footer.xml"
            with self.assertRaises(FileNotFoundError):
                library_path.read_bytes()
            packaged_marker = root / destination
            packaged_marker.parent.mkdir(parents=True)
            shutil.copyfile(source, packaged_marker)
            self.assertEqual(library_path.read_text(encoding="utf-8"), "<footer/>")

    def test_missing_marker_fails_before_compilation(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            with self.assertRaisesRegex(FileNotFoundError, "directory marker"):
                worker_build.package_data_arguments(Path(temporary))


if __name__ == "__main__":
    unittest.main()
