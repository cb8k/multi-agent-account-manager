// Cekindo Lab 锁屏/应用内看板（0.9.20）。
//
// 数据：只读现有 ManagerSnapshot（账号/群聊任务卡/群消息/单聊消息/审批/额度），
// 前端一处聚合 BoardSnapshot，任务页与成员页共用；没有真实数据的字段明确标注，
// 不造假数据。设备看板页无数据源，不做：
// shortcut: 三页先做任务/成员两页, 设备状态有现成上报源时再加第三页
//
// 锁屏分级（Otto 拍板）：锁态只露看板只读层，筛选/展开/置顶/稍后提醒/静音免解锁；
// 审批通过、异常重新执行先走系统 BiometricPrompt/设备凭据验证（原生命令
// authenticate_board_action，不自建密码）；正常解锁后看板自动退场回桌面，
// 不跳进应用、不拦解锁路径。锁态查不到时按锁态处理（默认拒绝）。

import { invoke } from "@tauri-apps/api/core";
import { escapeHtml, t } from "./i18n";
import "./board.css";
import type {
  AccountKey,
  DirectApprovalOption,
  GroupChatMessage,
  LedgerStatus,
  LedgerTask,
  ManagerSnapshot,
  MemberRole,
  MemberRoleKind,
} from "./types";

export interface BoardHooks {
  getSnapshot(): ManagerSnapshot | null;
  openLockSettings(): void;
  /** 审批/重试命令返回新快照后回写主状态。 */
  onSnapshot(next: ManagerSnapshot): void;
  openGroup(groupId: string): void;
  openDirect(providerId: string, uuid: string): void;
}

type BoardStatus = "pending" | "error" | "running" | "waiting" | "done" | "replied";

interface BoardStep {
  label: string;
  atMs: number | null;
}

interface BoardApproval {
  kind: "group" | "direct";
  groupId: string | null;
  providerId: string | null;
  uuid: string | null;
  msgId: string;
  summary: string;
  options: DirectApprovalOption[];
  needsInput: boolean;
}

interface BoardRetry {
  kind: "group" | "direct";
  groupId: string | null;
  providerId: string | null;
  uuid: string | null;
  msgId: string;
}

interface BoardTask {
  id: string;
  status: BoardStatus;
  title: string;
  memberKey: string;
  memberName: string;
  detail: string;
  sourceLabel: string;
  updatedAtMs: number;
  steps: BoardStep[];
  approval: BoardApproval | null;
  retry: BoardRetry | null;
  openGroupId: string | null;
  openDirect: { providerId: string; uuid: string } | null;
  mergedCount: number;
  ledgerId: string | null;
}

interface BoardMember {
  key: string;
  name: string;
  providerLabel: string;
  presenceLabel: string;
  presenceKind: "online" | "warn" | "unknown";
  workLabel: string;
  quotaPercent: number | null;
  quotaText: string | null;
  role: MemberRoleKind | null;
}

interface BoardSnapshot {
  tasks: BoardTask[];
  members: BoardMember[];
  counts: Record<BoardStatus, number>;
}

interface LockState {
  supported: boolean;
  locked: boolean;
  secure: boolean;
  muteUntilMs: number;
  openBoardRequested: boolean;
}

const STATUS_ORDER: BoardStatus[] = ["pending", "error", "running", "waiting", "done", "replied"];
const STATUS_LABEL: Record<BoardStatus, string> = {
  pending: "待确认",
  error: "异常",
  running: "进行中",
  waiting: "待执行",
  replied: "已回复",
  done: "已完成",
};
const DONE_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_MESSAGES_SCANNED_PER_CHAT = 300;
const PAGE_SIZE = 5;
const PREFS_KEY = "cekindo-board-prefs-v1";
const STALE_AFTER_MS = 5 * 60 * 1000;

interface BoardPrefs {
  pinnedIds: string[];
  snoozedUntil: Record<string, number>;
  muteUntilMs: number;
  quotaMonitor: boolean;
}

let hooks: BoardHooks | null = null;
let rootEl: HTMLElement | null = null;
let boardOpen = false;
let openedFromLock = false;
let lockState: LockState | null = null;
let polling = false;
let lockPollTimer: number | null = null;
let clockTimer: number | null = null;
let lastSnapshotRef: ManagerSnapshot | null = null;
let lastSyncAtMs = 0;
let activePage: "tasks" | "members" = "tasks";
let statusFilter: BoardStatus | null = null;
let memberFilter: string | null = null;
let expandedTaskId: string | null = null;
let showAllTasks = false;
let actionBusyId: string | null = null;
let retryArmedId: string | null = null;
let boardNotice = "";
let ledgerFormOpen = false;
let prefs: BoardPrefs = loadPrefs();

function loadPrefs(): BoardPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<BoardPrefs>;
      return {
        pinnedIds: Array.isArray(parsed.pinnedIds) ? parsed.pinnedIds : [],
        snoozedUntil:
          parsed.snoozedUntil && typeof parsed.snoozedUntil === "object"
            ? parsed.snoozedUntil
            : {},
        muteUntilMs: typeof parsed.muteUntilMs === "number" ? parsed.muteUntilMs : 0,
        quotaMonitor: Boolean(parsed.quotaMonitor),
      };
    }
  } catch {
    // 本地偏好损坏时按默认走，不阻塞看板。
  }
  return { pinnedIds: [], snoozedUntil: {}, muteUntilMs: 0, quotaMonitor: false };
}

function savePrefs(): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // 存储不可用时静默，置顶/静音只在本次打开期间有效。
  }
}

function keyOf(key: AccountKey | null | undefined): string {
  return key ? `${key.providerId}:${key.uuid}` : "";
}

