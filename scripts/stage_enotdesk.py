"""Install the unchanged, pinned *portable* application and corresponding sources.

This is strictly a build-time step. No client of any kind is ever executed here.
"""
from __future__ import annotations

import argparse
import hashlib
import io
import re
import stat
import tarfile
import tempfile
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, build_opener

HERE = Path(__file__).resolve().parent
VERSION = "0.6.30"
REVISION = "1dca6436de6a4bed32fde3388022850986475edf"
CLIENT = "EnotDesk-win-x64.exe"
SOURCE = "SOURCE.tar.gz"
REPO = "Flint-sega/enotdesk"
URLS = {
    CLIENT: f"https://github.com/{REPO}/releases/download/v{VERSION}/{CLIENT}",
    SOURCE: f"https://codeload.github.com/{REPO}/tar.gz/{REVISION}",
}
# Keep one manifest for staging, the installed app and its uninstaller.
_PINS = re.findall(r'\(\s*"([^"]+)",\s*([0-9_]+),\s*"([0-9a-f]{64})",?\s*\)',
                   (HERE / "enotdesk_files.rs").read_text("utf-8"))
FILES = {name: (int(size), digest) for name, size, digest in _PINS}
if len(_PINS) != 4 or set(FILES) != {CLIENT, SOURCE, "LICENSE", "NOTICE.txt"}:
    raise ValueError("Invalid EnotDesk manifest")


class GitHubOnly(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        url = urlsplit(newurl)
        if url.scheme != "https" or url.netloc not in {
            "github.com", "release-assets.githubusercontent.com", "codeload.github.com",
            "objects.githubusercontent.com",
        }:
            raise ValueError("Unexpected release download redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def check_type(path: Path, directory: bool = False) -> None:
    meta = path.lstat()
    if (getattr(meta, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            or not (stat.S_ISDIR if directory else stat.S_ISREG)(meta.st_mode)):
        raise ValueError(f"Unexpected file type for {path.name}")


def checked_copy(source, destination, name: str) -> None:
    limit, expected = FILES[name]
    digest = hashlib.sha256()
    remaining = limit
    while block := source.read(min(1024 * 1024, remaining + 1)):
        remaining -= len(block)
        if remaining < 0:
            raise ValueError(f"{name} exceeds pinned size")
        digest.update(block)
        if destination is not None:
            destination.write(block)
    if remaining or digest.hexdigest() != expected:
        raise ValueError(f"{name} size or SHA-256 mismatch")


def verify(root: Path) -> None:
    directory = root / "EnotDesk"
    check_type(directory, directory=True)
    if {entry.name for entry in directory.iterdir()} != FILES.keys():
        raise ValueError("Unexpected EnotDesk contents")
    for name in FILES:
        item = directory / name
        check_type(item)
        with item.open("rb") as f:
            checked_copy(f, None, name)


def stage(root: Path, cache: Path | None = None) -> None:
    check_type(root, directory=True)
    target = root / "EnotDesk"
    if target.exists() or target.is_symlink():
        raise FileExistsError("Refusing to overwrite an existing EnotDesk folder")
    # Work in a fresh directory, never extracting arbitrary tar paths.
    with tempfile.TemporaryDirectory(dir=root) as scratch:
        tmp = Path(scratch) / "EnotDesk"
        tmp.mkdir()
        for name, url in URLS.items():
            if cache is not None:
                check_type(cache / name)
            source = (cache / name).open("rb") if cache is not None else build_opener(GitHubOnly).open(url, timeout=120)
            with source, (tmp / name).open("xb") as out:
                checked_copy(source, out, name)
        with tarfile.open(tmp / SOURCE, "r:gz") as tar:
            info = tar.getmember(f"enotdesk-{REVISION}/LICENSE")
            if not info.isfile() or info.size != FILES["LICENSE"][0]:
                raise ValueError("Missing or invalid EnotDesk license")
            with tar.extractfile(info) as license_file, (tmp / "LICENSE").open("xb") as out:
                checked_copy(license_file, out, "LICENSE")
        notice = (HERE / "notices/EnotDesk.txt").read_bytes().replace(b"\r\n", b"\n")
        with io.BytesIO(notice) as src, (tmp / "NOTICE.txt").open("xb") as out:
            checked_copy(src, out, "NOTICE.txt")
        verify(tmp.parent)
        tmp.rename(target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--cache", type=Path)
    parser.add_argument("--verify", action="store_true")
    args = parser.parse_args()
    if args.verify:
        verify(args.root)
    else:
        stage(args.root, args.cache)
    print(f"Verified the EnotDesk {VERSION} portable application, licence, source and notice")
