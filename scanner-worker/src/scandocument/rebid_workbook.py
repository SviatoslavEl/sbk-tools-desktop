"""Fill an OOXML workbook while retaining the customer's workbook parts."""

from __future__ import annotations

import posixpath
import re
import shutil
from collections.abc import Callable
from contextlib import ExitStack
from copy import copy
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path
from zipfile import ZipFile

from lxml import etree

from scandocument.extraction import (
    MAX_ZIP_UNPACKED_BYTES, NS_MAIN, NS_PACKAGE_REL, NS_REL, _column, _snapshot_source, _xlsx, _xml,
)
from scandocument.file_conversion import publish_new_file, stage_output
from scandocument.office_engine import run_office_conversion
from scandocument.resources import find_soffice
from scandocument.tempfiles import SecureWorkspace


NS = f"{{{NS_MAIN}}}"
ADDRESS = re.compile(r"[A-Z]{1,3}[1-9][0-9]{0,6}")
MAX_TEMPLATE_BYTES = 30 * 1024 * 1024
VAT_RATES = (0, 5, 7, 10, 11, 20, 22)
EXTERNAL_FORMULA = re.compile(
    r"\b(?:DDE|RTD|WEBSERVICE|IMAGE|STOCKHISTORY|REGISTER\.ID|CALL|EXEC|IMPORTDATA)\s*\(|\|[^!]{1,255}!",
    re.IGNORECASE,
)


def checked_archive(archive: ZipFile) -> None:
    entries = archive.infolist()
    if (len(entries) > 10_000 or len(set(archive.namelist())) != len(entries)
            or sum(entry.file_size for entry in entries) > MAX_ZIP_UNPACKED_BYTES):
        raise ValueError("Книга слишком велика или содержит повторяющиеся части.")
    blocked = ("xl/externallinks/", "xl/querytables/", "xl/embeddings/", "xl/activex/", "_xmlsignatures/")
    for entry in entries:
        name = entry.filename
        lowered = name.lower()
        if (lowered.startswith(blocked) or "vbaproject" in lowered or lowered == "xl/connections.xml"
                or entry.flag_bits & 1):
            raise ValueError("Для заполнения нужна книга XLSX без макросов, подключений, встроенных файлов и цифровой подписи.")
        if name.endswith(".rels"):
            relations = _xml(archive, name)
            for relation in relations:
                if relation.get("TargetMode", "").lower() == "external" and not relation.get("Type", "").endswith("/hyperlink"):
                    raise ValueError("Книга использует внешние данные. Подготовьте автономную форму XLSX.")


def sheet_parts(archive: ZipFile) -> tuple[etree._Element, dict[str, str]]:
    workbook = _xml(archive, "xl/workbook.xml")
    relations = _xml(archive, "xl/_rels/workbook.xml.rels")
    targets = {
        relation.get("Id"): relation.get("Target", "")
        for relation in relations.findall(f"{{{NS_PACKAGE_REL}}}Relationship")
        if relation.get("Type", "").endswith("/worksheet")
    }
    paths = {}
    for sheet in workbook.findall(f"{NS}sheets/{NS}sheet"):
        target = targets.get(sheet.get(f"{{{NS_REL}}}id"))
        if target:
            path = posixpath.normpath(target.lstrip("/") if target.startswith("/") else "xl/" + target)
            name = sheet.get("name")
            if not name or name in paths or not path.startswith("xl/") or path not in archive.namelist():
                raise ValueError("В книге повреждён список листов.")
            paths[name] = path
    if not paths or len(set(paths.values())) != len(paths):
        raise ValueError("В книге отсутствуют рабочие листы или их ссылки повторяются.")
    return workbook, paths


def snapshot_template(source: Path, snapshot: Path) -> str:
    if source.suffix.lower() != ".xlsx" or source.stat().st_size > MAX_TEMPLATE_BYTES:
        raise ValueError("Выберите форму XLSX размером до 30 МБ.")
    size, magic, digest = _snapshot_source(source, snapshot)
    if size > MAX_TEMPLATE_BYTES or not magic.startswith(b"PK\x03\x04"):
        raise ValueError("Выберите форму XLSX размером до 30 МБ.")
    return digest


