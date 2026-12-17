"""Build a tiny packaging fixture, never a distributable application."""
import io
from pathlib import Path
import re
import sys
import tarfile

import zstandard

source = Path(__file__).resolve().parents[1] / "windows-installer-helper/src/main.rs"
required = source.read_text(encoding="utf-8").split("const REQUIRED_FILES:", 1)[1].split("];", 1)[0]
files = dict.fromkeys(re.findall(r'"([^"]+)"', required), b"SBK installer test fixture\n")
# Exercise an actual deep LibreOffice resource directory. Separate file contents
# let the upgrade test detect a stale, missing or incorrectly moved translation.
messages = "scanner-runtime/resources/office/windows/program/resource/as/LC_MESSAGES"
files[f"{messages}/sc.mo"] = b"updated spreadsheet strings\n"
files[f"{messages}/sw.mo"] = b"new word processor strings\n"
with Path(sys.argv[1]).open("wb") as target:
    with zstandard.ZstdCompressor().stream_writer(target) as compressed:
        with tarfile.open(fileobj=compressed, mode="w|") as archive:
            for name, data in files.items():
                entry = tarfile.TarInfo(name)
                entry.size = len(data)
                archive.addfile(entry, io.BytesIO(data))