function snippet(raw: string | null | undefined, max = 42): string {
  const clean = (raw ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#>*`_|\[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function accountName(snapshot: ManagerSnapshot, key: AccountKey | null | undefined): string {
  if (!key) return t("未指派");
  const acc = snapshot.accounts.find(
    (a) => a.providerId === key.providerId && a.uuid === key.uuid
  );
  if (acc) return acc.alias;
  const ext = snapshot.externalAgents.find(
    (e) => `external:${e.id}` === key.uuid || e.id === key.uuid
  );
  return ext?.name ?? t("未知成员");
}

function providerLabel(snapshot: ManagerSnapshot, providerId: string): string {
  return (
    snapshot.providers.find((p) => p.id === providerId)?.shortName ??
    snapshot.providers.find((p) => p.id === providerId)?.name ??
    providerId
  );
}

/** 消息 → 看板任务。title 优先取派活原文，其次阶段/内容摘要；步骤只用真实字段。 */
function taskFromMessage(
  snapshot: ManagerSnapshot,
  args: {
    chatLabel: string;
    messages: GroupChatMessage[];
    prompts: Map<string, string>;
    index: number;
    groupId: string | null;
    direct: { providerId: string; uuid: string } | null;
  }
): BoardTask | null {
  const msg = args.messages[args.index];
  if (msg.role === "user") return null;
  const now = Date.now();
  let status: BoardStatus;
  switch (msg.status) {
    case "waiting_approval":
      status = "pending";
      break;
    case "error":
    case "needs_auth":
      status = "error";
      break;
    case "queued":
      status = "waiting";
      break;
    case "sending":
    case "streaming":
      status = "running";
      break;
    case "done":
      if (now - msg.createdAtMs > DONE_WINDOW_MS) return null;
      status = "replied"; // 消息传输完成不等于任务交付。
      break;
    default:
      return null;
  }
  const senderKey = msg.sender ?? (args.direct
    ? { providerId: args.direct.providerId, uuid: args.direct.uuid }
    : null);
  const memberName = msg.senderName?.trim() || accountName(snapshot, senderKey);
  // 并行派活时只按来源 ID 查找，不能用时间上最近的一条代替。
  const root = msg.task?.userMsgId || msg.replyToId;
  const taskText = root ? snippet(args.prompts.get(root)) : "";
  const approval = msg.pendingApproval ?? null;
  const title =
    taskText ||
    snippet(msg.stageLabel) ||
    snippet(approval?.summary) ||
    t("未关联任务");
  let detail: string;
  if (status === "pending") {
    detail = snippet(approval?.summary) || t("等你确认");
  } else if (status === "error") {
    detail =
      msg.status === "needs_auth"
        ? t("需重新登录")
        : snippet(msg.error) || t("执行出错");
  } else if (status === "waiting") {
    detail = t("排队中");
  } else if (status === "running") {
    detail =
      snippet(msg.stageLabel) ||
      t("执行中");
  } else {
    detail = snippet(msg.content) || t("已回复");
  }
  const steps: BoardStep[] = [];
  if (taskText) steps.push({ label: `${t("派活")}：${taskText}`, atMs: null });
  if (msg.stageLabel?.trim()) {
    steps.push({ label: `${t("当前阶段")}：${snippet(msg.stageLabel, 80)}`, atMs: null });
  }
  if (approval?.summary?.trim()) {
    steps.push({ label: `${t("等待确认")}：${snippet(approval.summary, 80)}`, atMs: msg.createdAtMs });
  }
  if (msg.error?.trim()) {
    steps.push({ label: `${t("错误")}：${snippet(msg.error, 120)}`, atMs: msg.createdAtMs });
  }
  steps.push({
    label: `${t("状态")}：${STATUS_LABEL[status]}`,
    atMs: msg.createdAtMs,
  });
  return {
    id: `${args.groupId ? `group:${args.groupId}` : `direct:${args.direct?.providerId}:${args.direct?.uuid}`}:msg:${msg.id}`,
    status,
    title,
    memberKey: keyOf(senderKey),
    memberName,
    detail,
    sourceLabel: args.chatLabel,
    updatedAtMs: msg.createdAtMs,
    steps,
    approval:
      status === "pending" && approval
        ? {
            kind: args.groupId ? "group" : "direct",
            groupId: args.groupId,
            providerId: args.direct?.providerId ?? null,
            uuid: args.direct?.uuid ?? null,
            msgId: msg.id,
            summary: approval.summary,
            options: approval.options ?? [],
            needsInput: Boolean(approval.inputMode),
          }
        : null,
    retry:
      status === "error" && msg.status === "error"
        ? {
            kind: args.groupId ? "group" : "direct",
            groupId: args.groupId,
            providerId: args.direct?.providerId ?? null,
            uuid: args.direct?.uuid ?? null,
            msgId: msg.id,
          }
        : null,
    openGroupId: args.groupId,
    openDirect: args.direct,
    mergedCount: 1,
    ledgerId: null,
  };
}


/* ---- 本地任务台账（Pachat 原语本地化：纯本地，不连外部服务器） ---- */
export const LEDGER_STATUS_LABEL: Record<LedgerStatus, string> = {
  todo: "待开工", doing: "进行中", blocked: "卡点", review: "待验收", done: "已完成",
};
export const ROLE_LABEL: Record<MemberRoleKind, string> = {
  lead: "领队", exec: "执行", checker: "核查",
};

export function ledgerOverdue(task: LedgerTask, now: number): boolean {
  return task.status !== "done" && Boolean(task.dueAtMs) && (task.dueAtMs as number) < now;
}
export function ledgerAwaitingChoice(task: LedgerTask): boolean {
  return Boolean(task.choices) && task.choices?.chosen == null;
}
/** 台账状态 → 看板状态：待验收/待拍板→待确认，卡点/逾期→异常。 */
export function ledgerBoardStatus(task: LedgerTask, now: number): BoardStatus {
  if (ledgerOverdue(task, now) || task.status === "blocked") return "error";
  if (ledgerAwaitingChoice(task) || task.status === "review") return "pending";
  if (task.status === "doing") return "running";
  if (task.status === "done") return "done";
  return "waiting";
}
/** 抢任务防重：已被指派的不能被别人重复认领；未指派才可认领。 */
export function claimLedgerTask(
  tasks: LedgerTask[], id: string, memberKey: string, memberName: string, now: number
): { tasks: LedgerTask[]; error: string | null } {
  const task = tasks.find((item) => item.id === id);
  if (!task) return { tasks, error: "任务不存在" };
  const current = task.assignee ? `${task.assignee.providerId}:${task.assignee.uuid}` : "";
  if (current && current !== memberKey) {
    return { tasks, error: `已被 ${task.assigneeName || "他人"} 认领，不能重复抢` };
  }
  if (current === memberKey) return { tasks, error: null };
  const [providerId, ...rest] = memberKey.split(":");
  return {
    error: null,
    tasks: tasks.map((item) => item.id === id ? {
      ...item,
      assignee: { providerId, uuid: rest.join(":") },
      assigneeName: memberName,
      status: item.status === "todo" ? "doing" as LedgerStatus : item.status,
      updatedAtMs: now,
      progress: [...item.progress, { text: `${memberName} 认领开工`, by: memberName, atMs: now }],
    } : item),
  };
}
/** 拍板：记录选择并推进状态（待验收→已完成，其余→进行中）。 */
export function decideLedgerChoice(
  tasks: LedgerTask[], id: string, optionIndex: number, now: number
): LedgerTask[] {
  return tasks.map((task) => {
    if (task.id !== id || !task.choices || task.choices.chosen != null) return task;
    if (optionIndex < 0 || optionIndex >= task.choices.options.length) return task;
    return {
      ...task,
      choices: { ...task.choices, chosen: optionIndex },
      status: task.status === "review" ? "done" as LedgerStatus : "doing" as LedgerStatus,
      updatedAtMs: now,
      progress: [...task.progress, {
        text: `已拍板：${task.choices.options[optionIndex]}`,
        by: "Otto",
        atMs: now,
      }],
    };
  });
}

function ledgerBoardTasks(snapshot: ManagerSnapshot, now: number): BoardTask[] {
  return (snapshot.ledgerTasks ?? []).flatMap((task) => {
    const status = ledgerBoardStatus(task, now);
    if (status === "done" && now - task.updatedAtMs > DONE_WINDOW_MS) return [];
    const overdue = ledgerOverdue(task, now);
    const steps: BoardStep[] = [
      { label: `${t("台账创建")}：${snippet(task.title, 80)}`, atMs: task.createdAtMs },
    ];
    if (task.handoffFrom) {
      steps.push({ label: `↪ ${t("转交自")} ${task.handoffFrom}`, atMs: null });
    }
    if (task.dueAtMs) {
      steps.push({
        label: `${t("预计回传")}：${new Date(task.dueAtMs).toLocaleString([], { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}${overdue ? `（${t("已逾期")}）` : ""}`,
        atMs: null,
      });
    }
    for (const entry of task.progress) {
      steps.push({ label: `${entry.by ? `${entry.by}：` : ""}${snippet(entry.text, 100)}`, atMs: entry.atMs });
    }
    if (task.choices) {
      steps.push({
        label: task.choices.chosen == null
          ? `${t("待拍板")}：${snippet(task.choices.question, 60)}`
          : `${t("已拍板")}：${task.choices.options[task.choices.chosen] ?? ""}`,
        atMs: null,
      });
    }
    const detail = overdue
      ? t("已逾期")
      : ledgerAwaitingChoice(task)
        ? t("待拍板")
        : t(LEDGER_STATUS_LABEL[task.status]);
    return [{
      id: `ledger:${task.id}`,
      status,
      title: snippet(task.title) || t("未命名任务"),
      memberKey: task.assignee ? keyOf(task.assignee) : "",
      memberName: task.assigneeName?.trim() || t("未指派"),
      detail: task.handoffFrom ? `↪ ${detail}` : detail,
      sourceLabel: t("任务台账"),
      updatedAtMs: task.updatedAtMs,
      steps,
      approval: null,
      retry: null,
      openGroupId: null,
      openDirect: null,
      mergedCount: 1,
      ledgerId: task.id,
    }];
  });
}

/** 一处聚合：群任务卡 + 群/单聊消息 + 账号异常 + 本地台账 → BoardSnapshot。 */
function promptsFor(messages: GroupChatMessage[]): Map<string, string> {
  const prompts = new Map<string, string>();
  for (const msg of messages) if (msg.role === "user") prompts.set(msg.id, msg.content);
  return prompts;
}

export function buildBoardSnapshot(snapshot: ManagerSnapshot): BoardSnapshot {
  const tasks: BoardTask[] = [];
  // 群任务卡与同根消息去重：待确认/异常消息需要动作入口，优先保留消息。
  const cardRootIds = new Set<string>();
  for (const group of snapshot.groupChats) {
    for (const card of group.taskCards ?? []) {
      if (card.rootUserMsgId) cardRootIds.add(`${group.id}:${card.rootUserMsgId}`);
    }
  }
  for (const group of snapshot.groupChats) {
    const prompts = promptsFor(group.messages);
    const actionableRoots = new Set<string>();
    const start = group.messages.length - MAX_MESSAGES_SCANNED_PER_CHAT;
    group.messages.forEach((msg, idx) => {
      if (idx < start && msg.status !== "waiting_approval") return;
      const task = taskFromMessage(snapshot, {
        chatLabel: group.name,
        messages: group.messages,
        prompts,
        index: idx,
        groupId: group.id,
        direct: null,
      });
      if (!task) return;
      const rootId = msg.task?.userMsgId || msg.replyToId;
      if (rootId && cardRootIds.has(`${group.id}:${rootId}`)) {
        if (task.status === "pending" || task.status === "error") {
          actionableRoots.add(`${group.id}:${rootId}`);
        } else {
          return; // 任务卡已代表这条派活，避免双计。
        }
      }
      tasks.push(task);
    });
    for (const card of group.taskCards ?? []) {
      if (card.rootUserMsgId && actionableRoots.has(`${group.id}:${card.rootUserMsgId}`)) {
        continue;
      }
      const status: BoardStatus =
        card.status === "done"
          ? "done"
          : card.status === "blocked"
            ? "error"
            : card.status === "todo" ? "waiting" : "running";
      if (status === "done" && Date.now() - card.updatedAtMs > DONE_WINDOW_MS) continue;
      const steps: BoardStep[] = [
        { label: `${t("创建")}：${snippet(card.title, 80)}`, atMs: card.createdAtMs },
      ];
      if (card.stepLabel?.trim()) {
        steps.push({ label: `${t("当前步骤")}：${snippet(card.stepLabel, 80)}`, atMs: card.updatedAtMs });
      }
      if (card.hopCount > 0) {
        steps.push({ label: `${t("已转交")} ${card.hopCount} ${t("次")}`, atMs: null });
      }
      for (const deliverable of card.deliverables ?? []) {
        steps.push({
          label: `${t("交付")}：${snippet(deliverable.label, 60)}（${deliverable.fromName}）`,
          atMs: deliverable.createdAtMs,
        });
      }
      if (card.lastError?.trim()) {
        steps.push({ label: `${t("错误")}：${snippet(card.lastError, 120)}`, atMs: card.updatedAtMs });
      }
      tasks.push({
        id: `group:${group.id}:card:${card.id}`,
        status,
        title: snippet(card.title) || t("未命名任务"),
        memberKey: keyOf(card.currentOwner),
        memberName:
          card.currentOwnerName?.trim() || accountName(snapshot, card.currentOwner),
        detail:
          status === "error"
            ? snippet(card.lastError) || t("受阻")
            : snippet(card.stepLabel) ||
              (card.status === "todo" ? t("待执行") : STATUS_LABEL[status]),
        sourceLabel: group.name,
        updatedAtMs: card.updatedAtMs,
        steps,
        approval: null,
        retry: null,
        openGroupId: group.id,
        openDirect: null,
        mergedCount: 1,
        ledgerId: null,
      });
    }
  }
  for (const chat of snapshot.cueDirectChats ?? []) {
    const providerId = chat.providerId ?? "cue";
    const direct = { providerId, uuid: chat.accountUuid };
    const memberName = accountName(snapshot, direct);
    const prompts = promptsFor(chat.messages);
    const start = chat.messages.length - MAX_MESSAGES_SCANNED_PER_CHAT;
    chat.messages.forEach((msg, idx) => {
      if (idx < start && msg.status !== "waiting_approval") return;
      const task = taskFromMessage(snapshot, {
        chatLabel: `${memberName} · ${t("单聊")}`,
        messages: chat.messages,
        prompts,
        index: idx,
        groupId: null,
        direct,
      });
      if (task) tasks.push(task);
    });
  }
  // 账号页异常（真实数据源 accountErrors）。
  for (const err of snapshot.accountErrors ?? []) {
    const key = { providerId: err.providerId, uuid: err.uuid };
    tasks.push({
      id: `account-error:${err.providerId}:${err.uuid}`,
      status: "error",
      title: t("账号状态异常"),
      memberKey: keyOf(key),
      memberName: accountName(snapshot, key),
      detail: snippet(err.message) || t("账号页报错"),
      sourceLabel: providerLabel(snapshot, err.providerId),
      updatedAtMs: Date.now(),
      steps: [{ label: `${t("错误")}：${snippet(err.message, 120)}`, atMs: null }],
      approval: null,
      retry: null,
      openGroupId: null,
      openDirect: { providerId: err.providerId, uuid: err.uuid },
      mergedCount: 1,
      ledgerId: null,
    });
  }
  tasks.push(...ledgerBoardTasks(snapshot, Date.now()));
  // 按会话内记录 ID 去重；同一成员的两次独立失败必须可分别重试。
  const seen = new Set<string>();
  const deduped = tasks.sort((a, b) => b.updatedAtMs - a.updatedAtMs).filter(task => {
    if (seen.has(task.id)) return false;
    seen.add(task.id);
    return true;
  });
  const counts: Record<BoardStatus, number> = {
    pending: 0,
    error: 0,
    running: 0,
    replied: 0,
    waiting: 0,
    done: 0,
  };
  for (const task of deduped) counts[task.status] += 1;

  // 成员看板：账号 + 进过群的外部成员；在线只报真实登录状态，不装 presence。
  const warmKeys = new Set((snapshot.warmAccounts ?? []).map(keyOf));
  const workFor = (memberKey: string): string => {
    const mine = deduped
      .filter((task) => task.memberKey === memberKey)
      .sort(
        (a, b) =>
          STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) ||
          b.updatedAtMs - a.updatedAtMs
      );
    const current = mine.find((task) => task.status !== "done" && task.status !== "replied");
    if (current) return `${STATUS_LABEL[current.status]} · ${current.title}`;
    const lastDone = mine.find((task) => task.status === "done");
    if (lastDone) return `${t("最近完成")} · ${lastDone.title}`;
    return t("待派活");
  };
  const roleOf = new Map((snapshot.memberRoles ?? []).map((r) => [r.memberKey, r.role]));
  const members: BoardMember[] = snapshot.accounts.map((acc) => {
    const memberKey = `${acc.providerId}:${acc.uuid}`;
    const presence =
      acc.authState === "authenticated"
        ? { label: warmKeys.has(memberKey) ? t("已登录 · 已预热") : t("已登录"), kind: "online" as const }
        : acc.authState === "logged_out"
          ? { label: t("需重新登录"), kind: "warn" as const }
          : { label: t("登录状态未知"), kind: "unknown" as const };
    return {
      key: memberKey,
      name: acc.alias,
      providerLabel: providerLabel(snapshot, acc.providerId),
      presenceLabel: presence.label,
      presenceKind: presence.kind,
      workLabel: workFor(memberKey),
      quotaPercent: acc.quotaPercent,
      quotaText: acc.quotaText,
      role: roleOf.get(memberKey) ?? null,
    };
  });
  for (const ext of snapshot.externalAgents) {
    const inGroup = snapshot.groupChats.some((g) =>
      g.members.some((m) => m.uuid === ext.id || m.uuid === `external:${ext.id}`)
    );
    if (!inGroup) continue;
    const memberKey = `external:${ext.id}`;
    members.push({
      key: memberKey,
      name: ext.name,
      providerLabel: t("外部成员"),
      presenceLabel: t("在线状态无数据源"),
      presenceKind: "unknown",
      workLabel: workFor(memberKey),
      quotaPercent: null,
      quotaText: null,
      role: roleOf.get(memberKey) ?? null,
    });
  }
  return { tasks: deduped, members, counts };
}

