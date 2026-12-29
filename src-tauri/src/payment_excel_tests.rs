use super::*;
use calamine::open_workbook_auto;
use std::cell::Cell;
use std::path::PathBuf;
use std::time::Instant;

fn sample() -> Report {
    let overdue = serde_json::json!({"label":"8–30","count":1,"amount":22000000});
    let empty = serde_json::json!({"label":"Прочие","count":0,"amount":0});
    serde_json::from_value(serde_json::json!({
        "title":"Контроль оплат", "date":"2026-12-25", "from":"2026-12-01", "to":"2026-12-31","currency":"RUB",
        "filters":"Все договоры","coverage":"Сверено 1 из 1", "currentPlan":false,
        "turnover":10000000,"received":30000000,"remaining":70000000,"overdue":22000000,"upcoming":0,"billed":40000000,
        "progress":0.7,"accepted":0.4,"paid":0.3,
        "timeline":[{"label":"Декабрь","plan":32000000,"fact":10000000,"forecast":0}],
        "aging":[empty,overdue,empty,empty,empty], "actions":[{"label":"Договор","action":"Уточнить оплату","amount":22000000}],
        "sections":[{"name":"Отклонения","subtitle":"Поступления в рублях","columns":[
              {"label":"Номер","kind":"text","width":21},
              {"label":"Сумма","kind":"money","width":22,"alert":true,"sum":true},
              {"label":"Готовность","kind":"rate","width":16},
              {"label":"Дата","kind":"date","width":14},
              {"label":"Назначение","kind":"text","width":38}
        ],"rows":[["000042",330364166,0.70,"2026-12-25","=1+1"],["000036",1,null,null,"@SUM(A1)"]]}]
    })).unwrap()
}

fn xml(path: &Path, name: &str) -> String {
    let mut zip = zip::ZipArchive::new(fs::File::open(path).unwrap()).unwrap();
    let mut output = String::new();
    zip.by_name(name)
        .unwrap()
        .read_to_string(&mut output)
        .unwrap();
    output
}

