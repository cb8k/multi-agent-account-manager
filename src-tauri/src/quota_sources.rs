//! Cekindo Lab 只读额度源（Coding Plan）：OpenCode / MiniMax / 智谱 GLM / Kimi / DeepSeek。
//!
//! 只定时查用量填进现有额度看板（QuotaDetail 双段），不进群、不聊天。
//! key 只存本地 store；请求走 Authorization 头（智谱为裸 key），不进 URL、不进日志；
//! 失败一律返回「查询失败…」，绝不伪造 0。Claude/Codex OAuth 型不在此列（token 轮换风险，二期）。

use crate::storage::{now_ms, QuotaDetail, QuotaSourceRecord};
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

/// 轮询下限：30 分钟（跟随保活量级，绝不高频打接口）。
pub const QUOTA_SOURCE_POLL_INTERVAL_MS: u64 = 30 * 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuotaProviderSpec {
  pub id: &'static str,
  pub label: &'static str,
  pub default_base_url: &'static str,
  pub path: &'static str,
  /// true = Authorization: Bearer <key>；false = Authorization: <key>（智谱）。
  pub bearer: bool,
}

pub const QUOTA_PROVIDERS: &[QuotaProviderSpec] = &[
  QuotaProviderSpec {
    id: "opencode",
    label: "OpenCode Go",
    default_base_url: "https://opencode.ai",
    path: "/zen/go/v1/usage",
    bearer: true,
  },
  QuotaProviderSpec {
    id: "minimax",
    label: "MiniMax",
    default_base_url: "https://www.minimaxi.com",
    path: "/v1/api/openplatform/coding_plan/remains",
    bearer: true,
  },
  QuotaProviderSpec {
    id: "zhipu",
    label: "智谱 GLM",
    default_base_url: "https://open.bigmodel.cn",
    path: "/api/monitor/usage/quota/limit",
    bearer: false,
  },
  QuotaProviderSpec {
    id: "kimi",
    label: "Kimi For Coding",
    default_base_url: "https://api.kimi.com",
    path: "/coding/v1/usages",
    bearer: true,
  },
  QuotaProviderSpec {
    id: "deepseek",
    label: "DeepSeek",
    default_base_url: "https://api.deepseek.com",
    path: "/user/balance",
    bearer: true,
  },
];

pub fn provider_spec(id: &str) -> Option<&'static QuotaProviderSpec> {
  QUOTA_PROVIDERS.iter().find(|spec| spec.id == id)
}

pub fn provider_label(id: &str) -> String {
  provider_spec(id)
    .map(|spec| spec.label.to_string())
    .unwrap_or_else(|| id.to_string())
}

/// 给前端的额度源视图：不含完整 key，只有掩码。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaSourceView {
  pub id: String,
  pub provider: String,
  pub provider_label: String,
  pub name: String,
  pub key_hint: String,
  pub base_url: Option<String>,
  pub created_at_ms: u64,
  pub last_checked_at_ms: u64,
  pub last_error: Option<String>,
  pub quota_text: Option<String>,
  pub quota_percent: Option<u8>,
  pub quota_detail: Option<QuotaDetail>,
}

impl From<&QuotaSourceRecord> for QuotaSourceView {
  fn from(record: &QuotaSourceRecord) -> Self {
    Self {
      id: record.id.clone(),
      provider: record.provider.clone(),
      provider_label: provider_label(&record.provider),
      name: record.name.clone(),
      key_hint: record.key_hint(),
      base_url: record.base_url.clone(),
      created_at_ms: record.created_at_ms,
      last_checked_at_ms: record.last_checked_at_ms,
      last_error: record.last_error.clone(),
      quota_text: record.quota_text.clone(),
      quota_percent: record.quota_percent,
      quota_detail: record.quota_detail.clone(),
    }
  }
}