function isLocked(): boolean {
  // 默认拒绝：Android 上锁态未知（还没查到/查询失败）按锁态处理；
  // 桌面与 iOS 无此通道，lockState.supported=false 时不门控。
  if (!lockState) return hooks?.getSnapshot()?.platform === "android";
  return lockState.supported && lockState.locked;
}

function syncLabel(now: number): { text: string; stale: boolean } {
  if (!lastSyncAtMs) return { text: t("等待数据同步"), stale: true };
  const ageMs = now - lastSyncAtMs;
  if (ageMs < 60_000) return { text: t("看板刚更新"), stale: false };
  const mins = Math.floor(ageMs / 60_000);
  return {
    text: `${mins} ${t("分钟前更新看板")}${ageMs > STALE_AFTER_MS ? ` · ${t("数据可能过期")}` : ""}`,
    stale: ageMs > STALE_AFTER_MS,
  };
}

function clockLabel(now: Date): { time: string; date: string } {
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  return {
    time: `${hh}:${mm}`,
    date: `${now.getMonth() + 1}${t("月")}${now.getDate()}${t("日")} ${t(weekdays[now.getDay()])}`,
  };
}

function visibleTasks(board: BoardSnapshot, now: number): BoardTask[] {
  const pinned = new Set(prefs.pinnedIds);
  return board.tasks
    .filter((task) => !statusFilter || task.status === statusFilter)
    .filter((task) => !memberFilter || task.memberKey === memberFilter)
    .filter((task) => (prefs.snoozedUntil[task.id] ?? 0) <= now)
    .sort((a, b) => {
      const pinDelta = Number(pinned.has(b.id)) - Number(pinned.has(a.id));
      if (pinDelta) return pinDelta;
      const statusDelta =
        STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status);
      if (statusDelta) return statusDelta;
      return b.updatedAtMs - a.updatedAtMs;
    });
}

