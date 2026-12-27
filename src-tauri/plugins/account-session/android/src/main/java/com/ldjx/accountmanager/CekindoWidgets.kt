package com.ldjx.accountmanager

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import android.os.Build
import android.widget.RemoteViews
import androidx.core.app.NotificationCompat
import com.ldjx.accountmanager.session.R
import org.json.JSONArray
import org.json.JSONObject

/**
 * Cekindo Lab 桌面/锁屏组件组 + 常驻通知（Y8K 深空底 + 轨道环 + 全息紫青粉）。
 *
 * 数据桥：Rust 侧组装 payload JSON → 插件命令 updateWidgetData → SharedPreferences；
 * 组件 onUpdate 与推送时都从同一份 JSON 渲染。放在 account-session 插件目录里，
 * gen/android 生成工程时随插件 AAR 一起进包，CI 无需注入。
 */
/** 看板入口 Intent 约定：通知/小组件点开直接进看板（锁态由前端门控）。 */
object CekindoBoardIntents {
    const val EXTRA_OPEN_BOARD = "cekindo_open_board"
    const val ACTION_MUTE_ONE_HOUR = "com.ldjx.accountmanager.action.BOARD_MUTE_ONE_HOUR"
}

object CekindoWidgetStore {
    private const val PREFS_NAME = "cekindo_widget"
    private const val KEY_PAYLOAD = "payload_json"
    private const val KEY_NOTIFICATION_ENABLED = "persistent_notification_enabled"
    private const val KEY_MUTE_UNTIL_MS = "board_mute_until_ms"

    fun save(context: Context, payloadJson: String, notificationEnabled: Boolean) {
        context.applicationContext
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_PAYLOAD, payloadJson)
            .putBoolean(KEY_NOTIFICATION_ENABLED, notificationEnabled)
            .apply()
    }

    fun payload(context: Context): JSONObject? {
        val raw = context.applicationContext
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getString(KEY_PAYLOAD, null)
            ?: return null
        return runCatching { JSONObject(raw) }.getOrNull()
    }

    fun notificationEnabled(context: Context): Boolean =
        context.applicationContext
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getBoolean(KEY_NOTIFICATION_ENABLED, false)

    fun muteUntilMs(context: Context): Long =
        context.applicationContext
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getLong(KEY_MUTE_UNTIL_MS, 0L)

    fun setMuteUntilMs(context: Context, muteUntilMs: Long) {
        context.applicationContext
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putLong(KEY_MUTE_UNTIL_MS, muteUntilMs)
            .apply()
    }
}

/** 通知「静音 1 小时」动作：只写 prefs 并刷新通知，不直接审批任何东西。 */
class CekindoBoardMuteReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != CekindoBoardIntents.ACTION_MUTE_ONE_HOUR) return
        CekindoWidgetStore.setMuteUntilMs(
            context,
            System.currentTimeMillis() + 60L * 60L * 1000L
        )
        CekindoPersistentNotification.refresh(context.applicationContext)
    }
}

object CekindoPersistentNotification {
    private const val CHANNEL_ID = "cekindo_persistent"
    private const val NOTIFICATION_ID = 90210

