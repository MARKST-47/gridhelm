import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesSlurmAction, reconcileSlurmState, retrySlurmLogRead, sameSlurmRecord, schedulerState, observeSlurmQueue, slurmResourceLabels } from '../slurmStatus.ts';

test('a failed final log read backs off and stops after three retries', () => {
  assert.deepEqual(retrySlurmLogRead(0, 1000), { failures: 1, retryAt: 3000 });
  assert.deepEqual(retrySlurmLogRead(1, 1000), { failures: 2, retryAt: 5000 });
  assert.deepEqual(retrySlurmLogRead(2, 1000), { failures: 3, retryAt: 9000 });
  assert.equal(retrySlurmLogRead(3, 1000), undefined);
  for (const now of [0, 1, 100_000, 1_700_000_000_000]) {
    for (let failure = 0; failure < 3; failure++) {
      assert.deepEqual(retrySlurmLogRead(failure, now), { failures: failure + 1, retryAt: now + 2000 * 2 ** failure });
    }
    for (let failure = 3; failure < 12; failure++) assert.equal(retrySlurmLogRead(failure, now), undefined);
  }
});

test('Slurm resource labels prefer typed GPUs and keep Slurm memory units', () => {
  assert.deepEqual(slurmResourceLabels('cpu=8,mem=64G,gres/gpu=4,gres/gpu:a100=4', 2), ['2 nodes', '4× a100', '64G RAM']);
  assert.deepEqual(slurmResourceLabels('', 0), []);
  for (const unit of ['K', 'M', 'G', 'T', 'P', 'E']) {
    for (let count = 1; count <= 4; count++) {
      assert.deepEqual(slurmResourceLabels(`gres/gpu=${count},cpu=8,gres/gpu:a100=${count},mem=1.5${unit}`, count), [
        count === 1 ? '1 node' : `${count} nodes`, `${count}× a100`, `1.5${unit} RAM`,
      ]);
    }
  }
});

test('jobs absent from both scheduler views retain confirmed terminal status only', () => {
  assert.equal(reconcileSlurmState(undefined, undefined, 'COMPLETED'), 'COMPLETED');
  assert.equal(reconcileSlurmState(undefined, undefined, 'RUNNING'), 'UNKNOWN');
  assert.equal(reconcileSlurmState(undefined, 'CANCELLED by 1000', 'RUNNING'), 'CANCELLED');
  assert.equal(reconcileSlurmState('RUNNING', 'COMPLETED', 'COMPLETED'), 'RUNNING');
  assert.equal(schedulerState('UNRECOGNIZED'), 'UNKNOWN');
  for (const previous of ['RUNNING', 'PENDING', 'UNKNOWN', 'COMPLETED', 'FAILED', 'CANCELLED'] as const) {
    const terminal = ['COMPLETED', 'FAILED', 'CANCELLED'].includes(previous);
    for (const accounting of [undefined, '', 'UNRECOGNIZED']) {
      assert.equal(reconcileSlurmState(undefined, accounting, previous), terminal ? previous : 'UNKNOWN');
    }
    for (const live of ['RUNNING', 'PENDING'] as const) {
      assert.equal(reconcileSlurmState(live, 'COMPLETED', previous), live);
    }
  }
});

test('unknown or reused scheduler identity cannot match a prior job record', () => {
  assert.equal(sameSlurmRecord(undefined, undefined), false);
  assert.equal(sameSlurmRecord('old', 'new'), false);
  assert.equal(sameSlurmRecord('same', 'same'), true);
});

test('stale actions cannot target a newer attempt with the same Slurm job number', () => {
  assert.equal(matchesSlurmAction('new', 'old'), false);
  assert.equal(matchesSlurmAction('new', null), false);
  assert.equal(matchesSlurmAction('new', 'new'), true);
  assert.equal(matchesSlurmAction(undefined, null), true);
  assert.equal(matchesSlurmAction(undefined, undefined), false);
  const keys = [undefined, ...Array.from({ length: 12 }, (_, index) => `attempt-${index}`)];
  for (const current of keys) {
    for (const requested of [...keys, null, {}, 123]) {
      assert.equal(matchesSlurmAction(current, requested), requested === (current ?? null));
      assert.equal(sameSlurmRecord(current, typeof requested === 'string' ? requested : undefined),
        current !== undefined && current === requested);
    }
  }
});

test('queue failures preserve the last verified update until a successful poll', () => {
  const initial = observeSlurmQueue(undefined, false, 10);
  assert.deepEqual(initial, { status: 'unavailable', lastSuccessAt: null });
  const live = observeSlurmQueue(initial, true, 20);
  assert.deepEqual(observeSlurmQueue(live, false, 30), { status: 'stale', lastSuccessAt: 20 });
  assert.deepEqual(observeSlurmQueue(live, true, 40), { status: 'fresh', lastSuccessAt: 40 });
  for (const observations of ['FFFF', 'SFFF', 'FSFS', 'SSSF', 'FFFFS']) {
    let health;
    let lastSuccessAt: number | null = null;
    for (const [index, observation] of Array.from(observations).entries()) {
      const succeeded = observation === 'S';
      if (succeeded) lastSuccessAt = index;
      health = observeSlurmQueue(health, succeeded, index);
      assert.deepEqual(health, { status: succeeded ? 'fresh' : lastSuccessAt === null ? 'unavailable' : 'stale', lastSuccessAt });
    }
  }
});