function quotaRows(snapshot: ManagerSnapshot): { name: string; percent: number | null; text: string }[] {
  const rows = snapshot.accounts
    .filter((acc) => acc.quotaPercent != null || acc.quotaText)
    .map((acc) => ({
      name: acc.alias,
      percent: acc.quotaPercent,
      text:
        acc.quotaPercent != null
          ? `${t("剩余")} ${acc.quotaPercent}%`
          : snippet(acc.quotaText, 28),
    }));
  for (const source of snapshot.quotaSources ?? []) {
    rows.push({
      name: source.name?.trim() || source.providerLabel,
      percent: source.quotaPercent,
      text: source.lastError
        ? t("查询失败")
        : source.quotaPercent != null
          ? `${t("剩余")} ${source.quotaPercent}%`
          : snippet(source.quotaText, 28) || t("尚未查询"),
    });
  }
  return rows.sort((a, b) => (a.percent ?? 101) - (b.percent ?? 101));
}

let lastShellScrollTop = 0;

function renderBoard(): void {
  if (!rootEl || !hooks) return;
  lastShellScrollTop =
    rootEl.querySelector<HTMLElement>(".board-shell")?.scrollTop ?? lastShellScrollTop;
  const snapshot = hooks.getSnapshot();
  const now = Date.now();
  const clock = clockLabel(new Date(now));

  const locked = isLocked();
  const muted = Math.max(prefs.muteUntilMs, lockState?.muteUntilMs ?? 0) > now;
  if (!snapshot) {
    rootEl.innerHTML = `<div class="board-shell"><div class="board-clock">${clock.time}</div><div class="board-empty">${t("正在加载数据…")}</div></div>`;
    return;
  }
  if (snapshot !== lastSnapshotRef) {
    lastSnapshotRef = snapshot;
    lastSyncAtMs = now;
  }
  const sync = syncLabel(now);
  const board = buildBoardSnapshot(snapshot);
  const tasks = visibleTasks(board, now);
  const shownTasks = showAllTasks ? tasks : tasks.slice(0, PAGE_SIZE);
  const snoozedCount = board.tasks.filter(
    (task) => (prefs.snoozedUntil[task.id] ?? 0) > now
  ).length;
  const quotas = quotaRows(snapshot);
  const worstQuota = quotas.find((row) => row.percent != null);
  const memberChips = [
    `<button class="board-chip ${memberFilter === null ? "active" : ""}" data-board-member="" type="button">${t("全部")}</button>`,
    ...board.members
      .filter((member) => board.tasks.some((task) => task.memberKey === member.key))
      .map(
        (member) =>
          `<button class="board-chip ${memberFilter === member.key ? "active" : ""}" data-board-member="${escapeHtml(member.key)}" type="button">${escapeHtml(member.name)}${member.role ? ` · ${t(ROLE_LABEL[member.role])}` : ""} · ${escapeHtml(member.providerLabel)}</button>`
      ),
  ].join("");
  const statusChips = STATUS_ORDER.map(
    (status) =>
      `<button class="board-status-chip status-${status} ${statusFilter === status ? "active" : ""}" data-board-status="${status}" type="button"><span class="board-dot status-${status}"></span>${board.counts[status]} ${t(STATUS_LABEL[status])}</button>`
  ).join("");
  const taskRows = shownTasks
    .map((task) => {
      const expanded = expandedTaskId === task.id;
      const pinned = prefs.pinnedIds.includes(task.id);
      const actionLabel =
        task.status === "pending"
          ? t("查看")
          : task.status === "error"
            ? t("异常")
            : t("查看");
      const stepsHtml = expanded
        ? `<div class="board-steps">
            ${task.steps
              .map(
                (step) =>
                  `<div class="board-step"><span class="board-step-dot"></span><span>${escapeHtml(step.label)}</span>${
                    step.atMs
                      ? `<span class="board-step-time">${new Date(step.atMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>`
                      : ""
                  }</div>`
              )
              .join("")}
            <div class="board-task-actions">
              ${
                task.approval
                  ? task.approval.needsInput
                    ? `<span class="board-hint">${t("该确认需要输入信息，请解锁后在会话里处理")}</span>`
                    : task.approval.options
                        .map(
                          (option) =>
                            `<button class="board-action-btn ${option.destructive ? "danger" : "primary"}" data-board-approve="${escapeHtml(task.id)}" data-board-decision="${escapeHtml(option.decision)}" type="button" ${actionBusyId === task.id ? "disabled" : ""}>${escapeHtml(option.label)}${locked ? ` · ${t("指纹确认")}` : ""}</button>`
                        )
                        .join("")
                  : ""
              }
              ${
                task.retry
                  ? `<button class="board-action-btn ${retryArmedId === task.id ? "danger" : ""}" data-board-retry="${escapeHtml(task.id)}" type="button" ${actionBusyId === task.id ? "disabled" : ""}>${
                      retryArmedId === task.id
                        ? t("确认重新执行？任务可能已有副作用")
                        : `${t("重新执行")}${locked ? ` · ${t("指纹确认")}` : ""}`
                    }</button>`
                  : ""
              }

              ${task.ledgerId ? (() => {
                const lt = (snapshot.ledgerTasks ?? []).find((item) => item.id === task.ledgerId);
                if (!lt) return "";
                const statusBtns = (["todo", "doing", "blocked", "review", "done"] as LedgerStatus[])
                  .filter((st) => st !== lt.status)
                  .map((st) => `<button class="board-action-btn" data-ledger-status="${escapeHtml(lt.id)}" data-ledger-to="${st}" type="button">${t(LEDGER_STATUS_LABEL[st])}</button>`)
                  .join("");
                const choiceBtns = lt.choices && lt.choices.chosen == null
                  ? lt.choices.options.map((opt, i) =>
                      `<button class="board-action-btn primary" data-ledger-decide="${escapeHtml(lt.id)}" data-ledger-option="${i}" type="button">${escapeHtml(opt)}${locked ? ` · ${t("指纹确认")}` : ""}</button>`).join("")
                  : "";
                return `${statusBtns}${choiceBtns}
                ${locked ? `<span class="board-hint">${t("锁屏只看计数，拍板与编辑解锁后处理")}</span>` : `
                <span class="board-ledger-inline">
                  <input class="board-input" data-ledger-progress="${escapeHtml(lt.id)}" type="text" placeholder="${t("报一句进度")}" maxlength="120" />
                  <button class="board-action-btn" data-ledger-progress-add="${escapeHtml(lt.id)}" type="button">${t("上报")}</button>
                </span>
                <button class="board-action-btn" data-ledger-handoff="${escapeHtml(lt.id)}" type="button">${lt.handoffFrom ? t("取消转交标记") : t("标记转交")}</button>
                ${lt.choices ? "" : `<span class="board-ledger-inline">
                  <input class="board-input" data-ledger-choices="${escapeHtml(lt.id)}" type="text" placeholder="${t("待拍板选项，逗号分隔 2-4 个")}" maxlength="120" />
                  <button class="board-action-btn" data-ledger-choices-add="${escapeHtml(lt.id)}" type="button">${t("挂选项卡")}</button>
                </span>`}
                ${lt.assignee ? "" : `<select class="board-input" data-ledger-claim-select="${escapeHtml(lt.id)}">
                  <option value="">${t("选择认领人")}</option>
                  ${board.members.map((m) => `<option value="${escapeHtml(m.key)}" data-name="${escapeHtml(m.name)}">${escapeHtml(m.name)}</option>`).join("")}
                </select>
                <button class="board-action-btn" data-ledger-claim="${escapeHtml(lt.id)}" type="button">${t("认领")}</button>`}
                <button class="board-action-btn danger" data-ledger-delete="${escapeHtml(lt.id)}" type="button">${t("删除")}</button>`}`;
              })() : ""}
              <button class="board-action-btn" data-board-pin="${escapeHtml(task.id)}" type="button">${pinned ? t("取消置顶") : t("置顶")}</button>
              <button class="board-action-btn" data-board-snooze="${escapeHtml(task.id)}" type="button">${t("稍后提醒（1 小时）")}</button>
              ${
                !locked && (task.openGroupId || task.openDirect)
                  ? `<button class="board-action-btn" data-board-open="${escapeHtml(task.id)}" type="button">${t("打开会话")}</button>`
                  : locked
                    ? `<span class="board-hint">${t("解锁后可打开会话")}</span>`
                    : ""
              }
            </div>
          </div>`
        : "";
      return `<div class="board-task ${expanded ? "expanded" : ""}">
        <button class="board-task-main" data-board-expand="${escapeHtml(task.id)}" type="button">
          <span class="board-dot status-${task.status}"></span>
          <span class="board-task-text">
            <span class="board-task-title">${pinned ? "📌 " : ""}${escapeHtml(task.title)}</span>
            <span class="board-task-meta">${escapeHtml(task.memberName)} · ${escapeHtml(task.detail)}${task.mergedCount > 1 ? ` · ${t("同类异常")} ×${task.mergedCount}` : ""}</span>
            <span class="board-task-source">${escapeHtml(task.sourceLabel)}</span>
          </span>
          <span class="board-task-entry">${actionLabel} ›</span>
        </button>
        ${stepsHtml}
      </div>`;
    })
    .join("");
  const quotaHtml = quotas.length
    ? `<section class="board-quota ${prefs.quotaMonitor ? "monitoring" : ""}">
        <div class="board-section-title">${t("剩余额度")}${prefs.quotaMonitor && worstQuota && (worstQuota.percent ?? 100) < 20 ? ` · <span class="board-warn">${t("最差窗口低于 20%")}</span>` : ""}</div>
        ${quotas
          .slice(0, 6)
          .map(
            (row) => `<div class="board-quota-row">
              <span class="board-quota-name">${escapeHtml(row.name)}</span>
              <span class="board-quota-bar"><span style="width:${row.percent ?? 0}%"></span></span>
              <span class="board-quota-text">${escapeHtml(row.text)}</span>
            </div>`
          )
          .join("")}
      </section>`
    : `<section class="board-quota"><div class="board-section-title">${t("剩余额度")}</div><div class="board-hint">${t("暂无额度数据，打开账号页刷新后显示")}</div></section>`;

  const ledgerFormHtml = locked
    ? ""
    : `<section class="board-ledger-form">
        <div class="board-section-title">${t("任务台账")} <button class="board-link" data-ledger-toggle type="button">${ledgerFormOpen ? t("收起") : `＋ ${t("建任务")}`}</button></div>
        ${ledgerFormOpen ? `<div class="board-ledger-fields">
          <input class="board-input" data-ledger-title type="text" placeholder="${t("任务标题")}" maxlength="200" />
          <select class="board-input" data-ledger-assignee>
            <option value="">${t("未指派（可认领）")}</option>
            ${board.members.map((m) => `<option value="${escapeHtml(m.key)}" data-name="${escapeHtml(m.name)}">${escapeHtml(m.name)}</option>`).join("")}
          </select>
          <select class="board-input" data-ledger-due>
            <option value="0">${t("不设预计回传")}</option>
            <option value="1">${t("1 小时后回传")}</option>
            <option value="4">${t("4 小时后回传")}</option>
            <option value="24">${t("明天回传")}</option>
            <option value="72">${t("3 天后回传")}</option>
          </select>
          <button class="board-action-btn primary" data-ledger-create type="button">${t("创建")}</button>
        </div>` : ""}
      </section>`;
  const membersHtml = board.members
    .map(
      (member) => `<div class="board-member">
        <span class="board-dot presence-${member.presenceKind}"></span>
        <span class="board-task-text">
          <span class="board-task-title">${escapeHtml(member.name)}${member.role ? ` <span class="board-role-badge">${t(ROLE_LABEL[member.role])}</span>` : ""} <span class="board-member-provider">${escapeHtml(member.providerLabel)}</span></span>
          <span class="board-task-meta">${escapeHtml(member.workLabel)}</span>
          <span class="board-task-source">${escapeHtml(member.presenceLabel)}${member.quotaPercent != null ? ` · ${t("剩余")} ${member.quotaPercent}%` : member.quotaText ? ` · ${escapeHtml(snippet(member.quotaText, 24))}` : ` · ${t("额度未知")}`}</span>
        </span>
        ${locked ? "" : `<button class="board-action-btn" data-ledger-role="${escapeHtml(member.key)}" type="button">${t("角色")}</button>`}
      </div>`
    )
    .join("");
  rootEl.innerHTML = `
  <div class="board-shell">
    <div class="board-statusbar"><span>${locked ? t("锁屏看板 · 只读层") : "Cekindo Lab"}</span><span>${muted ? `${t("已静音")} · ` : ""}${clock.time}</span></div>
    <div class="board-clock-row">
      <div class="board-clock">${clock.time}</div>
      <div class="board-date">${clock.date}</div>
    </div>
    <div class="board-title-row">
      <span class="board-title">Cekindo Lab · <span class="${sync.stale ? "board-warn" : ""}">${sync.text}</span></span>
      ${snapshot.platform === "android" ? '<button class="board-chip" data-board-settings type="button">设置锁屏</button>' : ""}
      ${locked ? "" : `<button class="board-close" data-board-close type="button" aria-label="${t("关闭看板")}">✕</button>`}
    </div>
    ${boardNotice ? `<div class="board-notice">${escapeHtml(boardNotice)}</div>` : ""}
    <div class="board-pager" data-board-pager>
      <section class="board-page">
        <div class="board-status-row">${statusChips}</div>
        <div class="board-chip-row">${memberChips}</div>
        <div class="board-task-list">
          ${taskRows || `<div class="board-empty">${t("当前筛选下没有任务")}</div>`}
        </div>
        ${tasks.length > PAGE_SIZE ? `<button class="board-more" data-board-more type="button">${showAllTasks ? t("收起") : `${t("展开全部")}（${tasks.length}）`}</button>` : ""}
        ${snoozedCount > 0 ? `<div class="board-hint board-snoozed">${snoozedCount} ${t("项已稍后提醒")} <button class="board-link" data-board-unsnooze type="button">${t("恢复")}</button></div>` : ""}
        ${ledgerFormHtml}
        ${quotaHtml}
      </section>
      <section class="board-page">
        <div class="board-section-title">${t("成员看板")}</div>
        <div class="board-member-list">${membersHtml || `<div class="board-empty">${t("暂无成员")}</div>`}</div>
        <div class="board-hint">${t("在线状态以账号登录状态为准；外部成员无在线数据源，如实标注。")}</div>
      </section>
    </div>
    <div class="board-page-dots">
      <button class="board-page-dot ${activePage === "tasks" ? "active" : ""}" data-board-page="tasks" type="button" aria-label="${t("任务看板")}"></button>
      <button class="board-page-dot ${activePage === "members" ? "active" : ""}" data-board-page="members" type="button" aria-label="${t("成员看板")}"></button>
    </div>
    <div class="board-quick-actions">
      <button data-board-quick="approve" type="button">${t("快捷审批")}</button>
      <button data-board-quick="error" type="button">${t("异常处理")}</button>
      <button data-board-quick="snooze" type="button">${t("稍后提醒")}</button>
      <button data-board-quick="pin" type="button">${t("任务置顶")}</button>
      <button data-board-quick="quota" type="button" class="${prefs.quotaMonitor ? "active" : ""}">${t("额度监控")}</button>
      <button data-board-quick="mute" type="button" class="${muted ? "active" : ""}">${muted ? t("取消静音") : t("临时静音")}</button>
    </div>
  </div>`;
  bindBoardEvents(board);

  const pager = rootEl.querySelector<HTMLElement>("[data-board-pager]");
  if (pager && activePage === "members") {
    pager.scrollLeft = pager.clientWidth;
  }
  const shell = rootEl.querySelector<HTMLElement>(".board-shell");
  if (shell && lastShellScrollTop > 0) shell.scrollTop = lastShellScrollTop;
}