def inspect_workbook(source: Path) -> dict:
    with SecureWorkspace() as workspace:
        snapshot = workspace / "template.xlsx"
        digest = snapshot_template(source, snapshot)
        with ZipFile(snapshot) as archive:
            checked_archive(archive)
        _, rows, _, _, sheets = _xlsx(snapshot, False, None)
        by_sheet = {sheet["name"]: [] for sheet in sheets if sheet["state"] == "visible"}
        preview_remaining = 10_000
        limited_sheets = set()
        for row in rows:
            cells = by_sheet[row["sheet"]]
            limit = min(preview_remaining, 2_000 - len(cells))
            if len(row["cells"]) > limit:
                limited_sheets.add(row["sheet"])
            cells.extend({
                "address": cell["reference"], "text": cell["text"][:100], "formula": cell["hasFormula"],
            } for cell in row["cells"][:limit])
            preview_remaining -= min(limit, len(row["cells"]))
        if not by_sheet:
            raise ValueError("В книге нет видимых листов для заполнения.")
        return {"sha256": digest, "sheets": [
            {"name": name, "cells": cells, "previewLimited": name in limited_sheets} for name, cells in by_sheet.items()
        ]}


def cell_address(value: str) -> tuple[int, int]:
    match = ADDRESS.fullmatch(value)
    if not match:
        raise ValueError("Введите адрес ячейки в формате A1.")
    row = int(re.search(r"\d+$", value)[0])
    return row, _column(value, row)


def cells_by_address(root: etree._Element) -> dict[str, etree._Element]:
    cells = {}
    for cell in root.iterfind(f"{NS}sheetData/{NS}row/{NS}c"):
        address = cell.get("r")
        if not address or address in cells:
            raise ValueError("В книге есть ячейка без адреса или с повторяющимся адресом.")
        cells[address] = cell
    return cells


def set_number(root: etree._Element, cells: dict, address: str, amount: Decimal) -> None:
    row_number, column = cell_address(address)
    if root.find(f"{NS}sheetProtection") is not None:
        raise ValueError("Лист защищён. Выберите форму с доступными для заполнения ячейками.")
    cell = cells.get(address)
    if cell is None:
        data = root.find(f"{NS}sheetData")
        if data is None:
            raise ValueError("В листе отсутствует таблица.")
        row = data.find(f"{NS}row[@r='{row_number}']")
        # Some readers use dimension as a bound even though Excel derives it from the cell data.
        dimension = root.find(f"{NS}dimension")
        if dimension is not None:
            root.remove(dimension)
        if row is None:
            row = etree.Element(f"{NS}row", r=str(row_number))
            following = next((other for other in data if int(other.get("r", "0")) > row_number), None)
            following.addprevious(row) if following is not None else data.append(row)
        cell = etree.Element(f"{NS}c", r=address)
        following = next((other for other in row.findall(f"{NS}c") if cell_address(other.get("r"))[1] > column), None)
        following.addprevious(cell) if following is not None else row.insert(len(row.findall(f"{NS}c")), cell)
        cells[address] = cell
    if cell.find(f"{NS}f") is not None or cell.get("t", "n") != "n":
        raise ValueError(f"{address}: для ввода выберите пустую или числовую ячейку без формулы.")
    for merge in root.iterfind(f"{NS}mergeCells/{NS}mergeCell"):
        first, _, last = merge.get("ref", "").partition(":")
        if last:
            top, left = cell_address(first)
            bottom, right = cell_address(last)
            if top <= row_number <= bottom and left <= column <= right and address != first:
                raise ValueError(f"{address}: укажите первую ячейку объединённой области.")
    value = cell.find(f"{NS}v")
    if value is None:
        value = etree.SubElement(cell, f"{NS}v")
    value.text = format(amount, "f")


def numeric(cell: etree._Element | None) -> Decimal:
    if cell is None or cell.get("t", "n") != "n":
        raise ValueError("Ожидалось числовое значение.")
    try:
        value = Decimal(cell.findtext(f"{NS}v", ""))
        if not value.is_finite() or value.copy_abs() > 10 ** 15:
            raise InvalidOperation
        return value
    except InvalidOperation as exc:
        raise ValueError("Число отсутствует или недопустимо.") from exc


def money_minor(value: Decimal) -> int:
    return int((value * 100).quantize(Decimal(1), rounding=ROUND_HALF_UP))


