import { describe, expect, it } from 'vitest';
import {
  IllegalTransitionError,
  assertMissionReplay,
  assertMissionTransition,
  assertTaskTransition,
  isTaskTerminal,
} from './statuses.js';

describe('mission state machine (Core Engine)', () => {
  it('allows the documented lifecycle transitions', () => {
    expect(() => assertMissionTransition('draft', 'planned')).not.toThrow();
    expect(() => assertMissionTransition('planned', 'running')).not.toThrow();
    expect(() => assertMissionTransition('planned', 'paused')).not.toThrow();
    expect(() => assertMissionTransition('running', 'paused')).not.toThrow();
    expect(() => assertMissionTransition('paused', 'running')).not.toThrow();
    expect(() => assertMissionTransition('running', 'verifying')).not.toThrow();
    expect(() => assertMissionTransition('verifying', 'completed')).not.toThrow();
    expect(() => assertMissionTransition('awaiting_approval', 'running')).not.toThrow();
  });

  it('rejects illegal transitions with IllegalTransitionError', () => {
    expect(() => assertMissionTransition('completed', 'running')).toThrow(IllegalTransitionError);
    expect(() => assertMissionTransition('draft', 'completed')).toThrow(/draft -> completed/);
    expect(() => assertMissionTransition('cancelled', 'planned')).toThrow(IllegalTransitionError);
    expect(() => assertMissionTransition('failed', 'verifying')).toThrow(IllegalTransitionError);
  });

  it('replay is allowed only from replayable statuses', () => {
    expect(() => assertMissionReplay('completed')).not.toThrow();
    expect(() => assertMissionReplay('failed')).not.toThrow();
    expect(() => assertMissionReplay('paused')).not.toThrow();
    expect(() => assertMissionReplay('running')).toThrow(IllegalTransitionError);
    expect(() => assertMissionReplay('draft')).toThrow(IllegalTransitionError);
  });
});

describe('task state machine (Core Engine)', () => {
  it('allows execution, retry and dead-letter transitions', () => {
    expect(() => assertTaskTransition('queued', 'running')).not.toThrow();
    expect(() => assertTaskTransition('running', 'succeeded')).not.toThrow();
    expect(() => assertTaskTransition('running', 'failed')).not.toThrow();
    expect(() => assertTaskTransition('failed', 'queued')).not.toThrow();
    expect(() => assertTaskTransition('failed', 'dead')).not.toThrow();
    expect(() => assertTaskTransition('running', 'dead')).not.toThrow();
    expect(() => assertTaskTransition('running', 'queued')).not.toThrow(); // lease-loss recovery
  });

  it('rejects re-execution of terminal steps and other illegal moves', () => {
    expect(() => assertTaskTransition('succeeded', 'queued')).toThrow(IllegalTransitionError);
    expect(() => assertTaskTransition('dead', 'running')).toThrow(IllegalTransitionError);
    expect(() => assertTaskTransition('queued', 'succeeded')).toThrow(IllegalTransitionError);
    expect(isTaskTerminal('succeeded')).toBe(true);
    expect(isTaskTerminal('dead')).toBe(true);
    expect(isTaskTerminal('queued')).toBe(false);
  });
});
