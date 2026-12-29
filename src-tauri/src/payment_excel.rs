//! An export is a dated snapshot. The TS calculation engine supplies amounts in
//! minor units. Only our own SUM/variance formulas ever pass through Excel's parser.
use crate::{AppState, company_excel, network_diagnostics, open_database_read_only};
use calamine::{Data, DataType, Reader};
use rusqlite::Connection;
use rust_xlsxwriter::{
    Chart, ChartLegendPosition, ChartLine, ChartLineDashType, ChartSolidFill, ChartType,
    ConditionalFormatCell, ConditionalFormatCellRule, ExcelDateTime, Format, FormatAlign, Formula,
    Workbook, Worksheet, XlsxError,
};
use serde::Deserialize;
use serde_json::Value;
use std::path::Path;
use std::{fs, io::Read};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

const SOURCE: &str = "Данные диаграмм";
const MONEY: &str = "#,##0.00;[Red](#,##0.00);0.00";
const RATIO: &str = "0.00%;[Red](0.00%);0.00%";
const STALE: &str =
    "Состав выборки или сведения об оплатах изменились. Обновите сводку и повторите выгрузку.";
const DARK: &str = "#163459";
const GREEN: &str = "#007869";
const CORAL: &str = "#B83C29";
const LIGHT: &str = "#EDF4FA";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Version {
    id: String,
    updated_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Report {
    title: String,
    currency: String,
    date: String,
    from: String,
    to: String,
    filters: String,
    coverage: String,
    #[serde(default)]
    coverage_note: String,
    current_plan: bool,
    turnover: i64,
    received: Option<i64>,
    remaining: Option<i64>,
    overdue: Option<i64>,
    upcoming: Option<i64>,
    billed: i64,
    progress: Option<f64>,
    accepted: Option<f64>,
    paid: Option<f64>,
    timeline: Vec<Period>,
    aging: [Aging; 5],
    actions: Vec<Action>,
    sections: Vec<Section>,
}

#[derive(Deserialize)]
struct Period {
    label: String,
    plan: i64,
    fact: i64,
    forecast: i64,
}
#[derive(Deserialize)]
struct Aging {
    label: String,
    amount: i64,
    count: i64,
}
#[derive(Deserialize)]
struct Action {
    label: String,
    action: String,
    amount: Option<i64>,
}
#[derive(Deserialize)]
struct Section {
    name: String,
    subtitle: String,
    columns: Vec<Column>,
    rows: Vec<Vec<Value>>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Column {
    label: String,
    kind: CellType,
    width: u16,
    #[serde(default)]
    sum: bool,
    #[serde(default)]
    alert: bool,
}
#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum CellType {
    Text,
    Money,
    Rate,
    Date,
    Count,
}

fn invalid(message: &str) -> XlsxError {
    XlsxError::ParameterError(message.into())
}
fn major(value: i64) -> Result<f64, XlsxError> {
    // Excel accepts at most 15 significant decimal places.
    if value.unsigned_abs() > 999_999_999_999_999 {
        return Err(invalid(
            "Сумма превышает точность Excel. Сократите выборку.",
        ));
    }
    Ok(value as f64 / 100.0)
}
fn body() -> Format {
    Format::new()
        .set_font_name("Calibri")
        .set_font_size(10)
        .set_font_color(DARK)
        .set_align(FormatAlign::VerticalCenter)
}
fn band(color: &str) -> Format {
    body()
        .set_bold()
        .set_font_color("#FFFFFF")
        .set_background_color(color)
        .set_indent(1)
}
fn setup(sheet: &mut Worksheet) {
    // Excel rejects a tabColor after pageSetUpPr. With this rust_xlsxwriter
    // version, print scaling and a custom tab colour must not be combined.
    sheet
        .set_screen_gridlines(false)
        .set_paper_size(9)
        .set_landscape()
        .set_print_center_horizontally(true)
        .set_print_fit_to_pages(1, 0)
        .set_margins(0.25, 0.25, 0.3, 0.3, 0.15, 0.15);
}

fn data_sheet(book: &mut Workbook, report: &Report) -> Result<(), XlsxError> {
    let ws = book.add_worksheet();
    ws.set_name(SOURCE)?;
    setup(ws);
    let money = body().set_num_format(MONEY);
    let head = band(DARK).set_indent(0).set_align(FormatAlign::Center);
    ws.set_column_range_width(0, 7, 23)?
        .set_column_width(4, 4)?;
    ws.set_freeze_panes(1, 1)?.set_row_height(0, 25)?;
    ws.write_row_with_format(0, 0, ["Период", "План", "Факт", "Прогноз остатка"], &head)?;
    ws.write_row_with_format(0, 5, ["Просрочка, дней", "Остаток", "Платежей"], &head)?;
    for (n, item) in report.timeline.iter().enumerate() {
        let row = (n + 1) as u32;
        ws.write_string_with_format(row, 0, &item.label, &body())?;
        for (c, v) in [item.plan, item.fact, item.forecast]
            .into_iter()
            .enumerate()
        {
            if c == 2 && report.upcoming.is_none() && v == 0 {
                continue;
            }
            ws.write_number_with_format(row, c as u16 + 1, major(v)?, &money)?;
        }
    }
    for (n, item) in report.aging.iter().enumerate() {
        let row = (n + 1) as u32;
        ws.write_string_with_format(row, 5, &item.label, &body())?;
        if report.overdue.is_some() {
            ws.write_number_with_format(row, 6, major(item.amount)?, &money)?
                .write_number_with_format(row, 7, item.count as f64, &body())?;
        }
    }
    ws.autofilter(0, 0, report.timeline.len() as u32, 3)?;
    Ok(())
}

fn charts(ws: &mut Worksheet, report: &Report) -> Result<(), XlsxError> {
    let last = report.timeline.len() as u32;
    let mut flows = Chart::new(ChartType::Column);
    for (i, color) in [(1, "#829CB7"), (2, GREEN)] {
        flows
            .add_series()
            .set_name((SOURCE, 0, i))
            .set_categories((SOURCE, 1, 0, last, 0))
            .set_values((SOURCE, 1, i, last, i))
            .set_format(ChartSolidFill::new().set_color(color));
    }
    let mut forecast = Chart::new(ChartType::Line);
    forecast
        .add_series()
        .set_name((SOURCE, 0, 3))
        .set_categories((SOURCE, 1, 0, last, 0))
        .set_values((SOURCE, 1, 3, last, 3))
        .set_format(
            ChartLine::new()
                .set_color("#BD7313")
                .set_dash_type(ChartLineDashType::Dash)
                .set_width(2),
        );
    flows.combine(&forecast);
    flows.title().set_name(
        if report
            .timeline
            .iter()
            .all(|t| t.plan == 0 && t.fact == 0 && t.forecast == 0)
        {
            "За период нет плана и поступлений"
        } else if report.current_plan {
            "Поступления по действующему графику"
        } else {
            "Поступления по исходному графику"
        },
    );
    flows.legend().set_position(ChartLegendPosition::Bottom);
    let compact_axis = |peak: u64| {
        if peak > 0 && peak < 2000 {
            "#,##0.00"
        } else {
            "#,##0"
        }
    };
    let peak = report
        .timeline
        .iter()
        .flat_map(|t| [t.plan, t.fact, t.forecast])
        .map(i64::unsigned_abs)
        .max()
        .unwrap_or_default();
    flows.y_axis().set_num_format(compact_axis(peak));
    flows.set_width(562).set_height(254);
    let mut aging = Chart::new(ChartType::Bar);
    aging
        .add_series()
        .set_name((SOURCE, 0, 6))
        .set_categories((SOURCE, 1, 5, 5, 5))
        .set_values((SOURCE, 1, 6, 5, 6))
        .set_format(ChartSolidFill::new().set_color(CORAL));
    aging.title().set_name(if report.overdue.is_none() {
        "Недостаточно данных для расчёта просрочки"
    } else if report.aging.iter().all(|a| a.amount == 0) {
        "По известным срокам просрочек нет"
    } else {
        "Просрочено по срокам, дней"
    });
    aging.legend().set_hidden();
    let peak = report
        .aging
        .iter()
        .map(|a| a.amount.unsigned_abs())
        .max()
        .unwrap_or_default();
    aging.x_axis().set_num_format(compact_axis(peak));
    aging.set_width(562).set_height(254);
    ws.insert_chart_with_offset(9, 0, &flows, 3, 3)?;
    ws.insert_chart_with_offset(9, 6, &aging, 3, 3)?;
    Ok(())
}

fn summary(book: &mut Workbook, report: &Report) -> Result<(), XlsxError> {
    let ws = book.add_worksheet();
    ws.set_name("Сводка")?;
    setup(ws);
    ws.set_print_fit_to_pages(1, 1)
        .set_print_area(0, 0, 30, 11)?
        .set_zoom(75);
    for col in 0..12 {
        ws.set_column_width_pixels(col, 96)?;
    }
    for row in 0..31 {
        ws.set_row_height_pixels(
            row,
            match row {
                0 => 38,
                1 => 26,
                2 => 36,
                4 | 6 => 32,
                7 => 27,
                8 => 52,
                9..=21 => 20,
                22 => 9,
                23 => 27,
                24..=28 => 33,
                29 => 8,
                _ => 24,
            },
        )?;
    }
    let cap = body().set_bold().set_background_color(LIGHT).set_indent(1);
    let value = body()
        .set_bold()
        .set_font_size(14)
        .set_align(FormatAlign::Right)
        .set_indent(1)
        .set_background_color("#F7FAFC");
    let date = body()
        .set_bold()
        .set_align(FormatAlign::Center)
        .set_num_format("dd.mm.yyyy");
    let note = body().set_text_wrap().set_indent(1);
    ws.merge_range(0, 0, 0, 11, &report.title, &band(DARK).set_font_size(15))?;
    for (col, label, at) in [
        (0, "На дату", &report.date),
        (3, "Период с", &report.from),
        (6, "По", &report.to),
    ] {
        ws.write_string_with_format(1, col, label, &cap)?;
        ws.merge_range(1, col + 1, 1, col + 2, "", &date)?;
        ws.write_datetime_with_format(1, col + 1, &ExcelDateTime::parse_from_str(at)?, &date)?;
    }
    ws.merge_range(
        1,
        9,
        1,
        11,
        &format!("Валюта расчёта   {}", report.currency),
        &cap,
    )?;
    ws.merge_range(2, 0, 2, 11, &report.filters, &note)?;
    for (i, (label, amount)) in [
        ("Поступило за период", Some(report.turnover)),
        ("Осталось по договорам", report.remaining),
        ("Просрочено", report.overdue),
        ("К получению за 30 дней", report.upcoming),
        ("Выполнено", None),
        ("Принято", None),
        ("Оплачено, %", None),
        ("Выставлено к оплате", Some(report.billed)),
    ]
    .into_iter()
    .enumerate()
    {
        let col = (i % 4) as u16 * 3;
        let row = if i < 4 { 3 } else { 5 };
        ws.merge_range(row, col, row, col + 2, label, &cap)?;
        let metric = match i {
            4 => report.progress,
            5 => report.accepted,
            6 => report.paid,
            _ => amount.map(major).transpose()?,
        };
        let fmt = value
            .clone()
            .set_num_format(if (4..=6).contains(&i) { RATIO } else { MONEY })
            .set_font_color(if i == 2 && amount.is_some_and(|v| v > 0) {
                CORAL
            } else {
                GREEN
            });
        ws.merge_range(
            row + 1,
            col,
            row + 1,
            col + 2,
            if metric.is_none() { "—" } else { "" },
            &fmt,
        )?;
        if let Some(number) = metric {
            ws.write_number_with_format(row + 1, col, number, &fmt)?;
        }
    }
    let last = report.timeline.len() + 1;
    let (plan, fact) = report
        .timeline
        .iter()
        .try_fold((0i64, 0i64), |(p, f), row| {
            p.checked_add(row.plan).zip(f.checked_add(row.fact))
        })
        .ok_or_else(|| invalid("Сумма не помещается в одну книгу."))?;
    let diff = fact
        .checked_sub(plan)
        .ok_or_else(|| invalid("Не удалось проверить план."))?;
    let delta = Formula::new(format!(
        "=ROUND(SUM('{SOURCE}'!C2:C{last})-SUM('{SOURCE}'!B2:B{last}),2)"
    ))
    .set_result(major(diff)?.to_string());
    let amount = body()
        .set_num_format(MONEY)
        .set_bold()
        .set_indent(1)
        .set_align(FormatAlign::Right);
    ws.merge_range(7, 0, 7, 2, "Факт минус план за период", &cap)?
        .merge_range(7, 3, 7, 5, "", &amount)?
        .write_formula_with_format(7, 3, delta, &amount)?
        .merge_range(7, 6, 7, 11, &report.coverage, &note)?;
    ws.merge_range(8, 0, 8, 2, "С начала договоров", &cap)?
        .merge_range(8, 3, 8, 5, "", &amount)?
        .merge_range(8, 6, 8, 11, &report.coverage_note, &note)?;
    if let Some(received) = report.received {
        ws.write_number_with_format(8, 3, major(received)?, &amount)?;
    } else {
        ws.write_string_with_format(8, 3, "—", &amount)?;
    }
    charts(ws, report)?;
    ws.merge_range(23, 0, 23, 11, "Приоритетные действия", &band(GREEN))?;
    if report.actions.is_empty() {
        ws.merge_range(
            24,
            0,
            24,
            11,
            "По выбранным договорам нет отклонений.",
            &note,
        )?;
    }
    for (n, item) in report.actions.iter().take(5).enumerate() {
        let row = n as u32 + 24;
        let line =
            note.clone()
                .set_background_color(if n % 2 == 0 { "#F4F7FA" } else { "#FFFFFF" });
        ws.merge_range(row, 0, row, 3, &item.label, &line)?
            .merge_range(row, 4, row, 9, &item.action, &line)?;
        if let Some(v) = item.amount {
            ws.merge_range(row, 10, row, 11, "", &amount)?
                .write_number_with_format(row, 10, major(v)?, &amount)?;
        }
    }
    ws.merge_range(30,0,30,11,"Просрочка входит в остаток. Прогноз отражает ожидаемую дату поступления и не увеличивает план.",&note)?;
    Ok(())
}

fn section(book: &mut Workbook, sheet: &Section, report: &Report) -> Result<(), XlsxError> {
    if !(2..=64).contains(&sheet.columns.len()) || sheet.rows.len() > 1_048_570 {
        return Err(invalid("Некорректный размер листа. Уменьшите выборку."));
    }
    let ws = book.add_worksheet();
    setup(ws);
    let last_col = sheet.columns.len() as u16 - 1;
    let last_row = sheet.rows.len() as u32 + 2;
    ws.set_name(&sheet.name)?
        .set_zoom(90)
        .set_row_height(0, 27)?
        .set_row_height(1, 32)?
        .set_row_height(2, 34)?
        .set_freeze_panes(3, 1)?
        .set_repeat_rows(0, 2)?;
    ws.merge_range(
        0,
        0,
        0,
        last_col,
        &format!(
            "{}   ·   {}",
            sheet.name,
            if report.currency.trim().is_empty() {
                "Валюта не указана"
            } else {
                &report.currency
            }
        ),
        &band(DARK).set_font_size(13),
    )?;
    ws.merge_range(
        1,
        0,
        1,
        last_col,
        &sheet.subtitle,
        &body().set_text_wrap().set_indent(1),
    )?;
    let header = band(GREEN)
        .set_text_wrap()
        .set_indent(0)
        .set_align(FormatAlign::Center);
    let rule = ConditionalFormatCell::new()
        .set_rule(ConditionalFormatCellRule::GreaterThan(0))
        .set_format(
            Format::new()
                .set_background_color("#FFE8DE")
                .set_font_color(CORAL)
                .set_bold(),
        );
    let mut formats = vec![];
    for (col, c) in sheet.columns.iter().enumerate() {
        let n = col as u16;
        ws.set_column_width(n, c.width.clamp(13, 80) as f64)?
            .write_string_with_format(2, n, &c.label, &header)?;
        if c.alert && last_row > 2 {
            ws.add_conditional_format(3, n, last_row, n, &rule)?;
        }
        let make = |bg: &str| {
            let f = body().set_background_color(bg);
            match c.kind {
                CellType::Date => f
                    .set_num_format("dd.mm.yyyy")
                    .set_align(FormatAlign::Center),
                CellType::Rate => f.set_num_format(RATIO),
                CellType::Money => f.set_num_format(MONEY),
                CellType::Count => f.set_num_format("#,##0"),
                CellType::Text => f
                    .set_num_format("@")
                    .set_align(FormatAlign::Left)
                    .set_text_wrap(),
            }
        };
        formats.push([make("#FFFFFF"), make("#F1F6FA")]);
    }
    if sheet.rows.is_empty() {
        ws.merge_range(
            3,
            0,
            3,
            last_col,
            "По выбранным условиям записей нет.",
            &body(),
        )?;
        return Ok(());
    }
    let mut sums = vec![None; sheet.columns.len()];
    let err = || invalid("Тип или размер данных не соответствует заголовку отчёта.");
    for (idx, values) in sheet.rows.iter().enumerate() {
        if values.len() != sheet.columns.len() {
            return Err(err());
        }
        let row = idx as u32 + 3;
        let mut lines = 1;
        for (k, c) in sheet.columns.iter().enumerate() {
            let col = k as u16;
            let f = &formats[k][idx % 2];
            let v = &values[k];
            if v.is_null() || v.as_str() == Some("") {
                ws.write_blank(row, col, f)?;
                continue;
            }
            match c.kind {
                CellType::Date => {
                    let date = ExcelDateTime::parse_from_str(v.as_str().ok_or_else(err)?)?;
                    ws.write_datetime_with_format(row, col, &date, f)?;
                }
                CellType::Money | CellType::Count => {
                    let value = v.as_i64().ok_or_else(err)?;
                    if c.sum && (c.kind != CellType::Money || !report.currency.trim().is_empty()) {
                        let sum = sums[k].unwrap_or(0i64).checked_add(value).ok_or_else(err)?;
                        sums[k] = Some(sum);
                    }
                    ws.write_number_with_format(
                        row,
                        col,
                        if c.kind == CellType::Money {
                            major(value)?
                        } else {
                            value as f64
                        },
                        f,
                    )?;
                }
                CellType::Rate => {
                    ws.write_number_with_format(
                        row,
                        col,
                        v.as_f64().filter(|n| n.is_finite()).ok_or_else(err)?,
                        f,
                    )?;
                }
                CellType::Text => {
                    let s = v.as_str().ok_or_else(err)?;
                    let width = (c.width.max(13) - 3) as usize;
                    lines = lines.max(
                        s.split('\n')
                            .map(|l| l.chars().count().max(1).div_ceil(width))
                            .sum(),
                    );
                    // Deliberately never infer formulas or hyperlinks from user content.
                    ws.write_string_with_format(row, col, s, f)?;
                }
            };
        }
        ws.set_row_height(row, (lines.min(24) * 15 + 5) as f64)?;
    }
    ws.autofilter(2, 0, last_row, last_col)?;
    if sums.iter().any(Option::is_some) {
        let total = body().set_background_color(LIGHT).set_bold();
        ws.set_row_height(last_row + 1, 23)?
            .write_string_with_format(last_row + 1, 0, "Итого", &total)?;
        for (i, s) in sums.iter().enumerate().skip(1) {
            if let Some(value) = s {
                let col = i as u16;
                let c = rust_xlsxwriter::utility::column_number_to_name(col);
                let is_money = sheet.columns[i].kind == CellType::Money;
                let formula = Formula::new(format!(
                    "=ROUND(SUBTOTAL(9,{c}4:{c}{}),{})",
                    last_row + 1,
                    if is_money { 2 } else { 0 }
                ))
                .set_result(if is_money {
                    major(*value)?.to_string()
                } else {
                    value.to_string()
                });
                let fmt = total
                    .clone()
                    .set_num_format(if is_money { MONEY } else { "#,##0" });
                ws.write_formula_with_format(last_row + 1, col, formula, &fmt)?;
            } else {
                ws.write_blank(last_row + 1, i as u16, &total)?;
            }
        }
    }
    Ok(())
}

fn make_book(report: &Report) -> Result<Workbook, XlsxError> {
    if report.timeline.is_empty()
        || report.timeline.len() > 1_048_574
        || !matches!(report.sections.len(), 1 | 9)
        || report.sections[0].name != "Отклонения"
    {
        return Err(invalid("Отчёт не содержит обязательных данных."));
    }
    let mut book = Workbook::new();
    let with_totals = !report.currency.trim().is_empty();
    if with_totals {
        summary(&mut book, report)?;
    }
    section(&mut book, &report.sections[0], report)?;
    if with_totals {
        data_sheet(&mut book, report)?;
    }
    for sheet in report.sections.iter().skip(1) {
        section(&mut book, sheet, report)?;
    }
    Ok(book)
}

// Read only revision numbers. No writes, attachment reads, or editor claims.
pub(crate) fn verify(conn: &Connection, versions: &[Version], revision: u64) -> Result<(), String> {
    let tx = conn.unchecked_transaction().map_err(|_| STALE)?;
    let actual:u64=tx.query_row("SELECT COALESCE((SELECT json_extract(payload,'$.revision') FROM drafts WHERE key='payments-ledger-v1'),0)",[],|row| row.get(0)).map_err(|_|STALE)?;
    if actual != revision || versions.is_empty() {
        return Err(STALE.into());
    }
    let mut statement = tx
        .prepare("SELECT updated_at FROM records WHERE id=? AND archived=0")
        .map_err(|_| STALE)?;
    for v in versions {
        let at: String = statement
            .query_row([&v.id], |row| row.get(0))
            .map_err(|_| STALE)?;
        if at != v.updated_at {
            return Err(STALE.into());
        }
    }
    Ok(())
}

fn save_book(
    report: &Report,
    path: &Path,
    check: impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    if !path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("xlsx"))
    {
        return Err("Для выгрузки укажите файл с расширением .xlsx.".into());
    }
    check()?;
    let mut book = make_book(report).map_err(|e| format!("Не удалось составить книгу. {e}"))?;
    let tmp = path.with_extension(format!("{}.part", Uuid::new_v4()));
    company_excel::save(&mut book, &tmp)?;
    let result=check().and_then(|_|fs::rename(&tmp,path).map_err(|e|format!("Не удалось сохранить книгу. Проверьте права на папку и закройте открытую копию. {e}")));
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

#[tauri::command]
pub(crate) async fn write_payment_workbook(
    app: AppHandle,
    path: String,
    report: Report,
    versions: Vec<Version>,
    revision: u64,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = network_diagnostics::enter_operation()?;
        let state = app.state::<AppState>();
        let workspace = state.active_workspace()?;
        let conn = open_database_read_only(&workspace.root, "contract-experience")?;
        save_book(&report, Path::new(&path), || {
            if workspace.root != state.active_workspace()?.root {
                return Err(STALE.into());
            }
            verify(&conn, &versions, revision)
        })
    })
    .await
    .map_err(|_| "Не удалось завершить подготовку Excel.")?
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Statement {
    sheet_name: String,
    rows: Vec<Vec<String>>,
}

