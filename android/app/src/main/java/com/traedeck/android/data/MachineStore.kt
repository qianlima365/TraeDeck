package com.traedeck.android.data

import android.content.Context
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import java.net.URI
import java.net.URLDecoder
import java.util.UUID
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.map
import kotlinx.serialization.encodeToString

private val Context.machineDataStore by preferencesDataStore(name = "machines")

data class LastSelection(
    val projectPath: String = "",
    val backend: String = "",
)

class MachineStore(private val context: Context) {
    private val machinesKey = stringPreferencesKey("machines")
    private val selectedKey = stringPreferencesKey("selected")
    private val lastProjectKey = stringPreferencesKey("lastProject")
    private val lastBackendKey = stringPreferencesKey("lastBackend")

    val machines: Flow<List<SavedMachine>> = context.machineDataStore.data
        .map { preferences ->
            val raw = preferences[machinesKey].orEmpty()
            if (raw.isBlank()) {
                emptyList()
            } else {
                runCatching {
                    AppJson.decodeFromString<List<SavedMachine>>(raw)
                }.getOrDefault(emptyList())
            }
        }
        .catch { emit(emptyList()) }

    private val selectedId: Flow<String?> = context.machineDataStore.data
        .map { it[selectedKey] }
        .catch { emit(null) }

    val selected: Flow<SavedMachine?> = combine(machines, selectedId) { items, id ->
        items.firstOrNull { it.id == id } ?: items.firstOrNull()
    }

    /** 上次新建任务时选择的项目与后端，用于聊天输入区回填。 */
    val lastSelection: Flow<LastSelection> = context.machineDataStore.data
        .map { preferences ->
            LastSelection(
                projectPath = preferences[lastProjectKey].orEmpty(),
                backend = preferences[lastBackendKey].orEmpty(),
            )
        }
        .catch { emit(LastSelection()) }

    suspend fun saveLastSelection(projectPath: String, backend: String) {
        context.machineDataStore.edit { preferences ->
            if (projectPath.isNotBlank()) preferences[lastProjectKey] = projectPath
            if (backend.isNotBlank()) preferences[lastBackendKey] = backend
        }
    }

    suspend fun save(machine: SavedMachine): SavedMachine {
        val normalized = machine.copy(
            baseUrl = normalizeBaseUrl(machine.baseUrl),
            token = machine.token.trim(),
        )
        require(normalized.token.isNotEmpty()) { "请填写访问 token" }

        var savedMachine = normalized
        context.machineDataStore.edit { preferences ->
            val current = preferences[machinesKey].orEmpty()
            val items = if (current.isBlank()) {
                emptyList()
            } else {
                runCatching {
                    AppJson.decodeFromString<List<SavedMachine>>(current)
                }.getOrDefault(emptyList())
            }.toMutableList()

            val index = items.indexOfFirst { it.baseUrl == normalized.baseUrl }
            savedMachine = if (index >= 0) {
                normalized.copy(id = items[index].id).also { items[index] = it }
            } else {
                normalized.copy(id = normalized.id.ifBlank { UUID.randomUUID().toString() })
                    .also { items += it }
            }
            preferences[machinesKey] = AppJson.encodeToString(items)
            preferences[selectedKey] = savedMachine.id
        }
        return savedMachine
    }

    suspend fun select(id: String) {
        context.machineDataStore.edit { it[selectedKey] = id }
    }

    suspend fun remove(id: String) {
        context.machineDataStore.edit { preferences ->
            val current = preferences[machinesKey].orEmpty()
            val items = if (current.isBlank()) {
                emptyList()
            } else {
                runCatching {
                    AppJson.decodeFromString<List<SavedMachine>>(current)
                }.getOrDefault(emptyList())
            }.filterNot { it.id == id }
            preferences[machinesKey] = AppJson.encodeToString(items)
            if (preferences[selectedKey] == id) {
                preferences[selectedKey] = items.firstOrNull()?.id.orEmpty()
            }
        }
    }
}

fun normalizeBaseUrl(input: String): String {
    var value = input.trim()
    require(value.isNotEmpty()) { "请填写机器地址" }
    if (!value.startsWith("http://", ignoreCase = true) &&
        !value.startsWith("https://", ignoreCase = true)
    ) {
        value = "http://$value"
    }
    val uri = URI(value.trimEnd('/'))
    require(uri.scheme in listOf("http", "https") && !uri.host.isNullOrBlank()) {
        "机器地址格式无效"
    }
    return value.trimEnd('/')
}

fun parsePairLink(input: String): SavedMachine {
    val uri = URI(normalizeBaseUrl(input.trim()))
    val params = uri.fragment.orEmpty().split('&')
        .mapNotNull { item ->
            val parts = item.split('=', limit = 2)
            if (parts.size == 2) parts[0] to parts[1] else null
        }
        .toMap()
    val token = params["token"]?.decodeUrlComponent().orEmpty()
    require(token.isNotBlank()) { "配对链接中缺少 token" }
    val baseUrl = params["url"]?.decodeUrlComponent()
        ?.takeIf { it.isNotBlank() }
        ?.let(::normalizeBaseUrl)
        ?: "${uri.scheme}://${uri.authority}"
    return SavedMachine(
        id = "",
        name = uri.host.orEmpty(),
        baseUrl = normalizeBaseUrl(baseUrl),
        token = token,
    )
}

private fun String.decodeUrlComponent(): String = URLDecoder.decode(this, Charsets.UTF_8)