function firstTaskId(board: BoardSnapshot, status: BoardStatus): string | null {
  const now = Date.now();
  const prevFilter = statusFilter;
  statusFilter = status;
  const found = visibleTasks(board, now)[0]?.id ?? null;
  statusFilter = prevFilter;
  return found;
}

async function authenticateIfLocked(reason: string): Promise<boolean> {
  if (!isLocked()) return true;
  try {
    const result = await invoke<{ authenticated: boolean }>(
      "authenticate_board_action",
      { reason }
    );
    if (result.authenticated) {
      // 验证通过后看板转为应用内看板：解锁退场逻辑不再把它带走。
      openedFromLock = false;
      return true;
    }
    boardNotice = t("验证未通过，操作未执行");
    return false;
  } catch (err) {
    boardNotice = `${t("验证失败，操作未执行")}：${String(err)}`;
    return false;
  }
}


async function saveLedger(tasks: LedgerTask[], roles?: MemberRole[]): Promise<void> {
  if (!hooks) return;
  const snapshot = hooks.getSnapshot();
  try {
    const next = await invoke<ManagerSnapshot>("save_board_ledger", {
      tasks,
      roles: roles ?? snapshot?.memberRoles ?? [],
    });
    hooks.onSnapshot(next);
  } catch (err) {
    boardNotice = `${t("台账保存失败")}：${String(err)}`;
  }
  renderBoard();
}
function ledgerTasksNow(): LedgerTask[] {
  return hooks?.getSnapshot()?.ledgerTasks ?? [];
}
function updateLedger(id: string, patch: Partial<LedgerTask>): void {
  const now = Date.now();
  void saveLedger(ledgerTasksNow().map((task) =>
    task.id === id ? { ...task, ...patch, updatedAtMs: now } : task));
}

