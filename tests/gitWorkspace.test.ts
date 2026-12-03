import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CommitBranchChanged, commitReviewedPaths, isProtectedGitPath, readGitChanges } from '../gitWorkspace.ts';
import { validateWorkspacePath } from '../workspaceSecurity.ts';

test('remote path validation accepts a directory independent of the laptop filesystem', () => {
  assert.deepEqual(validateWorkspacePath('remote/path'), ['remote', 'path']);
  assert.throws(() => validateWorkspacePath('/absolute/path'));
  assert.throws(() => validateWorkspacePath('.hub/metadata'));
});

test('protected Git paths stay private at different depths and cases', () => {
  for (const parent of ['', 'nested/', 'one/two/']) {
    for (const filename of ['.git/config', '.hub/index', '.ssh/config', '.aws/config', '.env', '.env.local', 'cert.pem', 'secret.key']) {
      assert.equal(isProtectedGitPath(parent + filename), true);
      assert.equal(isProtectedGitPath(parent + filename.toUpperCase()), true);
    }
    for (const filename of ['.env.example', 'main.py', 'public.pem.txt']) {
      assert.equal(isProtectedGitPath(parent + filename), false);
    }
  }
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

test('a stale branch selection leaves the Git index and commit unchanged', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gridhelm-git-'));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  git('init', '-qb', 'main');
  git('-c', 'user.email=gridhelm@example.test', '-c', 'user.name=GridHelm Test', 'commit', '--allow-empty', '-qm', 'Initial commit');
  const before = git('rev-parse', 'HEAD');
  for (const [index, branch] of ['topic', 'feature/next', 'release-2', 'Case-sensitive'].entries()) {
    const file = `reviewed ${index}.txt`;
    fs.writeFileSync(path.join(cwd, file), 'Reviewed content\n');
    git('switch', '-qc', branch);
    await assert.rejects(commitReviewedPaths(cwd, 'Reviewed change', [file], 'main'), CommitBranchChanged);
    assert.equal(git('diff', '--cached', '--name-only'), '');
    assert.equal(git('rev-parse', 'HEAD'), before);
    assert.equal(fs.readFileSync(path.join(cwd, file), 'utf8'), 'Reviewed content\n');
  }
});
