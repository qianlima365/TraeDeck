import { logger } from '../../logger.js';

/** 聊天面板中的一轮对话。 */
export interface ChatTurn {
  user: string;
  assistant: string;
  /** 消耗额度，例如 1.90 */
  cost?: string;
  /** 本次任务进度，例如 9% */
  progress?: string;
  /** Trae 面板给出的建议指令 */
  suggestions?: string[];
}

interface PageTarget {
  title: string;
  wsUrl: string;
}

const EXTRACT_SCRIPT = `(() => {
  const SKIP = new Set(['BUTTON','SCRIPT','STYLE','SVG','TEXTAREA','INPUT','SELECT','NOSCRIPT','CANVAS']);
  const BLOCK = new Set(['DIV','SECTION','ARTICLE','MAIN','HEADER','FOOTER','FORM','FIELDSET']);
  const CHROME = /(^|[-_\\s])(actions?|toolbar|footer|usage|tokens?|consume|consume-tokens|feedback|suggestions?|operate|operators|menu|share|retry|like|dislike|progress|percent|chip)([-_\\s]|$)/i;
  const CONTENT = /(markdown|rich-text|message-content|chat-content|agent-message|answer-content)/i;
  const tick = String.fromCharCode(96);

  function isChrome(node) {
    const cls = String((node && node.className) || '');
    return CHROME.test(cls);
  }

  function pickContent(row) {
    let best = null;
    let bestScore = 0;
    for (const node of Array.from(row.querySelectorAll('[class]'))) {
      if (!CONTENT.test(String(node.className || ''))) continue;
      const score = (node.innerText || '').length;
      if (score > bestScore) {
        best = node;
        bestScore = score;
      }
    }
    return best || row;
  }

  function inline(node) {
    let out = '';
    for (const child of Array.from(node.childNodes || [])) {
      if (child.nodeType === 3) {
        out += child.nodeValue.replace(/\\s+/g, ' ');
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = child.tagName;
      if (SKIP.has(tag)) continue;
      if (child.getAttribute && child.getAttribute('aria-hidden') === 'true') continue;
      if (child.getAttribute && child.getAttribute('role') === 'button') continue;
      if (tag === 'BR') { out += '\\n'; continue; }
      if (tag === 'CODE') { out += tick + (child.textContent || '') + tick; continue; }
      if (tag === 'STRONG' || tag === 'B') { out += '**' + inline(child).trim() + '**'; continue; }
      if (tag === 'EM' || tag === 'I') { out += '*' + inline(child).trim() + '*'; continue; }
      if (tag === 'A') {
        const href = child.getAttribute('href') || '';
        const label = inline(child).trim();
        out += href.indexOf('javascript:') === 0 ? label : '[' + label + '](' + href + ')';
        continue;
      }
      out += inline(child);
    }
    return out;
  }

  function codeBlock(pre) {
    const code = (pre.textContent || '').replace(/\\n+$/, '');
    const codeEl = pre.querySelector('code');
    const cls = String(pre.className || '') + ' ' + String((codeEl && codeEl.className) || '');
    const match = cls.match(/language-([\\w+#.-]+)/);
    return '\\n\\n' + tick + tick + tick + (match ? match[1] : '') + '\\n' + code + '\\n' + tick + tick + tick + '\\n\\n';
  }

  function table(node) {
    const rows = Array.from(node.querySelectorAll('tr'));
    if (!rows.length) return '';
    const cells = rows.map((row) =>
      Array.from(row.children || []).map((cell) =>
        inline(cell).trim().replace(/\\|/g, '\\\\|'),
      ),
    );
    const width = Math.max.apply(null, cells.map((row) => row.length));
    const padded = cells.map((row) => {
      const copy = row.slice();
      while (copy.length < width) copy.push('');
      return copy;
    });
    const header = padded[0];
    let out = '\\n\\n| ' + header.join(' | ') + ' |\\n| ' + header.map(() => '---').join(' | ') + ' |\\n';
    for (let i = 1; i < padded.length; i++) {
      out += '| ' + padded[i].join(' | ') + ' |\\n';
    }
    return out + '\\n';
  }

  function blocks(node) {
    let out = '';
    for (const child of Array.from(node.childNodes || [])) {
      if (child.nodeType === 3) {
        const text = child.nodeValue.replace(/\\s+/g, ' ');
        if (text.trim()) out += text;
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = child.tagName;
      if (SKIP.has(tag)) continue;
      if (isChrome(child)) continue;
      if (child.getAttribute && child.getAttribute('aria-hidden') === 'true') continue;
      if (child.getAttribute && child.getAttribute('role') === 'button') continue;
      if (/^\\d{1,3}%$/.test((child.innerText || '').trim())) continue;

      if (/^H[1-6]$/.test(tag)) {
        out += '\\n\\n' + '#'.repeat(Number(tag.charAt(1))) + ' ' + inline(child).trim() + '\\n\\n';
      } else if (tag === 'P') {
        out += '\\n\\n' + inline(child).trim() + '\\n\\n';
      } else if (tag === 'PRE') {
        out += codeBlock(child);
      } else if (tag === 'UL' || tag === 'OL') {
        const items = Array.from(child.children || []).filter((li) => li.tagName === 'LI');
        out += '\\n';
        items.forEach((li, index) => {
          const marker = tag === 'OL' ? (index + 1) + '. ' : '- ';
          const content = blocks(li).trim().split('\\n');
          out += marker + (content[0] || '') + '\\n';
          for (let i = 1; i < content.length; i++) {
            if (content[i].trim()) out += '  ' + content[i].trim() + '\\n';
          }
        });
        out += '\\n';
      } else if (tag === 'BLOCKQUOTE') {
        const inner = blocks(child).trim();
        out += '\\n\\n' + inner.split('\\n').map((line) => '> ' + line).join('\\n') + '\\n\\n';
      } else if (tag === 'HR') {
        out += '\\n\\n---\\n\\n';
      } else if (tag === 'BR') {
        out += '\\n';
      } else if (tag === 'TABLE') {
        out += table(child);
      } else if (tag === 'STRONG' || tag === 'B') {
        const inner = blocks(child).trim();
        if (inner) out += '**' + inner + '**';
      } else if (tag === 'EM' || tag === 'I') {
        const inner = blocks(child).trim();
        if (inner) out += '*' + inner + '*';
      } else if (tag === 'CODE') {
        out += tick + (child.textContent || '') + tick;
      } else if (BLOCK.has(tag)) {
        const inner = blocks(child).trim();
        if (inner) out += '\\n\\n' + inner + '\\n\\n';
      } else {
        const text = inline(child).trim();
        if (text) out += text;
      }
    }
    return out;
  }

  function toMarkdown(node) {
    if (!node) return '';
    const markdown = blocks(node)
      .replace(/[ \\t]+\\n/g, '\\n')
      .replace(/\\n{3,}/g, '\\n\\n')
      .replace(/^\\s*\\d{1,3}%\\s*$/gm, '')
      .replace(/\\n{3,}/g, '\\n\\n')
      .trim();
    return markdown || (node.innerText || '').trim();
  }

  const turns = Array.from(document.querySelectorAll('.ai-chat-v2-task-list .turn'));
  return turns.map((turn) => {
    const userEl = turn.querySelector('.turn__user-message');
    const agentEl = turn.querySelector('.turn__agent-row--response');
    let cost = '';
    let progress = '';
    const suggestions = [];
    if (agentEl) {
      const contentEl = pickContent(agentEl);
      for (const node of Array.from(agentEl.querySelectorAll('[class]'))) {
        const cls = String(node.className || '');
        const text = (node.innerText || '').trim();
        if (!text) continue;
        if (contentEl !== agentEl && contentEl.contains && contentEl.contains(node)) continue;
        if (!cost && /(usage|consume|cost|token)/i.test(cls)) {
          const match = text.match(/[\\d.]+/);
          if (match) cost = match[0];
        }
        if (!progress && /^\\d{1,3}%$/.test(text)) progress = text;
        if (/suggestion/i.test(cls)) {
          const chips = Array.from(node.querySelectorAll('button'))
            .map((item) => (item.innerText || '').trim())
            .filter(Boolean);
          const values = chips.length > 0 ? chips : text.split('\\n');
          for (const value of values) {
            const chip = value.trim();
            if (chip) suggestions.push(chip);
          }
        }
      }
    }
    return {
      user: userEl ? (userEl.innerText || '').trim() : '',
      assistant: agentEl ? toMarkdown(pickContent(agentEl)) : '',
      cost: cost,
      progress: progress,
      suggestions: Array.from(new Set(suggestions)).slice(0, 4),
    };
  });
})()`;

