import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesSlurmAction, reconcileSlurmState, retrySlurmLogRead, sameSlurmRecord, schedulerState, observeSlurmQueue, slurmResourceLabels } from '../slurmStatus.ts';

test('a failed final log read backs off and stops after three retries', () => {
  assert.deepEqual(retrySlurmLogRead(0, 1000), { failures: 1, retryAt: 3000 });
  assert.deepEqual(retrySlurmLogRead(1, 1000), { failures: 2, retryAt: 5000 });
  assert.deepEqual(retrySlurmLogRead(2, 1000), { failures: 3, retryAt: 9000 });
  assert.equal(retrySlurmLogRead(3, 1000), undefined);
});

test('Slurm resource labels prefer typed GPUs and keep Slurm memory units', () => {
  assert.deepEqual(slurmResourceLabels('cpu=8,mem=64G,gres/gpu=4,gres/gpu:a100=4', 2), ['2 nodes', '4× a100', '64G RAM']);
  assert.deepEqual(slurmResourceLabels('', 0), []);
});

test('jobs absent from both scheduler views retain confirmed terminal status only', () => {
  assert.equal(reconcileSlurmState(undefined, undefined, 'COMPLETED'), 'COMPLETED');
  assert.equal(reconcileSlurmState(undefined, undefined, 'RUNNING'), 'UNKNOWN');
  assert.equal(reconcileSlurmState(undefined, 'CANCELLED by 1000', 'RUNNING'), 'CANCELLED');
  assert.equal(reconcileSlurmState('RUNNING', 'COMPLETED', 'COMPLETED'), 'RUNNING');
  assert.equal(schedulerState('UNRECOGNIZED'), 'UNKNOWN');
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
});

test('queue failures preserve the last verified update until a successful poll', () => {
  const initial = observeSlurmQueue(undefined, false, 10);
  assert.deepEqual(initial, { status: 'unavailable', lastSuccessAt: null });
  const live = observeSlurmQueue(initial, true, 20);
  assert.deepEqual(observeSlurmQueue(live, false, 30), { status: 'stale', lastSuccessAt: 20 });
  assert.deepEqual(observeSlurmQueue(live, true, 40), { status: 'fresh', lastSuccessAt: 40 });
});