#[derive(Debug, Clone, PartialEq)]
pub struct QuotaWindow {
  pub label: String,
  pub used_percent: Option<u8>,
  pub value_text: String,
  pub reset_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct QuotaFetchOutcome {
  pub quota_text: String,
  /// 剩余百分比（最差窗口）；余额型为 None。
  pub quota_percent: Option<u8>,
  pub detail: QuotaDetail,
}

fn clamp_percent(value: f64) -> u8 {
  value.round().clamp(0.0, 100.0) as u8
}

fn as_f64(value: Option<&Value>) -> Option<f64> {
  match value? {
    Value::Number(n) => n.as_f64(),
    Value::String(s) => s.trim().trim_end_matches('%').parse::<f64>().ok(),
    _ => None,
  }
}

fn get_any<'a>(obj: &'a Value, keys: &[&str]) -> Option<&'a Value> {
  keys.iter().find_map(|key| obj.get(*key))
}

/// 重置时间 → 相对文案（时区无关）：epoch 毫秒/秒或 ISO 字符串都认。
fn reset_text_from(value: Option<&Value>) -> Option<String> {
  let now = now_ms() as i64;
  let target_ms = match value? {
    Value::Number(n) => {
      let raw = n.as_i64().or_else(|| n.as_f64().map(|f| f as i64))?;
      if raw <= 0 {
        return None;
      }
      // 10 位是秒、13 位是毫秒；更小的是「剩余毫秒/秒」时长。
      if raw > 1_000_000_000_000 {
        raw
      } else if raw > 1_000_000_000 {
        raw * 1000
      } else if raw > 86_400_000 {
        now + raw
      } else {
        now + raw * 1000
      }
    }
    Value::String(s) => parse_iso_to_epoch_ms(s.trim())?,
    _ => return None,
  };
  let diff_ms = target_ms - now;
  if diff_ms <= 0 {
    return Some("即将重置".to_string());
  }
  let mins = diff_ms / 60_000;
  if mins < 60 {
    Some(format!("约 {mins} 分钟后重置"))
  } else if mins < 60 * 48 {
    let hours = mins as f64 / 60.0;
    Some(format!("约 {hours:.1} 小时后重置"))
  } else {
    Some(format!("约 {:.1} 天后重置", mins as f64 / 1440.0))
  }
}

/// 最小 ISO8601 解析（YYYY-MM-DDTHH:MM:SS[.fff][Z|±HH:MM]），不引 chrono。
fn parse_iso_to_epoch_ms(raw: &str) -> Option<i64> {
  let bytes = raw.as_bytes();
  if bytes.len() < 19 {
    return None;
  }
  let num = |from: usize, len: usize| raw.get(from..from + len)?.parse::<i64>().ok();
  let (year, month, day) = (num(0, 4)?, num(5, 2)?, num(8, 2)?);
  let (hour, minute, second) = (num(11, 2)?, num(14, 2)?, num(17, 2)?);
  // days-from-civil（Howard Hinnant 算法）
  let y = if month <= 2 { year - 1 } else { year };
  let era = if y >= 0 { y } else { y - 399 } / 400;
  let yoe = y - era * 400;
  let mp = (month + 9) % 12;
  let doy = (153 * mp + 2) / 5 + day - 1;
  let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  let days = era * 146_097 + doe - 719_468;
  let mut epoch_ms = (((days * 24 + hour) * 60 + minute) * 60 + second) * 1000;
  let tail = &raw[19.min(raw.len())..];
  if let Some(pos) = tail.rfind(['+', '-']) {
    if let Some(offset) = tail.get(pos..) {
      let sign = if offset.starts_with('-') { -1 } else { 1 };
      let digits: String = offset.chars().filter(|c| c.is_ascii_digit()).collect();
      if digits.len() >= 4 {
        let oh: i64 = digits[..2].parse().ok()?;
        let om: i64 = digits[2..4].parse().ok()?;
        epoch_ms -= sign * (oh * 60 + om) * 60_000;
      }
    }
  }
  Some(epoch_ms)
}

fn window_from_percent(
  label: &str,
  used_percent: Option<f64>,
  reset: Option<&Value>,
) -> QuotaWindow {
  let used = used_percent.map(clamp_percent);
  QuotaWindow {
    label: label.to_string(),
    used_percent: used,
    value_text: used.map(|p| format!("已用 {p}%")).unwrap_or_default(),
    reset_text: reset_text_from(reset),
  }
}