fn verify_book(path: &Path, report: &Report) {
    let mut book = open_workbook_auto(path).unwrap();
    let mut sheets = vec!["Сводка", "Отклонения", SOURCE];
    sheets.extend(report.sections[1..].iter().map(|s| s.name.as_str()));
    assert_eq!(book.sheet_names(), sheets);
    for id in 1..=sheets.len() {
        let raw = xml(path, &format!("xl/worksheets/sheet{id}.xml"));
        let props = raw.split("</sheetPr>").next().unwrap();
        assert!(props.contains("fitToPage="));
        if let (Some(tab), Some(page)) = (props.find("<tabColor"), props.find("<pageSetUpPr")) {
            assert!(tab < page, "Excel rejects tabColor after pageSetUpPr");
        }
    }
    let summary = book.worksheet_range("Сводка").unwrap();
    assert_eq!(summary[(0, 0)].to_string(), report.title);
    assert_eq!(summary[(1, 1)].as_date().unwrap().to_string(), report.date);
    for (col, expected) in [
        Some(report.turnover),
        report.remaining,
        report.overdue,
        report.upcoming,
    ]
    .into_iter()
    .enumerate()
    {
        assert_eq!(
            summary[(4, col * 3)]
                .as_f64()
                .map(|n| (n * 100.0).round() as i64),
            expected
        );
    }
    assert_eq!(
        summary[(8, 3)].as_f64().map(|n| (n * 100.0).round() as i64),
        report.received
    );
    for (col, expected) in [report.progress, report.accepted, report.paid]
        .into_iter()
        .enumerate()
    {
        if let Some(expected) = expected {
            assert!((summary[(6, col * 3)].as_f64().unwrap() - expected).abs() < 0.0000001);
        }
    }
    let delta: i64 = report.timeline.iter().map(|b| b.fact - b.plan).sum();
    assert_eq!(
        (summary[(7, 3)].as_f64().unwrap() * 100.0).round() as i64,
        delta
    );
    let summary_xml = xml(path, "xl/worksheets/sheet1.xml");
    assert!(
        summary_xml.contains("fitToPage=\"1\"")
            && summary_xml.contains("paperSize=\"9\"")
            && summary_xml.contains("orientation=\"landscape\"")
    );
    for (i, s) in report.sections.iter().enumerate() {
        let sheet = book.worksheet_range(&s.name).unwrap();
        for (row, values) in s.rows.iter().enumerate() {
            for (col, c) in s.columns.iter().enumerate() {
                let v = &values[col];
                let actual = &sheet[(row + 3, col)];
                if v.is_null() || v.as_str() == Some("") {
                    assert!(actual.is_empty());
                    continue;
                }
                match c.kind {
                    CellType::Text => assert_eq!(actual.get_string().unwrap(), v.as_str().unwrap()),
                    CellType::Date => {
                        assert_eq!(actual.as_date().unwrap().to_string(), v.as_str().unwrap())
                    }
                    CellType::Rate => {
                        assert!((actual.as_f64().unwrap() - v.as_f64().unwrap()).abs() < 0.0000001)
                    }
                    CellType::Count => assert_eq!(actual.as_i64(), v.as_i64()),
                    CellType::Money => assert_eq!(
                        (actual.as_f64().unwrap() * 100.0).round() as i64,
                        v.as_i64().unwrap()
                    ),
                }
            }
        }
        let sheet_id = if i == 0 { 2 } else { i + 3 };
        let raw = xml(path, &format!("xl/worksheets/sheet{sheet_id}.xml"));
        assert!(!raw.contains("#REF!") && !raw.contains("t=\"e\""));
        assert!(raw.contains("state=\"frozen\""));
        assert!(s.rows.is_empty() || raw.contains("autoFilter"));
    }
    for (idx, count) in [(1, 3), (2, 1)] {
        let text = xml(path, &format!("xl/charts/chart{idx}.xml"));
        assert_eq!(text.matches("<c:ser>").count(), count);
        assert!(text.contains(SOURCE) && !text.contains("#REF!"));
        assert!(text.contains("<c:numCache>") && text.contains("<c:pt idx=\"0\">"));
    }
}

#[test]
fn opening_balance_is_not_turnover_or_zero_debt_in_a_draft_schedule() {
    let path = std::env::temp_dir().join(format!("payment-{}.xlsx", Uuid::new_v4()));
    let mut report = sample();
    report.received = Some(5_000_000);
    report.turnover = 0;
    report.timeline[0].fact = 0;
    report.timeline[0].plan = 0;
    report.paid = None;
    report.remaining = None;
    report.overdue = None;
    report.upcoming = None;
    report.coverage_note = "Сверено по 30.11.2026 · График в черновике".into();
    save_book(&report, &path, || Ok(())).unwrap();
    let mut book = open_workbook_auto(&path).unwrap();
    let summary = book.worksheet_range("Сводка").unwrap();
    assert_eq!(summary[(4, 0)].as_f64(), Some(0.0));
    assert_eq!(summary[(8, 3)].as_f64(), Some(50_000.0));
    assert_eq!(
        summary[(8, 6)].get_string(),
        Some(report.coverage_note.as_str())
    );
    for cell in [(4, 3), (4, 6), (4, 9), (6, 6)] {
        assert_eq!(summary[cell].get_string(), Some("—"));
    }
    let data = book.worksheet_range(SOURCE).unwrap();
    assert_eq!(data[(1, 2)].as_f64(), Some(0.0));
    for col in [3, 6, 7] {
        assert!(data[(1, col)].is_empty());
    }
    assert!(xml(&path, "xl/charts/chart2.xml").contains("Недостаточно данных"));
    drop(book);
    fs::remove_file(path).unwrap();
}

