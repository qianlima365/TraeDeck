import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertWithinRoots, listProjects } from '../src/projects.js';
import { getDiff } from '../src/diff.js';

let tmp: string;
let root: string;
let gitProject: string;
let plainDir: string;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
}

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'traedeck-projects-'));
  root = path.join(tmp, 'root');
  gitProject = path.join(root, 'git-project');
  plainDir = path.join(root, 'plain-dir');
  fs.mkdirSync(gitProject, { recursive: true });
  fs.mkdirSync(plainDir, { recursive: true });
  fs.writeFileSync(path.join(plainDir, 'readme.txt'), 'hello\n', 'utf8');

  git(gitProject, ['init']);
  fs.writeFileSync(path.join(gitProject, 'file.txt'), 'line1\n', 'utf8');
  git(gitProject, ['add', '-A']);
  git(gitProject, [
    '-c',
    'user.email=test@example.com',
    '-c',
    'user.name=TraeDeck Test',
    'commit',
    '-m',
    'init',
  ]);
  git(gitProject, ['branch', '-M', 'main']);
  // 制造未暂存改动。
  fs.appendFileSync(path.join(gitProject, 'file.txt'), 'line2\n', 'utf8');
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('listProjects：返回 git 与普通目录，git 分支正确', async () => {
  const projects = await listProjects([root]);
  const gitInfo = projects.find((item) => item.path === fs.realpathSync(gitProject));
  const plainInfo = projects.find((item) => item.path === fs.realpathSync(plainDir));

  assert.ok(gitInfo, '应包含 git 项目');
  assert.equal(gitInfo.isGit, true);
  assert.equal(gitInfo.branch, 'main');

  assert.ok(plainInfo, '应包含普通目录');
  assert.equal(plainInfo.isGit, false);
});

test('assertWithinRoots：仅允许根目录内路径', () => {
  const inside = path.join(gitProject, 'src', 'index.ts');
  assert.equal(assertWithinRoots(inside, [root]), path.resolve(inside));

  assert.throws(() => assertWithinRoots('/etc/passwd', [root]), /路径越权/);
  assert.throws(
    () => assertWithinRoots(`${root}-sibling`, [root]),
    /路径越权/,
  );
});

test('getDiff：unstaged / staged 返回文件与增删行', async () => {
  const unstaged = await getDiff({ dir: gitProject, scope: 'unstaged' });
  assert.equal(unstaged.scope, 'unstaged');
  const unstagedFile = unstaged.files.find((file) => file.path === 'file.txt');
  assert.ok(unstagedFile, '应包含 file.txt');
  assert.equal(unstagedFile.additions, 1);
  assert.equal(unstagedFile.deletions, 0);
  assert.ok(unstagedFile.patch.includes('+line2'));

  git(gitProject, ['add', '-A']);
  const staged = await getDiff({ dir: gitProject, scope: 'staged' });
  const stagedFile = staged.files.find((file) => file.path === 'file.txt');
  assert.ok(stagedFile, '暂存区应包含 file.txt');
  assert.equal(stagedFile.additions, 1);
  assert.ok(stagedFile.patch.includes('+line2'));
});

test('getDiff：非 git 目录与缺少 base 时报错', async () => {
  await assert.rejects(
    () => getDiff({ dir: plainDir, scope: 'unstaged' }),
    /git .*执行失败/,
  );
  await assert.rejects(
    () => getDiff({ dir: gitProject, scope: 'base' }),
    /必须提供 base/,
  );
});
