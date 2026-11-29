import { describe, expect, it } from 'vitest';
import { createSnapshotPollBudget } from './stream-snapshot-poll-budget';

describe('ended snapshot reconciliation', () => {
  it('allows at most eight attempts even when all requests fail or focus events repeat', () => {
    const budget = createSnapshotPollBudget('ended', () => 0);
    for (let i = 0; i < 8; i++) expect(budget.admit()).toBe(true);
    expect(budget.canContinue()).toBe(false);
    for (let i = 0; i < 100; i++) expect(budget.admit()).toBe(false);
  });

  it('starts the two-minute window at the first visible attempt and never extends it', () => {
    let now = 500000;
    const budget = createSnapshotPollBudget('ended', () => now);
    now += 600000; // mounting hidden consumes no request/window
    expect(budget.admit()).toBe(true);
    now += 119999;
    budget.observe('ended');
    expect(budget.admit()).toBe(true);
    now++;
    expect(budget.admit()).toBe(false);
  });

  it('continues live/scheduled polling and permits a corrected lifecycle within reconciliation', () => {
    const budget = createSnapshotPollBudget('scheduled', () => 0);
    for (let i = 0; i < 100; i++) expect(budget.admit()).toBe(true);
    budget.observe('live');
    budget.observe('ended');
    for (let i = 0; i < 8; i++) expect(budget.admit()).toBe(true);
    budget.observe('live'); // eighth in-flight reconciliation corrected the status
    for (let i = 0; i < 100; i++) expect(budget.admit()).toBe(true);
    budget.observe('ended');
    for (let i = 0; i < 8; i++) expect(budget.admit()).toBe(true);
    expect(budget.admit()).toBe(false);
  });
});
