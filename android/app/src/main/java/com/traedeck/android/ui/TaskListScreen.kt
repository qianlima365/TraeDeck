package com.traedeck.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.traedeck.android.data.TaskSummary
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

private val STATUS_LABELS = mapOf(
    "queued" to "排队中",
    "running" to "运行中",
    "idle" to "空闲",
    "completed" to "已完成",
    "failed" to "失败",
    "interrupted" to "已中断",
    "cancelled" to "已取消",
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TaskListScreen(
    state: AppUiState,
    onFilter: (String) -> Unit,
    onRefresh: () -> Unit,
    onOpenTask: (String) -> Unit,
    onNewTask: () -> Unit,
) {
    val tasks = state.tasks.filter { state.filter == "all" || it.status == state.filter }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text("任务", fontWeight = FontWeight.Bold)
                        Text(
                            state.selectedMachine?.name.orEmpty(),
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                },
                actions = {
                    Text(
                        if (state.socketConnected) "实时" else "重连中",
                        style = MaterialTheme.typography.labelMedium,
                        color = if (state.socketConnected) {
                            MaterialTheme.colorScheme.primary
                        } else {
                            MaterialTheme.colorScheme.error
                        },
                    )
                    IconButton(onClick = onRefresh, enabled = !state.refreshing) {
                        Icon(Icons.Default.Refresh, contentDescription = "刷新")
                    }
                },
            )
        },
        floatingActionButton = {
            FloatingActionButton(onClick = onNewTask) {
                Icon(Icons.Default.Add, contentDescription = "新建任务")
            }
        },
    ) { padding ->
        Column(modifier = Modifier.fillMaxSize().padding(padding)) {
            Row(
                modifier = Modifier
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                FilterChip(
                    selected = state.filter == "all",
                    onClick = { onFilter("all") },
                    label = { Text("全部 ${state.tasks.size}") },
                )
                STATUS_LABELS.forEach { (status, label) ->
                    FilterChip(
                        selected = state.filter == status,
                        onClick = { onFilter(status) },
                        label = { Text(label) },
                    )
                }
            }

            if (state.refreshing && state.tasks.isEmpty()) {
                Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator()
                }
            } else if (tasks.isEmpty()) {
                Box(
                    modifier = Modifier.fillMaxSize().padding(32.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        Text("还没有任务", style = MaterialTheme.typography.titleLarge)
                        Spacer(Modifier.height(8.dp))
                        Text("点击右下角新建任务，或切换到其他状态筛选。")
                    }
                }
            } else {
                val groups = tasks
                    .groupBy { it.projectPath ?: "" }
                    .toList()
                    .sortedBy { projectName(it.first) }

                LazyColumn(
                    contentPadding = PaddingValues(16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    groups.forEach { (projectPath, projectTasks) ->
                        item(key = "project:$projectPath") {
                            ProjectHeader(
                                projectPath = projectPath,
                                count = projectTasks.size,
                            )
                        }
                        items(projectTasks, key = TaskSummary::id) { task ->
                            TaskCard(task = task, onClick = { onOpenTask(task.id) })
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ProjectHeader(projectPath: String, count: Int) {
    Column(modifier = Modifier.fillMaxWidth().padding(top = 6.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                projectName(projectPath),
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.Bold,
            )
            Spacer(Modifier.width(8.dp))
            Text(
                "$count 个任务",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Spacer(Modifier.height(2.dp))
        Text(
            projectPath,
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

private fun projectName(projectPath: String): String {
    if (projectPath.isBlank()) return "未分类"
    return projectPath.trimEnd('/').substringAfterLast('/').ifEmpty { projectPath }
}

@Composable
private fun TaskCard(task: TaskSummary, onClick: () -> Unit) {
    Card(
        modifier = Modifier.fillMaxWidth().clickable(onClick = onClick),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
    ) {
        Column(modifier = Modifier.padding(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                AssistChip(
                    onClick = onClick,
                    label = { Text(STATUS_LABELS[task.status] ?: task.status) },
                )
                Spacer(Modifier.width(8.dp))
                Text(
                    task.backend,
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Spacer(Modifier.weight(1f))
                Text(
                    formatTime(task.updatedAt),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Spacer(Modifier.height(10.dp))
            Text(
                task.title,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
            )
            if (!task.lastText.isNullOrBlank()) {
                Spacer(Modifier.height(6.dp))
                Text(
                    task.lastText,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            task.error?.let {
                Spacer(Modifier.height(6.dp))
                Text(it, color = MaterialTheme.colorScheme.error, maxLines = 2)
            }
        }
    }
}

private fun formatTime(timestamp: Long): String =
    SimpleDateFormat("MM-dd HH:mm", Locale.CHINA).format(Date(timestamp))