fn read_book(path: &Path) -> Result<Vec<Statement>, String> {
    const LIMIT: &str = "Выписка слишком велика. Разделите её на несколько файлов.";
    const INVALID: &str = "Не удалось открыть выписку XLSX. Сохраните её без пароля и повторите.";
    let file = fs::File::open(path).map_err(|_| INVALID)?;
    let mut zip = zip::ZipArchive::new(file).map_err(|_| INVALID)?;
    if zip.len() > 5000 {
        return Err(LIMIT.into());
    }
    let mut uncompressed_bytes = 0_u64;
    for i in 0..zip.len() {
        uncompressed_bytes =
            uncompressed_bytes.saturating_add(zip.by_index_raw(i).map_err(|_| INVALID)?.size());
        if uncompressed_bytes > 256 * 1024 * 1024 {
            return Err(LIMIT.into());
        }
    }
    let mut book =
        calamine::Xlsx::new(std::io::BufReader::new(zip.into_inner())).map_err(|_| INVALID)?;
    let mut sheets = vec![];
    let mut cells = 0;
    let mut text_bytes = 0;
    // Keep source row/column coordinates. Check sparse indices before allocating, so a
    // stray cell at the bottom of a large empty worksheet cannot expand a dense range.
    for name in book.sheet_names() {
        let error = || format!("Не удалось прочитать лист «{name}».");
        let mut reader = book.worksheet_cells_reader(&name).map_err(|_| error())?;
        let mut rows: Vec<Vec<String>> = vec![];
        while let Some(cell) = reader.next_cell().map_err(|_| error())? {
            let value = match Data::from(cell.get_value().clone()) {
                Data::Empty => continue,
                v @ Data::DateTime(_) => v.as_date().map(|d| d.to_string()).unwrap_or_default(),
                Data::Float(n) if n.fract() == 0.0 => format!("{n:.0}"),
                v => v.to_string(),
            };
            let (r, c) = cell.get_position();
            if r >= 100_000 || c >= 256 {
                return Err(LIMIT.into());
            }
            let i = r as usize;
            let j = c as usize;
            if rows.len() <= i {
                rows.resize_with(i + 1, Vec::new)
            }
            let row = &mut rows[i];
            cells += (j + 1).saturating_sub(row.len());
            text_bytes += value.len();
            if cells > 2_000_000 || text_bytes > 64 * 1024 * 1024 {
                return Err(LIMIT.into());
            }
            if row.len() <= j {
                row.resize_with(j + 1, String::new)
            }
            row[j] = value;
        }
        if !rows.is_empty() {
            sheets.push(Statement {
                sheet_name: name,
                rows,
            });
        }
    }
    Ok(sheets)
}

