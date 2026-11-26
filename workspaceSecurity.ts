import fs from 'node:fs';
import path from 'node:path';

export function isLocalRequest(host: string | undefined, origin: string | undefined, fetchSite: string | undefined, port: number): boolean {
  return (host === 'localhost:' + port || host === '127.0.0.1:' + port) &&
    (origin === undefined || origin === 'http://' + host) &&
    (fetchSite === undefined || fetchSite === 'same-origin' || fetchSite === 'none');
}

export function validateWorkspacePath(relativePath: string, internal = false): string[] {
  const parts = relativePath.split(/[\\/]/).filter((part) => part && part !== '.');
  if (path.posix.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath) ||
      parts.some((part) => part === '..' || /[:\0]/.test(part) || (process.platform === 'win32' && /[. ]$/.test(part)))) {
    throw new Error('Invalid workspace path');
  }
  if (!internal && parts.some((part) => ['.git', '.hub'].includes(part.toLowerCase()))) {
    throw new Error('Workspace metadata is private');
  }
  return parts;
}

export function resolveWorkspacePath(root: string, relativePath: string, internal = false): string {
  const parts = validateWorkspacePath(relativePath, internal);
  let target = fs.realpathSync.native(root);
  for (const part of parts) {
    target = path.join(target, part);
    if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Workspace symbolic links are not supported');
    }
  }
  return target;
}
