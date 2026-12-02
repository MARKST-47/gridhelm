import type { SlurmJob, SlurmQueueHealth } from './src/types/cluster.ts';

export function retrySlurmLogRead(failures: number, now: number) {
  const delayMs = [2000, 4000, 8000][failures];
  return delayMs === undefined ? undefined : { failures: failures + 1, retryAt: now + delayMs };
}

export function slurmResourceLabels(tres: string, nodes: number) {
  const resources = tres.split(',');
  const typed = resources.flatMap((resource) => {
    const gpu = /^gres\/gpu:([\w.-]+)=(\d+)$/.exec(resource);
    return gpu ? [gpu[2] + '× ' + gpu[1]] : [];
  });
  const total = resources.find((resource) => /^gres\/gpu=\d+$/.test(resource))?.slice(9);
  const memory = resources.find((resource) => /^mem=\d+(?:\.\d+)?[KMGTPE]?$/i.test(resource))?.slice(4);
  return [
    ...(nodes > 0 ? [nodes + (nodes === 1 ? ' node' : ' nodes')] : []),
    ...(typed.length ? typed : total && Number(total) > 0 ? [total + ' GPUs'] : []),
    ...(memory ? [memory + ' RAM'] : []),
  ];
}

export function sameSlurmRecord(left?: string, right?: string): boolean {
  return Boolean(left && right && left === right);
}

export function matchesSlurmAction(currentKey: string | undefined, requestedKey: unknown): boolean {
  return currentKey ? requestedKey === currentKey : requestedKey === null;
}

export function observeSlurmQueue(previous: SlurmQueueHealth | undefined, succeeded: boolean, now: number): SlurmQueueHealth {
  if (succeeded) return { status: 'fresh', lastSuccessAt: now };
  const lastSuccessAt = previous?.lastSuccessAt ?? null;
  return { status: lastSuccessAt === null ? 'unavailable' : 'stale', lastSuccessAt };
}

export function schedulerState(state: string): SlurmJob['state'] {
  const value = state.split(/[\s+]/, 1)[0];
  if (value === 'COMPLETED' || value === 'CANCELLED') return value;
  if (['FAILED', 'TIMEOUT', 'NODE_FAIL', 'OUT_OF_MEMORY', 'BOOT_FAIL', 'DEADLINE'].includes(value)) return 'FAILED';
  if (['RUNNING', 'COMPLETING', 'STAGE_OUT', 'SUSPENDED'].includes(value)) return 'RUNNING';
  if (['PENDING', 'CONFIGURING', 'REQUEUED', 'RESIZING'].includes(value)) return 'PENDING';
  if (value === 'PREEMPTED') return 'FAILED';
  return 'UNKNOWN';
}

export function reconcileSlurmState(
  live: SlurmJob['state'] | undefined,
  accounting: string | undefined,
  previous: SlurmJob['state'] | undefined,
): SlurmJob['state'] {
  if (live && live !== 'UNKNOWN') return live;
  const recorded = schedulerState(accounting ?? '');
  if (recorded !== 'UNKNOWN') return recorded;
  if (previous === 'COMPLETED' || previous === 'FAILED' || previous === 'CANCELLED') return previous;
  return 'UNKNOWN';
}