#[tauri::command]
pub(crate) async fn read_payment_statement(path: String) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = network_diagnostics::enter_operation()?;
        let p = Path::new(&path);
        let info = fs::metadata(p).map_err(|_| "Не удалось прочитать файл выписки.")?;
        if !info.is_file() || info.len() > 50 * 1024 * 1024 {
            return Err("Выберите локальный файл выписки до 50 МБ.".into());
        }
        let ext = p
            .extension()
            .and_then(|v| v.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let data = match ext.as_str() {
            "xlsx" => {
                serde_json::to_vec(&read_book(p)?).map_err(|_| "Ошибка чтения данных Excel.")?
            }
            "csv" => {
                let mut bytes = Vec::new();
                fs::File::open(p)
                    .and_then(|f| f.take(50 * 1024 * 1024 + 1).read_to_end(&mut bytes))
                    .map_err(|_| "Ошибка чтения CSV.")?;
                if bytes.len() > 50 * 1024 * 1024 {
                    return Err("Выписка превышает 50 МБ.".into());
                }
                bytes
            }
            _ => return Err("Выберите XLSX или CSV.".into()),
        };
        Ok(tauri::ipc::Response::new(data))
    })
    .await
    .map_err(|_| "Не удалось прочитать файл выписки.")?
}

#[cfg(test)]
#[path = "payment_excel_tests.rs"]
mod tests;
