import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveWorkspacePath, validateWorkspacePath } from './workspaceSecurity.ts';

const exec = promisify(execFile);
const activeCommits = new Set<string>();

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await exec('git', args, { cwd, timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  return result.stdout;
}

export function isProtectedGitPath(filename: string): boolean {
  return filename.split('/').some((segment) => {
    const name = segment.toLowerCase();
    return ['.git', '.hub', '.ssh', '.aws', '.mlflow', '.venv'].includes(name) ||
      (/^\.env(?:\.|$)/.test(name) && name !== '.env.example') ||
      /\.(?:key|pem|p12|pfx)$/.test(name);
  });
}

export async function readGitChanges(cwd: string) {
  const status = await git(cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames');
  return status.split('\0').filter(Boolean).map((entry) => ({ status: entry.slice(0, 2), path: entry.slice(3) }));
}

export async function commitReviewedPaths(cwd: string, message: string, paths: string[]): Promise<string> {
  const reviewed = new Set(paths);
  if (!reviewed.size) throw new Error('Select at least one changed file to commit.');
  for (const filename of reviewed) {
    if (isProtectedGitPath(filename)) throw new Error('Private workspace files cannot be committed through GridHelm.');
    if (validateWorkspacePath(filename).join('/') !== filename ||
        fs.lstatSync(resolveWorkspacePath(cwd, filename), { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('Select individual files to commit.');
    }
  }
  if (activeCommits.has(cwd)) throw new Error('Another GridHelm commit is in progress for this workspace.');
  activeCommits.add(cwd);
  try {
    const topLevel = (await git(cwd, 'rev-parse', '--show-toplevel')).trimEnd();
    if (path.relative(fs.realpathSync.native(topLevel), fs.realpathSync.native(cwd)) !== '') {
      throw new Error('Open the root of the Git workspace before committing.');
    }
    const changes = await readGitChanges(cwd);
    const changedPaths = new Set(changes.map((entry) => entry.path));
    if (paths.some((filename) => !changedPaths.has(filename))) throw new Error('A selected file is no longer changed. Refresh and review the file list.');
    const checkStaged = async () => {
      const staged = (await git(cwd, 'diff', '--cached', '--name-only', '--no-renames', '-z')).split('\0').filter(Boolean);
      if (staged.some((filename) => isProtectedGitPath(filename) || !reviewed.has(filename))) {
        throw new Error('The Git index contains staged changes outside the reviewed selection. Review the staged files first.');
      }
      return staged;
    };
    await checkStaged();
    await git(cwd, '--literal-pathspecs', 'add', '-A', '--', ...reviewed);
    if (!(await checkStaged()).length) throw new Error('The selected files have no changes to commit.');
    return (await git(cwd, '--literal-pathspecs', 'commit', '--only', '-m', message, '--', ...reviewed)).trim();
  } finally {
    activeCommits.delete(cwd);
  }
}
