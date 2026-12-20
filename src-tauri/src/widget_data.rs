//! Cekindo Lab 桌面组件 / 常驻通知数据组装（本地规则式，不接大模型、不编造）。
//!
//! 成员状态：每人一行「名字 · 一句话当前工作/最新结果」，取现有群聊最近消息与任务状态
//! 做截断摘要；还在工作中也给当前任务一句话；无数据如实显示「待派活」。

use crate::quota_sources::provider_label;
use crate::storage::{
  AccountKey, AccountsStoreFile, GroupChatMessage, GroupChatRecord, GroupReplyStatus,
  GroupTaskCardStatus,
};
use serde::Serialize;
use serde_json::{json, Value};

const MAX_MESSAGES_SCANNED_PER_GROUP: usize = 300;
const LINE_MAX_CHARS: usize = 46;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetLine {
  pub name: String,
  pub line: String,
  pub percent: Option<u8>,
  pub failed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetPayload {
  pub updated_at_ms: u64,
  pub notification_title: String,
  pub notification_text: String,
  pub king_label: String,
  pub king_percent: Option<u8>,
  pub member_avg_percent: Option<u8>,
  pub task_progress_text: String,
  pub task_done: u32,
  pub task_total: u32,
  pub quota_overview: Vec<WidgetLine>,
  pub member_lines: Vec<WidgetLine>,
  pub coding_plan: Vec<WidgetLine>,
}

/// 去 markdown 符号、压空白、取第一句、截断 —— 规则式一句话摘要。
pub fn summarize_one_line(raw: &str, max_chars: usize) -> String {
  let mut text = String::with_capacity(raw.len());
  for line in raw.lines() {
    let trimmed = line.trim().trim_start_matches(['#', '>', '-', '*', '+', ' ']);
    if trimmed.is_empty() || trimmed.starts_with("```") {
      continue;
    }
    if !text.is_empty() {
      text.push(' ');
    }
    text.push_str(trimmed);
    if text.chars().count() > max_chars * 2 {
      break;
    }
  }
  let cleaned: String = text
    .chars()
    .filter(|c| !matches!(c, '*' | '`' | '#' | '|' | '[' | ']'))
    .collect();
  let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
  // 取第一句（中英文句号/感叹/问号），太短则整段截断。
  let first_sentence = collapsed
    .split_inclusive(['。', '！', '？', '.', '!', '?'])
    .next()
    .unwrap_or("")
    .trim()
    .to_string();
  let chosen = if first_sentence.chars().count() >= 8 {
    first_sentence
  } else {
    collapsed
  };
  truncate_chars(&chosen, max_chars)
}

pub fn truncate_chars(raw: &str, max_chars: usize) -> String {
  let trimmed = raw.trim();
  if trimmed.chars().count() <= max_chars {
    return trimmed.to_string();
  }
  let head: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
  format!("{}…", head.trim_end())
}

fn key_matches(a: &AccountKey, b: &AccountKey) -> bool {
  a.provider_id == b.provider_id && a.uuid == b.uuid
}

struct MemberActivity<'a> {
  message: &'a GroupChatMessage,
  /// 派给他的用户任务原文（找得到时），工作中用来说明在干什么。
  task_text: Option<String>,
}

/// 找某成员最近一条相关群消息：他自己的回复，或派给他的用户消息。
fn latest_member_activity<'a>(
  store: &'a AccountsStoreFile,
  key: &AccountKey,
) -> Option<MemberActivity<'a>> {
  let mut best: Option<MemberActivity<'a>> = None;
  for group in &store.group_chats {
    let messages = &group.messages;
    let start = messages.len().saturating_sub(MAX_MESSAGES_SCANNED_PER_GROUP);
    for (idx, message) in messages.iter().enumerate().skip(start) {
      let is_own_reply = message
        .sender
        .as_ref()
        .is_some_and(|sender| key_matches(sender, key));
      let is_assigned = message.role == "user"
        && message.targets.iter().any(|target| key_matches(target, key));
      if !is_own_reply && !is_assigned {
        continue;
      }
      let better = best
        .as_ref()
        .is_none_or(|current| message.created_at_ms >= current.message.created_at_ms);
      if !better {
        continue;
      }
      let task_text = if is_assigned {
        Some(message.content.clone())
      } else {
        // 回复的工作内容：往前找最近一条派给他的用户消息。
        messages[..idx]
          .iter()
          .rev()
          .find(|prev| {
            prev.role == "user" && prev.targets.iter().any(|t| key_matches(t, key))
          })
          .map(|prev| prev.content.clone())
      };
      best = Some(MemberActivity { message, task_text });
    }
  }
  best
}

