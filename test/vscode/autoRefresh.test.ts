import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { articleUri } from '../../src/vscode/articleProvider';
import { ArticleAutoRefresh, type AutoRefreshDeps } from '../../src/vscode/autoRefresh';

const tab = articleUri({ board: 'Dev', listNumber: 1, title: 't' }, 't');
const fileTab = vscode.Uri.from({ scheme: 'file', path: '/x.txt' });

const setup = (overrides: Partial<AutoRefreshDeps> = {}) => {
  const refreshed: string[] = [];
  const deps: AutoRefreshDeps = {
    seconds: () => 30,
    ready: () => true,
    visible: () => [tab],
    refresh: (uri) => void refreshed.push(uri.toString()),
    isReading: () => false,
    ...overrides,
  };
  const timer = new ArticleAutoRefresh(deps);
  return { timer, refreshed };
};

describe('ArticleAutoRefresh', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads the visible article once per period', () => {
    const { timer, refreshed } = setup();
    vi.advanceTimersByTime(29_000);
    expect(refreshed).toEqual([]);
    vi.advanceTimersByTime(1_000);
    expect(refreshed).toEqual([tab.toString()]);
    vi.advanceTimersByTime(30_000);
    expect(refreshed).toEqual([tab.toString(), tab.toString()]);
    timer.dispose();
  });

  it.each<[string, Partial<AutoRefreshDeps>]>([
    ['not logged in', { ready: () => false }],
    ['no visible article tab, only a file', { visible: () => [fileTab] }],
    ['no visible tab at all', { visible: () => [] }],
    ['turned off', { seconds: () => 0 }],
    ['the tab is still being read', { isReading: () => true }],
  ])('reads nothing when %s', (_name, overrides) => {
    const { timer, refreshed } = setup(overrides);
    vi.advanceTimersByTime(60_000);
    expect(refreshed).toEqual([]);
    timer.dispose();
  });

  it('reads only the article tabs among the visible ones', () => {
    const { timer, refreshed } = setup({ visible: () => [fileTab, tab] });
    vi.advanceTimersByTime(30_000);
    expect(refreshed).toEqual([tab.toString()]);
    timer.dispose();
  });

  it('starts after the setting is turned on and restart() is called, and stops on dispose()', () => {
    let seconds = 0;
    const { timer, refreshed } = setup({ seconds: () => seconds });
    vi.advanceTimersByTime(60_000);
    expect(refreshed).toHaveLength(0);

    seconds = 10;
    timer.restart();
    vi.advanceTimersByTime(10_000);
    expect(refreshed).toHaveLength(1);

    timer.dispose();
    vi.advanceTimersByTime(60_000);
    expect(refreshed).toHaveLength(1);
    timer.restart();
    vi.advanceTimersByTime(60_000);
    expect(refreshed).toHaveLength(1);
  });

  it('restart() replaces the running timer instead of adding a second one', () => {
    const { timer, refreshed } = setup();
    vi.advanceTimersByTime(20_000);
    timer.restart();
    vi.advanceTimersByTime(29_000);
    expect(refreshed).toHaveLength(0);
    vi.advanceTimersByTime(1_000);
    expect(refreshed).toHaveLength(1);
    timer.dispose();
  });

  it('keeps going when a refresh throws', () => {
    let calls = 0;
    const { timer } = setup({
      refresh: () => {
        calls++;
        throw new Error('boom');
      },
    });
    vi.advanceTimersByTime(60_000);
    expect(calls).toBe(2);
    timer.dispose();
  });
});