def write_workbook(template: ZipFile, destination: Path, replacements: dict[str, etree._Element]) -> None:
    with ZipFile(destination, "x") as output:
        output.comment = template.comment
        for member in template.infolist():
            with output.open(copy(member), "w") as target:
                if member.filename in replacements:
                    target.write(etree.tostring(replacements[member.filename], encoding="UTF-8", xml_declaration=True))
                else:
                    with template.open(member.filename) as original:
                        shutil.copyfileobj(original, target)


def mapping_location(mapping: dict, key: str, paths: dict, *, optional: bool = False) -> tuple[str, str] | None:
    value = mapping.get(key)
    if optional and value is None:
        return None
    if not isinstance(value, dict) or value.get("sheet") not in paths or not isinstance(value.get("address"), str):
        raise ValueError("Заполните адреса ячеек и выберите существующие листы.")
    address = value["address"].upper().strip()
    cell_address(address)
    return value["sheet"], address


def prepare_step(template: ZipFile, paths: dict, workbook: etree._Element, inputs: dict, destination: Path) -> None:
    touched = {}
    for name, part in paths.items():
        root = _xml(template, part)
        cells = cells_by_address(root)
        for (sheet, address), amount in inputs.items():
            if sheet == name:
                set_number(root, cells, address, amount)
                touched[part] = root
        for address, cell in cells.items():
            formula = cell.find(f"{NS}f")
            if formula is None:
                continue
            if formula.get("t") in {"dataTable", "array"} or EXTERNAL_FORMULA.search(formula.text or ""):
                raise ValueError(f"«{name}»!{address}: формула массива, таблицы данных или внешний запрос требуют проверки в Excel.")
            cached = cell.find(f"{NS}v")
            if cached is not None:
                cell.remove(cached)
            cell.attrib.pop("t", None)
            touched[part] = root
    if any(EXTERNAL_FORMULA.search(node.text or "") for node in workbook.iterfind(f"{NS}definedNames/{NS}definedName")):
        raise ValueError("Именованный диапазон использует внешние данные. Подготовьте автономную форму.")
    calculation = workbook.find(f"{NS}calcPr")
    if calculation is None:
        calculation = etree.Element(f"{NS}calcPr")
        sheets = workbook.find(f"{NS}sheets")
        defined_names = workbook.find(f"{NS}definedNames")
        (defined_names if defined_names is not None else sheets).addnext(calculation)
    calculation.set("fullCalcOnLoad", "1")
    calculation.set("calcMode", "auto")
    write_workbook(template, destination, {"xl/workbook.xml": workbook, **touched})


def verify_and_cache(prepared: Path, recalculated: Path, checks: dict, verified: Path) -> None:
    with ZipFile(prepared) as original, ZipFile(recalculated) as computed:
        _, original_parts = sheet_parts(original)
        _, computed_parts = sheet_parts(computed)
        replacements = {}
        for name, part in original_parts.items():
            root = _xml(original, part)
            original_cells = cells_by_address(root)
            formulas = [(address, cell) for address, cell in original_cells.items() if cell.find(f"{NS}f") is not None]
            relevant = {address: check for (sheet, address), check in checks.items() if sheet == name}
            if not formulas and not relevant:
                continue
            if name not in computed_parts:
                raise ValueError(f"После пересчёта отсутствует лист «{name}».")
            results = cells_by_address(_xml(computed, computed_parts[name]))
            for address, (label, expected) in relevant.items():
                try:
                    after = results.get(address)
                    actual = numeric(after)
                    before = original_cells.get(address)
                    if before is None or (before.find(f"{NS}f") is not None and after.find(f"{NS}f") is None):
                        raise ValueError("Формула не пересчитана.")
                    if money_minor(actual) != expected:
                        raise ValueError(f"Ожидалось {Decimal(expected) / 100:.2f} ₽, получено {actual:.2f} ₽.")
                except ValueError as exc:
                    raise ValueError(f"{label}, «{name}»!{address}. {exc}") from exc
            for address, cell in formulas:
                after = results.get(address)
                kind = after.get("t", "n") if after is not None else ""
                value = after.findtext(f"{NS}v") if after is not None else None
                if kind == "s" and value is not None:
                    shared = _xml(computed, "xl/sharedStrings.xml").findall(f"{NS}si")
                    value = "".join(node.text or "" for node in shared[int(value)].iter(f"{NS}t"))
                    kind = "str"
                elif kind == "inlineStr" and after is not None:
                    value = "".join(node.text or "" for node in after.iter(f"{NS}t"))
                    kind = "str"
                if (after is None or after.find(f"{NS}f") is None or kind not in {"n", "b", "str"}
                        or (value is None and kind != "str")):
                    raise ValueError(f"Не удалось пересчитать формулу «{name}»!{address}.")
                cached = cell.find(f"{NS}v")
                if cached is None:
                    cached = etree.SubElement(cell, f"{NS}v")
                cached.text = value
                cell.set("t", kind)
            if formulas:
                replacements[part] = root
        write_workbook(original, verified, replacements)


