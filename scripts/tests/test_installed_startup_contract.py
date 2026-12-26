from __future__ import annotations

import importlib.util
import json
import struct
from pathlib import Path
import unittest


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location(
    "installed_contract", ROOT / "scripts/check_windows_installed_contract.py"
)
assert spec and spec.loader
contract = importlib.util.module_from_spec(spec)
spec.loader.exec_module(contract)


class InstallerProgressTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.template = (ROOT / "scripts/windows-installed.nsi").read_text(encoding="utf-8")
        cls.helper = (ROOT / "windows-installer-helper/src/main.rs").read_text(encoding="utf-8")
        probe_spec = importlib.util.spec_from_file_location(
            "progress_probe", ROOT / "scripts/tests/installer_progress_probe.py"
        )
        assert probe_spec and probe_spec.loader
        cls.probe = importlib.util.module_from_spec(probe_spec)
        probe_spec.loader.exec_module(cls.probe)

    def test_real_template_preserves_visible_progress_and_silent_guards(self):
        contract.check_installer_progress(self.helper, self.template)
        probe = self.probe.instrument(self.template)
        self.assertIn("!insertmacro MUI_PAGE_INSTFILES", probe)
        self.assertEqual(probe.count("Call ProbeProgressStyle"), 4)
        self.assertEqual(probe.count("ExecWait "), self.template.count("ExecWait "))
        self.assertNotIn("ProbeProgressStyle", self.template)

    def test_only_initialization_truncates_installer_diagnostics(self):
        log = r'"$TEMP\SBK-Tools-Fast-Install-Error.log"'
        lines = [line.strip() for line in self.template.splitlines()]
        opens = [i for i, line in enumerate(lines) if line.startswith("FileOpen ") and log in line]
        self.assertEqual(len(opens), 3)
        start, directory, shortcut = opens
        self.assertEqual(lines[start], f"FileOpen $4 {log} w")
        self.assertTrue(lines[start + 1].startswith('FileWrite $4 "Installer initialized.'))
        for i, handle in ((directory, "$4"), (shortcut, "$2")):
            with self.subTest(handle=handle):
                self.assertEqual(lines[i], f"FileOpen {handle} {log} a")
                self.assertEqual(lines[i + 1], f"FileSeek {handle} 0 END")
                self.assertTrue(lines[i + 2].startswith(f"FileWrite {handle} "))

    def test_rejects_console_or_incomplete_animation(self):
        with self.assertRaisesRegex(SystemExit, "GUI subsystem"):
            contract.check_installer_progress(self.helper.replace("windows_subsystem", "old"), self.template)
        for fragment in (
            "IfSilent done", "${PBM_SETMARQUEE} 1", "${PBM_SETMARQUEE} 0", "${NSD_RemoveStyle}",
            "Call StartInstallProgress", "Call StopInstallProgress", "Call ExplainInstallFailure",
        ):
            with self.subTest(fragment=fragment):
                self.assertIn(fragment, self.template)
                with self.assertRaises(SystemExit):
                    contract.check_installer_progress(self.helper, self.template.replace(fragment, "", 1))

    def test_gui_check_catches_console_for_both_pe_formats(self):
        image = bytearray(256)
        image[:2] = b"MZ"
        struct.pack_into("<I", image, 0x3C, 128)
        image[128:132] = b"PE\x00\x00"
        for magic in (0x10B, 0x20B):
            with self.subTest(magic=magic):
                struct.pack_into("<H", image, 152, magic)
                struct.pack_into("<H", image, 220, 2)
                self.probe.require_gui(bytes(image), "mock.exe")
                struct.pack_into("<H", image, 220, 3)
                with self.assertRaisesRegex(ValueError, "got 3"):
                    self.probe.require_gui(bytes(image), "mock.exe")
        with self.assertRaisesRegex(ValueError, "PE header"):
            self.probe.require_gui(bytes(image[:160]), "truncated.exe")


class InstalledStartupContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.frontend = (ROOT / "src/App.tsx").read_text(encoding="utf-8")

    def test_current_app_uses_readiness_without_legacy_delay(self) -> None:
        self.assertNotIn("if (installedFastStart) return;", self.frontend)
        contract.check_frontend_startup_readiness(self.frontend)

    def test_check_does_not_depend_on_indentation_or_line_endings(self) -> None:
        reformatted = self.frontend.replace("\n", "\r\n\t")
        contract.check_frontend_startup_readiness(reformatted)

    def test_rejects_missing_workspace_or_backend_render_guard(self) -> None:
        for original, replacement in (
            (
                "if (!installedFastStart && !workspace)",
                "if (!installedFastStart && false)",
            ),
            (
                "if (installedFastStart && (!workspace || !startup.ready))",
                "if (installedFastStart && !workspace)",
            ),
            (
                "if (installedFastStart && (!workspace || !startup.ready))",
                "if (installedFastStart && !startup.ready)",
            ),
        ):
            with self.subTest(replacement=replacement):
                self.assertIn(original, self.frontend)
                with self.assertRaises(SystemExit):
                    contract.check_frontend_startup_readiness(
                        self.frontend.replace(original, replacement, 1)
                    )

    def test_rejects_fetching_workspace_before_backend_is_ready(self) -> None:
        self.assertIn("if (status.ready)", self.frontend)
        with self.assertRaisesRegex(SystemExit, "ready backend response"):
            contract.check_frontend_startup_readiness(
                self.frontend.replace("if (status.ready)", "if (true)", 1)
            )

    def test_rejects_stale_or_interrupted_startup_response(self) -> None:
        for original, replacement in (
            ("const request = ++accessRevision.current;", "const request = accessRevision.current;"),
            ("!stopped && !networkAccessIsPaused()", "!networkAccessIsPaused()"),
            ("!stopped && !networkAccessIsPaused()", "!stopped"),
            ("request === accessRevision.current", "true"),
            ("if (!current()) return;\n          setStartup(status);", "setStartup(status);"),
            ("if (!current()) return;\n            setWorkspace(value);", "setWorkspace(value);"),
        ):
            with self.subTest(original=original, replacement=replacement):
                self.assertIn(original, self.frontend)
                with self.assertRaisesRegex(SystemExit, "ready backend response"):
                    contract.check_frontend_startup_readiness(
                        self.frontend.replace(original, replacement, 1)
                    )

    def test_rejects_delayed_initial_readiness_request(self) -> None:
        original = 'refreshWorkspace();\n    window.addEventListener('
        self.assertIn(original, self.frontend)
        with self.assertRaisesRegex(SystemExit, "immediately on mount"):
            contract.check_frontend_startup_readiness(
                self.frontend.replace(
                    original,
                    'window.setTimeout(refreshWorkspace, 3500);\n    window.addEventListener(',
                    1,
                )
            )

    def test_rejects_reintroduced_legacy_delay_state(self) -> None:
        with self.assertRaisesRegex(SystemExit, "artificial splash delay"):
            contract.check_frontend_startup_readiness(
                self.frontend + "\nconst startupDelayElapsed = true;\n"
            )

    def test_rejects_artificial_timer_even_with_renamed_state(self) -> None:
        for timer in (
            "window.setTimeout(() => setSplashFinished(true), 3500);",
            "setTimeout(() => setSplashFinished(true), 1000);",
        ):
            with self.subTest(timer=timer):
                with self.assertRaisesRegex(SystemExit, "not delay the UI"):
                    contract.check_frontend_startup_readiness(self.frontend + timer)

    def test_rejects_slow_polling_as_a_disguised_startup_delay(self) -> None:
        for interval in (140, 500):
            original = f"window.setTimeout(refreshWorkspace, {interval})"
            self.assertIn(original, self.frontend)
            with self.subTest(interval=interval):
                with self.assertRaisesRegex(SystemExit, "not delay the UI"):
                    contract.check_frontend_startup_readiness(
                        self.frontend.replace(
                            original, "window.setTimeout(refreshWorkspace, 3500)", 1
                        )
                    )


class WindowsNativeTestOrderTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.workflow = (ROOT / ".github/workflows/release.yml").read_text(encoding="utf-8")

    def test_current_workflow_checks_windows_before_scanner_build(self) -> None:
        contract.check_windows_native_test_order(self.workflow)

    def test_check_accepts_windows_line_endings(self) -> None:
        contract.check_windows_native_test_order(self.workflow.replace("\n", "\r\n"))

    def test_rejects_old_late_placement(self) -> None:
        start = self.workflow.index("      - name: Run native Windows regression tests")
        end = self.workflow.index("      - run: python -m pip install", start)
        native = self.workflow[start:end]
        workflow = self.workflow[:start] + self.workflow[end:]
        marker = "      - name: Build independent installed fast-start package"
        workflow = workflow.replace(marker, native + marker, 1)
        with self.assertRaisesRegex(SystemExit, "precede scanner compilation"):
            contract.check_windows_native_test_order(workflow)

    def test_rejects_changed_flags_or_removed_suite(self) -> None:
        command = "cargo test --manifest-path src-tauri/Cargo.toml --lib"
        for replacement in ("", command + " -- --ignored"):
            with self.subTest(replacement=replacement):
                with self.assertRaises(SystemExit):
                    contract.check_windows_native_test_order(
                        self.workflow.replace(command, replacement, 1)
                    )

    def test_rejects_missing_failure_guard_or_placeholder_cleanup(self) -> None:
        for fragment in (
            "if ($LASTEXITCODE -ne 0) { throw 'Windows database/editor regression tests failed' }",
            "Remove-Item -LiteralPath $workerStub -ErrorAction Stop",
            "if ($createdWorkerStub -and (Test-Path -LiteralPath $workerStub))",
        ):
            with self.subTest(fragment=fragment):
                with self.assertRaisesRegex(SystemExit, "safety check is missing"):
                    contract.check_windows_native_test_order(
                        self.workflow.replace(fragment, "", 1)
                    )

    def test_rejects_skipped_or_ignored_test_step(self) -> None:
        marker = "      - name: Run native Windows regression tests before scanner compilation\n"
        for setting in ("if: false", "continue-on-error: true"):
            with self.subTest(setting=setting):
                with self.assertRaisesRegex(SystemExit, "unconditional and fail closed"):
                    contract.check_windows_native_test_order(
                        self.workflow.replace(marker, marker + f"        {setting}\n", 1)
                    )

    def test_rejects_missing_configured_webview_metadata_directory(self) -> None:
        for fragment in (
            "Get-Content -LiteralPath src-tauri/tauri.windows.conf.json -Raw | ConvertFrom-Json",
            "$webviewRelative = $windowsMetadata.bundle.windows.webviewInstallMode.path",
            "$webviewStub = Join-Path (Join-Path $env:GITHUB_WORKSPACE 'src-tauri') $webviewRelative",
            "if ($createdWebviewStub) { New-Item -ItemType Directory -Force -Path $webviewStub | Out-Null }",
        ):
            with self.subTest(fragment=fragment):
                with self.assertRaisesRegex(SystemExit, "safety check is missing"):
                    contract.check_windows_native_test_order(
                        self.workflow.replace(fragment, "", 1)
                    )

    def test_rejects_unowned_or_recursive_webview_cleanup(self) -> None:
        for original, replacement in (
            (
                "$createdWebviewStub = -not (Test-Path -LiteralPath $webviewStub)",
                "$createdWebviewStub = $true",
            ),
            (
                "if ($createdWebviewStub -and (Test-Path -LiteralPath $webviewStub))",
                "if (Test-Path -LiteralPath $webviewStub)",
            ),
            (
                "[IO.Directory]::Delete($webviewStub, $false)",
                "[IO.Directory]::Delete($webviewStub, $true)",
            ),
        ):
            with self.subTest(replacement=replacement):
                with self.assertRaisesRegex(SystemExit, "safety check is missing"):
                    contract.check_windows_native_test_order(
                        self.workflow.replace(original, replacement, 1)
                    )

    def test_windows_configs_share_the_scoped_metadata_runtime_path(self) -> None:
        paths = []
        for filename in ("tauri.windows.conf.json", "tauri.installed.windows.conf.json"):
            config = json.loads((ROOT / "src-tauri" / filename).read_text(encoding="utf-8"))
            runtime = config["bundle"]["windows"]["webviewInstallMode"]
            self.assertEqual(runtime["type"], "fixedRuntime")
            self.assertRegex(
                runtime["path"],
                r"^\./webview2-runtime/[^/\\]+$",
            )
            paths.append(runtime["path"])
        self.assertEqual(paths[0], paths[1])


if __name__ == "__main__":
    unittest.main()
