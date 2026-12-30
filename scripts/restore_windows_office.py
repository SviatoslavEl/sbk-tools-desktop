"""Recover the identical offline office tree if the TDF archive is unavailable.

The pinned installer was packaged from the same 26.2.5.2 MSI. Never launch
its programs or copy the previous app, scanner, or resource manifest.
"""
from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path, PurePosixPath

from verify_runtime_manifest import verify_file

RUN = "52513752329"
INSTALLER = "SBK-Tools-Fast-Setup-3.2.1-test.255-x64.exe"
EXE_SHA256 = "7395e1bc35ad9e4906aee4b7ee0b109d51cb95fbf7565eda629053c9454f7dcc"
MANIFEST_SHA256 = "001d21dde7121203f7b225611921a98d0fbf7a161a891d789321c9166a3b8578"
MSI_SHA256 = "f15ba07bfcb0186986cf3171063506f5d207c11f8cc051ba0d135209e9e915f9"
ROOT = "scanner-runtime/resources/"
OFFICE = "office/windows/"


def extract_office(payload: Path, destination: Path) -> int:
    import zstandard

    manifest = None
    with payload.open("rb") as source, zstandard.ZstdDecompressor().stream_reader(source) as stream:
        with tarfile.open(fileobj=stream, mode="r|") as archive:
            for member in archive:
                if member.name == ROOT + "resource-manifest.json":
                    if manifest is not None or not member.isfile() or member.size > 16 * 1024**2:
                        raise ValueError("Invalid manifest entry")
                    with archive.extractfile(member) as content:
                        raw = content.read()
                    if hashlib.sha256(raw).hexdigest() != MANIFEST_SHA256:
                        raise ValueError("Unexpected resource manifest")
                    manifest = json.loads(raw)["resources"]
                elif member.name.startswith(ROOT + OFFICE) and not member.isdir():
                    name = member.name[len(ROOT + OFFICE):]
                    relative = PurePosixPath(name)
                    if (not name or relative.is_absolute() or ".." in relative.parts or "\\" in name
                            or ":" in name or not member.isfile() or member.issparse()):
                        raise ValueError("Invalid office entry")
                    target = destination / relative
                    target.parent.mkdir(exist_ok=True, parents=True)
                    with archive.extractfile(member) as content, target.open("xb") as output:
                        shutil.copyfileobj(content, output, 1024**2)
        while stream.read(1024**2):
            pass
    if not manifest or OFFICE + "program/soffice.exe" not in manifest:
        raise ValueError("Missing office manifest")
    files = {OFFICE + p.relative_to(destination).as_posix(): p for p in destination.rglob("*") if p.is_file()}
    if files.keys() != {path for path in manifest if path.startswith(OFFICE)}:
        raise ValueError("Unexpected contents in the office directory")
    for name, path in files.items():
        verify_file(path, manifest[name])
    return len(files)


def restore(output: Path, msi_digest: str) -> None:
    if msi_digest != MSI_SHA256:
        raise ValueError("Pinned LibreOffice version has changed")
    seven_zip = shutil.which("7z") or shutil.which("7zz") or r"C:\Program Files\7-Zip\7z.exe"
    with tempfile.TemporaryDirectory(prefix="sbk-office-") as directory:
        root = Path(directory)
        subprocess.run(["gh", "run", "download", RUN, "--repo", "SviatoslavEl/sbk-tools-desktop",
                        "--name", "SBK-Tools-Windows-x64-Installed", "--dir", directory], check=True)
        setup = root / INSTALLER
        with setup.open("rb") as binary:
            if hashlib.file_digest(binary, "sha256").hexdigest() != EXE_SHA256:
                raise ValueError("Unexpected installer checksum")
        subprocess.run([seven_zip, "e", "-y", f"-o{directory}", "-ir!payload.tar.zst", str(setup)], check=True)
        tree = root / "office"
        count = extract_office(root / "payload.tar.zst", tree)
        destination = output / "office/windows"
        destination.parent.mkdir(exist_ok=True, parents=True)
        if destination.exists():
            raise FileExistsError(destination)
        shutil.move(tree, destination)
        print(f"Restored {count} verified LibreOffice files from test.255", flush=True)