/// 窗口组 → 现有 QuotaDetail 双段：第一窗进 plan、第二窗进 extra，第三窗并入 extra 备注。
fn outcome_from_windows(windows: Vec<QuotaWindow>) -> Result<QuotaFetchOutcome, String> {
  let windows: Vec<QuotaWindow> = windows
    .into_iter()
    .filter(|w| w.used_percent.is_some() || !w.value_text.is_empty())
    .collect();
  if windows.is_empty() {
    return Err("查询失败（接口返回无法解析）".to_string());
  }
  let worst_used = windows.iter().filter_map(|w| w.used_percent).max();
  let quota_text = windows
    .iter()
    .map(|w| {
      if let Some(p) = w.used_percent {
        format!("{} 已用 {p}%", w.label)
      } else {
        format!("{} {}", w.label, w.value_text)
      }
    })
    .collect::<Vec<_>>()
    .join(" · ");
  let first = &windows[0];
  let mut detail = QuotaDetail {
    plan_label: first.label.clone(),
    plan_value: first.value_text.clone(),
    plan_subtext: first.reset_text.clone(),
    plan_used_percent: first.used_percent,
    extra_label: None,
    extra_value: None,
    extra_subtext: None,
    extra_used_percent: None,
  };
  if let Some(second) = windows.get(1) {
    detail.extra_label = Some(second.label.clone());
    detail.extra_value = Some(second.value_text.clone());
    detail.extra_used_percent = second.used_percent;
    let mut subtext_parts: Vec<String> = Vec::new();
    if let Some(reset) = &second.reset_text {
      subtext_parts.push(reset.clone());
    }
    for extra in windows.iter().skip(2) {
      let part = match extra.used_percent {
        Some(p) => format!("{} 已用 {p}%", extra.label),
        None => format!("{} {}", extra.label, extra.value_text),
      };
      subtext_parts.push(part);
      if let Some(reset) = &extra.reset_text {
        subtext_parts.push(format!("{} {reset}", extra.label));
      }
    }
    if !subtext_parts.is_empty() {
      detail.extra_subtext = Some(subtext_parts.join(" · "));
    }
  }
  Ok(QuotaFetchOutcome {
    quota_text,
    quota_percent: worst_used.map(|used| 100u8.saturating_sub(used)),
    detail,
  })
}

/// 通用窗口对象解析：认 usedPercent/percent/percentage/usagePercent 等字段名。
fn parse_generic_window(label: &str, obj: &Value) -> Option<QuotaWindow> {
  let used = as_f64(get_any(
    obj,
    &[
      "usedPercent",
      "used_percent",
      "usagePercent",
      "usage_percent",
      "percentage",
      "percent",
      "utilization",
    ],
  ))
  .or_else(|| {
    as_f64(get_any(obj, &["remainingPercent", "remaining_percent"]))
      .map(|remaining| 100.0 - remaining)
  })
  .or_else(|| {
    let used_count = as_f64(get_any(obj, &["used", "usage", "currentValue", "current_value"]))?;
    let limit = as_f64(get_any(obj, &["limit", "total", "quota"]))?;
    if limit > 0.0 {
      Some(used_count / limit * 100.0)
    } else {
      None
    }
  })?;
  // utilization 有时是 0..1 小数
  let used = if used > 0.0 && used <= 1.0 && obj.get("utilization").is_some() {
    used * 100.0
  } else {
    used
  };
  let reset = get_any(
    obj,
    &[
      "resetAt",
      "reset_at",
      "resetTime",
      "reset_time",
      "nextResetTime",
      "resetsAt",
      "endTime",
      "end_time",
    ],
  );
  Some(window_from_percent(label, Some(used), reset))
}