#[test]
fn export_reopens_with_cached_results_typed_cells_and_linked_charts() {
    let path = std::env::temp_dir().join(format!("payment-{}.xlsx", Uuid::new_v4()));
    let report = sample();
    save_book(&report, &path, || Ok(())).unwrap();
    verify_book(&path, &report);
    let mut book = open_workbook_auto(&path).unwrap();
    let deviations = book.worksheet_range("Отклонения").unwrap();
    assert_eq!(deviations[(5, 1)].as_f64(), Some(3_303_641.67));
    let detail = xml(&path, "xl/worksheets/sheet2.xml");
    assert!(detail.contains("conditionalFormatting"));
    assert_eq!(detail.matches("<f>").count(), 1);
    let read = read_book(&path).unwrap();
    assert_eq!(read[1].rows[3][0], "000042");
    assert_eq!(read[1].rows[3][3], "2026-12-25");
    assert_eq!(read[1].rows[3][4], "=1+1");
    fs::remove_file(path).unwrap();
}

#[test]
fn conflict_or_malformed_report_leaves_old_book_and_no_partial_files() {
    let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::create_dir(&dir).unwrap();
    let path = dir.join("Поступления.xlsx");
    fs::write(&path, "original").unwrap();
    let mut report = sample();
    let first = Cell::new(true);
    assert_eq!(
        save_book(&report, &path, || if first.replace(false) {
            Ok(())
        } else {
            Err(STALE.to_string())
        }),
        Err(STALE.to_string())
    );
    report.sections[0].rows[0][1] = serde_json::json!(0.012);
    assert!(save_book(&report, &path, || Ok(())).is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "original");
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn readonly_export_checks_revision_and_selected_contracts() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch("CREATE TABLE drafts(key TEXT,payload TEXT); CREATE TABLE records(id TEXT,updated_at TEXT,archived INTEGER);
      INSERT INTO drafts VALUES ('payments-ledger-v1','{\"revision\":2}'); INSERT INTO records VALUES('abc','then',0);
      PRAGMA query_only=ON;").unwrap();
    let mut selected = [Version {
        id: "abc".into(),
        updated_at: "then".into(),
    }];
    assert!(verify(&db, &selected, 2).is_ok());
    assert!(verify(&db, &selected, 1).is_err());
    assert!(verify(&db, &[], 2).is_err());
    selected[0].updated_at = "other".into();
    assert!(verify(&db, &selected, 2).is_err());
    assert_eq!(db.total_changes(), 2);
}

#[test]
#[ignore = "Requires a directory with synthetic reports from buildPaymentWorkbook()"]
fn write_examples() {
    let dir = PathBuf::from(std::env::var_os("SBK_PAYMENT_REPORTS").expect("SBK_PAYMENT_REPORTS"));
    let mut checked = 0;
    for file in fs::read_dir(dir).unwrap() {
        let file = file.unwrap().path();
        if file.extension().is_none_or(|v| v != "json") {
            continue;
        }
        let path = file.with_extension("xlsx");
        let raw = fs::read(&file).unwrap();
        let start = Instant::now();
        let report: Report = serde_json::from_slice(&raw).unwrap();
        save_book(&report, &path, || Ok(())).unwrap();
        println!(
            "Saved {} in {:?} incl. deserialization, {} bytes",
            path.display(),
            start.elapsed(),
            fs::metadata(&path).unwrap().len()
        );
        verify_book(&path, &report);
        checked += 1;
    }
    assert!(checked > 0);
}

#[test]
fn unknown_currency_keeps_individual_values_without_summary_or_subtotals() {
    let path = std::env::temp_dir().join(format!("payment-{}.xlsx", Uuid::new_v4()));
    let mut report = sample();
    report.currency.clear();
    save_book(&report, &path, || Ok(())).unwrap();
    let mut book = open_workbook_auto(&path).unwrap();
    assert_eq!(book.sheet_names(), ["Отклонения"]);
    let rows = book.worksheet_range("Отклонения").unwrap();
    assert_eq!(rows.get_value((3, 1)).unwrap().to_string(), "3303641.66");
    assert_eq!(rows.get_value((4, 1)).unwrap().to_string(), "0.01");
    assert!(!xml(&path, "xl/worksheets/sheet1.xml").contains("SUBTOTAL"));
    drop(book);
    fs::remove_file(path).unwrap();
}
