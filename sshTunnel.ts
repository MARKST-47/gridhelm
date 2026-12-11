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

export function startMlflowTunnel(sshOptions: string[], target: string, masterSocket: string | undefined, onClose: () => void) {
  // Keep the private control socket path short enough for macOS and Linux.
  const directory = masterSocket ? undefined : fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'gridhelm-ssh-'));
  const socket = masterSocket ?? path.join(directory!, 'control');
  const child = directory ? spawn('ssh', [
    ...sshOptions, '-M', '-S', socket, '-N', '-o', 'ControlPersist=no', '-o', 'ForkAfterAuthentication=no',
    '-o', 'ClearAllForwardings=yes', target,
  ], { stdio: 'ignore' }) : undefined;
  const control = (...args: string[]) => exec('ssh', ['-F', 'none', '-S', socket, ...args, target], { timeout: 1000 });
  let forward: string | undefined;
  let forwardRequest: Promise<unknown> | undefined;
  let closing: Promise<void> | undefined;
  let closed = false;
  const close = (): Promise<void> => {
    if (closing) return closing;
    closed = true;
    closing = Promise.resolve().then(async () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            try {
              if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            } catch {}
            resolve();
          }, 1500);
          timer.unref();
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      if (directory) fs.rmSync(directory, { recursive: true, force: true });
      if (masterSocket && forward) {
        await forwardRequest?.catch(() => {});
        try {
          await control('-O', 'cancel', '-L', forward);
        } catch (error) {
          const masterGone = await control('-O', 'check').then(
            () => false,
            (checkError: { stderr?: string }) => /no such file or directory|connection refused/i.test(checkError.stderr ?? ''),
          );
          if (!masterGone) throw error;
        }
      }
      onClose();
    }).catch((error: unknown) => {
      closing = undefined;
      throw error;
    });
    return closing;
  };
  child?.once('error', () => void close().catch(() => {}));
  child?.once('exit', () => void close().catch(() => {}));

  const ready = (async () => {
    const deadline = Date.now() + 10000;
    while (!closed && Date.now() < deadline) {
      if (await control('-O', 'check').then(() => true, () => false)) break;
      if (masterSocket) throw new Error('The terminal SSH master is unavailable.');
      await delay(100);
    }
    if (closed || Date.now() >= deadline) throw new Error('SSH connection for MLflow could not be established.');
    // The control reply confirms that this connection owns the requested bind.
    const port = await availableLoopbackPort();
    if (closed) throw new Error('SSH connection for MLflow closed.');
    forward = `127.0.0.1:${port}:127.0.0.1:5000`;
    forwardRequest = control('-O', 'forward', '-L', forward);
    await forwardRequest.catch((error: unknown) => {
      // A timeout leaves the master’s answer unknown. Try to cancel that bind.
      if (!(error as { killed?: boolean }).killed) forward = undefined;
      throw error;
    });
    if (closed) throw new Error('SSH connection for MLflow closed.');
    if (!await isMlflowReady(port)) throw new Error('MLflow health check failed.');
    if (closed) throw new Error('SSH connection for MLflow closed.');
    return `http://127.0.0.1:${port}`;
  })().catch(async (error: unknown) => {
    await close();
    throw error;
  });
  return { close, ready };
}