fn parse_opencode(root: &Value) -> Result<QuotaFetchOutcome, String> {
  let scope = root.get("usage").unwrap_or(root);
  let mut windows = Vec::new();
  for (label, keys) in [
    ("5小时", &["fiveHour", "five_hour", "5h", "hourly", "rolling"][..]),
    ("周额度", &["weekly", "week", "7d"][..]),
    ("月额度", &["monthly", "month", "30d"][..]),
  ] {
    if let Some(obj) = get_any(scope, keys) {
      if let Some(window) = parse_generic_window(label, obj) {
        windows.push(window);
      }
    }
  }
  if windows.is_empty() {
    if let Some(list) = get_any(scope, &["windows", "limits"]).and_then(Value::as_array) {
      for (idx, item) in list.iter().enumerate() {
        let label = item
          .get("label")
          .or_else(|| item.get("name"))
          .and_then(Value::as_str)
          .map(str::to_string)
          .unwrap_or_else(|| format!("窗口{}", idx + 1));
        if let Some(window) = parse_generic_window(&label, item) {
          windows.push(window);
        }
      }
    }
  }
  outcome_from_windows(windows)
}

fn parse_minimax(root: &Value) -> Result<QuotaFetchOutcome, String> {
  if let Some(code) = root
    .get("base_resp")
    .and_then(|b| b.get("status_code"))
    .and_then(Value::as_i64)
  {
    if code != 0 {
      return Err(format!("查询失败（MiniMax 状态码 {code}）"));
    }
  }
  let remains = root
    .get("model_remains")
    .or_else(|| root.get("data").and_then(|d| d.get("model_remains")))
    .and_then(Value::as_array)
    .ok_or_else(|| "查询失败（接口返回无法解析）".to_string())?;
  // 取 5h 总量最大的模型项（主额度），避免分模型小项误导。
  let entry = remains
    .iter()
    .max_by_key(|item| {
      as_f64(item.get("current_interval_total_count")).unwrap_or(0.0) as i64
    })
    .ok_or_else(|| "查询失败（接口返回无法解析）".to_string())?;
  let used_percent = |total_key: &str, remaining_key: &str, remaining_pct_key: &str| -> Option<f64> {
    if let Some(remaining_pct) = as_f64(entry.get(remaining_pct_key)) {
      return Some(100.0 - remaining_pct);
    }
    let total = as_f64(entry.get(total_key))?;
    // 字段名 usage_count 实为剩余次数（官方接口既有语义）。
    let remaining = as_f64(entry.get(remaining_key))?;
    if total > 0.0 {
      Some((total - remaining).max(0.0) / total * 100.0)
    } else {
      None
    }
  };
  let mut windows = Vec::new();
  if let Some(used) = used_percent(
    "current_interval_total_count",
    "current_interval_usage_count",
    "current_interval_remaining_percent",
  ) {
    windows.push(window_from_percent(
      "5小时",
      Some(used),
      entry.get("remains_time"),
    ));
  }
  if let Some(used) = used_percent(
    "current_weekly_total_count",
    "current_weekly_usage_count",
    "current_weekly_remaining_percent",
  ) {
    windows.push(window_from_percent(
      "周额度",
      Some(used),
      entry.get("weekly_remains_time"),
    ));
  }
  outcome_from_windows(windows)
}

fn parse_zhipu(root: &Value) -> Result<QuotaFetchOutcome, String> {
  let data = root.get("data").unwrap_or(root);
  let limits = data
    .get("limits")
    .and_then(Value::as_array)
    .ok_or_else(|| "查询失败（接口返回无法解析）".to_string())?;
  let mut windows: Vec<(u8, QuotaWindow)> = Vec::new();
  for item in limits {
    let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
    let unit = item.get("unit").and_then(Value::as_i64).unwrap_or(0);
    let number = item.get("number").and_then(Value::as_i64).unwrap_or(0);
    let (order, label) = match (kind, unit, number) {
      ("TOKENS_LIMIT", 3, _) => (0, "5小时"),
      ("TOKENS_LIMIT", 6, _) => (1, "周额度"),
      ("TOKENS_LIMIT", _, _) => (1, "周额度"),
      ("TIME_LIMIT", _, _) => (2, "月额度（MCP）"),
      _ => continue,
    };
    if let Some(window) = parse_generic_window(label, item) {
      windows.push((order, window));
    }
  }
  windows.sort_by_key(|(order, _)| *order);
  outcome_from_windows(windows.into_iter().map(|(_, w)| w).collect())
}