    fun refresh(context: Context) {
        val manager =
            context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (!CekindoWidgetStore.notificationEnabled(context)) {
            manager.cancel(NOTIFICATION_ID)
            return
        }
        val payload = CekindoWidgetStore.payload(context)
        val title = payload?.optString("notificationTitle")?.takeIf { it.isNotBlank() }
            ?: "Cekindo Lab"
        // 计数摘要（Rust widget_data 组装）：N 待确认 · N 异常 · N 进行中 · N 已完成 · King 额度
        var text = payload?.optString("notificationText")?.takeIf { it.isNotBlank() }
            ?: "打开应用后更新看板摘要"
        val muted = CekindoWidgetStore.muteUntilMs(context) > System.currentTimeMillis()
        if (muted) text = "$text · 已静音"
        // 展开显示前几项任务（待确认/异常/进行中）。
        val boardLines = payload?.optJSONArray("boardLines")
        val bigText = buildString {
            append(text)
            if (boardLines != null) {
                for (i in 0 until minOf(boardLines.length(), 5)) {
                    val item = boardLines.optJSONObject(i) ?: continue
                    append("\n")
                    append(item.optString("name"))
                    append("：")
                    append(item.optString("line"))
                }
            }
            val updatedAtMs = payload?.optLong("updatedAtMs") ?: 0L
            if (updatedAtMs > 0) {
                val ageMins = (System.currentTimeMillis() - updatedAtMs) / 60000L
                append("\n")
                append(if (ageMins <= 0L) "刚刚同步" else "${ageMins} 分钟前同步")
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "看板常驻摘要",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "锁屏可见的任务计数与额度摘要，点开进看板"
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            manager.createNotificationChannel(channel)
        }
        val launchIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)
            ?.apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(CekindoBoardIntents.EXTRA_OPEN_BOARD, true)
            }
        val contentIntent = launchIntent?.let {
            PendingIntent.getActivity(
                context,
                NOTIFICATION_ID,
                it,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }
        val muteIntent = PendingIntent.getBroadcast(
            context,
            NOTIFICATION_ID + 1,
            Intent(CekindoBoardIntents.ACTION_MUTE_ONE_HOUR).setPackage(context.packageName),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val counts = payload?.optJSONObject("boardCounts")
        val pending = counts?.optInt("pending") ?: 0
        val running = counts?.optInt("running") ?: 0
        // Live Updates：仅有待确认/进行中时请求 promoted ongoing（常驻总览不硬套）。
        // setRequestPromotedOngoing/setShortCriticalText 是 API 37 符号，
        // compileSdk pin 36 编译期不存在，故反射调用：API 37+ 设备生效，
        // API 36 及以下反射失败被吞、降级为普通计数通知（功能不删）。
        // One UI Now Bar 仍受三星白名单 gate，靠开发者选项
        // 「Live notifications for all apps」。
        // shortcut: promoted 走反射, compileSdk 升 37 后改直调; Now Bar 靠开发者选项, 实机未验证。
        val liveNotification: Notification? = if (
            Build.VERSION.SDK_INT >= 36 && (pending > 0 || running > 0) && !muted
        ) {
            runCatching {
                val builder = Notification.Builder(context, CHANNEL_ID)
                    .setSmallIcon(context.applicationInfo.icon)
                    .setContentTitle(title)
                    .setContentText(text)
                    .setStyle(Notification.BigTextStyle().bigText(bigText))
                    .setOngoing(true)
                    .setOnlyAlertOnce(true)
                    .setShowWhen(false)
                    .setVisibility(Notification.VISIBILITY_PUBLIC)
                    .setContentIntent(contentIntent)
                runCatching {
                    Notification.Builder::class.java
                        .getMethod("setRequestPromotedOngoing", Boolean::class.javaPrimitiveType)
                        .invoke(builder, true)
                }
                runCatching {
                    Notification.Builder::class.java
                        .getMethod("setShortCriticalText", String::class.java)
                        .invoke(
                            builder,
                            if (pending > 0) "${pending}待确认" else "${running}进行中",
                        )
                }
                builder
                    .addAction(
                        Notification.Action.Builder(
                            Icon.createWithResource(context, context.applicationInfo.icon),
                            "打开看板",
                            contentIntent,
                        ).build()
                    )
                    .addAction(
                        Notification.Action.Builder(
                            Icon.createWithResource(context, context.applicationInfo.icon),
                            "静音 1 小时",
                            muteIntent,
                        ).build()
                    )
                    .build()
            }.getOrNull()
        } else {
            null
        }
        val notification = liveNotification ?: NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(context.applicationInfo.icon)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(bigText))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(contentIntent)
            .addAction(context.applicationInfo.icon, "打开看板", contentIntent)
            .addAction(context.applicationInfo.icon, "静音 1 小时", muteIntent)
            .build()
        runCatching { manager.notify(NOTIFICATION_ID, notification) }
    }
}

object CekindoWidgetRenderer {
    const val KIND_QUOTA = "quota"
    const val KIND_TASK = "task"
    const val KIND_MEMBERS = "members"
    const val KIND_CODING_PLAN = "coding_plan"

    private val PROVIDERS = listOf(
        QuotaOverviewWidgetProvider::class.java,
        GroupTaskWidgetProvider::class.java,
        MemberStatusWidgetProvider::class.java,
        CodingPlanWidgetProvider::class.java,
    )

    fun refreshAll(context: Context) {
        val manager = AppWidgetManager.getInstance(context)
        for (provider in PROVIDERS) {
            val ids = manager.getAppWidgetIds(ComponentName(context, provider))
            if (ids.isEmpty()) continue
            val intent = Intent(context, provider).apply {
                action = AppWidgetManager.ACTION_APPWIDGET_UPDATE
                putExtra(AppWidgetManager.EXTRA_APPWIDGET_IDS, ids)
            }
            context.sendBroadcast(intent)
        }
    }

    fun render(context: Context, kind: String): RemoteViews {
        val payload = CekindoWidgetStore.payload(context)
        val layout = when (kind) {
            KIND_TASK -> R.layout.cekindo_widget_task
            KIND_MEMBERS -> R.layout.cekindo_widget_members
            KIND_CODING_PLAN -> R.layout.cekindo_widget_coding_plan
            else -> R.layout.cekindo_widget_quota
        }
        val views = RemoteViews(context.packageName, layout)
        attachLaunchIntent(context, views)
        when (kind) {
            KIND_TASK -> fillTask(context, views, payload)
            KIND_MEMBERS -> fillRows(
                context, views, payload?.optJSONArray("memberLines"),
                emptyText = "暂无成员，打开 Cekindo Lab 后更新",
                maxRows = 8,
            )
            KIND_CODING_PLAN -> fillRows(
                context, views, payload?.optJSONArray("codingPlan"),
                emptyText = "尚未添加额度源，去设置里添加",
                maxRows = 6,
            )
            else -> fillQuota(context, views, payload)
        }
        return views
    }