/** 读取 Trae 调试端口下的所有页面目标。 */
export async function listPageTargets(port: number): Promise<PageTarget[]> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) return [];
  const list = (await response.json()) as Array<Record<string, unknown>>;
  return list
    .filter((item) => item.type === 'page' && typeof item.webSocketDebuggerUrl === 'string')
    .map((item) => ({
      title: typeof item.title === 'string' ? item.title : '',
      wsUrl: String(item.webSocketDebuggerUrl),
    }));
}

/** 通过 CDP 读取指定页面当前聊天面板的对话轮次。 */
export async function readChatTurns(wsUrl: string): Promise<ChatTurn[]> {
  const WebSocketCtor = (globalThis as Record<string, unknown>).WebSocket as
    | (new (url: string) => unknown)
    | undefined;
  if (!WebSocketCtor) throw new Error('当前 Node 不支持 WebSocket');

  const socket = new WebSocketCtor(wsUrl) as {
    addEventListener: (type: string, listener: (event: { data?: unknown }) => void) => void;
    send: (data: string) => void;
    close: () => void;
  };

  return await new Promise<ChatTurn[]>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        socket.close();
      } catch {
        // 忽略关闭异常
      }
      reject(new Error('CDP 读取超时'));
    }, 6000);
    timer.unref?.();

    socket.addEventListener('open', () => {
      socket.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression: EXTRACT_SCRIPT, returnByValue: true },
        }),
      );
    });

    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('CDP WebSocket 连接失败'));
    });

    socket.addEventListener('message', (event) => {
      let message: {
        id?: number;
        result?: { result?: { value?: unknown } };
        error?: unknown;
      };
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message.id !== 1) return;

      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // 忽略关闭异常
      }

      if (message.error) {
        reject(new Error(JSON.stringify(message.error)));
        return;
      }
      const value = message.result?.result?.value;
      if (!Array.isArray(value)) {
        resolve([]);
        return;
      }
      resolve(
        value
          .filter((item): item is ChatTurn => {
            if (!item || typeof item !== 'object') return false;
            const record = item as Record<string, unknown>;
            return typeof record.user === 'string' && typeof record.assistant === 'string';
          })
          .map((item) => ({
            user: item.user,
            assistant: item.assistant,
            cost: typeof item.cost === 'string' && item.cost ? item.cost : undefined,
            progress:
              typeof item.progress === 'string' && item.progress ? item.progress : undefined,
            suggestions: Array.isArray(item.suggestions)
              ? item.suggestions.filter((value) => typeof value === 'string').slice(0, 4)
              : [],
          })),
      );
    });
  });
}

