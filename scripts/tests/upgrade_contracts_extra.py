"""Disposable copies of the synthetic contract DB for installed Windows checks."""
from contextlib import closing
import csv
import json
import os
from pathlib import Path
import sqlite3
import sys

DB = Path("contract-experience/data.sqlite3")
CONTROL = "11111111-1111-4111-8111-111111111111"
CASES = ("BenchEditor", "BenchViewer", "KeysEditor", "KeysViewer", "History")
PRIOR = "Начальное задание"
SAVED = "Проверка сохранения QA0001"
PUBLIC = ("performingLegalEntity", "number", "date", "customer", "subject",
          "amount", "currency", "startDate", "endDate")


def key(index):
    return f"60000000-0000-4000-8000-{index:012d}"


def read_db(path):
    return sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)


def read_rows(db):
    return {i: (title, json.loads(data), flag) for i, title, data, flag in
            db.execute("SELECT id,title,payload,archived FROM records")}


def history(db, record):
    return [(action, json.loads(payload) if payload else None) for action, payload in
            db.execute("SELECT action,snapshot FROM history WHERE record_id=? ORDER BY id", (record,))]


def fixture(source, count):
    result = read_rows(source)
    assert set(result) == {CONTROL}
    _, original, archived = result[CONTROL]
    assert not archived and original["number"] == "00042" and not original["documents"]
    assert original["amount"] == 100000 and original["paidAmount"] == 15000
    assert original["customer"] == "АО «Пример»" and original["payments"]["versions"]
    assert all(original[flag] is True for flag in (
        "disclosureAllowed", "discloseCustomer", "discloseNumber", "discloseSubject", "discloseAmount"))
    template = dict(original, paymentStatus="Ожидается", paidAmount=0, paymentActualDate="",
                    paymentPlannedDate="", actsStatus="Не указано", responsible="Учебный отдел")
    template.pop("payments")
    for i in range(1, count):
        number = f"QA{i:04d}"
        payload = dict(template, number=number, amount=100000+i, subject=f"Задание {i:04d}")
        result[key(i)] = (number + " \u2014 " + payload["customer"], payload, 0)
    return result


def prepare(source, path, rows, case):
    path.parent.mkdir(parents=True, exist_ok=False)
    # Do not open the original for writing or copy any lock/profile files.
    with closing(sqlite3.connect(":memory:")) as replica, closing(sqlite3.connect(path)) as target:
        source.backup(replica)
        replica.backup(target)
        with target:
            for i in range(1, len(rows)):
                title, payload, _ = rows[key(i)]
                stamp = f"2026-02-01T10:{(1000-i)//60:02d}:{(1000-i)%60:02d}Z"
                target.execute("INSERT INTO records(id,title,payload,created_at,updated_at) VALUES (?,?,?,?,?)",
                               (key(i), title, json.dumps(payload, ensure_ascii=False), stamp, stamp))
            if case == "History":
                previous = dict(rows[key(1)][1], subject=PRIOR)
                target.execute("INSERT INTO history(record_id,action,snapshot,created_at) VALUES (?,'updated',?,?)",
                               (key(1), json.dumps(previous, ensure_ascii=False), "2026-02-01T10:16:39Z"))


def verify_csv(path, rows):
    assert path.is_file() and path.resolve() == path
    with path.open(encoding="utf-8-sig", newline="") as stream:
        header, *body = csv.reader(stream, delimiter=";")
    assert header == ["Юрлицо-исполнитель", "Номер", "Дата", "Заказчик", "Предмет",
                      "Сумма", "Валюта", "Начало", "Окончание"]
    assert len(body) == len(rows) == 1001
    assert sorted(body) == sorted([[str(payload[field]) for field in PUBLIC] for _, payload, _ in rows.values()])


def verify(source, path, expected, case, stage, output):
    with closing(read_db(path)) as db:
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        actual = read_rows(db)
        assert set(actual) == set(expected)
        for record in expected.keys() - {key(1)}:
            assert actual[record] == expected[record], record
        assert history(db, CONTROL) == history(source, CONTROL)
        query = "SELECT * FROM history WHERE record_id<>? AND record_id NOT LIKE 'company:%' ORDER BY id"
        assert db.execute(query, (key(1),)).fetchall() == source.execute(query, (key(1),)).fetchall()
        for name in ("payments-ledger-v1", "company-directory-v1"):
            query = "SELECT payload FROM drafts WHERE key=?"
            before = json.loads(source.execute(query, (name,)).fetchone()[0])
            after = json.loads(db.execute(query, (name,)).fetchone()[0])
            assert before == after, name
        title, payload, _ = expected[key(1)]
        events = history(db, key(1))
        if case == "History":
            prior = dict(payload, subject=PRIOR)
            assert events[0] == ("updated", prior)
            if stage != "prepare":
                assert events[1] == ("version-restored", payload)
                assert [e[0] for e in events] == ["updated", "version-restored", "archived", "restored"]
                assert actual[key(1)] == (title, prior, 0)
                return
            assert len(events) == 1
        elif case == "BenchEditor" and stage == "verify":
            assert events == [("updated", payload)]
            current_title, saved, flag = actual[key(1)]
            assert current_title == title and not flag
            for field in (*PUBLIC, "customerCompanyId", "performingLegalEntityId", "documents"):
                assert saved[field] == (SAVED if field == "subject" else payload[field]), field
            verify_csv(output, actual)
            return
        else:
            assert not events
        assert actual[key(1)] == expected[key(1)]


def main(phase, case, stage):
    if (sys.platform != "win32" or not __debug__ or os.getenv("GITHUB_ACTIONS") != "true" or
            os.getenv("RUNNER_OS") != "Windows" or os.getenv("RUNNER_ENVIRONMENT") != "github-hosted"):
        raise RuntimeError("Only a hosted Windows upgrade job may run this fixture")
    assert phase in ("Original", "Update") and case in CASES and stage in ("prepare", "verify")
    assert phase == "Update" or case.startswith("Bench")
    base = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True) / "qa-upgrade"
    proof = base / "ProductData/staff/attachments/qa-proof.txt"
    src = base / "ProductData" / DB
    folder = base / "ContractsExtra" / phase
    home = folder / case
    root = home / "ProductData"
    path = root / DB
    out = folder / "Out/registry.csv"
    for p in (src, proof, home, path, out, home / "BrowserProfile"):
        assert p.resolve() == p
    assert Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve() == root
    assert Path(os.environ["WEBVIEW2_USER_DATA_FOLDER"]).resolve() == home / "BrowserProfile"
    assert proof.read_text(encoding="utf-8") == "Свидетельство № 001. Учебный набор"
    with closing(read_db(src)) as source:
        rows = fixture(source, 1001 if case.startswith("Bench") else 2)
        if stage == "prepare":
            assert not home.exists()
            prepare(source, path, rows, case)
            if case == "BenchEditor":
                out.parent.mkdir(exist_ok=False)
        verify(source, path, rows, case, stage, out)
    print(f"PASS contracts {phase} {case} {stage} rows={len(rows)} integrity, control, parties, payments and history")
    if stage == "verify" and case == "BenchEditor":
        print("PASS contract CSV readback: 1001 distinct rows, all nine fields and the edited subject")


if __name__ == "__main__":
    main(*sys.argv[1:])
