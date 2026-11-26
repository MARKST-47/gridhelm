import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { commitReviewedPaths, isProtectedGitPath, readGitChanges } from '../gitWorkspace.ts';
import { validateWorkspacePath } from '../workspaceSecurity.ts';

test('remote path validation accepts a directory independent of the laptop filesystem', () => {
  assert.deepEqual(validateWorkspacePath('remote/path'), ['remote', 'path']);
  assert.throws(() => validateWorkspacePath('/absolute/path'));
  assert.throws(() => validateWorkspacePath('.hub/metadata'));
});

test('Git commits only explicit reviewed files and preserves unrelated staged changes', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gridhelm-git-'));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'gridhelm@example.test');
  git('config', 'user.name', 'GridHelm Test');
  fs.writeFileSync(path.join(cwd, 'model file.py'), 'print(1)\n');
  fs.writeFileSync(path.join(cwd, 'other.py'), 'print(2)\n');
  fs.writeFileSync(path.join(cwd, '.env'), 'LOCAL_ONLY=yes\n');
  assert.equal(isProtectedGitPath('.env'), true);
  assert.deepEqual((await readGitChanges(cwd)).map((entry) => entry.path), ['.env', 'model file.py', 'other.py']);
  git('add', '--', 'other.py');
  await assert.rejects(commitReviewedPaths(cwd, 'Review one file', ['model file.py']), /staged/i);
  assert.equal(git('diff', '--cached', '--name-only').trim(), 'other.py');
  git('rm', '--cached', '-q', 'other.py');
  await assert.rejects(commitReviewedPaths(cwd, 'Review protected file', ['.env']), /private|protected/i);
  await commitReviewedPaths(cwd, 'Review one file', ['model file.py']);
  assert.equal(git('ls-tree', '--name-only', 'HEAD').trim(), 'model file.py');
});
