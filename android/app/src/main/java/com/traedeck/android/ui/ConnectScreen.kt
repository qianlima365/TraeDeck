package com.traedeck.android.ui

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Tab
import androidx.compose.material3.TabRow
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import com.traedeck.android.data.DiscoveredMachine
import com.traedeck.android.data.LanDiscovery
import com.traedeck.android.data.SavedMachine
import kotlinx.coroutines.delay

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ConnectScreen(
    state: AppUiState,
    onTokenConnect: (String, String) -> Unit,
    onLinkConnect: (String) -> Unit,
    onPair: (String, String) -> Unit,
    onSelect: (String) -> Unit,
    onRemove: (String) -> Unit,
) {
    var mode by rememberSaveable { mutableIntStateOf(0) }
    var address by rememberSaveable { mutableStateOf("") }
    var token by rememberSaveable { mutableStateOf("") }
    var pairLink by rememberSaveable { mutableStateOf("") }
    var pairCode by rememberSaveable { mutableStateOf("") }

    val context = LocalContext.current
    val discovery = remember { LanDiscovery(context) }
    var discovered by remember { mutableStateOf<List<DiscoveredMachine>>(emptyList()) }
    var discovering by remember { mutableStateOf(false) }
    var discoveryError by remember { mutableStateOf<String?>(null) }

    val scanLauncher = rememberLauncherForActivityResult(ScanContract()) { result ->
        val contents = result.contents
        if (!contents.isNullOrBlank()) onLinkConnect(contents.trim())
    }

    DisposableEffect(Unit) {
        onDispose { discovery.stop() }
    }

    LaunchedEffect(discovering) {
        if (!discovering) {
            discovery.stop()
            return@LaunchedEffect
        }
        discoveryError = null
        discovered = emptyList()
        discovery.start(
            onUpdate = { discovered = it },
            onError = { discoveryError = it },
        )
        delay(8_000)
        discovering = false
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text("TraeDeck", fontWeight = FontWeight.Bold)
                        Text(
                            "连接到局域网中的守护进程",
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                },
            )
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            if (state.machines.isNotEmpty()) {
                Text("我的机器", style = MaterialTheme.typography.titleMedium)
                state.machines.forEach { machine ->
                    MachineRow(
                        machine = machine,
                        selected = machine.id == state.selectedMachine?.id,
                        onSelect = { onSelect(machine.id) },
                        onRemove = { onRemove(machine.id) },
                    )
                }
            }

            Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
                Column(modifier = Modifier.padding(16.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("局域网发现", style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
                        TextButton(onClick = { discovering = !discovering }) {
                            Text(if (discovering) "停止" else "搜索")
                        }
                    }
                    if (discovering && discovered.isEmpty()) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                            Text(
                                "  正在搜索同一局域网中的机器…",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                    discoveryError?.let {
                        Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                    }
                    discovered.forEach { machine ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable {
                                    address = machine.address
                                    mode = 2
                                    pairCode = ""
                                }
                                .padding(vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(machine.name, fontWeight = FontWeight.Medium)
                                Text(
                                    machine.address,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            Text(
                                "配对连接",
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.primary,
                            )
                        }
                    }
                    if (!discovering && discovered.isEmpty() && discoveryError == null) {
                        Text(
                            "未发现设备，点击搜索重试",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }

            Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
                Column(modifier = Modifier.padding(16.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("添加连接", style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f))
                        OutlinedButton(onClick = {
                            scanLauncher.launch(
                                ScanOptions()
                                    .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                                    .setPrompt("扫描桌面端显示的配对二维码")
                                    .setBeepEnabled(false)
                                    .setOrientationLocked(false),
                            )
                        }) {
                            Text("扫码")
                        }
                    }
                    Spacer(Modifier.height(12.dp))
                    TabRow(selectedTabIndex = mode) {
                        Tab(selected = mode == 0, onClick = { mode = 0 }, text = { Text("Token") })
                        Tab(selected = mode == 1, onClick = { mode = 1 }, text = { Text("配对链接") })
                        Tab(selected = mode == 2, onClick = { mode = 2 }, text = { Text("配对码") })
                    }
                    Spacer(Modifier.height(16.dp))

                    if (mode != 1) {
                        OutlinedTextField(
                            value = address,
                            onValueChange = { address = it },
                            modifier = Modifier.fillMaxWidth(),
                            label = { Text("机器地址") },
                            placeholder = { Text("例如 192.168.1.10:3900") },
                            singleLine = true,
                        )
                    }
                    when (mode) {
                        0 -> OutlinedTextField(
                            value = token,
                            onValueChange = { token = it },
                            modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
                            label = { Text("访问 Token") },
                            visualTransformation = PasswordVisualTransformation(),
                            singleLine = true,
                        )
                        1 -> OutlinedTextField(
                            value = pairLink,
                            onValueChange = { pairLink = it },
                            modifier = Modifier.fillMaxWidth(),
                            label = { Text("粘贴完整配对链接") },
                            placeholder = { Text("http://IP:端口/#token=…") },
                            minLines = 2,
                        )
                        else -> OutlinedTextField(
                            value = pairCode,
                            onValueChange = { pairCode = it },
                            modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
                            label = { Text("六位配对码") },
                            singleLine = true,
                        )
                    }

                    Spacer(Modifier.height(16.dp))
                    Button(
                        onClick = {
                            when (mode) {
                                0 -> onTokenConnect(address, token)
                                1 -> onLinkConnect(pairLink)
                                else -> onPair(address, pairCode)
                            }
                        },
                        enabled = !state.busy,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        if (state.busy) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(18.dp),
                                strokeWidth = 2.dp,
                            )
                        } else {
                            Text(if (state.selectedMachine == null) "连接" else "保存并切换")
                        }
                    }
                }
            }

            state.machineInfo?.let { info ->
                Card {
                    Column(
                        modifier = Modifier.padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Icon(
                                Icons.Default.CheckCircle,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.primary,
                            )
                            Text(
                                "  ${info.name}",
                                style = MaterialTheme.typography.titleMedium,
                            )
                        }
                        Text("平台：${info.platform} · 版本：${info.version}")
                        Text("可用后端：${state.adapters.count { it.available }}")
                    }
                }
            }
        }
    }
}

@Composable
private fun MachineRow(
    machine: SavedMachine,
    selected: Boolean,
    onSelect: () -> Unit,
    onRemove: () -> Unit,
) {
    Card(
        colors = CardDefaults.cardColors(
            containerColor = if (selected) {
                MaterialTheme.colorScheme.primaryContainer
            } else {
                MaterialTheme.colorScheme.surface
            },
        ),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(start = 8.dp, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            RadioButton(selected = selected, onClick = onSelect)
            Column(modifier = Modifier.weight(1f)) {
                Text(machine.name.ifBlank { machine.baseUrl }, fontWeight = FontWeight.Medium)
                Text(
                    machine.baseUrl,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            IconButton(onClick = onRemove) {
                Icon(Icons.Default.Delete, contentDescription = "移除 ${machine.name}")
            }
        }
    }
}