async function runApproval(task: BoardTask, decision: string): Promise<void> {
  if (!hooks || !task.approval || actionBusyId) return;
  boardNotice = "";
  if (!(await authenticateIfLocked(`${t("确认审批")}：${snippet(task.approval.summary, 40)}`))) {
    renderBoard();
    return;
  }
  actionBusyId = task.id;
  renderBoard();
  try {
    const approval = task.approval;
    const next =
      approval.kind === "group"
        ? await invoke<ManagerSnapshot>("resolve_group_approval", {
            groupId: approval.groupId,
            msgId: approval.msgId,
            decision,
            inputText: null,
          })
        : await invoke<ManagerSnapshot>("resolve_direct_approval", {
            providerId: approval.providerId,
            uuid: approval.uuid,
            msgId: approval.msgId,
            decision,
          });
    hooks.onSnapshot(next);
    boardNotice = t("审批已提交");
    expandedTaskId = null;
  } catch (err) {
    boardNotice = `${t("审批提交失败")}：${String(err)}`;
  } finally {
    actionBusyId = null;
    renderBoard();
  }
}

async function runRetry(task: BoardTask): Promise<void> {
  if (!hooks || !task.retry || actionBusyId) return;
  if (retryArmedId !== task.id) {
    retryArmedId = task.id;
    renderBoard();
    return;
  }
  retryArmedId = null;
  boardNotice = "";
  if (!(await authenticateIfLocked(`${t("重新执行")}：${task.title}`))) {
    renderBoard();
    return;
  }
  actionBusyId = task.id;
  renderBoard();
  try {
    const retry = task.retry;
    const next =
      retry.kind === "group"
        ? await invoke<ManagerSnapshot>("retry_group_message", {
            groupId: retry.groupId,
            msgId: retry.msgId,
            resumeCommander: false,
            forceRetry: false,
          })
        : await invoke<ManagerSnapshot>("retry_direct_message", {
            providerId: retry.providerId,
            uuid: retry.uuid,
            msgId: retry.msgId,
          });
    hooks.onSnapshot(next);
    boardNotice = t("已重新执行");
  } catch (err) {
    boardNotice = `${t("重新执行失败")}：${String(err)}`;
  } finally {
    actionBusyId = null;
    renderBoard();
  }
}

