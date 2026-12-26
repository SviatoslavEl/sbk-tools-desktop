"""One private registry for the installed Windows UIA procurement test."""
from contextlib import closing
from datetime import datetime, timedelta
import json
import os
from pathlib import Path
import re
import sqlite3
import sys


COUNT = 301
TARGET = 151
SAVED = "Уточнение 151-Б"
MARKER = "Свидетельство № 001. Учебный набор".encode("utf-8")
CRITERIA = (
    ("licenses", "Лицензии и сертификаты", True), ("experience", "Релевантный опыт", False),
    ("team", "Доступность команды", False), ("cooperation", "Субподряд, ГПХ и консорциум", False),
    ("schedule", "Сроки выполнения", True), ("security", "Обеспечения и гарантии", False),
    ("cash-gap", "Кассовый разрыв", True), ("minimum-price", "Минимальная цена", True),
    ("contract", "Договорные риски", False), ("requirements", "Обязательные требования", True),
)


def bid(number):
    # The same search term occurs in three different business fields.
    key = f"00000000-0000-4000-8000-{number:012d}"
    stamp = (datetime(2024, 2, 1) - timedelta(seconds=number)).isoformat() + "Z"
    name = f"Учебная заявка {number:03d}"
    data = dict(
        schemaVersion=2, revision=1, name=name, status="Подготовка",
        customer="Организация Орион" if number == 1 else f"Заказчик {number:03d}",
        subject="Проект Орион" if number == TARGET else "Обследование объекта",
        platform="Площадка Орион" if number == COUNT else "Учебная площадка",
        procedureId=f"Процедура {number:03d}", nmc=0 if number == TARGET else 100000 + number,
        nmcNotRequired=number == TARGET, nmcCurrency="RUB", publishedDate="", questionDeadline="",
        submissionDeadline="2099-01-15", executionStartDate="", executionEndDate="", responsible="",
        requirements=[], calculations=[], experience=[], team=[], licenses=[], documents=[],
        documentVersions=[], partners=[], checklist=[], priceHistory=[], questions=[], contractRisks=[],
        resourcePlan=[], participationScenarios=[], cashFlow=[], result="", notes="",
        goNoGoCriteria=[dict(id=f"{number}-{code}", code=code, title=label, weight=10, blocking=block,
                             status="Не оценено", comment="", source="") for code, label, block in CRITERIA],
        goNoGoDecision=dict(calculated="Решение не принято", confirmed="Решение не принято", author="",
                            decidedAt="", comment="", inputRevision=0, requiresReview=False),
        resultDetails=dict(outcome="Не завершена", initialPrice=0, finalPrice=0, bestKnownPrice=0, reason="",
                           actualCosts=0, actualProfit=0, actualMargin=0, scopeChange="", delaysAndIssues="",
                           forecastDifference="", lessons="", confirmed=False),
    )
    return key, name, data, stamp


def read_only(path):
    return sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)


def seed(db):
    with db:
        for i in range(1, COUNT + 1):
            key, name, data, stamp = bid(i)
            db.execute("INSERT INTO records(id,title,payload,created_at,updated_at) VALUES (?,?,?,?,?)",
                       (key, name, json.dumps(data, ensure_ascii=False), stamp, stamp))


def verify(db, changed):
    assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    rows = {r[0]: r[1:] for r in db.execute(
        "SELECT id,title,payload,archived,created_at,updated_at FROM records ORDER BY updated_at DESC")}
    expected_order = list(range(1, COUNT + 1))
    if changed:
        expected_order.remove(TARGET)
        expected_order.insert(0, TARGET)
    assert list(rows) == [bid(i)[0] for i in expected_order], "Unexpected record count, IDs or order"
    for i in range(1, COUNT + 1):
        key, title, expected, stamp = bid(i)
        actual_title, raw, archived, created, updated = rows[key]
        actual = json.loads(raw)
        assert not archived and actual_title == title and created == stamp, i
        if changed and i == TARGET:
            assert updated != stamp and actual["revision"] > expected["revision"]
            expected.update(procedureId=SAVED, revision=actual["revision"])
            assert actual["nmcNotRequired"] is True and actual["nmc"] == 0
        else:
            assert updated == stamp, i
        assert actual == expected, (i, [k for k in actual.keys() | expected.keys() if actual.get(k) != expected.get(k)])
    history = db.execute("SELECT record_id,action,snapshot,created_at FROM history ORDER BY id").fetchall()
    if changed:
        key, _, previous, _ = bid(TARGET)
        assert len(history) == 1 and history[0][:2] == (key, "updated"), "Expected exactly one edit"
        assert json.loads(history[0][2]) == previous and history[0][3] == rows[key][-1]
    else:
        assert not history, "A rejected save or cancellation wrote to history"


def main(phase):
    if (sys.platform != "win32" or not __debug__ or os.getenv("GITHUB_ACTIONS") != "true" or
            os.getenv("RUNNER_OS") != "Windows" or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted" or
            not re.fullmatch("[0-9a-f]{40}", os.getenv("CANDIDATE_COMMIT", ""))):
        raise RuntimeError("Only a dedicated Windows candidate runner is supported")
    base = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
    original = base / "ProductData"
    source = original / "procurement" / "data.sqlite3"
    marker = original / "staff" / "attachments" / "qa-proof.txt"
    isolated = base / "ProcurementCheck"
    work = isolated / "ProductData"
    profile = isolated / "BrowserProfile"
    target = work / "procurement" / "data.sqlite3"
    if (Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve() != work or
            Path(os.environ["WEBVIEW2_USER_DATA_FOLDER"]).resolve() != profile or
            any(path.resolve() != path for path in (source, marker, target, profile)) or
            marker.read_bytes() != MARKER):
        raise RuntimeError("Expected an isolated procurement workspace and synthetic source")
    with closing(read_only(source)) as src:
        assert src.execute("PRAGMA user_version").fetchone() == (3,)
        for table in ("records", "history"):
            assert src.execute(f"SELECT count(*) FROM {table}").fetchone() == (0,), "Expected empty synthetic registry"
        if phase == "prepare":
            isolated.mkdir(exist_ok=False)
            target.parent.mkdir(parents=True, exist_ok=False)
            profile.mkdir(exist_ok=False)
            with closing(sqlite3.connect(target)) as dst:
                src.backup(dst)
                seed(dst)
                verify(dst, False)
        elif phase in ("cancelled", "saved", "restart"):
            with closing(read_only(target)) as dst:
                verify(dst, phase != "cancelled")
        else:
            raise ValueError("Invalid phase")
    print(f"PASS procurement SQLite {phase}: {COUNT} IDs, payloads, timestamps, order, history, integrity")


if __name__ == "__main__":
    main(sys.argv[1])