def generate_workbooks(source: Path, config: dict, progress: Callable[[str, int, int], None]) -> dict:
    rate = config.get("vatRate")
    steps = config.get("steps")
    mapping = config.get("mapping")
    directory = Path(config.get("outputDirectory", ""))
    if not directory.is_absolute() or not directory.is_dir():
        raise ValueError("Выберите папку для результатов.")
    if (type(rate) is not int or rate not in VAT_RATES or not isinstance(mapping, dict)
            or not isinstance(steps, list) or not 1 <= len(steps) <= 20
            or any(not isinstance(step, dict) or type(step.get("number")) is not int
                   or not 1 <= step["number"] <= 20 or type(step.get("priceMinor")) is not int
                   or not 0 < step["priceMinor"] < 10 ** 15 for step in steps)
            or len({step["number"] for step in steps}) != len(steps)):
        raise ValueError("Проверьте ставку НДС, цены и список шагов.")
    office = find_soffice()
    if office is None:
        raise ValueError("Встроенный офисный движок недоступен. Для выпуска формы нужен пересчёт Excel.")
    saved = []
    with SecureWorkspace() as workspace:
        snapshot = workspace / "template.xlsx"
        if snapshot_template(source, snapshot) != config.get("sha256"):
            raise ValueError("Исходная книга изменилась. Откройте её повторно и проверьте ячейки.")
        prepared = []
        with ZipFile(snapshot) as template:
            checked_archive(template)
            workbook, paths = sheet_parts(template)
            price_cell = mapping_location(mapping, "price", paths)
            rate_cell = mapping_location(mapping, "rate", paths, optional=True)
            total_cell = mapping_location(mapping, "total", paths)
            vat_cell = mapping_location(mapping, "vat", paths, optional=True)
            locations = {price_cell, total_cell}
            for cell in (rate_cell, vat_cell):
                if cell is not None:
                    if cell in locations:
                        raise ValueError("Для ставки и суммы НДС укажите отдельные ячейки.")
                    locations.add(cell)
            for step in steps:
                gross = step["priceMinor"]
                net = money_minor(Decimal(gross) / (100 + rate))
                inputs = {price_cell: Decimal(net if mapping.get("netPrice") is True else gross) / 100}
                if rate_cell is not None:
                    inputs[rate_cell] = Decimal(rate) if mapping.get("rateAsNumber") is True else Decimal(rate) / 100
                checks = {total_cell: ("Итог с НДС", gross)}
                if vat_cell is not None:
                    checks[vat_cell] = ("Сумма НДС", gross - net)
                file = workspace / f"step-{step['number']:02}.xlsx"
                prepare_step(template, paths, workbook, inputs, file)
                prepared.append((step["number"], file, checks))
        progress("Пересчитываем книги", 0, len(prepared))
        converted = run_office_conversion(office, workspace, [file for _, file, _ in prepared], "xlsx:Calc MS Excel 2007 XML")
        directory = directory.resolve()
        with ExitStack() as stack:
            staged = []
            for index, (number, file, checks) in enumerate(prepared, 1):
                recalculated = converted / file.name
                if not recalculated.is_file():
                    raise ValueError(f"Шаг {number}. Встроенный офисный движок не сохранил пересчитанную книгу.")
                verified = workspace / f"verified-{number}.xlsx"
                try:
                    verify_and_cache(file, recalculated, checks, verified)
                except ValueError as exc:
                    raise ValueError(f"Шаг {number}. {exc}") from exc
                stem = f"КП — шаг {number:02}"
                with stage_output(directory, stack, staged, stem) as output, verified.open("rb") as document:
                    shutil.copyfileobj(document, output)
                progress("Проверяем итоговые суммы", index, len(prepared))
            for part, stem in staged:
                try:
                    saved.append(str(publish_new_file(part, directory, stem, "xlsx")))
                except Exception as exc:
                    return {"outputPaths": saved, "publicationError": str(exc)}
    return {"outputPaths": saved}