/** Trae 侧边栏中的一条任务。 */
export interface SidebarTask {
  sessionId: string;
  title: string;
  statusText: string;
  timeText: string;
  selected: boolean;
}

const TASK_LIST_SCRIPT = `(() => {
  const out = [];
  for (const el of Array.from(document.querySelectorAll('[data-session-id]'))) {
    const titleEl = el.querySelector('[class*="task-title"]');
    if (!titleEl) continue;
    const sessionId = el.getAttribute('data-session-id');
    if (!sessionId) continue;
    const statusEl = el.querySelector('[class*="task-type-wrap__status"]');
    const timeEl = el.querySelector('[class*="task-type-wrap__time"]');
    out.push({
      sessionId: sessionId,
      title: (titleEl.innerText || '').trim(),
      statusText: statusEl ? (statusEl.innerText || '').trim() : '',
      timeText: timeEl ? (timeEl.innerText || '').trim() : '',
      selected: /selected/.test(String(el.className || '')),
    });
  }
  return out;
})()`;

/** 通过 CDP 读取指定窗口侧边栏中的任务列表。 */
export async function readSidebarTasks(wsUrl: string): Promise<SidebarTask[]> {
  const value = await evaluateOnPage(wsUrl, TASK_LIST_SCRIPT, 5000);
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is Record<string, unknown> => {
      return typeof item === 'object' && item !== null;
    })
    .filter(
      (item) =>
        typeof item.sessionId === 'string' &&
        typeof item.title === 'string',
    )
    .map((item) => ({
      sessionId: String(item.sessionId),
      title: String(item.title),
      statusText:
        typeof item.statusText === 'string' ? item.statusText : '',
      timeText: typeof item.timeText === 'string' ? item.timeText : '',
      selected: item.selected === true,
    }));
}

async function evaluateOnPage(
  wsUrl: string,
  expression: string,
  timeoutMs: number,
): Promise<unknown> {
  const WebSocketCtor = (globalThis as Record<string, unknown>).WebSocket as
    | (new (url: string) => unknown)
    | undefined;
  if (!WebSocketCtor) throw new Error('当前 Node 不支持 WebSocket');

  const socket = new WebSocketCtor(wsUrl) as {
    addEventListener: (type: string, listener: (event: { data?: unknown }) => void) => void;
    send: (data: string) => void;
    close: () => void;
  };

  return await new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        socket.close();
      } catch {
        // 忽略关闭异常
      }
      reject(new Error('CDP 读取超时'));
    }, timeoutMs);
    timer.unref?.();

    socket.addEventListener('open', () => {
      socket.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true },
        }),
      );
    });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('CDP WebSocket 连接失败'));
    });
    socket.addEventListener('message', (event) => {
      let message: {
        id?: number;
        result?: { result?: { value?: unknown } };
        error?: unknown;
      };
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message.id !== 1) return;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // 忽略关闭异常
      }
      if (message.error) {
        reject(new Error(JSON.stringify(message.error)));
        return;
      }
      resolve(message.result?.result?.value);
    });
  });
}

/** 依据项目路径匹配对应的 Trae 窗口页面。 */
export function matchPage(
  targets: PageTarget[],
  projectPath: string,
): PageTarget | undefined {
  const folder = projectPath.split('/').filter(Boolean).pop() || '';
  if (!folder) return targets.length === 1 ? targets[0] : undefined;

  const matched = targets.find(
    (target) =>
      target.title.startsWith(`${folder} -`) ||
      target.title.includes(`- ${folder} -`) ||
      target.title === folder,
  );
  if (matched) return matched;
  return targets.length === 1 ? targets[0] : undefined;
}

export function logChatReadError(error: unknown): void {
  logger.debug('读取聊天面板失败', {
    error: error instanceof Error ? error.message : String(error),
  });
}
