import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export function isMlflowReady(port: number) {
  return new Promise<boolean>((resolve) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/health', signal: AbortSignal.timeout(1500) }, (response) => {
      if (response.statusCode !== 200) {
        response.destroy();
        resolve(false);
        return;
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        body += chunk;
        if (!'OK'.startsWith(body)) {
          response.destroy();
          resolve(false);
        }
      });
      response.once('end', () => resolve(body === 'OK'));
      response.once('error', () => resolve(false));
    });
    request.once('error', () => resolve(false));
  });
}

function availableLoopbackPort() {
  return new Promise<number>((resolve, reject) => {
    const listener = net.createServer();
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const { port } = listener.address() as net.AddressInfo;
      listener.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

export function startMlflowTunnel(sshOptions: string[], target: string, onClose: () => void) {
  // Keep the private control socket path short enough for macOS and Linux.
  const directory = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'gridhelm-ssh-'));
  const socket = path.join(directory, 'control');
  const child = spawn('ssh', [
    ...sshOptions, '-M', '-S', socket, '-N', '-o', 'ControlPersist=no', '-o', 'ForkAfterAuthentication=no',
    '-o', 'ClearAllForwardings=yes', target,
  ], { stdio: 'ignore' });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    child.kill();
    fs.rmSync(directory, { recursive: true, force: true });
    onClose();
  };
  child.once('error', close);
  child.once('exit', close);

  const ready = (async () => {
    const control = (...args: string[]) => exec('ssh', ['-F', 'none', '-S', socket, ...args, target], { timeout: 1000 });
    const deadline = Date.now() + 10000;
    while (!closed && Date.now() < deadline) {
      if (await control('-O', 'check').then(() => true, () => false)) break;
      await delay(100);
    }
    if (closed || Date.now() >= deadline) throw new Error('SSH connection for MLflow could not be established.');
    // The control reply confirms that this connection owns the requested bind.
    const port = await availableLoopbackPort();
    await control('-O', 'forward', '-L', `127.0.0.1:${port}:127.0.0.1:5000`);
    if (closed) throw new Error('SSH connection for MLflow closed.');
    if (!await isMlflowReady(port)) throw new Error('MLflow health check failed.');
    if (closed) throw new Error('SSH connection for MLflow closed.');
    return `http://127.0.0.1:${port}`;
  })().catch((error: unknown) => {
    close();
    throw error;
  });
  return { close, ready };
}
