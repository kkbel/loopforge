import test from 'node:test';
import assert from 'node:assert/strict';
import { HarnessError, HarnessStateMachine } from '../dist/index.js';

const fullPath = [
  'prepare', 'acquire_resources', 'build_candidate', 'launch_runtime',
  'seed_or_restore_session', 'navigate', 'act', 'observe', 'assert',
  'collect_evidence', 'verdict', 'archive', 'finalize',
];

function handlersFor(path = fullPath) {
  return Object.fromEntries(path.slice(0, -1).map((state, index) => [state, () => ({ next: path[index + 1] })]));
}

test('runs the canonical state machine path and records a checkpoint', async () => {
  const machine = new HarnessStateMachine({ runId: 'run-1' }, handlersFor());
  const result = await machine.run();
  assert.equal(result.snapshot.state, 'finalize');
  assert.deepEqual(result.snapshot.history, fullPath);
  assert.equal(result.snapshot.context.runId, 'run-1');
});

test('routes unavailable runtime results to the explicit terminal state', async () => {
  const handlers = handlersFor();
  handlers.launch_runtime = () => ({ unavailable: true });
  const result = await new HarnessStateMachine({}, handlers).run();
  assert.equal(result.snapshot.state, 'stop_with_unavailable');
});

test('resumes from a serialized checkpoint', async () => {
  const first = new HarnessStateMachine({}, handlersFor());
  first.transition('acquire_resources');
  first.transition('build_candidate');
  const checkpoint = first.checkpoint();
  const resumed = HarnessStateMachine.resume(checkpoint, handlersFor());
  const result = await resumed.run();
  assert.equal(result.snapshot.state, 'finalize');
});

test('supports cancellation with a stable error code', async () => {
  const machine = new HarnessStateMachine({}, {
    prepare: async () => { machine.cancel('user requested stop'); return { next: 'acquire_resources' }; },
  });
  await assert.rejects(() => machine.run(), (error) => error instanceof HarnessError && error.code === 'CANCELLED');
});

test('rejects invalid transitions', () => {
  const machine = new HarnessStateMachine({}, {});
  assert.throws(() => machine.transition('finalize'), (error) => error.code === 'INVALID_STATE_TRANSITION');
});