function bindBoardEvents(board: BoardSnapshot): void {
  if (!rootEl || !hooks) return;
  const on = <E extends HTMLElement>(
    selector: string,
    handler: (el: E) => void
  ): void => {
    rootEl?.querySelectorAll<E>(selector).forEach((el) => {
      el.addEventListener("click", () => handler(el));
    });
  };
  on("[data-board-close]", () => closeBoard());
  on("[data-board-settings]", () => {
    closeBoard();
    hooks?.openLockSettings();
  });
  on<HTMLElement>("[data-board-status]", (el) => {
    const status = el.dataset.boardStatus as BoardStatus;
    statusFilter = statusFilter === status ? null : status;
    showAllTasks = false;
    renderBoard();
  });
  on<HTMLElement>("[data-board-member]", (el) => {
    memberFilter = el.dataset.boardMember || null;
    showAllTasks = false;
    renderBoard();
  });
  on<HTMLElement>("[data-board-expand]", (el) => {
    const id = el.dataset.boardExpand ?? "";
    expandedTaskId = expandedTaskId === id ? null : id;
    retryArmedId = null;
    renderBoard();
  });
  on("[data-board-more]", () => {
    showAllTasks = !showAllTasks;
    renderBoard();
  });
  on("[data-board-unsnooze]", () => {
    prefs.snoozedUntil = {};
    savePrefs();
    renderBoard();
  });
  on<HTMLElement>("[data-board-pin]", (el) => {
    const id = el.dataset.boardPin ?? "";
    prefs.pinnedIds = prefs.pinnedIds.includes(id)
      ? prefs.pinnedIds.filter((pinned) => pinned !== id)
      : [id, ...prefs.pinnedIds];
    savePrefs();
    renderBoard();
  });
  on<HTMLElement>("[data-board-snooze]", (el) => {
    const id = el.dataset.boardSnooze ?? "";
    prefs.snoozedUntil[id] = Date.now() + 60 * 60 * 1000;
    savePrefs();
    expandedTaskId = null;
    boardNotice = t("已稍后提醒，1 小时后再显示");
    renderBoard();
  });
  on<HTMLElement>("[data-board-approve]", (el) => {
    const task = board.tasks.find((item) => item.id === el.dataset.boardApprove);
    if (task) void runApproval(task, el.dataset.boardDecision ?? "");
  });
  on<HTMLElement>("[data-board-retry]", (el) => {
    const task = board.tasks.find((item) => item.id === el.dataset.boardRetry);
    if (task) void runRetry(task);
  });
  on<HTMLElement>("[data-board-open]", (el) => {
    const task = board.tasks.find((item) => item.id === el.dataset.boardOpen);
    if (!task || isLocked()) return;
    closeBoard();
    if (task.openGroupId) hooks?.openGroup(task.openGroupId);
    else if (task.openDirect) hooks?.openDirect(task.openDirect.providerId, task.openDirect.uuid);
  });
  on<HTMLElement>("[data-board-page]", (el) => {
    activePage = el.dataset.boardPage === "members" ? "members" : "tasks";
    renderBoard();
  });
  on<HTMLElement>("[data-board-quick]", (el) => {
    const action = el.dataset.boardQuick;
    if (action === "approve" || action === "error") {
      const status: BoardStatus = action === "approve" ? "pending" : "error";
      statusFilter = status;
      activePage = "tasks";
      expandedTaskId = firstTaskId(board, status);
      boardNotice = expandedTaskId
        ? ""
        : action === "approve"
          ? t("当前没有待确认项")
          : t("当前没有异常项");
      renderBoard();
    } else if (action === "snooze" || action === "pin") {
      const targetId = expandedTaskId ?? visibleTasks(board, Date.now())[0]?.id;
      if (!targetId) {
        boardNotice = t("当前没有可操作的任务");
        renderBoard();
        return;
      }
      if (action === "snooze") {
        prefs.snoozedUntil[targetId] = Date.now() + 60 * 60 * 1000;
        expandedTaskId = null;
        boardNotice = t("已稍后提醒，1 小时后再显示");
      } else {
        prefs.pinnedIds = prefs.pinnedIds.includes(targetId)
          ? prefs.pinnedIds.filter((pinned) => pinned !== targetId)
          : [targetId, ...prefs.pinnedIds];
        boardNotice = prefs.pinnedIds.includes(targetId) ? t("已置顶") : t("已取消置顶");
      }
      savePrefs();
      renderBoard();
    } else if (action === "quota") {
      prefs.quotaMonitor = !prefs.quotaMonitor;
      savePrefs();
      activePage = "tasks";
      boardNotice = prefs.quotaMonitor
        ? t("额度监控已开：最差窗口低于 20% 时在看板标注")
        : t("额度监控已关");
      renderBoard();
      rootEl
        ?.querySelector(".board-quota")
        ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } else if (action === "mute") {
      const now = Date.now();
      const muted = Math.max(prefs.muteUntilMs, lockState?.muteUntilMs ?? 0) > now;
      prefs.muteUntilMs = muted ? 0 : now + 60 * 60 * 1000;
      savePrefs();
      // 同步到 Android 常驻通知（原生 prefs）；桌面无此通道时静默。
      void invoke("set_board_mute", { muteUntilMs: prefs.muteUntilMs }).catch(() => {});
      boardNotice = muted ? t("已取消静音") : t("已临时静音 1 小时（非紧急提醒）");
      renderBoard();
    }
  });
  on("[data-ledger-toggle]", () => { ledgerFormOpen = !ledgerFormOpen; renderBoard(); });
  on("[data-ledger-create]", () => {
    const title = rootEl?.querySelector<HTMLInputElement>("[data-ledger-title]")?.value.trim() ?? "";
    if (!title) { boardNotice = t("先填任务标题"); renderBoard(); return; }
    const sel = rootEl?.querySelector<HTMLSelectElement>("[data-ledger-assignee]");
    const dueHours = Number(rootEl?.querySelector<HTMLSelectElement>("[data-ledger-due]")?.value ?? 0);
    const now = Date.now();
    const memberKey = sel?.value ?? "";
    const memberName = sel?.selectedOptions[0]?.dataset.name ?? "";
    const [providerId, ...rest] = memberKey.split(":");
    const task: LedgerTask = {
      id: `lt-${now}-${Math.random().toString(36).slice(2, 8)}`,
      title,
      assignee: memberKey ? { providerId, uuid: rest.join(":") } : null,
      assigneeName: memberName,
      status: memberKey ? "doing" : "todo",
      dueAtMs: dueHours > 0 ? now + dueHours * 3600_000 : null,
      createdAtMs: now,
      updatedAtMs: now,
      progress: [{ text: memberKey ? `${t("指派给")} ${memberName}` : t("建任务，待认领"), by: "King", atMs: now }],
      handoffFrom: null,
      choices: null,
    };
    ledgerFormOpen = false;
    boardNotice = t("台账任务已创建");
    void saveLedger([task, ...ledgerTasksNow()]);
  });
  on<HTMLElement>("[data-ledger-status]", (el) => {
    const id = el.dataset.ledgerStatus ?? "";
    const to = el.dataset.ledgerTo as LedgerStatus;
    const now = Date.now();
    void saveLedger(ledgerTasksNow().map((task) => task.id === id ? {
      ...task, status: to, updatedAtMs: now,
      progress: [...task.progress, { text: `${t("状态")} → ${t(LEDGER_STATUS_LABEL[to])}`, by: "King", atMs: now }],
    } : task));
  });
  on<HTMLElement>("[data-ledger-progress-add]", (el) => {
    const id = el.dataset.ledgerProgressAdd ?? "";
    const text = rootEl?.querySelector<HTMLInputElement>(`[data-ledger-progress="${CSS.escape(id)}"]`)?.value.trim() ?? "";
    if (!text) return;
    const now = Date.now();
    void saveLedger(ledgerTasksNow().map((task) => task.id === id ? {
      ...task, updatedAtMs: now,
      progress: [...task.progress, { text, by: task.assigneeName || "King", atMs: now }],
    } : task));
  });
  on<HTMLElement>("[data-ledger-handoff]", (el) => {
    const id = el.dataset.ledgerHandoff ?? "";
    const task = ledgerTasksNow().find((item) => item.id === id);
    if (!task) return;
    updateLedger(id, { handoffFrom: task.handoffFrom ? null : (task.assigneeName || "King") });
  });
  on<HTMLElement>("[data-ledger-choices-add]", (el) => {
    const id = el.dataset.ledgerChoicesAdd ?? "";
    const raw = rootEl?.querySelector<HTMLInputElement>(`[data-ledger-choices="${CSS.escape(id)}"]`)?.value ?? "";
    const options = raw.split(/[,，、]/).map((o) => o.trim()).filter(Boolean).slice(0, 4);
    if (options.length < 2) { boardNotice = t("选项卡要 2-4 个选项，逗号分隔"); renderBoard(); return; }
    updateLedger(id, { choices: { question: t("待拍板"), options, chosen: null } });
  });
  on<HTMLElement>("[data-ledger-decide]", (el) => {
    const id = el.dataset.ledgerDecide ?? "";
    const idx = Number(el.dataset.ledgerOption ?? -1);
    void (async () => {
      // 拍板类沿用分级：锁态先指纹/设备凭据验证。
      if (!(await authenticateIfLocked(t("确认拍板")))) { renderBoard(); return; }
      boardNotice = t("已拍板");
      await saveLedger(decideLedgerChoice(ledgerTasksNow(), id, idx, Date.now()));
    })();
  });
  on<HTMLElement>("[data-ledger-claim]", (el) => {
    const id = el.dataset.ledgerClaim ?? "";
    const sel = rootEl?.querySelector<HTMLSelectElement>(`[data-ledger-claim-select="${CSS.escape(id)}"]`);
    const memberKey = sel?.value ?? "";
    if (!memberKey) { boardNotice = t("先选认领人"); renderBoard(); return; }
    const result = claimLedgerTask(ledgerTasksNow(), id, memberKey, sel?.selectedOptions[0]?.dataset.name ?? "", Date.now());
    if (result.error) { boardNotice = result.error; renderBoard(); return; }
    void saveLedger(result.tasks);
  });
  on<HTMLElement>("[data-ledger-delete]", (el) => {
    const id = el.dataset.ledgerDelete ?? "";
    expandedTaskId = null;
    void saveLedger(ledgerTasksNow().filter((task) => task.id !== id));
  });
  on<HTMLElement>("[data-ledger-role]", (el) => {
    const memberKey = el.dataset.ledgerRole ?? "";
    const roles = [...(hooks?.getSnapshot()?.memberRoles ?? [])];
    const order: (MemberRoleKind | null)[] = [null, "lead", "exec", "checker"];
    const current = roles.find((r) => r.memberKey === memberKey)?.role ?? null;
    const next = order[(order.indexOf(current) + 1) % order.length];
    const filtered = roles.filter((r) => r.memberKey !== memberKey);
    if (next) filtered.push({ memberKey, role: next });
    void saveLedger(ledgerTasksNow(), filtered);
  });
  const pager = rootEl.querySelector<HTMLElement>("[data-board-pager]");
  pager?.addEventListener("scroll", () => {
    const page = pager.scrollLeft > pager.clientWidth / 2 ? "members" : "tasks";
    if (page !== activePage) {
      activePage = page;
      rootEl
        ?.querySelectorAll(".board-page-dot")
        .forEach((dot, idx) =>
          dot.classList.toggle("active", (idx === 1) === (page === "members"))
        );
    }
  });
}

