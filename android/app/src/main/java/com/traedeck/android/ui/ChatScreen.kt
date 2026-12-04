package com.traedeck.android.ui

import android.net.Uri
import android.widget.TextView
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material3.Button
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import com.traedeck.android.data.AdapterInfo
import com.traedeck.android.data.ProjectInfo
import com.traedeck.android.data.TaskEvent
import io.noties.markwon.AbstractMarkwonPlugin
import io.noties.markwon.Markwon
import io.noties.markwon.core.MarkwonTheme
import io.noties.markwon.ext.strikethrough.StrikethroughPlugin
import io.noties.markwon.ext.tables.TablePlugin

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(
    state: ChatUiState,
    projects: List<ProjectInfo>,
    adapters: List<AdapterInfo>,
    onBack: () -> Unit,
    onSend: (String) -> Unit,
    onSelectionChange: (String, String) -> Unit,
    onAttach: (Uri) -> Unit,
    onRemoveAttachment: (String) -> Unit,
    onCancel: () -> Unit,
    onApprove: (String, Boolean) -> Unit,
) {
    var input by rememberSaveable { mutableStateOf("") }
    val listState = rememberLazyListState()
    val task = state.task
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) onAttach(uri)
    }

    BackHandler(onBack = onBack)

    LaunchedEffect(state.isDraft, projects) {
        if (state.isDraft && state.projectPath.isBlank()) {
            projects.firstOrNull()?.let { onSelectionChange(it.path, state.backend) }
        }
    }

    LaunchedEffect(state.events.lastOrNull()) {
        if (state.events.isNotEmpty()) {
            listState.animateScrollToItem(state.events.lastIndex)
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                    }
                },
                title = {
                    Column {
                        Text(
                            task?.title ?: if (state.isDraft) "新任务" else "会话",
                            maxLines = 1,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(
                            if (state.isDraft) {
                                "选择项目与后端后发送"
                            } else {
                                task?.let { "${it.backend} · ${statusLabel(it.status)}" }.orEmpty()
                            },
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                },
                actions = {
                    if (task != null && !task.isTerminal()) {
                        TextButton(onClick = onCancel, enabled = !state.actionPending) {
                            Text("中止")
                        }
                    }
                },
            )
        },
        bottomBar = {
            Surface(shadowElevation = 8.dp) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .windowInsetsPadding(
                            WindowInsets.safeDrawing
                                .union(WindowInsets.ime)
                                .only(WindowInsetsSides.Bottom),
                        )
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                ) {
                    val terminal = task?.isTerminal() == true
                    val inputEnabled = !terminal && (state.isDraft || task != null)

                    if (state.attachments.isNotEmpty() || state.uploading) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState())
                                .padding(bottom = 6.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            state.attachments.forEach { file ->
                                AssistChip(
                                    onClick = { onRemoveAttachment(file.path) },
                                    label = {
                                        Text(
                                            file.name,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    },
                                    trailingIcon = {
                                        Icon(Icons.Default.Close, contentDescription = "移除")
                                    },
                                )
                            }
                            if (state.uploading) {
                                AssistChip(
                                    onClick = {},
                                    enabled = false,
                                    label = { Text("上传中…") },
                                )
                            }
                        }
                    }

                    TextField(
                        value = input,
                        onValueChange = { input = it },
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 120.dp),
                        placeholder = {
                            Text(if (state.isDraft) "输入任务内容…" else "继续对话…")
                        },
                        minLines = 1,
                        maxLines = 6,
                        enabled = inputEnabled,
                        shape = RoundedCornerShape(16.dp),
                        colors = TextFieldDefaults.colors(
                            focusedContainerColor = MaterialTheme.colorScheme.surfaceVariant,
                            unfocusedContainerColor = MaterialTheme.colorScheme.surfaceVariant,
                            disabledContainerColor = MaterialTheme.colorScheme.surfaceVariant,
                            focusedIndicatorColor = Color.Transparent,
                            unfocusedIndicatorColor = Color.Transparent,
                            disabledIndicatorColor = Color.Transparent,
                        ),
                    )

                    Row(
                        modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        IconButton(
                            onClick = { picker.launch(arrayOf("*/*")) },
                            enabled = inputEnabled && !state.uploading,
                        ) {
                            Icon(Icons.Default.Add, contentDescription = "添加附件")
                        }
                        // 选择器区域可横向滚动，避免长标签把右侧发送按钮挤出屏幕。
                        Row(
                            modifier = Modifier
                                .weight(1f)
                                .horizontalScroll(rememberScrollState()),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            SelectionMenu(
                                label = "项目",
                                valueLabel = projectLabel(state.projectPath, projects),
                                enabled = state.isDraft,
                                options = projects.map { it.path to it.name },
                                onSelect = { onSelectionChange(it, state.backend) },
                            )
                            SelectionMenu(
                                label = "后端",
                                valueLabel = state.backend.ifBlank { "未选择" },
                                enabled = state.isDraft,
                                options = backendOptions(adapters)
                                    .filter { it.enabled }
                                    .map { it.id to it.label },
                                onSelect = { onSelectionChange(state.projectPath, it) },
                            )
                        }
                        IconButton(
                            onClick = {
                                if (input.isNotBlank()) {
                                    onSend(input)
                                    input = ""
                                }
                            },
                            enabled = input.isNotBlank() && inputEnabled && !state.actionPending &&
                                !state.uploading &&
                                (!state.isDraft ||
                                    (state.projectPath.isNotBlank() && state.backend.isNotBlank())),
                        ) {
                            Icon(Icons.AutoMirrored.Filled.Send, contentDescription = "发送")
                        }
                    }
                }
            }
        },
    ) { padding ->
        Box(modifier = Modifier.fillMaxSize().padding(padding)) {
            when {
                state.loading -> CircularProgressIndicator(modifier = Modifier.align(Alignment.Center))
                state.events.isEmpty() -> Text(
                    if (state.isDraft) "输入任务内容开始新会话" else "暂无会话记录",
                    modifier = Modifier.align(Alignment.Center),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                else -> LazyColumn(
                    state = listState,
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    items(state.events) { event ->
                        EventView(
                            event = event,
                            actionPending = state.actionPending,
                            onApprove = onApprove,
                            onSuggestion = { input = it },
                        )
                    }
                    state.error?.let { error ->
                        item {
                            Text(error, color = MaterialTheme.colorScheme.error)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun EventView(
    event: TaskEvent,
    actionPending: Boolean,
    onApprove: (String, Boolean) -> Unit,
    onSuggestion: (String) -> Unit,
) {
    when (event) {
        is TaskEvent.Message -> MessageBubble(event, onSuggestion)
        is TaskEvent.Thought -> Card(
            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
        ) {
            Column(modifier = Modifier.padding(12.dp)) {
                Text("思考", style = MaterialTheme.typography.labelMedium)
                Spacer(Modifier.height(4.dp))
                Text(event.text, fontStyle = FontStyle.Italic)
            }
        }
        is TaskEvent.ToolCall -> ToolCallCard(event)
        is TaskEvent.Plan -> PlanCard(event)
        is TaskEvent.Permission -> PermissionCard(event, actionPending, onApprove)
        is TaskEvent.Error -> Card(
            colors = CardDefaults.cardColors(
                containerColor = MaterialTheme.colorScheme.errorContainer,
            ),
        ) {
            Text(event.message, modifier = Modifier.padding(12.dp))
        }
        is TaskEvent.Usage -> Text(
            "Token：输入 ${event.inputTokens ?: 0} · 输出 ${event.outputTokens ?: 0} · 总计 ${event.totalTokens ?: 0}",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        is TaskEvent.Status -> Unit
    }
}

@Composable
private fun MessageBubble(message: TaskEvent.Message, onSuggestion: (String) -> Unit) {
    val isUser = message.role == "user"
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = if (isUser) Arrangement.End else Arrangement.Start,
    ) {
        Surface(
            modifier = Modifier.widthIn(max = 560.dp).fillMaxWidth(0.9f),
            shape = MaterialTheme.shapes.large,
            color = if (isUser) {
                MaterialTheme.colorScheme.primary
            } else {
                MaterialTheme.colorScheme.surface
            },
            contentColor = if (isUser) {
                MaterialTheme.colorScheme.onPrimary
            } else {
                MaterialTheme.colorScheme.onSurface
            },
        ) {
            Column(modifier = Modifier.padding(12.dp)) {
                Text(
                    if (isUser) "你" else "TRAE",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                )
                Spacer(Modifier.height(4.dp))
                if (isUser) {
                    Text(message.text)
                } else {
                    MarkdownText(message.text)
                    val meta = listOfNotNull(
                        message.cost?.takeIf { it.isNotBlank() }?.let { "消耗 $it" },
                        message.progress?.takeIf { it.isNotBlank() },
                    )
                    if (meta.isNotEmpty()) {
                        Spacer(Modifier.height(6.dp))
                        Text(
                            meta.joinToString(" · "),
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    if (message.suggestions.isNotEmpty()) {
                        Spacer(Modifier.height(8.dp))
                        Row(
                            modifier = Modifier.horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            message.suggestions.forEach { suggestion ->
                                AssistChip(
                                    onClick = { onSuggestion(suggestion) },
                                    label = { Text(suggestion) },
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun MarkdownText(markdown: String) {
    val context = LocalContext.current
    val textColor = MaterialTheme.colorScheme.onSurface.toArgb()
    val codeBackground = MaterialTheme.colorScheme.surfaceVariant.toArgb()
    val linkColor = MaterialTheme.colorScheme.primary.toArgb()
    val quoteColor = MaterialTheme.colorScheme.outlineVariant.toArgb()
    val codeMargin = with(context.resources.displayMetrics) { (8 * density).toInt() }
    val markwon = remember(context, codeBackground, linkColor, quoteColor) {
        Markwon.builder(context)
            .usePlugin(TablePlugin.create(context))
            .usePlugin(StrikethroughPlugin.create())
            .usePlugin(object : AbstractMarkwonPlugin() {
                override fun configureTheme(builder: MarkwonTheme.Builder) {
                    builder
                        .linkColor(linkColor)
                        .isLinkUnderlined(false)
                        .blockQuoteColor(quoteColor)
                        .thematicBreakColor(quoteColor)
                        .codeBackgroundColor(codeBackground)
                        .codeBlockBackgroundColor(codeBackground)
                        .codeBlockMargin(codeMargin)
                }
            })
            .build()
    }
    AndroidView(
        modifier = Modifier.fillMaxWidth(),
        factory = { TextView(context).apply {
            textSize = 15f
            setTextColor(textColor)
            setLineSpacing(0f, 1.2f)
            setTextIsSelectable(true)
        } },
        update = { textView ->
            textView.setTextColor(textColor)
            markwon.setMarkdown(textView, markdown)
        },
    )
}

@Composable
private fun ToolCallCard(tool: TaskEvent.ToolCall) {
    var expanded by rememberSaveable(tool.id) { mutableStateOf(false) }
    Card {
        Column(modifier = Modifier.padding(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(tool.name, fontWeight = FontWeight.SemiBold)
                    Text(
                        toolStatusLabel(tool.status),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (tool.input != null || !tool.output.isNullOrBlank() || !tool.diff.isNullOrBlank()) {
                    IconButton(onClick = { expanded = !expanded }) {
                        Icon(
                            if (expanded) Icons.Default.KeyboardArrowUp else Icons.Default.KeyboardArrowDown,
                            contentDescription = if (expanded) "收起" else "展开",
                        )
                    }
                }
            }
            if (expanded) {
                SelectionContainer {
                    Column {
                        tool.input?.let { CodeBlock("输入", it.toString()) }
                        tool.output?.takeIf { it.isNotBlank() }?.let { CodeBlock("输出", it) }
                        tool.diff?.takeIf { it.isNotBlank() }?.let { CodeBlock("差异", it) }
                    }
                }
            }
        }
    }
}

@Composable
private fun CodeBlock(title: String, content: String) {
    Spacer(Modifier.height(8.dp))
    Text(title, style = MaterialTheme.typography.labelMedium)
    Surface(
        modifier = Modifier.fillMaxWidth(),
        color = MaterialTheme.colorScheme.surfaceVariant,
        shape = MaterialTheme.shapes.small,
    ) {
        Text(
            content,
            modifier = Modifier.padding(8.dp),
            fontFamily = FontFamily.Monospace,
            fontSize = 12.sp,
        )
    }
}

@Composable
private fun PlanCard(plan: TaskEvent.Plan) {
    Card {
        Column(modifier = Modifier.padding(12.dp)) {
            Text("执行计划", fontWeight = FontWeight.SemiBold)
            plan.items.forEach { item ->
                Row(modifier = Modifier.padding(top = 8.dp)) {
                    Text(
                        when (item.status) {
                            "completed" -> "✓"
                            "in_progress" -> "●"
                            "failed" -> "×"
                            else -> "○"
                        },
                        color = MaterialTheme.colorScheme.primary,
                    )
                    Text("  ${item.text}")
                }
            }
        }
    }
}

@Composable
private fun PermissionCard(
    permission: TaskEvent.Permission,
    actionPending: Boolean,
    onApprove: (String, Boolean) -> Unit,
) {
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.primaryContainer),
    ) {
        Column(modifier = Modifier.padding(16.dp)) {
            Text("需要审批", style = MaterialTheme.typography.labelMedium)
            Spacer(Modifier.height(4.dp))
            Text(permission.title, fontWeight = FontWeight.SemiBold)
            Text(permission.kind, style = MaterialTheme.typography.bodySmall)
            Row(
                modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
                horizontalArrangement = Arrangement.End,
            ) {
                OutlinedButton(
                    onClick = { onApprove(permission.requestId, false) },
                    enabled = !actionPending,
                ) { Text("拒绝") }
                Spacer(Modifier.weight(1f))
                Button(
                    onClick = { onApprove(permission.requestId, true) },
                    enabled = !actionPending,
                ) { Text("允许") }
            }
        }
    }
}

private fun statusLabel(status: String) = when (status) {
    "queued" -> "排队中"
    "running" -> "运行中"
    "idle" -> "空闲"
    "completed" -> "已完成"
    "failed" -> "失败"
    "interrupted" -> "已中断"
    "cancelled" -> "已取消"
    else -> status
}

private fun toolStatusLabel(status: String) = when (status) {
    "pending" -> "等待"
    "running" -> "执行中"
    "completed" -> "完成"
    "failed" -> "失败"
    "cancelled" -> "已取消"
    else -> status
}

@Composable
private fun SelectionMenu(
    label: String,
    valueLabel: String,
    enabled: Boolean,
    options: List<Pair<String, String>>,
    onSelect: (String) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    Box {
        TextButton(
            onClick = { expanded = true },
            enabled = enabled,
            contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp),
        ) {
            Text(
                "$label · $valueLabel",
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Icon(
                Icons.Default.ArrowDropDown,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            if (options.isEmpty()) {
                DropdownMenuItem(
                    text = { Text("暂无可选项") },
                    onClick = { expanded = false },
                    enabled = false,
                )
            }
            options.forEach { (id, name) ->
                DropdownMenuItem(
                    text = { Text(name, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                    onClick = {
                        expanded = false
                        onSelect(id)
                    },
                )
            }
        }
    }
}

private fun projectLabel(path: String, projects: List<ProjectInfo>): String =
    projects.firstOrNull { it.path == path }?.name
        ?: path.substringAfterLast('/').ifBlank { "未选择" }

private data class BackendOption(val id: String, val label: String, val enabled: Boolean)

private fun backendOptions(adapters: List<AdapterInfo>): List<BackendOption> {
    if (adapters.isEmpty()) {
        return listOf(
            BackendOption("acp", "acp（稳定，推荐）", true),
            BackendOption("exec", "exec（简化，无逐次审批）", true),
            BackendOption("desktop-extension", "desktop-extension（实验）", true),
            BackendOption("desktop-cdp", "desktop-cdp（实验）", true),
        )
    }
    return adapters.map { adapter ->
        val suffix = when {
            !adapter.available -> "（不可用）"
            adapter.capabilities.experimental -> "（实验）"
            adapter.id == "acp" -> "（稳定，推荐）"
            else -> ""
        }
        BackendOption(
            id = adapter.id,
            label = "${adapter.id}$suffix",
            enabled = adapter.available && adapter.id != "desktop-read",
        )
    }
}
