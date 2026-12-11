import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { isProtectedGitPath } from './gitWorkspace.ts';
import { resolveWorkspacePath, validateWorkspacePath } from './workspaceSecurity.ts';

const exec = promisify(execFile);
const snapshotLimits = { files: 10_000, bytes: 512 * 1024 * 1024 };
const workspaceLimits = { files: 100_000, bytes: 4 * 1024 * 1024 * 1024 };

function excluded(relativePath: string): boolean {
  return isProtectedGitPath(relativePath) || relativePath.toLowerCase().split('/').some(
    (name) => ['data', 'checkpoints', '__pycache__', 'node_modules'].includes(name),
  );
}

function* walk(rootDir: string, directory = '', omit: (relativePath: string) => boolean = () => false): Generator<string> {
  const current = path.join(rootDir, directory);
  if (directory && !fs.lstatSync(current, { throwIfNoEntry: false })?.isDirectory()) return;
  const entries = fs.opendirSync(current);
  try {
    for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
      const relative = directory ? directory + '/' + entry.name : entry.name;
      if (omit(relative) || entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) yield* walk(rootDir, relative, omit);
      else if (entry.isFile()) yield relative;
    }
  } finally {
    entries.closeSync();
  }
}

export async function localGitSnapshotCandidates(rootDir: string): Promise<string[] | undefined> {
  let ancestor = rootDir;
  for (;;) {
    if (fs.lstatSync(path.join(ancestor, '.git'), { throwIfNoEntry: false })) {
      const { stdout } = await exec('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'], {
        cwd: rootDir, timeout: 15000, maxBuffer: 16 * 1024 * 1024,
      });
      return stdout.split('\0').filter(Boolean);
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return undefined;
    ancestor = parent;
  }
}

interface SnapshotFile {
  relative: string;
  size: number;
  modifiedAt: number;
}

interface CopyLimits {
  bytes: number;
  files: number;
}

export function prepareLocalSnapshot(rootDir: string, gitCandidates?: string[], limits: CopyLimits = snapshotLimits) {
  const files: SnapshotFile[] = [];
  let totalBytes = 0;
  const verifiedDirs = new Set<string>();
  const candidates = gitCandidates ? new Set(gitCandidates) : walk(rootDir, '', excluded);
  for (const relative of candidates) {
    if (excluded(relative) || validateWorkspacePath(relative).join('/') !== relative) continue;
    // Git tracks symlinks and gitlinks. The snapshot contains only regular files.
    let source = rootDir;
    let stat: fs.Stats | undefined;
    const segments = relative.split('/');
    for (const [index, segment] of segments.entries()) {
      source = path.join(source, segment);
      const isDirSegment = index < segments.length - 1;
      if (isDirSegment && verifiedDirs.has(source)) continue;
      stat = fs.lstatSync(source, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || (isDirSegment && !stat.isDirectory())) {
        stat = undefined;
        break;
      }
      if (isDirSegment) verifiedDirs.add(source);
    }
    if (!stat?.isFile()) continue;
    totalBytes += stat.size;
    if (files.length >= limits.files || totalBytes > limits.bytes) {
      throw new Error('Snapshot exceeds its file or byte limit. Move generated inputs outside the snapshot.');
    }
    files.push({ relative, size: stat.size, modifiedAt: stat.mtimeMs });
  }
  return { files, totalBytes };
}

export function enforceLocalSnapshotBudget(snapshotsDir: string, manifest: ReturnType<typeof prepareLocalSnapshot>, limits: CopyLimits = workspaceLimits) {
  let files = manifest.files.length;
  let bytes = manifest.totalBytes;
  const checkBudget = () => {
    if (files > limits.files || bytes > limits.bytes) {
      throw new Error('Workspace snapshot storage is full. Review retained snapshots before submitting another job.');
    }
  };
  checkBudget();
  for (const file of fs.existsSync(snapshotsDir) ? walk(snapshotsDir) : []) {
    const stat = fs.lstatSync(path.join(snapshotsDir, file), { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    files++;
    bytes += stat.size;
    checkBudget();
  }
}

export function copyLocalSnapshot(rootDir: string, targetDir: string, manifest: ReturnType<typeof prepareLocalSnapshot>) {
  for (const file of manifest.files) {
    const srcPath = resolveWorkspacePath(rootDir, file.relative);
    const stat = fs.lstatSync(srcPath);
    if (!stat.isFile() || stat.size !== file.size || stat.mtimeMs !== file.modifiedAt) {
      throw new Error('Snapshot source changed before it could be copied. Retry after writes finish.');
    }
    const dstPath = path.join(targetDir, file.relative);
    fs.mkdirSync(path.dirname(dstPath), { recursive: true, mode: 0o700 });
    fs.copyFileSync(srcPath, dstPath, fs.constants.COPYFILE_EXCL);
    if (fs.lstatSync(dstPath).size !== file.size) {
      throw new Error('Snapshot source changed during copying. Retry after writes finish.');
    }
  }
}

export function removeLocalCopy(parent: string, entry: string): boolean {
  if (!/^(?:job-[a-zA-Z0-9]{6}|snap-[a-f0-9]{16})$/.test(entry)) return false;
  const root = fs.realpathSync.native(parent);
  const candidate = path.join(root, entry);
  const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
  if (!stat) return true;
  if (!stat.isDirectory() || stat.isSymbolicLink() || path.dirname(fs.realpathSync.native(candidate)) !== root) return false;
  fs.rmSync(candidate, { recursive: true });
  return true;
}
