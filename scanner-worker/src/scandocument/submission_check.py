"""Read an outgoing package locally and report traceable discrepancies."""

from __future__ import annotations

import os
import re
import shutil
import stat
import unicodedata
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from decimal import Decimal, InvalidOperation
from pathlib import Path, PurePosixPath
from zipfile import ZipFile

from scandocument.extraction import _snapshot_source, extract_document
from scandocument.rebid_workbook import VAT_RATES, money_minor
from scandocument.tempfiles import SecureWorkspace


MAX_FILES = 250
MAX_FILE = 100 * 1024 * 1024
MAX_PACKAGE = 500 * 1024 * 1024
FORMATS = {".docx", ".pdf", ".xlsx"}
TOTAL = re.compile(
    r"^(?:итог(?:о|овая (?:сумма|цена|стоимость))?|всего|общая (?:цена|стоимость|сумма)|"
    r"цена(?: (?:предложения|договора))?|стоимость|сумма)\s*[(,]?\s*"
    r"(?:к оплате|с (?:уч[её]том )?ндс|включая ндс|без ндс)(?:\s*\(?\d{1,2}\s*%\)?)?\)?"
    r"(?:\s*[,()]?\s*(?:руб\.?|₽|rub|\(руб\.?(?:лей)?\)))?\s*[:=]?\s*", re.I,
)
PAYABLE = re.compile(r"^(?:к оплате|итого|всего к оплате|цена предложения|итоговая цена)\s*(?:[:=]\s*|\t+|$)", re.I)
OFFER_NAME = re.compile(r"(?<![а-яa-z])(?:кп|коммерческ\w* предложени\w*|ценов\w*|форма|смета|спецификаци\w*|расч[её]т)(?![а-яa-z])", re.I)
RATE = re.compile(r"(\d{1,2})\s*%")
RATE_LABEL = re.compile(r"^ставка ндс\s*(?:[,()]?\s*%\)?)?\s*[:=]?\s*", re.I)
RATE_NUMBER = re.compile(r"(\d{1,3}(?:[.,]\d{1,6})?)\s*(%?)")
VAT = re.compile(r"^(?:в т\.?\s*ч\.?\s*|в том числе\s+|сумма\s+)?ндс(?:\s*\(?\d{1,2}\s*%\)?)?(?:\s*[,()]?\s*(?:руб\.?|₽))?\s*[:=]?\s*", re.I)
CUSTOMER = re.compile(r"^(?:наименование заказчика|заказчик|покупатель|получатель)\s*(?:[:=]\s*|\t+|$)", re.I)
NUMBER = re.compile(r"^(?:реестровый номер закупки|номер закупки|закупка\s*№)\s*(?:[:=№]\s*)?", re.I)
AMOUNT = re.compile(r"^\s*(\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d{1,14})(?:[.,](\d{1,6}))?(?:\s*(?:₽|руб(?:лей|\.)?|RUB))?\s*$", re.I)
INTERNAL_NAMES = re.compile(r"\b(?:себестоимост\w*|маржинальност\w*|внутренн\w*\s+(?:цен\w*|расч[её]т\w*|затрат\w*|данн\w*)|коммерческая тайна)\b", re.I)


def normalized(value: str) -> str:
    return " ".join(re.findall(r"[^\W_]+", unicodedata.normalize("NFKC", value).casefold().replace("ё", "е")))


def normalized_company(value: str) -> str:
    words = normalized(value)
    return re.sub(r"\b(?:публичное акционерное общество|акционерное общество|общество с ограниченной ответственностью)\b",
                  lambda match: {"публичное акционерное общество": "пао", "акционерное общество": "ао",
                                 "общество с ограниченной ответственностью": "ооо"}[match[0]], words)


def part_name(value: str) -> PurePosixPath:
    parts = value.split("/")
    if any(not part or part in {".", ".."} or "\\" in part or ":" in part or len(part) > 255 for part in parts):
        raise ValueError("Имя файла в пакете содержит недопустимый путь.")
    return PurePosixPath(value)