export function openBoard(options?: { fromLock?: boolean }): void {
  if (!hooks) return;
  if (!rootEl) {
    rootEl = document.createElement("div");
    rootEl.className = "board-overlay";
    rootEl.setAttribute("role", "dialog");
    rootEl.setAttribute("aria-label", t("Cekindo Lab 看板"));
    document.body.appendChild(rootEl);
  }
  boardOpen = true;
  openedFromLock = Boolean(options?.fromLock);
  void pollLockState();
  rootEl.style.display = "block";
  renderBoard();
  if (clockTimer === null) {
    // 一秒一检：快照变化或分钟翻页才重绘，避免打断滑动/点击。
    let lastMinute = new Date().getMinutes();
    clockTimer = window.setInterval(() => {
      if (!boardOpen || !hooks) return;
      const minute = new Date().getMinutes();
      if (hooks.getSnapshot() !== lastSnapshotRef || minute !== lastMinute) {
        lastMinute = minute;
        renderBoard();
      }
    }, 1000);
  }
}

export function closeBoard(): void {
  boardOpen = false;
  openedFromLock = false;
  if (rootEl) rootEl.style.display = "none";
  if (clockTimer !== null) { clearInterval(clockTimer); clockTimer = null; }
}

export function isBoardOpen(): boolean {
  return boardOpen;
}

/** Android 返回键：看板开着时先处理看板，锁态返回直接回桌面不露应用。 */
export function boardHandleBack(): boolean {
  if (!boardOpen) return false;
  if (isLocked()) {
    closeBoard();
    void invoke("board_move_to_back").catch(() => {});
  } else {
    closeBoard();
  }
  return true;
}

async function pollLockState(): Promise<void> {
  const snapshot = hooks?.getSnapshot();
  if (!snapshot || snapshot.platform !== "android" || polling) return;
  polling = true;
  let next: LockState;
  try {
    next = await invoke<LockState>("get_board_lock_state");
  } catch {
    // 查不到锁态按锁态处理（默认拒绝），但不误开看板：只门控已开的看板动作。
    if (lockState?.supported && !lockState.locked) {
      lockState = { ...lockState, locked: true };
      if (boardOpen) renderBoard();
    }
    return;
  } finally {
    polling = false;
  }
  const wasLocked = lockState?.locked ?? false;
  lockState = next;
  if (next.openBoardRequested && !boardOpen) {
    openBoard({ fromLock: next.locked });
    return;
  }
  if (next.locked && !boardOpen) {
    // 亮屏进应用即盖看板只读层（showWhenLocked 通道）。
    openBoard({ fromLock: true });
  } else if (!next.locked && wasLocked && boardOpen && openedFromLock) {
    // 正常解锁：看板自动退场回桌面，不跳进应用、不拦解锁路径。
    closeBoard();
    void invoke("board_move_to_back").catch(() => {});
  } else if (boardOpen) {
    renderBoard();
  }
}

export function initBoard(boardHooks: BoardHooks): void {
  hooks = boardHooks;
  if (lockPollTimer !== null) return;
  window.addEventListener("focus", () => { void pollLockState(); });
  lockPollTimer = window.setInterval(() => {
    if (!document.hidden) void pollLockState();
  }, 1500);
  void pollLockState();
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void pollLockState();
  });
}
