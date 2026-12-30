//! The shared ledger lives in the same SQLite file as the contracts. Existing
//! workspaces need no DDL; their normal backup includes the journal and history.
use super::*;
use serde_json::json;
pub(super) const KEY: &str = "payments-ledger-v1";
const MODULE: &str = "contract-experience";
const CONFLICT: &str = "Договор или журнал изменился. Обновите данные и повторите сверку.";
const PROJECTION: [&str; 6] = [
    "payments",
    "paidAmount",
    "paymentStatus",
    "actsStatus",
    "paymentPlannedDate",
    "paymentActualDate",
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Patch {
    id: String,
    expected_updated_at: String,
    fields: Value,
    rechecked_at: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Request {
    root: String,
    revision: u64,
    #[serde(default)]
    first_transfer: bool,
    time_zone: Option<String>,
    records: Vec<Patch>,
    operations: Vec<Value>,
    action: String,
    source: String,
    batch_id: Option<String>,
}

pub(super) fn read(conn: &Connection) -> Result<Option<Value>, String> {
    let payload: Option<String> = conn
        .query_row("SELECT payload FROM drafts WHERE key=?1", [KEY], |r| {
            r.get(0)
        })
        .optional()
        .map_err(|e| e.to_string())?;
    payload
        .map(|text| {
            serde_json::from_str::<Value>(&text)
                .ok()
                .filter(|v| {
                    v["revision"].is_u64() && v["operations"].is_array() && v["audit"].is_array()
                })
                .ok_or_else(|| {
                    "Не удалось прочитать журнал оплат. Восстановите проверенную копию.".to_string()
                })
        })
        .transpose()
}

// A general card import or an older history snapshot may not rewind shared receipts.
pub(super) fn retain_finance(
    previous: &str,
    next: &mut Value,
    restore: bool,
) -> Result<(), String> {
    let prior: Value = serde_json::from_str(previous).map_err(|e| e.to_string())?;
    if !prior["payments"].is_object() {
        return Ok(());
    }
    if !next.is_object() {
        return Err(CONFLICT.into());
    }
    for key in PROJECTION {
        next[key] = prior[key].clone();
    }
    for key in [
        "performingLegalEntityId",
        "customerCompanyId",
        "customer",
        "performingLegalEntity",
        "amount",
        "adjustedAmount",
        "currency",
        "ourShareAmount",
        "date",
        "taxBase",
    ] {
        if restore {
            if let Some(value) = prior.get(key) {
                next[key] = value.clone();
            } else if let Some(o) = next.as_object_mut() {
                o.remove(key);
            }
            continue;
        }
        let old = &prior[key];
        let rename = match key {
            "customer" => prior["customerCompanyId"]
                .as_str()
                .is_some_and(|s| !s.is_empty()),
            "performingLegalEntity" => prior["performingLegalEntityId"]
                .as_str()
                .is_some_and(|s| !s.is_empty()),
            _ => false,
        };
        if !rename
            && !old.is_null()
            && old != ""
            && old != 0
            && old != &next[key]
            && !(old.is_number() && old.as_f64() == next[key].as_f64())
        {
            return Err("Карточка связана с журналом оплат. Проверьте стороны, валюту и исходные условия. Для новой цены откройте «Этапы и оплаты».".into());
        }
    }
    let linked: HashSet<_> = prior["payments"]["documents"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|d| d["attachmentId"].as_str())
        .collect();
    for doc in prior["documents"].as_array().into_iter().flatten() {
        if !linked.contains(doc["id"].as_str().unwrap_or("")) && doc["type"] != "Платёж" {
            continue;
        }
        if !next["documents"].is_array() {
            next["documents"] = json!([]);
        }
        if let Some(docs) = next["documents"].as_array_mut() {
            if let Some(current) = docs.iter_mut().find(|d| d["id"] == doc["id"]) {
                if restore {
                    *current = doc.clone()
                } else if ["relativePath", "sha256"]
                    .iter()
                    .any(|key| current[*key] != doc[*key])
                {
                    return Err(
                        "Файл уже связан с оплатой. Добавьте новую версию отдельным документом."
                            .into(),
                    );
                }
                // A user may revoke disclosure or update verification metadata on the same file.
            } else {
                docs.push(doc.clone())
            }
        }
    }
    Ok(())
}

// A receipt may reference an existing attachment of any category. A historical
// contract revision predating that attachment must not sever this relationship.
pub(super) fn restore_payload(
    conn: &Connection,
    module: &str,
    current: &str,
    snapshot: &str,
) -> Result<Value, String> {
    let mut next: Value =
        serde_json::from_str(snapshot).map_err(|_| "Снимок истории повреждён".to_string())?;
    if module != MODULE {
        return Ok(next);
    }
    retain_finance(current, &mut next, true)?;
    let prior: Value = serde_json::from_str(current).map_err(|e| e.to_string())?;
    if !prior["payments"].is_object() {
        return Ok(next);
    }
    if let Some(ledger) = read(conn)? {
        let ids: HashSet<_> = ledger["operations"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|op| op["attachmentId"].as_str())
            .collect();
        for doc in prior["documents"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|d| d["id"].as_str().is_some_and(|id| ids.contains(id)))
        {
            if !next["documents"].is_array() {
                next["documents"] = json!([]);
            }
            if let Some(docs) = next["documents"].as_array_mut() {
                if let Some(existing) = docs.iter_mut().find(|e| e["id"] == doc["id"]) {
                    *existing = doc.clone()
                } else {
                    docs.push(doc.clone())
                }
            }
        }
    }
    Ok(next)
}

pub(super) fn protected_text(
    module: &str,
    old: Option<&str>,
    next: &Value,
    restore: bool,
) -> Result<String, String> {
    if module == MODULE
        && let Some(previous) = old
    {
        let mut copy = next.clone();
        retain_finance(previous, &mut copy, restore)?;
        return Ok(copy.to_string());
    }
    Ok(next.to_string())
}

fn key_of(op: &Value) -> Result<&str, String> {
    op["id"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "Нет ID платежа".into())
}

fn positive(v: &Value) -> Result<i64, String> {
    v.as_i64()
        .filter(|n| (1..=9_007_199_254_740_991).contains(n))
        .ok_or_else(|| "Сумма должна быть положительным целым числом копеек".into())
}

fn check_ops(ops: &[Value]) -> Result<(), String> {
    let mut ids = HashMap::new();
    let mut external = HashSet::new();
    let mut refunded = HashMap::new();
    for op in ops {
        let id = key_of(op)?;
        if ids.insert(id, op).is_some() {
            return Err("Платёж с таким ID уже есть".into());
        }
        if op["cancelled"] == true {
            continue;
        }
        if let Some(ext) = op["externalId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            && !external.insert((
                op["source"].as_str().unwrap_or_default(),
                op["account"].as_str().unwrap_or_default(),
                ext,
            ))
        {
            return Err("Повтор внешнего ID платежа по этому счёту".into());
        }
        if op["confirmation"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .is_empty()
            || op["date"]
                .as_str()
                .and_then(|d| chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").ok())
                .is_none()
        {
            return Err("Для операции нужны дата и подтверждение".into());
        }
        let mut left = positive(&op["amount"])?;
        for allocation in op["allocations"]
            .as_array()
            .ok_or("Укажите распределения операции")?
        {
            let part = positive(&allocation["amount"])?;
            if part > left {
                return Err("Распределено больше суммы операции".into());
            }
            left -= part;
        }
    }
    for op in ops.iter().filter(|o| o["cancelled"] != true) {
        if let Some(id) = op["refundOf"].as_str() {
            let src = ids
                .get(id)
                .filter(|s| {
                    s["cancelled"] != true
                        && !s["refundOf"].is_string()
                        && s["currency"] == op["currency"]
                        && s["date"].as_str() <= op["date"].as_str()
                })
                .ok_or("Не найден исходный платёж на дату возврата")?;
            let balance = refunded.entry(id).or_insert(positive(&src["amount"])?);
            *balance -= positive(&op["amount"])?;
            if *balance < 0 || op["reason"].as_str().unwrap_or("").trim().is_empty() {
                return Err("Проверьте сумму и причину возврата".into());
            }
        }
    }
    Ok(())
}

// A reassignment changes the contract share only on its effective date.
// A receipt replacing the opening balance does not increase the paid total.
fn receipt_share(op: Option<&Value>, id: &str, day: &str, opening: Option<&str>) -> i128 {
    let Some(op) = op else { return 0 };
    let date = op["date"].as_str().unwrap_or_default();
    if date > day || (op["replacesOpening"] == true && opening.is_some_and(|d| date <= d)) {
        return 0;
    }
    let source = op["history"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|version| version["date"].as_str().is_some_and(|d| d > day))
        .unwrap_or(op);
    source["allocations"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|part| part["contractId"] == id && part["date"].as_str().is_none_or(|d| d <= day))
        .filter_map(|part| part["amount"].as_i64())
        .map(i128::from)
        .sum()
}

// Rebuild checkpoints from the stored record. An older client can omit a
// previous check, but cannot preserve one after changing the money on that day.
fn preserve_reconciliations(
    previous: &Value,
    plan: &mut Value,
    id: &str,
    entries: &[OpeningEntry<'_>],
    changed: &HashSet<String>,
    rechecked_at: Option<&str>,
) -> Result<(), String> {
    let mut edits = HashMap::new();
    for entry in entries {
        let key = key_of(entry.operation)?;
        if changed.contains(key) {
            edits.entry(key).or_insert([None, None])[usize::from(entry.latest)] =
                Some(entry.operation);
        }
    }
    let opening = &plan["legacy"];
    let cutoff = if opening["paidAmount"].as_u64().unwrap_or_default() > 0 {
        opening_day(&opening["asOf"])
    } else {
        None
    };
    let altered = |day: &str| {
        edits.values().any(|[old, new]| {
            receipt_share(*old, id, day, cutoff) != receipt_share(*new, id, day, cutoff)
        })
    };
    let day = (plan["reconciled"] == true)
        .then(|| opening_day(&plan["reconciledAt"]))
        .flatten();
    let mut dates = std::collections::BTreeSet::new();
    let mut pending = previous["pendingReconciliations"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(opening_day)
        .filter(|d| Some(*d) != day)
        .collect::<std::collections::BTreeSet<_>>();
    if previous["reconciled"] == true && previous["legacy"]["asOf"] == opening["asOf"] {
        if plan["reconciled"] == true && altered(day.unwrap_or("9999-12-31")) {
            return Err("Сумма поступлений изменилась. Нужна повторная сверка.".into());
        }
        for date in previous["priorReconciliations"]
            .as_array()
            .into_iter()
            .flatten()
            .chain([&previous["reconciledAt"]])
            .filter_map(opening_day)
        {
            if altered(date) {
                pending.insert(date);
            } else if day.is_some_and(|d| date < d) {
                dates.insert(date);
            }
        }
        // A separate recheck can reinstate one pending day without changing
        // the most recent check. Never do this in the payment transaction.
        if let Some(date) = rechecked_at {
            if !changed.is_empty()
                || day != opening_day(&previous["reconciledAt"])
                || day.is_none_or(|d| d <= date)
                || cutoff.is_some_and(|d| date < d)
                || !pending.remove(date)
            {
                return Err(CONFLICT.into());
            }
            dates.insert(date);
        }
    }
    if let Some(sent) = plan.get("priorReconciliations")
        && !sent.as_array().is_some_and(|values| {
            values
                .iter()
                .all(|d| d.as_str().is_some_and(|s| dates.contains(s)))
        })
    {
        return Err("Даты прежних сверок не совпадают с историей карточки.".into());
    }
    if !dates.is_empty() {
        plan["priorReconciliations"] = json!(dates);
    }
    if !pending.is_empty() {
        plan["pendingReconciliations"] = json!(pending);
    } else if let Some(fields) = plan.as_object_mut() {
        fields.remove("pendingReconciliations");
    }
    Ok(())
}

// Only the latest assignment consumes the balance. A previous assignment
// still determines which side of the cutoff the receipt appeared on.
struct OpeningEntry<'a> {
    operation: &'a Value,
    latest: bool,
    current: Option<&'a Value>,
}

fn opening_day(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| {
        s.len() == 10
            && chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d")
                .is_ok_and(|day| day.to_string() == *s)
    })
}

// A balance is a snapshot, not an extra payment. Its source fields survive
// reconciliation. Bank detail and the remaining stage shares use one budget.
fn check_opening(
    previous: &Value,
    opening: &Value,
    entries: &[OpeningEntry<'_>],
    changed: &HashSet<String>,
) -> Result<(), String> {
    if previous.is_object()
        && [
            "paidAmount",
            "replaced",
            "paymentActualDate",
            "paymentPlannedDate",
            "paymentStatus",
            "actsStatus",
            "source",
        ]
        .iter()
        .any(|key| previous[*key] != opening[*key])
    {
        return Err("Исходные данные входящего сальдо изменены. Обновите карточку.".into());
    }
    if !opening.is_object() {
        return Ok(());
    }
    let total = opening["paidAmount"]
        .as_u64()
        .ok_or("Проверьте входящее сальдо.")?;
    let cutoff = opening_day(&opening["asOf"]);
    let old = opening_day(&previous["asOf"]);
    if cutoff.is_none() && !opening["asOf"].is_null() && opening["asOf"] != "" {
        return Err("Проверьте дату входящего сальдо.".into());
    }
    if total > 0
        && let Some(day) = cutoff
        && opening_day(&opening["paymentActualDate"]).is_some_and(|actual| day < actual)
    {
        return Err("Дата входящего сальдо не может быть раньше даты фактической оплаты из исходной карточки.".into());
    }
    let mut assigned = 0i128;
    let mut pairs = HashSet::new();
    if let Some(parts) = opening.get("allocations") {
        for part in parts.as_array().ok_or("Проверьте распределение сальдо.")?
        {
            let pair = (part["lineId"].as_str(), part["stageId"].as_str());
            if cutoff.is_none() || pair.0.is_none() || pair.1.is_none() || !pairs.insert(pair) {
                return Err("Проверьте дату и распределение сальдо по этапам.".into());
            }
            assigned += i128::from(positive(&part["amount"])?);
        }
    }
    let mut detailed = i128::from(opening["replaced"].as_u64().unwrap_or(0));
    if total > 0 {
        for entry in entries {
            let op = entry.operation;
            let date = op["date"].as_str();
            if old.is_some() && (cutoff.is_none() || (date <= old) != (date <= cutoff)) {
                return Err("Нельзя перенести дату сальдо через дату операции. Для новой сверки измените только дату сверки.".into());
            }
            let Some(part) = entry.current else { continue };
            let replaces = op["replacesOpening"] == true;
            if (old != cutoff || changed.contains(key_of(op)?))
                && (cutoff.is_none() || (date <= cutoff && !replaces))
            {
                return Err(
                    "Сверьте дату входящего сальдо и операции, которые уже в него вошли.".into(),
                );
            }
            if replaces && date <= cutoff {
                let amount = i128::from(positive(&part["amount"])?);
                detailed += if op["refundOf"].is_string() {
                    -amount
                } else {
                    amount
                };
            }
        }
    }
    if detailed < 0 || detailed + assigned > i128::from(total) {
        return Err("Сумма детализации и распределения превышает входящее сальдо.".into());
    }
    Ok(())
}

fn apply(workspace: &Workspace, mut req: Request) -> Result<u64, String> {
    workspace.require_editor()?;
    if workspace.root.to_string_lossy() != req.root
        || req.action.trim().is_empty()
        || req.records.len() > 10000
        || (req.records.is_empty() && req.operations.is_empty())
    {
        return Err("Проверьте рабочую папку и состав изменений".into());
    }
    if req.source == "migration" || req.batch_id.is_some() || req.first_transfer {
        backup_checks::checkpoint(workspace)?;
    }
    let mut db = open_database(&workspace.root, MODULE)?;
    let tx = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let mut ledger = read(&tx)?.unwrap_or_else(|| json!({"revision":0,"operations":[],"audit":[]}));
    if ledger["revision"].as_u64() != Some(req.revision) {
        return Err(CONFLICT.into());
    }
    let updates: HashSet<_> = req.records.iter().map(|p| p.id.as_str()).collect();
    if updates.len() != req.records.len() {
        return Err(CONFLICT.into());
    }
    let ops = ledger["operations"].as_array_mut().ok_or(CONFLICT)?;
    let positions: HashMap<_, _> = ops
        .iter()
        .enumerate()
        .map(|(i, op)| Ok((key_of(op)?.to_owned(), i)))
        .collect::<Result<_, String>>()?;
    let mut changed = HashSet::new();
    let mut prior = Vec::new();
    for op in req.operations {
        let id = key_of(&op)?.to_string();
        if !changed.insert(id.clone()) {
            return Err("Повтор операции в пакете".into());
        }
        let old = positions.get(&id).map(|p| &ops[*p]);
        let cancel_change =
            old.is_some_and(|o| o["cancelled"] == true) != (op["cancelled"] == true);
        for item in old.into_iter().chain([&op]) {
            let history = item["history"]
                .as_array()
                .filter(|_| cancel_change)
                .into_iter()
                .flatten();
            let allocations = [item]
                .into_iter()
                .chain(history)
                .flat_map(|version| version["allocations"].as_array().into_iter().flatten());
            for a in allocations {
                if !updates.contains(a["contractId"].as_str().unwrap_or("")) {
                    return Err(
                        "Не все связанные договоры доступны. Проверьте архив и обновите список."
                            .into(),
                    );
                }
            }
        }
        if let Some(&pos) = positions.get(&id) {
            if ["amount", "date", "currency", "refundOf", "externalId"]
                .iter()
                .any(|k| ops[pos][k] != op[k])
            {
                return Err("Изменить сумму можно только связанной корректировкой".into());
            }
            prior.push(std::mem::replace(&mut ops[pos], op));
        } else {
            ops.push(op);
        }
    }
    check_ops(ops)?;
    let now = Utc::now().to_rfc3339();
    let revision = req.revision.checked_add(1).ok_or(CONFLICT)?;
    ledger["revision"] = json!(revision);
    if ledger.get("timeZone").is_none()
        && let Some(zone) = req.time_zone.filter(|z| !z.is_empty() && z.len() <= 96)
    {
        ledger["timeZone"] = json!(zone);
    }
    ledger["audit"].as_array_mut().ok_or(CONFLICT)?.push(json!({
        "action":req.action,"at":now,"author":workspace.actor_name(),"source":req.source,
        "batchId":req.batch_id,"ids":changed,"contracts":updates,"prior":prior
    }));
    let mut entries: HashMap<&str, Vec<OpeningEntry<'_>>> = HashMap::new();
    let current_ops = ledger["operations"].as_array().ok_or(CONFLICT)?;
    for (op, current) in current_ops
        .iter()
        .map(|op| (op, true))
        .chain(prior.iter().map(|op| (op, false)))
    {
        if op["cancelled"] == true {
            continue;
        }
        let parts = op["allocations"]
            .as_array()
            .ok_or(CONFLICT)?
            .iter()
            .map(|part| (part, current));
        let history = op["history"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|revision| revision["allocations"].as_array().into_iter().flatten())
            .map(|part| (part, false));
        for (part, effective) in parts.chain(history) {
            if let Some(id) = part["contractId"]
                .as_str()
                .filter(|id| updates.contains(id))
            {
                entries.entry(id).or_default().push(OpeningEntry {
                    operation: op,
                    latest: current,
                    current: effective.then_some(part),
                });
            }
        }
    }
    let mut moves = Vec::new();
    let result = (|| -> Result<(), String> {
        for patch in &mut req.records {
            let (old, updated): (String, String) = tx
                .query_row(
                    "SELECT payload,updated_at FROM records WHERE id=?1 AND archived=0",
                    [&patch.id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .map_err(|_| CONFLICT)?;
            if updated != patch.expected_updated_at {
                return Err(CONFLICT.into());
            }
            let mut payload: Value = serde_json::from_str(&old).map_err(|e| e.to_string())?;
            if !patch.fields["payments"].is_object() || !payload.is_object() {
                return Err("Условия договора не определены".into());
            }
            let linked = entries
                .get(patch.id.as_str())
                .map_or(&[][..], Vec::as_slice);
            check_opening(
                &payload["payments"]["legacy"],
                &patch.fields["payments"]["legacy"],
                linked,
                &changed,
            )?;
            preserve_reconciliations(
                &payload["payments"],
                &mut patch.fields["payments"],
                &patch.id,
                linked,
                &changed,
                patch.rechecked_at.as_deref(),
            )?;
            for k in PROJECTION.into_iter().chain(["documents"]) {
                if let Some(v) = patch.fields.get(k) {
                    payload[k] = v.clone();
                }
            }
            finalize_staged_attachments(
                &mut payload,
                &workspace.root,
                MODULE,
                &patch.id,
                &mut moves,
            )?;
            let n=tx.execute("UPDATE records SET payload=?1,updated_at=?2 WHERE id=?3 AND archived=0 AND updated_at=?4",
                params![payload.to_string(),now,patch.id,updated]).map_err(|e|e.to_string())?;
            if n != 1 {
                return Err(CONFLICT.into());
            }
            tx.execute(
                "INSERT INTO history(record_id,action,snapshot,created_at) VALUES(?1,?2,?3,?4)",
                params![patch.id, format!("Оплаты · {}", req.action), old, now],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.execute("INSERT INTO drafts(key,payload,updated_at) VALUES(?1,?2,?3) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at",
           params![KEY,ledger.to_string(),now]).map_err(|e|e.to_string())?;
        workspace.require_editor()?;
        tx.commit()
            .map_err(|e| format!("Журнал не сохранён. Обновите данные и проверьте операцию. {e}"))
    })();
    if result.is_err() {
        rollback_attachment_moves(&moves)
    }
    result.map(|_| revision)
}

#[tauri::command]
pub(super) fn save_payment_changes(
    state: State<'_, AppState>,
    request: Request,
) -> Result<u64, String> {
    let _lock = state
        .maintenance
        .lock()
        .map_err(|_| "Хранилище недоступно")?;
    apply(&state.workspace, request)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::ensure_workspace;
    fn setup() -> (PathBuf, Workspace) {
        let dir = std::env::temp_dir().join(format!("sbk-payments-{}", Uuid::new_v4()));
        ensure_workspace(&dir).unwrap();
        let workspace = Workspace::for_test(dir.clone(), true);
        let db = open_database(&dir, MODULE).unwrap();
        for id in ["a", "b"] {
            db.execute("INSERT INTO records(id,title,payload,archived,created_at,updated_at) VALUES(?1,?1,?2,0,'then','then')",params![id,json!({"number":id,"paidAmount":12,"notes":"сохранить"}).to_string()]).unwrap();
        }
        (dir, workspace)
    }
    fn request(dir: &Path) -> Request {
        let plans=["a","b"].map(|id|json!({"id":id,"fields":{"payments":{"versions":[],"documents":[],"reconciled":true},"paidAmount":5},"expectedUpdatedAt":"then"}));
        serde_json::from_value(json!({"root":dir,"action":"Оплата на два договора","source":"manual","revision":0,"records":plans,
           "operations":[{"id":"one","date":"2026-12-25","amount":1000,"confirmation":"Подтверждение","allocations":[{"contractId":"a","amount":500},{"contractId":"b","amount":500}]}]})).unwrap()
    }
    #[test]
    fn one_receipt_two_cards_conflict_rollback_and_read_only() {
        let (dir, workspace) = setup();
        let db = open_database_read_only(&dir, MODULE).unwrap();
        assert!(read(&db).unwrap().is_none());
        let viewer = Workspace::for_test(dir.clone(), false);
        assert!(apply(&viewer, request(&dir)).is_err());
        assert!(read(&db).unwrap().is_none());
        let mut bad = request(&dir);
        bad.records[1].expected_updated_at = "stale".into();
        assert!(apply(&workspace, bad).is_err());
        assert!(read(&db).unwrap().is_none());
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM records WHERE updated_at='then'",
                [],
                |r| r.get::<_, usize>(0)
            )
            .unwrap(),
            2
        );
        let mut bad = request(&dir);
        bad.operations[0]["amount"] = json!(999);
        assert!(apply(&workspace, bad).is_err());
        assert_eq!(apply(&workspace, request(&dir)).unwrap(), 1);
        assert!(apply(&workspace, request(&dir)).is_err());
        let ledger = read(&db).unwrap().unwrap();
        assert_eq!(ledger["operations"].as_array().unwrap().len(), 1);
        assert_eq!(ledger["audit"][0]["author"], workspace.actor_name());
        for id in ["a", "b"] {
            let saved: String = db
                .query_row("SELECT payload FROM records WHERE id=?1", [id], |r| {
                    r.get(0)
                })
                .unwrap();
            let restored = protected_text(
                MODULE,
                Some(&saved),
                &json!({"number":id,"notes":"вернуть"}),
                true,
            )
            .unwrap();
            let restored: Value = serde_json::from_str(&restored).unwrap();
            assert_eq!(restored["paidAmount"], 5);
            assert_eq!(restored["notes"], "вернуть");
            assert_eq!(restored["payments"]["reconciled"], true);
        }
        drop(db);
        drop(viewer);
        drop(workspace);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn backdated_payment_cannot_reconfirm_an_old_balance_and_history_survives() {
        let (dir, workspace) = setup();
        let db = open_database(&dir, MODULE).unwrap();
        let old = json!({"payments":{"reconciled":true,"reconciledAt":"2026-12-28",
            "priorReconciliations":["2026-11-30","2026-12-25"]},"paidAmount":60000});
        db.execute(
            "UPDATE records SET payload=?1 WHERE id='a'",
            [old.to_string()],
        )
        .unwrap();
        let mut req = request(&dir);
        req.records[0].fields = old.clone();
        let error = apply(&workspace, req).unwrap_err();
        assert!(error.contains("повторная сверка"));
        assert!(read(&db).unwrap().is_none());
        let mut req = request(&dir);
        req.records[0].fields["payments"]["reconciledAt"] = json!("2026-11-30");
        apply(&workspace, req).unwrap();
        let (current, history):(String,String) = db.query_row(
            "SELECT records.payload,history.snapshot FROM records JOIN history ON history.record_id=records.id WHERE records.id='a'",
            [], |r| Ok((r.get(0)?,r.get(1)?))).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&history).unwrap(), old);
        let current: Value = serde_json::from_str(&current).unwrap();
        assert_eq!(current["payments"]["reconciledAt"], "2026-11-30");
        assert_eq!(
            current["payments"]["pendingReconciliations"],
            json!(["2026-12-25", "2026-12-28"])
        );
        let mut latest = current["payments"].clone();
        latest["reconciledAt"] = json!("2026-12-28");
        preserve_reconciliations(
            &current["payments"],
            &mut latest,
            "a",
            &[],
            &HashSet::new(),
            None,
        )
        .unwrap();
        assert_eq!(latest["pendingReconciliations"], json!(["2026-12-25"]));
        let mut earlier = latest.clone();
        earlier["priorReconciliations"] = json!(["2026-11-30", "2026-12-25"]);
        assert!(
            preserve_reconciliations(&latest, &mut earlier, "a", &[], &HashSet::new(), None)
                .is_err()
        );
        preserve_reconciliations(
            &latest,
            &mut earlier,
            "a",
            &[],
            &HashSet::new(),
            Some("2026-12-25"),
        )
        .unwrap();
        assert!(earlier.get("pendingReconciliations").is_none());
        assert_eq!(earlier["reconciledAt"], "2026-12-28");
        assert_eq!(
            earlier["priorReconciliations"],
            json!(["2026-11-30", "2026-12-25"])
        );
        drop(db);
        drop(workspace);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn transferred_receipt_keeps_original_share_until_the_day_of_the_move() {
        let op = json!({"date":"2026-12-05","allocations":[{"contractId":"b","amount":800}],
            "history":[{"date":"2026-12-15","allocations":[{"contractId":"a","amount":800}]}]});
        assert_eq!(receipt_share(Some(&op), "a", "2026-12-14", None), 800);
        assert_eq!(receipt_share(Some(&op), "b", "2026-12-14", None), 0);
        assert_eq!(receipt_share(Some(&op), "a", "2026-12-15", None), 0);
        assert_eq!(receipt_share(Some(&op), "b", "2026-12-15", None), 800);
    }
    #[test]
    fn cancellation_also_requires_previous_contract_and_invalidates_only_its_changed_day() {
        let (dir, workspace) = setup();
        let db = open_database(&dir, MODULE).unwrap();
        let op = json!({"id":"one","date":"2026-12-05","confirmation":"Банк","amount":1000,
            "allocations":[{"contractId":"b","amount":1000}],
            "history":[{"date":"2026-12-15","allocations":[{"contractId":"a","amount":1000}]}]});
        let old = json!({"payments":{"reconciled":true,"reconciledAt":"2026-12-28",
            "priorReconciliations":["2026-11-30","2026-12-14"]}});
        db.execute(
            "UPDATE records SET payload=?1 WHERE id='a'",
            [old.to_string()],
        )
        .unwrap();
        let seed = json!({"revision":0,"operations":[op],"audit":[]});
        db.execute(
            "INSERT INTO drafts(key,payload,updated_at) VALUES(?1,?2,'then')",
            params![KEY, seed.to_string()],
        )
        .unwrap();
        let cancel = || {
            let mut req = request(&dir);
            req.operations[0] = op.clone();
            req.operations[0]["cancelled"] = json!(true);
            req.records[0].fields = old.clone();
            req
        };
        let mut missing = cancel();
        missing.records.remove(0);
        assert!(
            apply(&workspace, missing)
                .unwrap_err()
                .contains("связанные договоры")
        );
        assert!(
            apply(&workspace, cancel())
                .unwrap_err()
                .contains("историей")
        );
        let mut valid = cancel();
        valid.records[0].fields["payments"]["priorReconciliations"] = json!(["2026-11-30"]);
        apply(&workspace, valid).unwrap();
        let current: String = db
            .query_row("SELECT payload FROM records WHERE id='a'", [], |r| r.get(0))
            .unwrap();
        let current: Value = serde_json::from_str(&current).unwrap();
        assert_eq!(
            current["payments"]["pendingReconciliations"],
            json!(["2026-12-14"])
        );
        assert_eq!(current["payments"]["reconciledAt"], "2026-12-28");
        drop(db);
        drop(workspace);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn migration_backup_restores_pre_payment_state() {
        let (dir, workspace) = setup();
        let mut req = request(&dir);
        req.source = "migration".into();
        assert_eq!(apply(&workspace, req).unwrap(), 1);
        let backup = fs::read_dir(dir.join("backups"))
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .find(|p| p.extension().and_then(|v| v.to_str()) == Some("sbkbackup"))
            .unwrap();
        verify_archive(workspace.runtime_root(), &backup).unwrap();
        let (target, temp) = setup();
        restore_backup_impl(&temp, &backup).unwrap();
        let restored = open_database_read_only(&target, MODULE).unwrap();
        assert!(read(&restored).unwrap().is_none());
        assert_eq!(
            restored
                .query_row(
                    "SELECT COUNT(*) FROM records WHERE updated_at='then'",
                    [],
                    |r| r.get::<_, usize>(0)
                )
                .unwrap(),
            2
        );
        drop(restored);
        drop(temp);
        drop(workspace);
        fs::remove_dir_all(dir).unwrap();
        fs::remove_dir_all(target).unwrap();
    }

    fn copy_database(db: &Connection) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("sbk-balance-copy-{}", Uuid::new_v4()));
        ensure_workspace(&dir).unwrap();
        db.backup(
            rusqlite::DatabaseName::Main,
            crate::database::database_path(&dir, MODULE).unwrap(),
            None,
        )
        .unwrap();
        dir
    }

    #[test]
    fn cutoff_cannot_cross_a_split_receipt_even_after_reallocation() {
        let (source, original) = setup();
        let db = open_database(&source, MODULE).unwrap();
        let second = json!({"payments":{"legacy":{"paidAmount":5_000_000,"asOf":"2026-12-10"}}});
        db.execute(
            "UPDATE records SET payload=?1 WHERE id='b'",
            [second.to_string()],
        )
        .unwrap();
        for historical in [false, true] {
            let mut receipt = json!({
                "id":"split","date":"2026-12-05","confirmation":"Учебная выписка","currency":"RUB",
                "amount":2_000_000,"replacesOpening":true,
                "allocations":[{"contractId":"a","amount":1_000_000},{"contractId":"b","amount":1_000_000}]
            });
            if historical {
                receipt["history"] = json!([{"date":"2026-12-15","reason":"Перенос на Б",
                    "allocations":receipt["allocations"]}]);
                receipt["allocations"] =
                    json!([{"contractId":"b","amount":2_000_000,"date":"2026-12-15"}]);
            }
            let seed = json!({"revision":1,"operations":[receipt],"audit":[]});
            db.execute(
                "INSERT OR REPLACE INTO drafts(key,payload,updated_at) VALUES(?1,?2,'then')",
                params![KEY, seed.to_string()],
            )
            .unwrap();
            for (initial, valid, forbidden) in [
                (Some("2026-10-11"), "2026-11-30", "2026-12-05"),
                (None, "2026-12-10", "2026-12-04"),
            ] {
                let mut old = json!({"payments":{"legacy":{"paidAmount":5_000_000,"paymentActualDate":"2026-10-12"}}});
                if let Some(day) = initial {
                    old["payments"]["legacy"]["asOf"] = json!(day);
                }
                db.execute(
                    "UPDATE records SET payload=?1 WHERE id='a'",
                    [old.to_string()],
                )
                .unwrap();
                let dir = copy_database(&db);
                let editor = Workspace::for_test(dir.clone(), true);
                let save = |day: &str, revision: u64, stamp: &str| {
                    let mut fields = old.clone();
                    fields["payments"]["legacy"]["asOf"] = json!(day);
                    let input = json!({"root":dir,"revision":revision,"action":"Сверка","source":"manual",
                        "records":[{"id":"a","fields":fields,"expectedUpdatedAt":stamp}],"operations":[]});
                    apply(&editor, serde_json::from_value(input).unwrap())
                };
                assert!(
                    save("2026-10-10", 1, "then")
                        .unwrap_err()
                        .contains("фактическ")
                );
                // Correct an invalid old balance or supply a previously unknown first date.
                assert_eq!(save(valid, 1, "then"), Ok(2));
                let card = || {
                    let conn = open_database_read_only(&dir, MODULE).unwrap();
                    conn.query_row(
                        "SELECT payload,updated_at FROM records WHERE id='a'",
                        [],
                        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                    )
                    .unwrap()
                };
                let before = card();
                assert!(
                    save(forbidden, 2, &before.1)
                        .unwrap_err()
                        .contains("операци")
                );
                // Dropping the allocation in the same request must not bypass
                // the cutoff check, even if the request omits the prior history.
                let mut fields = old.clone();
                fields["payments"]["legacy"]["asOf"] = json!(forbidden);
                let mut moved = receipt.clone();
                moved["allocations"] = json!([{"contractId":"b","amount":2_000_000}]);
                moved["history"] = json!([]);
                let batch = json!({"root":dir,"revision":2,"action":"Перенос","source":"manual",
                    "records":[{"id":"b","fields":second,"expectedUpdatedAt":"then"},
                               {"id":"a","fields":fields,"expectedUpdatedAt":before.1}],
                    "operations":[moved]});
                assert!(
                    apply(&editor, serde_json::from_value(batch).unwrap())
                        .unwrap_err()
                        .contains("операци")
                );
                assert_eq!(card(), before);
                let copy = open_database_read_only(&dir, MODULE).unwrap();
                let ledger = read(&copy).unwrap().unwrap();
                assert_eq!(ledger["revision"], 2);
                assert_eq!(ledger["operations"], seed["operations"]);
                assert_eq!(ledger["audit"].as_array().unwrap().len(), 1);
                assert_eq!(
                    copy.query_row("SELECT COUNT(*) FROM history", [], |r| r.get::<_, i64>(0))
                        .unwrap(),
                    1
                );
                assert_eq!(read(&db).unwrap().unwrap(), seed);
                drop(copy);
                drop(editor);
                fs::remove_dir_all(dir).unwrap();
            }
        }
        drop(db);
        drop(original);
        fs::remove_dir_all(source).unwrap();
    }

    #[test]
    fn migrated_balance_on_sqlite_copy_preserves_source_history_and_budget() {
        let (source, original) = setup();
        let legacy = json!({
            "source":"Реестр опыта", "paidAmount":5_000_000, "asOf":"2026-11-30",
            "paymentActualDate":"2026-10-12","paymentPlannedDate":"","paymentStatus":"Частично оплачено",
            "actsStatus":"Не подготовлены"
        });
        let prior = json!({
            "currency":"RUB", "amount":100_000, "paidAmount":50_000, "paymentActualDate":"2026-10-12",
            "payments":{"legacy":legacy,"reconciled":true,"reconciledAt":"2026-11-30","documents":[],
                "versions":[{"id":"draft","date":"2026-09-10","currency":"RUB","approved":false,
                    "amount":10_000_000,"basis":"Учебные условия",
                    "stages":[{"id":"s","name":"Работы","amount":10_000_000,"progress":[]}],
                    "lines":[{"id":"l","kind":"Расчёт","amount":10_000_000,
                        "parts":[{"stageId":"s","amount":10_000_000}],"changes":[]}]}]}
        });
        let db = open_database(&source, MODULE).unwrap();
        db.execute(
            "UPDATE records SET payload=?1 WHERE id='a'",
            [prior.to_string()],
        )
        .unwrap();
        let seed = json!({"revision":1,"operations":[],"audit":[{"action":"Перенос"}]});
        db.execute(
            "INSERT INTO drafts(key,payload,updated_at) VALUES(?1,?2,'then')",
            params![KEY, seed.to_string()],
        )
        .unwrap();
        let dir = copy_database(&db);
        let card = |conn: &Connection| {
            let (payload, stamp): (String, String) = conn
                .query_row(
                    "SELECT payload,updated_at FROM records WHERE id='a'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            (serde_json::from_str::<Value>(&payload).unwrap(), stamp)
        };
        let mut current = prior.clone();
        let mut stamp = String::from("then");
        for revision in 1..=4 {
            let mut operations = json!([]);
            if revision == 2 {
                let mut approved = current["payments"]["versions"][0].clone();
                approved["id"] = json!("approved");
                approved["approved"] = json!(true);
                current["payments"]["versions"]
                    .as_array_mut()
                    .unwrap()
                    .push(approved);
                current["payments"]["legacy"]["allocations"] =
                    json!([{"stageId":"s","lineId":"l","amount":3_000_000}]);
            }
            if revision == 3 {
                current["paidAmount"] = json!(60_000);
                current["paymentActualDate"] = json!("2026-12-05");
                operations = json!([
                    {"id":"old","date":"2026-10-12","confirmation":"Детализация","currency":"RUB",
                     "amount":2_000_000,"replacesOpening":true,"allocations":[{"contractId":"a","amount":2_000_000}]},
                    {"id":"new","date":"2026-12-05","confirmation":"Поступление","currency":"RUB",
                     "amount":1_000_000,"allocations":[{"contractId":"a","amount":1_000_000}]}
                ]);
            }
            if revision == 4 {
                current["payments"]["reconciledAt"] = json!("2026-12-28");
            }
            let input = json!({"root":dir,"revision":revision,"action":"Сверка","source":"manual",
                "records":[{"id":"a","fields":current,"expectedUpdatedAt":stamp}],"operations":operations});
            {
                let editor = Workspace::for_test(dir.clone(), true);
                if revision == 4 {
                    let mut unrelated = input.clone();
                    unrelated["records"][0]["fields"]["payments"]["priorReconciliations"] =
                        json!(["2026-12-01"]);
                    assert!(
                        apply(&editor, serde_json::from_value(unrelated).unwrap())
                            .unwrap_err()
                            .contains("историей")
                    );
                    for (field, value) in [
                        ("paidAmount", json!(6_000_000)),
                        ("asOf", json!("2026-10-11")),
                        ("asOf", json!("2026-12-05")),
                        (
                            "allocations",
                            json!([{"stageId":"s","lineId":"l","amount":3_000_001}]),
                        ),
                    ] {
                        let mut invalid = input.clone();
                        invalid["records"][0]["fields"]["payments"]["legacy"][field] = value;
                        assert!(
                            apply(&editor, serde_json::from_value(invalid).unwrap())
                                .unwrap_err()
                                .contains("сальдо")
                        );
                    }
                }
                assert_eq!(
                    apply(&editor, serde_json::from_value(input).unwrap()).unwrap(),
                    revision + 1
                );
            }
            let copy = open_database_read_only(&dir, MODULE).unwrap();
            let (reopened, timestamp) = card(&copy);
            if revision == 4 {
                current["payments"]["priorReconciliations"] = json!(["2026-11-30"]);
            }
            assert_eq!(reopened, current);
            stamp = timestamp;
            let ledger = read(&copy).unwrap().unwrap();
            assert_eq!(
                ledger["operations"].as_array().unwrap().len(),
                if revision < 3 { 0 } else { 2 }
            );
            assert_eq!(
                ledger["audit"].as_array().unwrap().len(),
                (revision + 1) as usize
            );
            assert_eq!(ledger["audit"][0], seed["audit"][0]);
            assert_eq!(
                copy.query_row(
                    "SELECT COUNT(*) FROM history WHERE record_id='a'",
                    [],
                    |r| r.get::<_, u64>(0)
                )
                .unwrap(),
                revision
            );
            let old: String = copy
                .query_row(
                    "SELECT snapshot FROM history WHERE record_id='a' ORDER BY rowid LIMIT 1",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(serde_json::from_str::<Value>(&old).unwrap(), prior);
        }
        assert_eq!(card(&db).0, prior);
        assert_eq!(read(&db).unwrap().unwrap(), seed);
        drop(db);
        drop(original);
        fs::remove_dir_all(dir).unwrap();
        fs::remove_dir_all(source).unwrap();
    }

    #[test]
    fn disclosure_revoke_keeps_link_and_rejects_replaced_document_or_payer() {
        let old = json!({"payments":{"documents":[{"attachmentId":"x"}]},"customerCompanyId":"org",
            "documents":[{"id":"x","relativePath":"test.pdf","sha256":"abc","releaseApproved":true}]});
        let previous = old.to_string();
        let mut next = old.clone();
        next["documents"][0]["releaseApproved"] = json!(false);
        retain_finance(&previous, &mut next, false).unwrap();
        assert_eq!(next["documents"][0]["releaseApproved"], false);
        next["documents"][0]["sha256"] = json!("xyz");
        assert!(retain_finance(&previous, &mut next, false).is_err());
        let mut wrong = old.clone();
        wrong["customerCompanyId"] = json!("other");
        assert!(retain_finance(&previous, &mut wrong, false).is_err());
        retain_finance(&previous, &mut wrong, true).unwrap();
        assert_eq!(wrong["customerCompanyId"], "org");
    }

    #[test]
    fn history_preserves_existing_receipt_file_of_any_type() {
        let (dir, ws) = setup();
        let db = open_database(&dir, MODULE).unwrap();
        let ledger = json!({"revision":3,"audit":[],"operations":[{"attachmentId":"att"}]});
        db.execute(
            "INSERT INTO drafts(key,payload,updated_at) VALUES(?1,?2,'today')",
            params![KEY, ledger.to_string()],
        )
        .unwrap();
        let current = json!({"payments":{"versions":[]},"documents":[{"id":"att","type":"Иное","fileName":"receipt.pdf","releaseApproved":false}]});
        let restored =
            restore_payload(&db, MODULE, &current.to_string(), r#"{"documents":[]}"#).unwrap();
        assert_eq!(restored["documents"], current["documents"]);
        drop(db);
        drop(ws);
        fs::remove_dir_all(dir).unwrap();
    }
    /// Build a separate opt-in demonstration. Neither existing folders nor the configured workspace can be used.
    #[test]
    #[ignore]
    fn write_payment_example() {
        let input = PathBuf::from(std::env::var("SBK_PAYMENT_FIXTURE").unwrap());
        let (_, seed) = seed_payment_workspace(&input);
        assert_eq!(seed["ledger"]["operations"].as_array().unwrap().len(), 2);
    }

    fn seed_payment_workspace(input: &Path) -> (PathBuf, Value) {
        let root = input.parent().unwrap().join("demo-workspace");
        assert!(root.canonicalize().is_err());
        fs::create_dir(&root).unwrap();
        let seed: Value = serde_json::from_slice(&fs::read(input).unwrap()).unwrap();
        ensure_workspace(&root).unwrap();
        for module in MODULES {
            open_database(&root, module).unwrap();
        }
        let db = open_database(&root, MODULE).unwrap();
        let record = &seed["records"][0];
        let now = record["updatedAt"].as_str().unwrap();
        db.execute("INSERT INTO records(id,title,payload,archived,created_at,updated_at) VALUES(?1,?2,?3,0,?4,?5)",
            params![record["id"].as_str().unwrap(),record["title"].as_str().unwrap(),record["payload"].to_string(),record["createdAt"].as_str().unwrap(),now]).unwrap();
        for (key, value) in [
            (KEY, &seed["ledger"]),
            (COMPANY_DIRECTORY_DRAFT_KEY, &seed["companies"]),
        ] {
            db.execute(
                "INSERT INTO drafts(key,payload,updated_at) VALUES(?1,?2,?3)",
                params![key, value.to_string(), now],
            )
            .unwrap();
        }
        assert_eq!(read(&db).unwrap().unwrap(), seed["ledger"]);
        (root, seed)
    }

    /// Replay the same requests the UI submits, in a fresh test database only.
    #[test]
    #[ignore = "Run scripts/payment_acceptance.ts first; see its header"]
    fn replay_payment_case() {
        let dir = PathBuf::from(std::env::var_os("SBK_PAYMENT_CASE").unwrap());
        let (root, seed) = seed_payment_workspace(&dir.join("case.json"));
        let mut states = Vec::new();
        let mut record = seed["records"][0].clone();
        for (index, request) in seed["requests"].as_array().unwrap().iter().enumerate() {
            let mut input = request.clone();
            input["root"] = json!(root);
            input["records"][0]["expectedUpdatedAt"] = record["updatedAt"].clone();
            let req = || serde_json::from_value::<Request>(input.clone()).unwrap();
            let version = (index + 1) as u64;
            {
                let viewer = Workspace::for_test(root.clone(), false);
                assert!(apply(&viewer, req()).is_err());
                let editor = Workspace::for_test(root.clone(), true);
                assert_eq!(apply(&editor, req()).unwrap(), version);
                assert_eq!(apply(&editor, req()).unwrap_err(), CONFLICT);
            }
            let db = open_database_read_only(&root, MODULE).unwrap();
            let mut ledger = read(&db).unwrap().unwrap();
            assert_eq!(ledger["revision"], version);
            assert_eq!(ledger["audit"].as_array().unwrap().len(), index + 1);
            // Do not write real author names to the synthetic verification data.
            ledger["audit"] = json!([]);
            let (payload, updated): (String, String) = db
                .query_row(
                    "SELECT payload,updated_at FROM records WHERE id=?1 AND archived=0",
                    [record["id"].as_str().unwrap()],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            record["payload"] = serde_json::from_str(&payload).unwrap();
            record["updatedAt"] = json!(updated);
            let cards: String = db
                .query_row(
                    "SELECT payload FROM drafts WHERE key=?1",
                    [COMPANY_DIRECTORY_DRAFT_KEY],
                    |r| r.get(0),
                )
                .unwrap();
            let clients: Value = serde_json::from_str(&cards).unwrap();
            assert_eq!(clients, seed["companies"]);
            assert!(
                clients["companies"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|c| c["id"] == record["payload"]["customerCompanyId"]
                        && c["name"] == record["payload"]["customer"])
            );
            let history: u64 = db
                .query_row(
                    "SELECT COUNT(*) FROM history WHERE record_id=?1",
                    [record["id"].as_str().unwrap()],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(history, version);
            states.push(json!({"record":record,"ledger":ledger}));
            println!(
                "reopened revision {version}, paid {}, {history} saved revisions",
                record["payload"]["paidAmount"]
            );
        }
        let output = fs::File::create_new(dir.join("reopened.json")).unwrap();
        serde_json::to_writer(output, &states).unwrap();
    }
}