fn parse_kimi(root: &Value) -> Result<QuotaFetchOutcome, String> {
  let mut windows = Vec::new();
  if let Some(limits) = root.get("limits").and_then(Value::as_array) {
    for item in limits {
      let detail = item.get("detail").unwrap_or(item);
      if let Some(window) = parse_generic_window("5小时", detail) {
        windows.push(window);
        break;
      }
    }
  }
  if let Some(usage) = root.get("usage") {
    if let Some(window) = parse_generic_window("周额度", usage) {
      windows.push(window);
    }
  }
  outcome_from_windows(windows)
}

fn parse_deepseek(root: &Value) -> Result<QuotaFetchOutcome, String> {
  let infos = root
    .get("balance_infos")
    .and_then(Value::as_array)
    .ok_or_else(|| "查询失败（接口返回无法解析）".to_string())?;
  let info = infos
    .iter()
    .find(|item| item.get("currency").and_then(Value::as_str) == Some("CNY"))
    .or_else(|| infos.first())
    .ok_or_else(|| "查询失败（接口返回无法解析）".to_string())?;
  let currency = info.get("currency").and_then(Value::as_str).unwrap_or("CNY");
  let symbol = if currency == "CNY" { "¥" } else { "$" };
  let total = info
    .get("total_balance")
    .and_then(Value::as_str)
    .map(str::to_string)
    .or_else(|| as_f64(info.get("total_balance")).map(|v| format!("{v:.2}")))
    .ok_or_else(|| "查询失败（接口返回无法解析）".to_string())?;
  let granted = info.get("granted_balance").and_then(Value::as_str);
  let topped = info.get("topped_up_balance").and_then(Value::as_str);
  let subtext = match (granted, topped) {
    (Some(g), Some(t)) => Some(format!("赠送 {symbol}{g} · 充值 {symbol}{t}")),
    _ => None,
  };
  Ok(QuotaFetchOutcome {
    quota_text: format!("余额 {symbol}{total}"),
    quota_percent: None,
    detail: QuotaDetail {
      plan_label: "余额".to_string(),
      plan_value: format!("{symbol}{total}"),
      plan_subtext: subtext,
      plan_used_percent: None,
      extra_label: None,
      extra_value: None,
      extra_subtext: None,
      extra_used_percent: None,
    },
  })
}

pub fn parse_quota_response(provider: &str, root: &Value) -> Result<QuotaFetchOutcome, String> {
  match provider {
    "opencode" => parse_opencode(root),
    "minimax" => parse_minimax(root),
    "zhipu" => parse_zhipu(root),
    "kimi" => parse_kimi(root),
    "deepseek" => parse_deepseek(root),
    _ => Err("查询失败（未知额度源类型）".to_string()),
  }
}

fn resolve_endpoint(record: &QuotaSourceRecord, spec: &QuotaProviderSpec) -> Result<String, String> {
  let base = record
    .base_url
    .as_deref()
    .map(str::trim)
    .filter(|s| !s.is_empty())
    .unwrap_or(spec.default_base_url)
    .trim_end_matches('/');
  if !(base.starts_with("https://")
    || base.starts_with("http://127.0.0.1")
    || base.starts_with("http://localhost"))
  {
    return Err("额度源端点必须为 https:// 地址".to_string());
  }
  Ok(format!("{base}{}", spec.path))
}

