"""Exercise the packaged worker and read back proposal totals for test.98 #18–19."""
import argparse
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path

from docx import Document
from pypdf import PdfReader

ROOT = Path(__file__).resolve().parents[1]
MAIL = """From: qa@example.test
Message-ID: <test-98@example.test>
Subject: Тестовая поставка
Content-Type: text/plain; charset=UTF-8

Заказчик: Тестовый заказчик
Предмет: Тестовая услуга
Срок подачи: 21.01.2030 11:00 МСК
НМЦ: 1.950.000,25 руб.
"""


def verify(output: Path, worker: Path, runtime: Path):
    (output / "test.eml").write_text(MAIL, encoding="utf-8")
    subprocess.run(["node", "node_modules/vite-node/vite-node.mjs", "scripts/check_proposal_price_chain.mjs"],
                   env={**os.environ, "SBK_TEST98_CASES_DIR": str(output)}, check=True, cwd=ROOT, timeout=120)
    inputs = sorted(output.glob("public-*.json"))
    assert len(inputs) == 12
    env = {**os.environ, "SCANDOCUMENT_RESOURCE_ROOT": str(runtime), "PYTHONDONTWRITEBYTECODE": "1"}
    for key in ("PYTHONPATH", "PYTHONHOME", "SCANDOCUMENT_SOFFICE"):
        env.pop(key, None)
    for source in inputs:
        work = output / source.stem
        (work / "assets").mkdir(parents=True)
        document = json.loads(source.read_text(encoding="utf-8"))
        config = output / (source.stem + "-request.json")
        config.write_text(json.dumps({"document": document, "format": "pdf",
                                      "workdir": str(work), "assets": []}), encoding="utf-8")
        process = subprocess.run([str(worker), "proposal", "--config", str(config)], env=env,
                                 capture_output=True, timeout=180, encoding="utf-8")
        result = json.loads(process.stdout.splitlines()[-1])
        assert process.returncode == 0 and result["type"] == "complete", (source.stem, result.get("message"))
        doc = Document(work / "proposal.docx")
        pdf = PdfReader(work / "proposal.pdf")
        texts = {
            "DOCX": " ".join([p.text for p in doc.paragraphs]
                             + [cell.text for table in doc.tables for row in table.rows for cell in row.cells]),
            "PDF": " ".join(p.extract_text() for p in pdf.pages),
        }
        for kind, text in texts.items():
            value = re.sub(r"\s+", "", text)
            assert "Тестоваяуслуга" in value and "Тестовыйзаказчик" in value
            for key in ("netMinor", "vatMinor", "grossMinor"):
                minor = int(document["totals"][key])
                amount = f"{minor // 100},{minor % 100:02d}"
                assert amount in value, (source.stem, kind, key, amount)
            assert "700000" not in value and "1950000" not in value
        print(f"{source.stem} · DOCX and PDF verified", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--worker", type=Path, required=True)
    parser.add_argument("--runtime", type=Path, required=True)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="sbk-test98-price-") as tmp:
        verify(Path(tmp).resolve(), args.worker.resolve(), args.runtime.resolve())


if __name__ == "__main__":
    main()