fn member_status_line(store: &AccountsStoreFile, key: &AccountKey) -> String {
  // 任务卡优先：正在执行的卡直接说明当前工作。
  for group in &store.group_chats {
    for card in &group.task_cards {
      let owned = card
        .current_owner
        .as_ref()
        .is_some_and(|owner| key_matches(owner, key));
      if owned && card.status == GroupTaskCardStatus::InProgress {
        let step = if card.step_label.trim().is_empty() {
          card.title.clone()
        } else {
          format!("{}（{}）", card.title, card.step_label)
        };
        return format!("工作中 · {}", summarize_one_line(&step, LINE_MAX_CHARS));
      }
      if owned && card.status == GroupTaskCardStatus::Blocked {
        let reason = card
          .last_error
          .clone()
          .unwrap_or_else(|| card.title.clone());
        return format!("受阻 · {}", summarize_one_line(&reason, LINE_MAX_CHARS));
      }
    }
  }
  let Some(activity) = latest_member_activity(store, key) else {
    return "待派活".to_string();
  };
  let message = activity.message;
  let task_snippet = activity
    .task_text
    .as_deref()
    .map(|text| summarize_one_line(text, LINE_MAX_CHARS))
    .filter(|text| !text.is_empty());
  match message.status {
    GroupReplyStatus::Streaming | GroupReplyStatus::Sending => {
      if let Some(stage) = message
        .stage_label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
      {
        format!("工作中 · {}", summarize_one_line(stage, LINE_MAX_CHARS))
      } else if let Some(task) = task_snippet {
        format!("工作中 · {task}")
      } else if !message.content.trim().is_empty() {
        format!(
          "工作中 · {}",
          summarize_one_line(&message.content, LINE_MAX_CHARS)
        )
      } else {
        "工作中".to_string()
      }
    }
    GroupReplyStatus::Queued => match task_snippet {
      Some(task) => format!("排队中 · {task}"),
      None => "排队中".to_string(),
    },
    GroupReplyStatus::WaitingApproval => {
      let what = message
        .pending_approval
        .as_ref()
        .map(|approval| approval.summary.clone())
        .filter(|s| !s.trim().is_empty())
        .or(task_snippet);
      match what {
        Some(text) => format!("等审批 · {}", summarize_one_line(&text, LINE_MAX_CHARS)),
        None => "等审批".to_string(),
      }
    }
    GroupReplyStatus::Done => {
      if message.role == "user" {
        // 最近相关消息是派活本身、还没回复。
        match task_snippet {
          Some(task) => format!("已派活 · {task}"),
          None => "已派活".to_string(),
        }
      } else if message.content.trim().is_empty() {
        "已完成上一任务".to_string()
      } else {
        summarize_one_line(&message.content, LINE_MAX_CHARS)
      }
    }
    GroupReplyStatus::Error => {
      let reason = message
        .error
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or(task_snippet)
        .unwrap_or_else(|| "上一任务出错".to_string());
      format!("出错 · {}", summarize_one_line(&reason, LINE_MAX_CHARS))
    }
    GroupReplyStatus::NeedsAuth => "需重新登录".to_string(),
  }
}

fn most_recent_group(store: &AccountsStoreFile) -> Option<&GroupChatRecord> {
  store.group_chats.iter().max_by_key(|group| {
    group
      .messages
      .last()
      .map(|m| m.created_at_ms)
      .unwrap_or(group.created_at_ms)
  })
}

