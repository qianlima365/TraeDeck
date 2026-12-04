package com.traedeck.android.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.List
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel

@Composable
fun AppRoot(viewModel: AppViewModel = viewModel()) {
    TraeDeckTheme {
        val state by viewModel.state.collectAsStateWithLifecycle()
        val chat by viewModel.chat.collectAsStateWithLifecycle()
        val snackbarHostState = remember { SnackbarHostState() }
        var route by rememberSaveable { mutableStateOf("tasks") }
        var chatOpen by rememberSaveable { mutableStateOf(false) }

        LaunchedEffect(state.error) {
            state.error?.let {
                snackbarHostState.showSnackbar(it)
                viewModel.clearError()
            }
        }
        LaunchedEffect(state.selectedMachine?.id) {
            chatOpen = false
            viewModel.closeTask()
            route = if (state.selectedMachine == null) "connect" else "tasks"
        }

        Box(modifier = Modifier.fillMaxSize()) {
            when {
                state.selectedMachine == null -> ConnectScreen(
                    state = state,
                    onTokenConnect = viewModel::connectWithToken,
                    onLinkConnect = viewModel::connectWithPairLink,
                    onPair = viewModel::pair,
                    onSelect = viewModel::selectMachine,
                    onRemove = viewModel::removeMachine,
                )
                chatOpen -> ChatScreen(
                    state = chat,
                    projects = state.projects,
                    adapters = state.adapters,
                    onBack = {
                        chatOpen = false
                        viewModel.closeTask()
                    },
                    onSend = viewModel::sendMessage,
                    onSelectionChange = viewModel::updateDraftSelection,
                    onAttach = viewModel::uploadAttachment,
                    onRemoveAttachment = viewModel::removeAttachment,
                    onCancel = viewModel::cancelCurrentTask,
                    onApprove = viewModel::approve,
                )
                else -> Scaffold(
                    bottomBar = {
                        NavigationBar {
                            NavigationBarItem(
                                selected = route == "tasks",
                                onClick = { route = "tasks" },
                                icon = { Icon(Icons.Default.List, contentDescription = null) },
                                label = { Text("任务") },
                            )
                            NavigationBarItem(
                                selected = route == "connect",
                                onClick = { route = "connect" },
                                icon = { Icon(Icons.Default.Settings, contentDescription = null) },
                                label = { Text("连接") },
                            )
                        }
                    },
                ) { padding ->
                    Box(modifier = Modifier.padding(padding)) {
                        if (route == "connect") {
                            ConnectScreen(
                                state = state,
                                onTokenConnect = viewModel::connectWithToken,
                                onLinkConnect = viewModel::connectWithPairLink,
                                onPair = viewModel::pair,
                                onSelect = viewModel::selectMachine,
                                onRemove = viewModel::removeMachine,
                            )
                        } else {
                            TaskListScreen(
                                state = state,
                                onFilter = viewModel::setFilter,
                                onRefresh = viewModel::refresh,
                                onOpenTask = { taskId ->
                                    chatOpen = true
                                    viewModel.openTask(taskId)
                                },
                                onNewTask = {
                                    chatOpen = true
                                    viewModel.openDraft()
                                },
                            )
                        }
                    }
                }
            }
            SnackbarHost(
                hostState = snackbarHostState,
                modifier = Modifier.align(Alignment.BottomCenter),
            )
        }
    }
}
