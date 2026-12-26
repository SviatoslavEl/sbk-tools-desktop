"""Private, synthetic upgrade fixture for a disposable Windows runner only."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys


def main(action: str):
    temp = Path(os.environ["RUNNER_TEMP"]).resolve()
    root = Path(os.environ["SBK_TOOLS_WORKSPACE"]).resolve()
    if os.environ.get("GITHUB_ACTIONS") != "true" or root != temp / "qa-upgrade" / "ProductData":
        raise RuntimeError("Only a clean Actions upgrade fixture may be used")
    attachment = root / "staff" / "attachments" / "qa-proof.txt"
    source = "Свидетельство № 001. Учебный набор".encode()
    name = "Учебная карточка обновления"
    record_id = "00000000-0000-4000-8000-000000000075"
    proof = dict(id="qa-proof", category="certificate", type="Сертификат", name="Контрольный документ",
                 seriesNumber="001", issuer="Демо", issuedDate="2026-01-01", expiresDate="2029-01-01",
                 unlimited=False, relativePath="staff/attachments/qa-proof.txt", fileName=attachment.name,
                 sizeBytes=len(source), sha256=hashlib.sha256(source).hexdigest(),
                 mimeType="text/plain", comment="", disclosureBlocked=True)
    job = dict(id="qa-job", legalEntity="Учебная организация", department="Проекты", position="Аналитик",
               engagementType="Трудовой договор", engagementOther="", status="Работает", basisNumber="",
               startDate="", endDate="", isPrimary=True, notes="")
    grade = "Контроль 2" if action in ("update", "restart") else "Контроль 1" if action != "seed" else ""
    payload = dict(fullName=name, birthDate="", role="Аналитик", grade=grade, skills=[], qualification="",
                   primarySpecialization="", additionalSpecializations=[], competencies=[], industries=[],
                   location="", travelReadiness="", organizationalAssignments=[job], basis=job["engagementType"],
                   basisOther="", basisNumber="", startDate="", endDate="", status="Работает", phone="",
                   email="", experienceYears=2, experienceNotes="", availableFrom="", availableTo="",
                   hourlyRate=0, disclosureAllowed=False, documents=[proof], notes="")
    staff = root / "staff" / "data.sqlite3"
    settings = root / "settings" / "data.sqlite3"
    assert staff.is_file() and settings.is_file()
    stamp = "2026-01-01T10:00:00Z"
    if action == "seed":
        attachment.parent.mkdir(exist_ok=True)
        with attachment.open("xb") as file:
            file.write(source)
        with sqlite3.connect(staff) as conn:
            conn.execute("INSERT INTO records(id,title,payload,created_at,updated_at) VALUES (?,?,?,?,?)",
                         (record_id, name, json.dumps(payload, ensure_ascii=False), stamp, stamp))
        with sqlite3.connect(settings) as conn:
            conn.execute("INSERT INTO drafts(key,payload,updated_at) VALUES (?,?,?)",
                         ("qa-upgrade-marker", '{"size":125}', stamp))
    assert attachment.read_bytes() == source
    with sqlite3.connect(staff.as_uri()+"?mode=ro", uri=True) as conn:
        title,body,archived = conn.execute("SELECT title,payload,archived FROM records WHERE id=?", (record_id,)).fetchone()
        data=json.loads(body)
        assert title == name and not archived
        assert data["grade"] == grade, (action, data["grade"],grade)
        assert all(data[k]==v for k,v in payload.items() if k != "documents"), [k for k,v in payload.items() if data.get(k)!=v]
        assert len(data["documents"]) == 1
        assert all(data["documents"][0].get(k)==v for k,v in proof.items())
        if action != "seed":
            assert conn.execute("SELECT COUNT(*) FROM history WHERE record_id=?", (record_id,)).fetchone()[0] >= 1
    with sqlite3.connect(settings.as_uri()+"?mode=ro", uri=True) as conn:
        assert conn.execute("SELECT payload FROM drafts WHERE key='qa-upgrade-marker'").fetchone()[0] == '{"size":125}'
    databases=list(root.glob("*/data.sqlite3"))
    assert len(databases) >= 7
    for db in databases:
        with sqlite3.connect(db.as_uri()+"?mode=ro", uri=True) as conn:
            assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert conn.execute("PRAGMA user_version").fetchone()[0] == 3
    print("PASS",action,"record, certificate, attachment bytes, settings marker and",len(databases),"databases")


if __name__ == "__main__":
    main(sys.argv[1])