/// King = 最近活跃群的指挥官；没有指挥官时认 alias 含 King；再没有取第一个 Muse 账号。
fn king_account(store: &AccountsStoreFile) -> Option<(String, Option<u8>, Option<String>)> {
  let lookup = |key: &AccountKey| {
    store
      .accounts
      .iter()
      .find(|acc| acc.provider_id == key.provider_id && acc.uuid == key.uuid)
      .map(|acc| (acc.alias.clone(), acc.quota_percent, acc.quota_text.clone()))
  };
  if let Some(commander) = most_recent_group(store).and_then(|g| g.commander.as_ref()) {
    if let Some(found) = lookup(commander) {
      return Some(found);
    }
  }
  if let Some(acc) = store
    .accounts
    .iter()
    .find(|acc| acc.alias.to_ascii_lowercase().contains("king"))
  {
    return Some((acc.alias.clone(), acc.quota_percent, acc.quota_text.clone()));
  }
  store
    .accounts
    .iter()
    .find(|acc| acc.provider_id.is_muse())
    .map(|acc| (acc.alias.clone(), acc.quota_percent, acc.quota_text.clone()))
}

fn member_avg_percent(store: &AccountsStoreFile) -> Option<u8> {
  let percents: Vec<u32> = store
    .accounts
    .iter()
    .filter_map(|acc| acc.quota_percent.map(u32::from))
    .collect();
  if percents.is_empty() {
    return None;
  }
  Some((percents.iter().sum::<u32>() / percents.len() as u32) as u8)
}

/// 群任务进度：优先任务卡 done/total；没有卡时看最近一轮派活的回复完成数。
fn task_progress(store: &AccountsStoreFile) -> (u32, u32, String) {
  let Some(group) = most_recent_group(store) else {
    return (0, 0, "暂无群任务".to_string());
  };
  if !group.task_cards.is_empty() {
    let total = group.task_cards.len() as u32;
    let done = group
      .task_cards
      .iter()
      .filter(|card| card.status == GroupTaskCardStatus::Done)
      .count() as u32;
    return (done, total, format!("群任务 {done}/{total}"));
  }
  let messages = &group.messages;
  let Some(last_user_idx) = messages.iter().rposition(|m| m.role == "user") else {
    return (0, 0, "暂无群任务".to_string());
  };
  let replies: Vec<&GroupChatMessage> = messages[last_user_idx + 1..]
    .iter()
    .filter(|m| m.role != "user" && m.sender.is_some())
    .collect();
  if replies.is_empty() {
    return (0, 0, "群任务进行中".to_string());
  }
  let done = replies
    .iter()
    .filter(|m| m.status == GroupReplyStatus::Done)
    .count() as u32;
  let total = replies.len() as u32;
  (done, total, format!("群任务 {done}/{total}"))
}

pub fn build_widget_payload(store: &AccountsStoreFile, updated_at_ms: u64) -> WidgetPayload {
  let (king_name, king_percent, king_quota_text) = king_account(store)
    .unwrap_or_else(|| ("King".to_string(), None, None));
  let king_label = match king_percent {
    Some(p) => format!("{king_name} 剩余 {p}%"),
    None => match king_quota_text.filter(|t| !t.trim().is_empty()) {
      Some(text) => format!("{king_name} {}", truncate_chars(&text, 24)),
      None => format!("{king_name} 额度未知"),
    },
  };
  let avg = member_avg_percent(store);
  let (task_done, task_total, task_text) = task_progress(store);
  let notification_text = [
    king_label.clone(),
    avg.map(|p| format!("成员均值 {p}%"))
      .unwrap_or_else(|| "成员均值未知".to_string()),
    task_text.clone(),
  ]
  .join(" · ");

  // 额度总览：账号按剩余升序（最差在前），只取有额度数据的。
  let mut quota_overview: Vec<WidgetLine> = store
    .accounts
    .iter()
    .filter(|acc| acc.quota_percent.is_some() || acc.quota_text.is_some())
    .map(|acc| WidgetLine {
      name: acc.alias.clone(),
      line: match acc.quota_percent {
        Some(p) => format!("剩余 {p}%"),
        None => truncate_chars(acc.quota_text.as_deref().unwrap_or(""), 28),
      },
      percent: acc.quota_percent,
      failed: false,
    })
    .collect();
  quota_overview.sort_by_key(|line| line.percent.unwrap_or(101));
  quota_overview.truncate(8);

  // 成员状态：账号 + 进过群的外部成员，King/指挥官排前面由账号顺序决定。
  let mut member_lines: Vec<WidgetLine> = store
    .accounts
    .iter()
    .map(|acc| {
      let key = AccountKey {
        provider_id: acc.provider_id.clone(),
        uuid: acc.uuid.clone(),
      };
      WidgetLine {
        name: acc.alias.clone(),
        line: member_status_line(store, &key),
        percent: acc.quota_percent,
        failed: false,
      }
    })
    .collect();
  for ext in &store.external_agents {
    let key = ext.account_key();
    let in_group = store
      .group_chats
      .iter()
      .any(|g| g.members.iter().any(|m| key_matches(m, &key)));
    if in_group {
      member_lines.push(WidgetLine {
        name: ext.name.clone(),
        line: member_status_line(store, &key),
        percent: None,
        failed: false,
      });
    }
  }
  member_lines.truncate(10);

  let coding_plan: Vec<WidgetLine> = store
    .quota_sources
    .iter()
    .map(|source| {
      let failed = source.last_error.is_some();
      let line = if failed && source.quota_text.is_none() {
        "查询失败".to_string()
      } else if failed {
        format!(
          "{}（查询失败）",
          truncate_chars(source.quota_text.as_deref().unwrap_or(""), 30)
        )
      } else {
        truncate_chars(
          source.quota_text.as_deref().unwrap_or("尚未查询"),
          36,
        )
      };
      WidgetLine {
        name: if source.name.trim().is_empty() {
          provider_label(&source.provider)
        } else {
          source.name.clone()
        },
        line,
        percent: source.quota_percent,
        failed,
      }
    })
    .collect();

  WidgetPayload {
    updated_at_ms,
    notification_title: "Cekindo Lab".to_string(),
    notification_text,
    king_label,
    king_percent,
    member_avg_percent: avg,
    task_progress_text: task_text,
    task_done,
    task_total,
    quota_overview,
    member_lines,
    coding_plan,
  }
}

