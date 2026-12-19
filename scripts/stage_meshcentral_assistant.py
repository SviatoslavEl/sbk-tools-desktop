"""Stage only the original Windows assistant and license from the pinned npm release."""
from __future__ import annotations

import argparse
import base64
import hashlib
import io
import stat
import tarfile
from pathlib import Path
from urllib.request import HTTPRedirectHandler, build_opener


URL = "https://registry.npmjs.org/meshcentral/-/meshcentral-1.3.2.tgz"
ARCHIVE_SIZE = 69_573_451
INTEGRITY = "sha512-m6QYZ0jsdIo1Ex4La2a4dvFIlDGYBal/LBNJ6Avt1Bs75ueMOTJ0ADLpYFwwthNf/pE+tB6aNBxtd4ddMew4TA=="
DIRECTORY = "MeshCentral Assistant"
FILES = {
    "MeshCentralAssistant.exe": (
        "package/agents/MeshCentralAssistant.exe", 2_358_544,
        "b4a974f75435a50b2ebdcdc862eeb5ac310a4b68b44a8b3bce8e46b9e60dcb99",
    ),
    "LICENSE": (
        "package/LICENSE", 11_352,
        "b7158523c38e5d643531d44ddbedbc823f0797f58f88ad4acef8ab037a6fc94b",
    ),
}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _check_file(name: str, data: bytes) -> None:
    _, size, sha256 = FILES[name]
    if len(data) != size or hashlib.sha256(data).hexdigest() != sha256:
        raise ValueError(f"{name} size or SHA-256 mismatch")


def read_package(archive: Path | None) -> dict[str, bytes]:
    source = archive.open("rb") if archive is not None else build_opener(NoRedirect).open(URL, timeout=120)
    with source:
        data = source.read(ARCHIVE_SIZE + 1)
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode("ascii")
    if len(data) != ARCHIVE_SIZE or integrity != INTEGRITY:
        raise ValueError("meshcentral@1.3.2 npm archive integrity mismatch")

    # No npm lifecycle scripts, bulk extraction, archive-provided paths or metadata.
    selected = {entry: name for name, (entry, _, _) in FILES.items()}
    result = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as package:
        for member in package:
            name = selected.get(member.name)
            if name is None:
                continue
            if name in result or not member.isfile() or member.size != FILES[name][1]:
                raise ValueError(f"Invalid or duplicate npm archive entry: {member.name}")
            stream = package.extractfile(member)
            if stream is None:
                raise ValueError(f"Unreadable npm archive entry: {member.name}")
            with stream:
                result[name] = stream.read()
            _check_file(name, result[name])
    if result.keys() != FILES.keys():
        raise ValueError("Assistant or license missing from npm archive")
    return result


def _check_path(path: Path, *, directory: bool = False) -> None:
    metadata = path.lstat()
    reparse = getattr(metadata, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    if reparse or not expected(metadata.st_mode):
        raise ValueError(f"Unexpected file type, link or reparse point: {path}")


def verify(root: Path) -> None:
    target = root / DIRECTORY
    _check_path(target, directory=True)
    if {path.name for path in target.iterdir()} != FILES.keys():
        raise ValueError(f"Unexpected contents of {target}")
    for name, (_, size, _) in FILES.items():
        path = target / name
        _check_path(path)
        with path.open("rb") as stream:
            _check_file(name, stream.read(size + 1))


def stage(root: Path, archive: Path | None) -> None:
    files = read_package(archive)
    target = root / DIRECTORY
    target.mkdir()
    for name, data in files.items():
        with (target / name).open("xb") as stream:
            stream.write(data)
    verify(root)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True, help="Windows payload or installation directory")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--archive", type=Path, help="Offline copy of the exact pinned npm tarball")
    mode.add_argument("--verify", action="store_true", help="Check existing files without network access")
    args = parser.parse_args()
    if args.verify:
        verify(args.root)
    else:
        stage(args.root, args.archive)
    print("MeshCentral Assistant and Apache-2.0 license verified against meshcentral@1.3.2")


if __name__ == "__main__":
    main()
