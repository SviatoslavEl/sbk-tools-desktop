from __future__ import annotations

import argparse
import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path


TARGET_NAMES = {
    ("Darwin", "arm64"): "aarch64-apple-darwin",
    ("Darwin", "x86_64"): "x86_64-apple-darwin",
    ("Windows", "AMD64"): "x86_64-pc-windows-msvc",
    ("Windows", "ARM64"): "aarch64-pc-windows-msvc",
}


def package_data_arguments(worker: Path) -> list[str]:
    # python-docx opens parts/../templates/default-{header,footer}.xml without
    # normalizing the path. Compiled modules do not create a physical parts/
    # directory, so shipping templates alone is insufficient on either OS.
    marker = worker / "packaging/docx-parts-runtime.txt"
    if not marker.is_file():
        raise FileNotFoundError(f"Missing python-docx runtime directory marker: {marker}")
    return [
        "--include-package-data=pypdfium2",
        "--include-package-data=docx",
        f"--include-data-files={marker}=docx/parts/runtime-directory.txt",
    ]


def stage_runtime_resources(worker: Path, staged_resources: Path, python: str) -> None:
    """Stage only this checkout's complete resource tree, including proposal assets."""
    shutil.copytree(worker / "resources", staged_resources)
    heif_notice_paths = subprocess.check_output([
        python, "-c",
        "from importlib.metadata import distribution\n"
        "package = distribution('pi-heif')\n"
        "for entry in package.files:\n"
        "    if entry.name in ('LICENSE.txt', 'LICENSES_bundled.txt') and entry.parent.name == 'licenses':\n"
        "        print(package.locate_file(entry))\n",
    ], encoding="utf-8", env={**os.environ, "PYTHONIOENCODING": "utf-8"}).splitlines()
    if len(heif_notice_paths) != 2:
        raise FileNotFoundError("Missing pi-heif license notices")
    heif_licenses = staged_resources / "heif-licenses"
    heif_licenses.mkdir()
    for license_path in heif_notice_paths:
        shutil.copy2(license_path, heif_licenses)


def stage_document_engine(dist: Path, resources: Path, windows: bool) -> Path:
    """Keep Nuitka's verified executable layout so the app need not unpack it per file."""
    original = "sbk-scanner-worker.exe" if windows else "sbk-scanner-worker.bin"
    target = resources / "engine"
    if not (dist / original).is_file():
        raise FileNotFoundError(f"Missing compiled document engine: {dist / original}")
    if dist.is_symlink() or any(
        item.is_symlink() or item.suffix.lower() in {".pyc", ".pyo"} or item.name == "__pycache__"
        for item in dist.rglob("*")
    ):
        raise ValueError("Unexpected links or bytecode in compiled document engine")
    shutil.copytree(dist, target)
    # Distinguish the verified executable from the one-file compatibility CLI.
    engine = target / ("sbk-document-engine.exe" if windows else "sbk-document-engine")
    (target / original).rename(engine)
    return engine


def main() -> None:
    parser = argparse.ArgumentParser(description="Build the offline scanner sidecar")
    parser.add_argument("--target", help="Rust target triple used by Tauri")
    parser.add_argument("--python", default=sys.executable)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    worker = root / "scanner-worker"
    output = worker / "dist"
    output.mkdir(parents=True, exist_ok=True)
    executable = "sbk-scanner-worker.exe" if platform.system() == "Windows" else "sbk-scanner-worker"
    onefile_temp = (
        "{PROGRAM_DIR}/.scanner-worker-{PID}-{TIME}"
        if platform.system() == "Windows"
        else "{TEMP}/ScanDocument-worker-{PID}-{TIME}"
    )
    command = [
        args.python, "-m", "nuitka", "--onefile", "--assume-yes-for-downloads",
        # Nuitka removes this unique directory on normal exit.  On Windows it
        # lives inside the outer launcher's runtime, so crash recovery removes
        # it on the next start.  A signed macOS bundle is read-only, therefore
        # macOS uses the system temp instead of modifying the app bundle.
        f"--onefile-tempdir-spec={onefile_temp}",
        "--onefile-cache-mode=temporary",
        f"--output-dir={output}", f"--output-filename={executable}",
        "--include-package=scandocument", "--include-package=PIL", "--include-package=numpy",
        "--include-package=pi_heif",
        "--include-package=pypdf", "--include-package=pypdfium2", "--include-package=docx",
        "--include-module=reportlab.pdfgen.canvas", "--include-module=reportlab.pdfbase.pdfmetrics",
        "--include-module=reportlab.pdfbase.ttfonts",
        *package_data_arguments(worker),
        "--nofollow-import-to=reportlab.lib.testutils,reportlab.graphics.testshapes,numpy.conftest,numpy.tests,numpy.testing,numpy.typing.tests,pypdf.tests,docx.tests,tkinter,_tkinter",
    ]
    if platform.system() == "Windows":
        # Keep an executable, not the DLL that normally depends on a one-file parent.
        command.extend(["--windows-console-mode=disable", "--onefile-no-dll"])
    command.append(str(worker / "src/scandocument/worker_cli.py"))
    subprocess.run(command, cwd=root, check=True)
    target = args.target or TARGET_NAMES.get((platform.system(), platform.machine()))
    if not target:
        raise SystemExit(f"Unknown platform target: {platform.system()} {platform.machine()}")
    destination = root / "src-tauri/binaries" / f"sbk-scanner-worker-{target}"
    if platform.system() == "Windows":
        destination = destination.with_suffix(".exe")
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(output / executable, destination)
    staged_resources = root / "src-tauri/runtime-resources/resources"
    if staged_resources.exists():
        shutil.rmtree(staged_resources)
    stage_runtime_resources(worker, staged_resources, args.python)
    if platform.system() in {"Windows", "Darwin"}:
        engine = stage_document_engine(output / "worker_cli.dist", staged_resources, platform.system() == "Windows")
        # No document data. Catch broken native library layouts during packaging.
        probe = subprocess.run(
            [str(engine), "info"], cwd=engine.parent, capture_output=True, timeout=120, check=True,
            env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "SCANDOCUMENT_RESOURCE_ROOT": str(staged_resources.parent)},
        )
        if b'"info"' not in probe.stdout:
            raise RuntimeError("The installed document engine returned no protocol information")
    print(destination)


if __name__ == "__main__":
    main()