pub fn widget_payload_json(store: &AccountsStoreFile, updated_at_ms: u64) -> Value {
  serde_json::to_value(build_widget_payload(store, updated_at_ms))
    .unwrap_or_else(|_| json!({}))
}

/// 常驻通知一行摘要（设置页预览与 Android 通知共用同一文案）。
pub fn notification_summary_line(store: &AccountsStoreFile) -> String {
  build_widget_payload(store, 0).notification_text
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::providers::ProviderId;
  use crate::storage::{AccountRecord, AuthState};

  fn account(alias: &str, uuid: &str, quota_percent: Option<u8>) -> AccountRecord {
    AccountRecord {
      provider_id: ProviderId::muse(),
      uuid: uuid.to_string(),
      alias: alias.to_string(),
      created_at_ms: 0,
      auto_alias: false,
      proxy_url: None,
      proxy_via_relay: false,
      proxy_pool_id: None,
      proxy_pool_node_id: None,
      proxy_session_nonce: None,
      timezone: None,
      avatar_url: None,
      quota_text: None,
      quota_percent,
      quota_detail: None,
      auth_state: AuthState::Authenticated,
      auth_updated_at_ms: 0,
      cookie_expires_at_ms: None,
      cookie_session_only: false,
      lightweight_chat: false,
      cue_agents: Vec::new(),
      active_cue_agent_uid: None,
    }
  }

  #[test]
  fn summarize_strips_markdown_and_takes_first_sentence() {
    let line = summarize_one_line(
      "## 结论\n**已完成** evoduck 中东页上线。后续还要补阿拉伯语版。",
      46,
    );
    assert!(line.contains("已完成"));
    assert!(!line.contains('*'));
  }

  #[test]
  fn member_without_activity_is_idle_not_invented() {
    let mut store = AccountsStoreFile::default();
    store.accounts.push(account("Dondy", "u1", Some(80)));
    let payload = build_widget_payload(&store, 0);
    assert_eq!(payload.member_lines[0].line, "待派活");
  }

  #[test]
  fn notification_line_has_king_avg_and_tasks() {
    let mut store = AccountsStoreFile::default();
    store.accounts.push(account("King", "u1", Some(72)));
    store.accounts.push(account("Esue", "u2", Some(56)));
    let payload = build_widget_payload(&store, 0);
    assert_eq!(payload.notification_text, "King 剩余 72% · 成员均值 64% · 暂无群任务");
  }
}
