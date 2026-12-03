#!/usr/bin/env node
// 测试用 traecli 替身：同时模拟 --version / exec / acp serve。
// stdout 只输出协议数据（exec 的 JSONL 或 ACP 的 JSON-RPC 行），日志一律走 stderr。
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);

function writeLine(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function emitExec(prompt) {
  const lines = [
    { type: 'thought', text: '分析任务中' },
    { type: 'message', role: 'assistant', content: '准备执行' },
    {
      type: 'tool_call',
      id: 't1',
      name: 'bash',
      status: 'running',
      input: { command: 'ls -la' },
    },
  ];
  const fail = prompt.includes('FAIL');
  if (fail) lines.push({ type: 'error', message: '模拟失败' });
  else lines.push({ type: 'result', text: '任务完成' });

  const body = lines.map((line) => `${JSON.stringify(line)}\n`).join('');
  process.stdout.write(body, () => {
    process.exit(fail ? 1 : 0);
  });
}

function runAcp() {
  const pidFile = process.env.TRAEDECK_FAKE_PIDFILE;
  if (pidFile) {
    try {
      fs.writeFileSync(pidFile, String(process.pid));
    } catch {
      // 忽略测试辅助文件写入失败
    }
  }

  let nextServerId = 100000;
  const pendingServerRequests = new Map();

  function notify(method, params) {
    writeLine({ jsonrpc: '2.0', method, params });
  }

  function respond(id, result) {
    writeLine({ jsonrpc: '2.0', id, result });
  }

  function requestClient(method, params) {
    const id = nextServerId++;
    return new Promise((resolve) => {
      pendingServerRequests.set(id, resolve);
      writeLine({ jsonrpc: '2.0', id, method, params });
    });
  }

  function sessionUpdate(sessionId, update) {
    notify('session/update', { sessionId, update });
  }

  async function handlePrompt(message) {
    const sessionId = message.params?.sessionId;
    sessionUpdate(sessionId, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: '思考中' },
    });
    sessionUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '处理中' },
    });
    sessionUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      title: 'bash',
      status: 'pending',
    });

    await requestClient('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: 't1' },
      options: [
        { optionId: 'allow', name: '允许', kind: 'allow_once' },
        { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
      ],
    });

    sessionUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '完成' },
    });
    if (message.id !== undefined && message.id !== null) {
      respond(message.id, { stopReason: 'end_turn' });
    }
  }

  function handleRequest(message) {
    switch (message.method) {
      case 'initialize':
        respond(message.id, {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: {
              image: false,
              audio: false,
              embeddedContext: false,
            },
          },
        });
        return;
      case 'session/new':
        respond(message.id, { sessionId: 'fake-session-1' });
        return;
      case 'session/prompt':
        void handlePrompt(message);
        return;
      case 'session/cancel': {
        const sessionId = message.params?.sessionId;
        respond(message.id, { cancelled: true });
        sessionUpdate(sessionId, {
          sessionUpdate: 'status',
          status: 'cancelled',
        });
        return;
      }
      default:
        respond(message.id, {});
    }
  }

  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (raw) => {
    const line = raw.trim();
    if (!line) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stderr.write(`无法解析的输入行: ${line.slice(0, 200)}\n`);
      return;
    }
    if (message && typeof message.method === 'string') {
      if (message.id === undefined || message.id === null) return;
      handleRequest(message);
      return;
    }
    if (message && message.id !== undefined && pendingServerRequests.has(message.id)) {
      const resolve = pendingServerRequests.get(message.id);
      pendingServerRequests.delete(message.id);
      resolve(message);
    }
  });
}

if (args[0] === '--version') {
  process.stdout.write('traecli 9.9.9-test\n');
  process.exitCode = 0;
} else if (args[0] === 'acp' && args[1] === 'serve') {
  runAcp();
} else if (args[0] === 'exec') {
  const separator = args.indexOf('--');
  const prompt = separator >= 0 ? args.slice(separator + 1).join(' ') : '';
  emitExec(prompt);
} else {
  process.stderr.write(`fake-traecli: 不支持的命令 ${args.join(' ')}\n`);
  process.exit(2);
}