def is_link(metadata: os.stat_result) -> bool:
    return stat.S_ISLNK(metadata.st_mode) or bool(
        getattr(metadata, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
    )


@contextmanager
def package_files(source: Path, workspace: Path) -> Iterator[tuple[list[str], Callable[[str], Path]]]:
    if source.is_dir():
        originals = {}
        total = 0
        entries = 0
        pending = [source]
        while pending:
            parent = pending.pop()
            for entry in parent.iterdir():
                entries += 1
                if entries > MAX_FILES * 4:
                    raise ValueError("Слишком много элементов. Выберите папку только с файлами заявки.")
                metadata = entry.lstat()
                name = entry.relative_to(source).as_posix()
                if is_link(metadata):
                    raise ValueError(f"Пакет содержит ссылку «{name}». Включите сам файл вместо ссылки.")
                if stat.S_ISDIR(metadata.st_mode):
                    pending.append(entry)
                elif stat.S_ISREG(metadata.st_mode):
                    total += metadata.st_size
                    originals[name] = entry
                else:
                    raise ValueError(f"«{name}» не является обычным файлом.")
                if len(originals) > MAX_FILES or total > MAX_PACKAGE:
                    raise ValueError("За один раз можно проверить до 250 файлов и 500 МБ.")
        yield sorted(originals), originals.__getitem__
        return
    if source.suffix.lower() != ".zip" or not source.is_file() or source.stat().st_size > MAX_PACKAGE:
        raise ValueError("Выберите папку или ZIP до 500 МБ.")
    with ZipFile(source) as archive:
        if len(archive.infolist()) > MAX_FILES * 4:
            raise ValueError("Слишком много элементов внутри ZIP.")
        names = {}
        total = 0
        for member in archive.infolist():
            if member.is_dir():
                continue
            name = part_name(member.filename).as_posix()
            if name in names or stat.S_ISLNK(member.external_attr >> 16) or member.flag_bits & 1:
                raise ValueError("ZIP содержит повторяющиеся имена, ссылки или зашифрованные файлы.")
            names[name] = member
            total += member.file_size
            if len(names) > MAX_FILES or total > MAX_PACKAGE:
                raise ValueError("За один раз можно проверить до 250 файлов и 500 МБ после распаковки.")
        def materialize(name: str) -> Path:
            # Only our generated name is used on disk, regardless of the archive path.
            local_file = workspace / ("document" + PurePosixPath(name).suffix.lower())
            with local_file.open("wb") as output, archive.open(names[name]) as original:
                shutil.copyfileobj(original, output)
            return local_file
        yield sorted(names), materialize


def money_from(value: str) -> int | None:
    match = AMOUNT.fullmatch(value)
    if match is None or (match[2] and match[2][2:].strip("0")):
        return None
    whole = re.sub(r"\s+", "", match[1])
    try:
        return money_minor(Decimal(whole + "." + (match[2] or "0")))
    except InvalidOperation:
        return None


def lines(fragment: dict):
    cells = fragment.get("cells")
    if cells is not None:
        for index, cell in enumerate(cells):
            text = cell["text"].strip()
            if text:
                # Do not skip a missing formula value and accidentally check a later amount instead.
                following = next((item for item in cells[index + 1:] if item["text"].strip() or item["hasFormula"]), None)
                yield text, following, f"Лист «{fragment['sheet']}», {cell['reference']}"
    elif fragment.get("structure", {}).get("kind") == "table-row":
        # A VAT rate inside an item description and the quantity in the next
        # cell are not a VAT amount. Keep multi-line cells separate.
        values = [cell["text"].strip() for cell in fragment["structure"]["cells"]]
        for index, value in enumerate(values):
            following = values[index + 1] if index + 1 < len(values) else ""
            if "\n" not in value and "\n" not in following and following and any(
                pattern.fullmatch(value) for pattern in (TOTAL, PAYABLE, VAT, RATE_LABEL, CUSTOMER, NUMBER)
            ):
                yield value + "\t" + following, None, fragment["locator"]
            else:
                for line in value.splitlines():
                    yield line.strip(), None, fragment["locator"]
    elif not fragment.get("pdfGrid"):
        for line in fragment["text"].splitlines():
            yield line.strip(), None, fragment["locator"]


def check_submission(source: Path, config: dict, progress: Callable[[str, int, int], None]) -> dict:
    price = config.get("priceMinor")
    rate = config.get("vatRate")
    customer = config.get("customer", "")
    number = config.get("number", "")
    required = config.get("required")
    if (type(price) is not int or not 0 < price < 10 ** 15 or type(rate) is not int or rate not in VAT_RATES
            or not isinstance(customer, str) or not customer.strip() or len(customer) > 500
            or not isinstance(number, str) or len(number) > 200
            or not isinstance(required, list) or len(required) > MAX_FILES
            or any(not isinstance(entry, dict) or not isinstance(entry.get("title"), str)
                   or not isinstance(entry.get("file"), str) or len(entry["file"]) > 1_000
                   or len(entry["title"]) > 1_000 for entry in required)):
        raise ValueError("Проверьте утверждённую цену, НДС, название заказчика и список приложений.")
    net = money_minor(Decimal(price) / (100 + rate))
    levels = {"error": [], "warning": [], "review": []}
    seen = set()
    checks = {key: 0 for key in ("price", "vat", "customer", "number", "required")}
    omitted = 0
    coverage_by_file = []
    checked_documents = []

    def report(level: str, message: str, file: str = "", location: str = "") -> None:
        nonlocal omitted
        key = (level, file, location, message)
        if key in seen:
            return
        if len(levels[level]) < 500:
            seen.add(key)
            levels[level].append({"level": level, "file": file, "location": location, "message": message})
        else:
            omitted += 1

    with SecureWorkspace() as workspace, package_files(source, workspace) as (names, materialize):
        if not names:
            raise ValueError("В выбранном комплекте нет файлов.")
        name_index = {}
        parsed = 0
        for name in names:
            for key in {name.casefold(), PurePosixPath(name).name.casefold()}:
                name_index.setdefault(key, []).append(name)
        for entry in required:
            title, expected = entry["title"], entry["file"].strip().replace("\\", "/")
            if not expected:
                report("review", f"Укажите имя файла для обязательного приложения «{title}».")
                continue
            matches = name_index.get(expected.casefold(), [])
            if len(matches) == 1:
                checks["required"] += 1
            elif matches:
                report("review", f"В пакете несколько файлов для «{title}». Укажите путь внутри пакета.")
            else:
                report("error", f"Нет обязательного приложения «{title}». Ожидался файл «{expected}».")
        for index, name in enumerate(names, 1):
            progress("Проверяем файлы заявки", index, len(names))
            if PurePosixPath(name).suffix.lower() not in FORMATS:
                report("review", "Файл учтён в комплекте. Его содержимое нужно проверить вручную.", name)
                continue
            try:
                path = materialize(name)
                if path.stat().st_size > MAX_FILE:
                    raise ValueError("Размер файла превышает 100 МБ.")
                extraction = extract_document(path, include_hidden_sheets=True)
            except Exception as exc:
                report("review", f"Файл требует ручной проверки. {str(exc)[:200]}", name)
                continue
            parsed += 1
            checked_documents.append({"name": name, "sha256": extraction["sha256"]})
            verified = {"name": name, "gross": 0, "net": 0, "vat": 0, "customer": 0, "number": 0}
            coverage_by_file.append(verified)
            financial = bool(OFFER_NAME.search(PurePosixPath(name).stem))
            unresolved = set()
            if not extraction["coverage"]["complete"]:
                coverage = extraction["coverage"]
                pages = sorted(set(coverage["pagesWithoutText"] + coverage["pagesWithImages"]))
                location = "Страницы " + ", ".join(str(page) for page in pages[:20]) if pages else ""
                report("review", "Извлечение данных неполное. Проверьте изображение или значения формул вручную.", name, location)
            for sheet in extraction["sheets"]:
                if sheet["state"] != "visible":
                    report("warning", "Скрытый лист будет доступен получателю Excel.", name, f"Лист «{sheet['name']}»")
            for fragment in extraction["fragments"]:
                for text, following, location in lines(fragment):
                    if fragment.get("sheetState") in {"hidden", "veryHidden"}:
                        if INTERNAL_NAMES.search(text):
                            report("error", "На скрытом листе найдена пометка о внутренних данных.", name, location)
                        continue
                    text = re.sub(r"[^\S\t]+", " ", text)
                    suffix = following["text"].strip() if following is not None else ""
                    if rate_label := RATE_LABEL.match(text):
                        financial = True
                        raw = text[rate_label.end():].strip()
                        cell = following if not raw else None
                        at = f"Лист «{fragment['sheet']}», {cell['reference']}" if cell is not None else location
                        if cell is not None and cell["valueType"] in {"number", "percentage"}:
                            raw = cell["rawValue"]
                        if rate_value := RATE_NUMBER.fullmatch(raw or suffix):
                            observed = Decimal(rate_value[1].replace(",", "."))
                            if (cell is not None and cell["valueType"] == "percentage") or (not rate_value[2] and 0 < observed < 1):
                                observed *= 100
                            if observed != rate:
                                report("error", f"Ставка НДС {observed:f}%, ожидается {rate}%.", name, at)
                        else:
                            report("review", "Не удалось проверить ставку НДС.", name, at)
                        continue
                    match = TOTAL.match(text) or PAYABLE.match(text)
                    label = "Цена без НДС" if match and "без ндс" in match[0].lower() else "Цена с НДС"
                    key, expected = "price", net if label == "Цена без НДС" else price
                    if match is None:
                        match = VAT.match(text)
                        label, key, expected = "Сумма НДС", "vat", price - net
                    if match is not None:
                        financial = True
                        metric = "vat" if key == "vat" else "net" if label == "Цена без НДС" else "gross"
                        if rate_match := RATE.search(match[0]):
                            if int(rate_match[1]) != rate:
                                report("error", f"Ставка НДС {rate_match[1]}%, ожидается {rate}%.", name, location)
                        remainder = text[match.end():].strip()
                        if key == "vat" and rate_match and not remainder and following is None and not match[0].endswith((":", "=")):
                            # A standalone rate is common on line items. The
                            # whole document still requires a VAT total.
                            continue
                        used_cell = not remainder and following is not None
                        value_location = f"Лист «{fragment['sheet']}», {following['reference']}" if used_cell else location
                        amount = money_from(following["rawValue"] if used_cell and following["valueType"] in {"number", "currency"}
                                            else (remainder or suffix))
                        if amount is not None:
                            checks[key] += 1
                            verified[metric] += 1
                            if amount != expected:
                                qualification = " Сохранённое значение формулы Excel." if used_cell and following["hasFormula"] else ""
                                report("error", f"{label}: {Decimal(amount) / 100:.2f} ₽, ожидается {Decimal(expected) / 100:.2f} ₽.{qualification}",
                                       name, value_location)
                            elif used_cell and following["hasFormula"]:
                                report("review", f"{label} совпадает по сохранённому значению. Проверьте пересчёт в Excel.", name,
                                       value_location)
                        else:
                            unresolved.add(metric)
                            report("review", f"{label} не проверена. Проверьте значение и точность суммы до копейки.", name, value_location)
                        continue
                    identifier = CUSTOMER.match(text)
                    if identifier:
                        actual = (text[identifier.end():].strip() or suffix).partition(" · ")[0][:200]
                        if normalized_company(actual):
                            checks["customer"] += 1
                            verified["customer"] += 1
                            if normalized_company(actual) != normalized_company(customer):
                                report("error", f"Указан заказчик «{actual}», ожидается «{customer}».", name, location)
                    elif number and (identifier := NUMBER.match(text)):
                        actual = (text[identifier.end():].strip() or suffix)[:200]
                        if normalized(actual):
                            checks["number"] += 1
                            verified["number"] += 1
                            if normalized(actual) != normalized(number):
                                report("error", f"Указан номер закупки «{actual}», ожидается «{number}».", name, location)
            # A matching price in one document is no evidence about the other files.
            if financial:
                missing = []
                if not verified["gross"] and not (rate == 0 and verified["net"]) and "gross" not in unresolved:
                    missing.append("итоговую цену с НДС" if rate else "итоговую цену")
                if rate and not verified["vat"] and "vat" not in unresolved:
                    missing.append("сумму НДС")
                if not verified["customer"]:
                    missing.append("заказчика")
                if number and not verified["number"]:
                    missing.append("номер закупки")
                if missing:
                    report("review", "В файле не удалось однозначно найти " + ", ".join(missing) + ".", name)
        if not any(row["gross"] or (not rate and row["net"]) for row in coverage_by_file):
            report("review", "Итоговую цену не удалось проверить ни в одном файле комплекта.")
        # Keep discrepancies ahead of manual review notices even for a long checklist.
        findings = levels["error"] + levels["warning"] + levels["review"]
        omitted += max(0, len(findings) - 500)
        findings = findings[:500]
        if omitted:
            findings.append({"level": "review", "file": "", "location": "", "message": f"Дополнительных замечаний: {omitted}."})
    return {"fileCount": len(names), "parsedCount": parsed, "checks": checks, "findings": findings,
            "documents": checked_documents, "documentChecks": coverage_by_file}


def capture_submission(source: Path, directory: Path, selected: object, progress: Callable[[str, int, int], None]) -> dict:
    """Reopen selected entries, stage their verified bytes and extract their new source anchors."""
    if (not isinstance(selected, list) or not 1 <= len(selected) <= 2
            or any(not isinstance(entry, dict) or not isinstance(entry.get("name"), str)
                   or not isinstance(entry.get("sha256"), str) or not re.fullmatch(r"[a-f0-9]{64}", entry["sha256"])
                   for entry in selected)
            or len({entry["name"] for entry in selected}) != len(selected)):
        raise ValueError("Выберите два разных файла для КП и ТП или только КП.")
    if not directory.is_absolute() or not directory.is_dir():
        raise ValueError("Не удалось подготовить временную папку для документов.")
    results = []
    with SecureWorkspace() as workspace, package_files(source, workspace) as (names, materialize):
        for index, entry in enumerate(selected):
            name = entry["name"]
            if name not in names:
                raise ValueError(f"Файл «{name}» исчез из комплекта. Проверьте комплект заново.")
            filename = part_name(name).name
            extension = PurePosixPath(filename).suffix.lower()
            if extension not in FORMATS:
                raise ValueError("Поддерживаются PDF, DOCX и XLSX.")
            progress("Фиксируем проверенные документы", index + 1, len(selected))
            path = materialize(name)
            if path.stat().st_size > MAX_FILE:
                raise ValueError(f"Файл «{name}» превышает 100 МБ.")
            snapshot = directory / f"document-{index}{extension}"
            size, _, digest = _snapshot_source(path, snapshot)
            if size > MAX_FILE or digest != entry["sha256"]:
                raise ValueError(f"Файл «{name}» изменился после проверки. Проверьте комплект заново.")
            extraction = extract_document(snapshot)
            if extraction["sha256"] != digest:
                raise ValueError("Временная копия изменилась во время извлечения текста.")
            results.append({key: extraction[key] for key in (
                "sha256", "sizeBytes", "mimeType", "extractedText", "fragments", "warnings", "extractionEngineVersion",
            )} | {"fileName": filename, "packagePath": name})
    return {"documents": results}
