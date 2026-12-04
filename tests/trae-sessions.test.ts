import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildSessionsByProject,
  clearTraeSessionsCache,
  loadTraeSessions,
} from '../src/sessions/trae-sessions.js';

test('按项目汇总 Trae 侧边栏任务列表', () => {
  const result = buildSessionsByProject([
    {
      projectPath: '/home/me/projectA',
      tasks: [
        {
          sessionId: '6b125caddc97b4c5c78d77f1',
          title: '优化提示详情页面清理逻辑',
          statusText: '进行中',
          timeText: '16:36',
          selected: true,
        },
        {
          sessionId: '6b122adbdc97b4c5c78d729f',
          title: '今天心情好吗',
          statusText: '任务完成',
          timeText: '16:12',
          selected: false,
        },
      ],
    },
    {
      projectPath: '/home/me/projectB',
      tasks: [
        {
          sessionId: '6b126104dc97b4c5c78d78ee',
          title: '接入联网版登陆',
          statusText: '任务完成',
          timeText: '14:43',
          selected: false,
        },
      ],
    },
  ]);

  assert.deepEqual([...result.keys()].sort(), [
    '/home/me/projectA',
    '/home/me/projectB',
  ]);
  assert.equal(result.get('/home/me/projectA')?.size, 2);

  const active = result
    .get('/home/me/projectA')
    ?.get('6b125caddc97b4c5c78d77f1');
  assert.ok(active);
  assert.equal(active.title, '优化提示详情页面清理逻辑');
  assert.equal(active.statusText, '进行中');
  assert.equal(active.timeText, '16:36');
});

test('没有窗口状态时返回 null（无法判定）', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'traedeck-home-'));
  process.env.TRAEDECK_HOME = home;
  clearTraeSessionsCache();

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'traedeck-trae-'));
  const result = await loadTraeSessions([base]);
  assert.equal(result, null);
});