/// 查询单个额度源。错误文案已脱敏（不含 key、不含响应体）。
pub async fn fetch_quota_source(record: &QuotaSourceRecord) -> Result<QuotaFetchOutcome, String> {
  let spec = provider_spec(&record.provider)
    .ok_or_else(|| "查询失败（未知额度源类型）".to_string())?;
  let key = record.api_key.trim();
  if key.is_empty() {
    return Err("查询失败（未填写 API key）".to_string());
  }
  let endpoint = resolve_endpoint(record, spec)?;
  let client = crate::platform::new_reqwest_client_builder_with_alpn(true)
    .http1_only()
    .tcp_nodelay(true)
    .connect_timeout(Duration::from_secs(10))
    .timeout(Duration::from_secs(20))
    .build()
    .map_err(|_| "查询失败（HTTP 客户端初始化失败）".to_string())?;
  let mut request = client
    .get(&endpoint)
    .header(reqwest::header::ACCEPT, "application/json");
  request = if spec.bearer {
    request.bearer_auth(key)
  } else {
    request.header(reqwest::header::AUTHORIZATION, key)
  };
  let response = request
    .send()
    .await
    .map_err(|_| "查询失败（网络错误）".to_string())?;
  let status = response.status();
  if !status.is_success() {
    return Err(format!("查询失败（HTTP {}）", status.as_u16()));
  }
  let body: Value = response
    .json()
    .await
    .map_err(|_| "查询失败（接口返回无法解析）".to_string())?;
  parse_quota_response(&record.provider, &body)
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  #[test]
  fn parses_opencode_windows() {
    let outcome = parse_quota_response(
      "opencode",
      &json!({"usage": {
        "fiveHour": {"usedPercent": 42, "resetAt": "2999-01-01T00:00:00Z"},
        "weekly": {"usedPercent": 18},
        "monthly": {"usedPercent": 7}
      }}),
    )
    .unwrap();
    assert_eq!(outcome.quota_percent, Some(58));
    assert_eq!(outcome.detail.plan_used_percent, Some(42));
    assert_eq!(outcome.detail.extra_used_percent, Some(18));
    assert!(outcome.detail.extra_subtext.unwrap().contains("月额度"));
  }

  #[test]
  fn parses_minimax_remaining_counts() {
    let outcome = parse_quota_response(
      "minimax",
      &json!({
        "model_remains": [{
          "model_name": "MiniMax-M2",
          "current_interval_total_count": 1000,
          "current_interval_usage_count": 750,
          "current_weekly_total_count": 10000,
          "current_weekly_usage_count": 9000,
          "remains_time": 3600000
        }],
        "base_resp": {"status_code": 0}
      }),
    )
    .unwrap();
    assert_eq!(outcome.detail.plan_used_percent, Some(25));
    assert_eq!(outcome.detail.extra_used_percent, Some(10));
    assert_eq!(outcome.quota_percent, Some(75));
  }

  #[test]
  fn parses_zhipu_limits() {
    let outcome = parse_quota_response(
      "zhipu",
      &json!({"code": 200, "data": {"limits": [
        {"type": "TOKENS_LIMIT", "unit": 3, "number": 5, "percentage": 63},
        {"type": "TOKENS_LIMIT", "unit": 6, "number": 1, "percentage": 21},
        {"type": "TIME_LIMIT", "unit": 5, "number": 1, "percentage": 5}
      ]}}),
    )
    .unwrap();
    assert_eq!(outcome.detail.plan_label, "5小时");
    assert_eq!(outcome.detail.plan_used_percent, Some(63));
    assert_eq!(outcome.quota_percent, Some(37));
  }

  #[test]
  fn parses_kimi_limits_and_weekly() {
    let outcome = parse_quota_response(
      "kimi",
      &json!({
        "usage": {"limit": "1000", "used": "300", "remaining": "700"},
        "limits": [{"window": {"duration": 300, "timeUnit": "TIME_UNIT_MINUTE"},
                    "detail": {"limit": "200", "used": "150", "remaining": "50"}}]
      }),
    )
    .unwrap();
    assert_eq!(outcome.detail.plan_used_percent, Some(75));
    assert_eq!(outcome.detail.extra_used_percent, Some(30));
  }

  #[test]
  fn parses_deepseek_balance_without_fake_percent() {
    let outcome = parse_quota_response(
      "deepseek",
      &json!({"is_available": true, "balance_infos": [
        {"currency": "CNY", "total_balance": "88.50", "granted_balance": "10.00", "topped_up_balance": "78.50"}
      ]}),
    )
    .unwrap();
    assert_eq!(outcome.quota_percent, None);
    assert!(outcome.quota_text.contains("88.50"));
  }

  #[test]
  fn unknown_shape_is_failure_not_zero() {
    let err = parse_quota_response("opencode", &json!({"hello": "world"})).unwrap_err();
    assert!(err.contains("查询失败"));
  }
}
