import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { connectSsh } from '../../src/core/transport/sshTransport';
import { connectWs } from '../../src/core/transport/wsTransport';
import { ConnectionManager } from '../../src/vscode/connection';
import { DEFAULT_SETTINGS } from '../../src/vscode/settings';
import { pipePath } from '../../src/vscode/share';
import { FakeUi, memoryStore } from '../vscode/helpers';

// Opt-in like live.test.ts. Two windows on the real PTT: the first closes, the second takes over. A duplicate-login
// prompt is answered "keep", so no other connection is logged out.
const { PTT_LIVE, PTT_USER, PTT_PASS } = process.env;

it.skipIf(PTT_LIVE !== '1' || !PTT_USER || !PTT_PASS)(
  'hands the connection over to another window',
  { timeout: 90_000 },
  async ({ skip }) => {
    const { store, secrets } = memoryStore();
    await store.remember(PTT_USER!, PTT_PASS!);
    const share = {
      path: pipePath(randomUUID()),
      secrets: {
        get: async (k: string) => secrets.get(k),
        store: async (k: string, v: string) => void secrets.set(k, v),
        delete: async (k: string) => void secrets.delete(k),
      },
    };
    const open = () => {
      const ui = new FakeUi();
      const count = { logins: 0 };
      const settings = () => ({ ...DEFAULT_SETTINGS, duplicateSession: 'ask' as const });
      const connect = () => {
        count.logins++;
        return process.env.PTT_TRANSPORT === 'ssh'
          ? connectSsh({ verifyHostKey: () => true })
          : connectWs();
      };
      return { ui, count, manager: new ConnectionManager({ ui, store, settings, share, connect }) };
    };
    const a = open();
    const b = open();
    try {
      if (!(await a.manager.login())) {
        skip(`could not log in: ${a.ui.errors.join(' ')}`);
      }
      expect(await b.manager.login()).toBe(true);
      expect((await b.manager.service.getBoardPage('Soft_Job')).articles.length).toBeGreaterThan(0);

      // PTT refuses a second login within seconds of the first ("登入太頻繁"), which real use rarely hits.
      await new Promise((resolve) => setTimeout(resolve, 20_000));
      const started = Date.now();
      await a.manager.shutdown();
      console.log(`first window closed after ${Date.now() - started} ms`);
      await vi.waitFor(
        () => {
          expect(b.count.logins).toBe(1); // it noticed that the first window is gone
          expect(b.manager.state).not.toBe('connecting');
        },
        { timeout: 40_000 }
      );
      console.log(
        `second window: ${b.manager.state} after ${Date.now() - started} ms, duplicate prompts: ${b.ui.askedKick}`
      );
      expect(b.ui.errors).toEqual([]);
      expect((await b.manager.service.getBoardPage('Soft_Job')).articles.length).toBeGreaterThan(0);
    } finally {
      await a.manager.shutdown();
      await b.manager.shutdown();
    }
  }
);
