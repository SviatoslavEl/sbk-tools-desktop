import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

import pytest
from pypdf import PdfReader, PdfWriter

from scandocument.pdf_engine import write_atomic
from scandocument.tempfiles import SecureWorkspace


def test_merge_abrupt_exit_cleanup_and_retry_preserve_other_files(tmp_path):
    sources = {}
    for width in (200, 400):
        source = tmp_path / f"{width}.pdf"
        writer = PdfWriter()
        writer.add_blank_page(width=width, height=300)
        writer.write(source)
        sources[str(source)] = source.read_bytes()
    output = tmp_path / "выход.pdf"
    output.write_bytes(b"previous output")
    foreign = tmp_path / ".выход.pdf.scandocument-part"
    foreign.write_bytes(b"another program")
    config = tmp_path / "merge.json"
    config.write_text(json.dumps({
        "protocolVersion": 2, "inputPaths": list(sources), "outputPath": str(output),
        "preset": "Оригинал", "settings": {"dpi": 72},
    }), encoding="utf-8")
    receipt = tmp_path / "receipt"
    env = dict(os.environ, TMPDIR=str(tmp_path), TMP=str(tmp_path), TEMP=str(tmp_path),
               PYTHONPATH=str(Path(__file__).resolve().parents[1] / "src"),
               SCANDOCUMENT_PART_RECEIPT=str(receipt))
    # Stop only the test child, just before it publishes the real merged PDF.
    interrupt = """
import json, os, sys
from pathlib import Path
from scandocument.worker_cli import main
output = Path(json.loads(Path(sys.argv[-1]).read_text(encoding="utf-8"))["outputPath"]).resolve()
replace = Path.replace
def cancel(self, destination):
    if destination == output:
        os._exit(73)
    return replace(self, destination)
Path.replace = cancel
sys.exit(main())
"""
    args = ["merge", "--config", str(config)]
    stopped = subprocess.run([sys.executable, "-B", "-c", interrupt, *args], env=env, timeout=30)
    assert stopped.returncode == 73
    assert output.read_bytes() == b"previous output"
    assert foreign.read_bytes() == b"another program"
    journal_dir = tmp_path / "ScanDocument-private"
    journal, = journal_dir.glob("PendingOutput-*.journal")
    identity = journal.stem.removeprefix("PendingOutput-")
    assert identity in receipt.read_text(encoding="ascii").splitlines()
    part = tmp_path / f".{output.name}.scandocument-{identity}.part"
    assert Path(journal.read_text(encoding="utf-8")) == part.resolve()
    assert part.read_bytes().startswith(b"%PDF-")

    subprocess.run([sys.executable, "-B", "-m", "scandocument.worker_cli", *args],
                   env=env, timeout=30, check=True)
    assert not list(tmp_path.glob("*.part"))
    assert not list(journal_dir.glob("*.journal"))
    assert foreign.read_bytes() == b"another program"
    assert all(Path(path).read_bytes() == data for path, data in sources.items())
    assert [int(page.mediabox.width) for page in PdfReader(output).pages] == [200, 400]


def test_write_atomic_exclusive_creation_keeps_collision(tmp_path, monkeypatch):
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    monkeypatch.delenv("SCANDOCUMENT_PART_RECEIPT", raising=False)
    output = tmp_path / "output.pdf"
    part, journal = SecureWorkspace.register_output_part(output)
    part.write_bytes(b"unrelated file")
    monkeypatch.setattr(SecureWorkspace, "register_output_part", lambda path: (part, journal))
    with pytest.raises(FileExistsError):
        write_atomic(PdfWriter(), output)
    assert not output.exists()
    assert not journal.exists()
    assert part.read_bytes() == b"unrelated file"


def test_write_atomic_interrupted_stream_is_cleaned_immediately(tmp_path, monkeypatch):
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    monkeypatch.delenv("SCANDOCUMENT_PART_RECEIPT", raising=False)
    output = tmp_path / "output.pdf"
    output.write_bytes(b"previous output")
    writer = PdfWriter()

    def interrupt(stream):
        stream.write(b"%PDF-")
        raise InterruptedError

    monkeypatch.setattr(writer, "write", interrupt)
    with pytest.raises(InterruptedError):
        write_atomic(writer, output)
    assert output.read_bytes() == b"previous output"
    assert not list(tmp_path.glob("*.part"))
    assert not list(SecureWorkspace.base_dir().glob("*.journal"))
