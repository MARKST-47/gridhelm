import fs from 'node:fs';
import path from 'node:path';

export function isLocalRequest(host: string | undefined, origin: string | undefined, fetchSite: string | undefined, port: number): boolean {
  return (host === 'localhost:' + port || host === '127.0.0.1:' + port) &&
    (origin === undefined || origin === 'http://' + host) &&
    (fetchSite === undefined || fetchSite === 'same-origin' || fetchSite === 'none');
}

export function isProtectedSecretSegment(segment: string): boolean {
  const name = segment.toLowerCase();
  return name === '.ssh' || name === '.aws' ||
    (/^\.env(?:\.|$)/.test(name) && name !== '.env.example') ||
    /\.(?:key|pem|p12|pfx)$/.test(name);
}

export function validateWorkspacePath(relativePath: string, internal = false): string[] {
  const parts = relativePath.split(/[\\/]/).filter((part) => part && part !== '.');
  if (path.posix.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath) ||
      parts.some((part) => part === '..' || /[:\0]/.test(part) || (process.platform === 'win32' && /[. ]$/.test(part)))) {
    throw new Error('Invalid workspace path');
  }
  if (!internal && parts.some((part) => ['.git', '.hub'].includes(part.toLowerCase()) || isProtectedSecretSegment(part))) {
    throw new Error('Workspace metadata is private');
  }
  return parts;
}

export function resolveWorkspacePath(root: string, relativePath: string, internal = false): string {
  const parts = validateWorkspacePath(relativePath, internal);
  const resolvedRoot = fs.realpathSync.native(root);
  let target = resolvedRoot;
  for (const part of parts) {
    target = path.join(target, part);
    const info = fs.lstatSync(target, { throwIfNoEntry: false });
    if (info?.isSymbolicLink()) {
      throw new Error('Workspace symbolic links are not supported');
    }
    if (info && process.platform === 'win32') {
      target = fs.realpathSync.native(target);
      const relative = path.relative(resolvedRoot, target);
      if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
        throw new Error('Path must remain inside the workspace');
      }
      if (!internal && relative.split(path.sep).some((segment) => ['.git', '.hub'].includes(segment.toLowerCase()) || isProtectedSecretSegment(segment))) {
        throw new Error('Workspace metadata is private');
      }
    }
  }
  return target;
}

export function resolveLocalWorkspaceRoot(candidate: string): string {
  try {
    return fs.realpathSync.native(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = path.dirname(candidate);
    if (parent === candidate || fs.lstatSync(candidate, { throwIfNoEntry: false })) throw error;
    return path.join(resolveLocalWorkspaceRoot(parent), path.basename(candidate));
  }
}
