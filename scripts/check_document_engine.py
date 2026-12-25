"""Measure real cold extraction on fresh synthetic files, without preview or OCR caches."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time


def measure(worker: Path, runtime: Path, samples: list[Path], folder: Path) -> tuple[list[float], list[dict]]:
    values, results = [], []
    env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "SCANDOCUMENT_RESOURCE_ROOT": str(runtime.resolve())}
    for path in samples:
        config = folder / "request.json"
        config.write_text(json.dumps({"inputPath": str(path.resolve()), "protocolVersion": 2, "searchOcr": True}), encoding="utf-8")
        start = time.monotonic()
        result = subprocess.run([str(worker.resolve()), "extract", "--config", str(config.resolve())], cwd=folder,
                                env=env, capture_output=True, timeout=180, check=True)
        values.append(round(time.monotonic() - start, 3))
        data = json.loads(result.stdout.splitlines()[-1])
        if (data.get("type") != "extraction" or data.get("unchanged") or
                data.get("sha256") != hashlib.sha256(path.read_bytes()).hexdigest() or
                not data.get("extractedText", "").strip() or not data.get("fragments")):
            raise ValueError(f"Incomplete extraction for {path.name}")
        results.append(data)
    return values, results


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--worker", type=Path, required=True)
    parser.add_argument("--runtime", type=Path, required=True)
    args = parser.parse_args()
    engine = args.runtime / "resources/engine" / ("sbk-document-engine.exe" if os.name == "nt" else "sbk-document-engine")
    fixtures = Path(__file__).resolve().parents[1] / "scanner-worker/tests/fixtures"
    with tempfile.TemporaryDirectory(prefix="sbk-engine-") as directory:
        root = Path(directory)
        samples = [fixtures / "simple.pdf", fixtures / "simple.docx"]
        times, fresh = measure(engine, args.runtime, samples, root)
        baseline, old = measure(args.worker, args.runtime, samples, root)
        if fresh != old:
            raise ValueError("Text or document metadata changed between worker layouts")
        print("SBK_EXTRACTION_SECONDS", json.dumps({"formats": ["pdf", "docx"], "installed": times,
                                                    "onefile": baseline, "sameResult": True}), flush=True)


if __name__ == "__main__":
    main()