    private fun attachLaunchIntent(context: Context, views: RemoteViews) {
        val launchIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)
            ?.apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(CekindoBoardIntents.EXTRA_OPEN_BOARD, true)
            }
            ?: return
        val pending = PendingIntent.getActivity(
            context,
            0,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        views.setOnClickPendingIntent(R.id.cekindo_widget_root, pending)
    }

    private fun percentText(payload: JSONObject?, key: String): String {
        if (payload == null || payload.isNull(key)) return "--"
        return "${payload.optInt(key)}%"
    }

    private fun fillQuota(context: Context, views: RemoteViews, payload: JSONObject?) {
        views.setTextViewText(R.id.cekindo_widget_king_percent, percentText(payload, "kingPercent"))
        val kingLabel = payload?.optString("kingLabel")?.takeIf { it.isNotBlank() } ?: "King 额度未知"
        val avg = percentText(payload, "memberAvgPercent")
        views.setTextViewText(
            R.id.cekindo_widget_king_label,
            "$kingLabel · 成员均值 $avg",
        )
        val kingPercent = if (payload != null && !payload.isNull("kingPercent")) {
            payload.optInt("kingPercent")
        } else {
            0
        }
        views.setProgressBar(R.id.cekindo_widget_king_bar, 100, kingPercent, false)
        fillRows(
            context, views, payload?.optJSONArray("quotaOverview"),
            emptyText = "打开 Cekindo Lab 后更新额度",
            maxRows = 5,
        )
    }

    private fun fillTask(context: Context, views: RemoteViews, payload: JSONObject?) {
        val done = payload?.optInt("taskDone") ?: 0
        val total = payload?.optInt("taskTotal") ?: 0
        views.setTextViewText(
            R.id.cekindo_widget_task_big,
            if (total > 0) "$done / $total" else "--",
        )
        views.setTextViewText(
            R.id.cekindo_widget_task_label,
            payload?.optString("taskProgressText")?.takeIf { it.isNotBlank() } ?: "暂无群任务",
        )
        val progress = if (total > 0) done * 100 / total else 0
        views.setProgressBar(R.id.cekindo_widget_task_bar, 100, progress, false)
        val kingLabel = payload?.optString("kingLabel")?.takeIf { it.isNotBlank() } ?: "King 额度未知"
        views.setTextViewText(
            R.id.cekindo_widget_task_sub,
            "$kingLabel · 成员均值 ${percentText(payload, "memberAvgPercent")}",
        )
        // 进行中的成员一句话（最多 3 行），让进度组件也能看到谁在干什么。
        val members = payload?.optJSONArray("memberLines")
        val working = JSONArray()
        if (members != null) {
            for (i in 0 until members.length()) {
                val item = members.optJSONObject(i) ?: continue
                val line = item.optString("line")
                if (line.startsWith("工作中") || line.startsWith("排队中") || line.startsWith("等审批")) {
                    working.put(item)
                }
            }
        }
        fillRows(
            context, views, if (working.length() > 0) working else null,
            emptyText = "当前没有进行中的群任务",
            maxRows = 3,
        )
    }

    private fun fillRows(
        context: Context,
        views: RemoteViews,
        rows: JSONArray?,
        emptyText: String,
        maxRows: Int,
    ) {
        views.removeAllViews(R.id.cekindo_widget_rows)
        if (rows == null || rows.length() == 0) {
            val empty = RemoteViews(context.packageName, R.layout.cekindo_widget_row)
            empty.setTextViewText(R.id.cekindo_widget_row_name, "")
            empty.setTextViewText(R.id.cekindo_widget_row_line, emptyText)
            views.addView(R.id.cekindo_widget_rows, empty)
            return
        }
        val count = minOf(rows.length(), maxRows)
        for (i in 0 until count) {
            val item = rows.optJSONObject(i) ?: continue
            val row = RemoteViews(context.packageName, R.layout.cekindo_widget_row)
            row.setTextViewText(R.id.cekindo_widget_row_name, item.optString("name"))
            row.setTextViewText(R.id.cekindo_widget_row_line, item.optString("line"))
            if (item.optBoolean("failed")) {
                row.setTextColor(R.id.cekindo_widget_row_line, 0xFFFF6EC7.toInt())
            }
            views.addView(R.id.cekindo_widget_rows, row)
        }
    }
}

abstract class CekindoBaseWidgetProvider : AppWidgetProvider() {
    protected abstract val kind: String

    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        for (id in appWidgetIds) {
            appWidgetManager.updateAppWidget(id, CekindoWidgetRenderer.render(context, kind))
        }
    }
}

class QuotaOverviewWidgetProvider : CekindoBaseWidgetProvider() {
    override val kind: String = CekindoWidgetRenderer.KIND_QUOTA
}

class GroupTaskWidgetProvider : CekindoBaseWidgetProvider() {
    override val kind: String = CekindoWidgetRenderer.KIND_TASK
}

class MemberStatusWidgetProvider : CekindoBaseWidgetProvider() {
    override val kind: String = CekindoWidgetRenderer.KIND_MEMBERS
}

class CodingPlanWidgetProvider : CekindoBaseWidgetProvider() {
    override val kind: String = CekindoWidgetRenderer.KIND_CODING_PLAN
}
