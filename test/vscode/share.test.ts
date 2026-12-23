import { randomUUID } from 'node:crypto';
import * as net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArticleDeletedError, ConnectionClosedError } from '../../src/core/errors';
import { WaitTimeoutError } from '../../src/core/queue/waitFor';
import { describeError } from '../../src/vscode/errorMessages';
import { type PttReader, ShareHost, ShareLink, pipePath } from '../../src/vscode/share';
import type { VscpttSettings } from '../../src/vscode/settings';
import type { FakeBbsOptions } from '../fakes/fakeBbs';
import { type Harness, makeHarness, memoryStore } from './helpers';

const bbs: FakeBbsOptions = {
  boards: {
    Dev: [{ id: 'M.1.A.001', author: 'a', title: 'first', body: ['hello'] }],
    Other: [{ id: 'M.2.A.002', author: 'b', title: 'second' }],
  },
};

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((f) => f()));
});

/** Windows of one VS Code: same pipe, same stored credentials, each with its own manager. */
function windows(count: number, settings: Partial<VscpttSettings> = {}, bbsOptions = bbs) {
  const storage = memoryStore();
  const share = {
    path: pipePath(randomUUID()),
    secrets: {
      get: async (k: string) => storage.secrets.get(k),
      store: async (k: string, v: string) => void storage.secrets.set(k, v),
      delete: async (k: string) => void storage.secrets.delete(k),
    },
  };
  const all = Array.from({ length: count }, () =>
    makeHarness({ bbs: bbsOptions, settings, storage, share })
  );
  cleanup.push(() => Promise.all(all.map((w) => w.manager.shutdown())));
  return { all, storage, share };
}

const logins = (all: Harness[]) => all.reduce((n, w) => n + w.transports.length, 0);
const until = (check: () => void) => vi.waitFor(check, { timeout: 4000, interval: 10 });

describe('windows sharing one connection', () => {
  it('logs in once; the second window joins without asking and reads through the first', async () => {
    const { all } = windows(2);
    const [a, b] = all as [Harness, Harness];
    await a.manager.login();
    expect(await b.manager.login()).toBe(true);

    expect(logins(all)).toBe(1);
    expect(b.ui.askedCredentials).toHaveLength(0);
    expect(b.manager.username).toBe('alice');

    const [dev, other] = await Promise.all([
      a.manager.service.getBoardPage('Dev'),
      b.manager.service.getBoardPage('Other'),
    ]);
    expect(dev.articles.map((x) => x.title)).toEqual(['first']);
    expect(other.articles.map((x) => x.title)).toEqual(['second']);
    const article = await b.manager.service.getArticle({ board: 'Dev', listNumber: 1 });
    expect(article).toMatchObject({ id: 'M.1.A.001', verified: true });
  });

  it('logs in once when every window starts at the same moment', async () => {
    const { all, storage } = windows(3, { autoLogin: true });
    await storage.store.remember('alice', 'secret');
    await Promise.all(all.map((w) => w.manager.autoLogin()));
    expect(all.map((w) => w.manager.state)).toEqual(['ready', 'ready', 'ready']);
    expect(logins(all)).toBe(1);
  });

  it('attach() joins an existing connection but never starts one', async () => {
    const { all } = windows(2);
    const [a, b] = all as [Harness, Harness];
    expect(await b.manager.attach()).toBe(false);
    await a.manager.login();
    expect(await b.manager.attach()).toBe(true);
    expect(b.manager.state).toBe('ready');
    expect(logins(all)).toBe(1);
  });

  it('closing a window that only joined leaves the others logged in', async () => {
    const { all } = windows(2);
    const [a, b] = all as [Harness, Harness];
    await a.manager.login();
    await b.manager.login();
    await b.manager.shutdown();
    expect(a.manager.state).toBe('ready');
    expect((await a.manager.service.getBoardPage('Dev')).articles).toHaveLength(1);
  });

  it('a login that fails is not repeated by the windows waiting for it', async () => {
    const { all, storage } = windows(2, {}, { duplicateLogin: true });
    await storage.store.remember('alice', 'secret');
    const [a, b] = all as [Harness, Harness];
    let answer!: (kick: boolean) => void;
    a.ui.confirmKickOther = () => new Promise((resolve) => (answer = resolve));
    const first = a.manager.login();
    await until(() => expect(answer).toBeDefined());
    const second = b.manager.login();
    await until(() => expect(b.manager.state).toBe('connecting')); // waiting for the first window
    answer(false);
    expect(await Promise.all([first, second])).toEqual([false, false]);
    expect(logins(all)).toBe(1);
    expect(all.map((w) => w.manager.state)).toEqual(['disconnected', 'disconnected']);
    expect(all.flatMap((w) => w.ui.errors)).toHaveLength(2); // each says why, once
  });
});

describe('when the window with the connection goes away', () => {
  it('logs out first, then exactly one other window logs in and the rest join it', async () => {
    const { all, storage } = windows(3);
    await storage.store.remember('alice', 'secret');
    const [a, b, c] = all as [Harness, Harness, Harness];
    for (const w of all) {
      await w.manager.login();
    }
    await a.manager.shutdown();
    expect(a.transports[0]!.sent.slice(-3)).toEqual(['G\r', 'Y\r', ' ']);

    await until(() => {
      expect([b.manager.state, c.manager.state]).toEqual(['ready', 'ready']);
      expect(logins([b, c])).toBe(1);
    });
    expect((await b.manager.service.getBoardPage('Dev')).articles).toHaveLength(1);
    expect((await c.manager.service.getBoardPage('Dev')).articles).toHaveLength(1);
    expect(b.ui.notifiedDisconnected + c.ui.notifiedDisconnected).toBe(0);
  });

  it('offers to reconnect when no password is remembered', async () => {
    const { all } = windows(2);
    const [a, b] = all as [Harness, Harness];
    await a.manager.login();
    await b.manager.login();
    await a.manager.shutdown();
    await until(() => expect(b.ui.notifiedDisconnected).toBe(1));
    expect(b.manager.state).toBe('disconnected');
    expect(b.transports).toHaveLength(0);
  });
});

describe('ending the connection for everyone', () => {
  it.each([0, 1])('logout in window %i logs all out, and nobody takes over', async (who) => {
    const { all, storage } = windows(3);
    await storage.store.remember('alice', 'secret');
    for (const w of all) {
      await w.manager.login();
    }
    await all[who]!.manager.logout();
    await until(() => expect(all.every((w) => w.manager.state === 'disconnected')).toBe(true));
    await new Promise((r) => setTimeout(r, 500)); // longer than the takeover delay
    expect(logins(all)).toBe(1);
    expect(all[0]!.transports[0]!.isClosed).toBe(true);
    expect(all.every((w) => w.ui.notifiedDisconnected === 0)).toBe(true);
  });

  it('a dropped connection is announced everywhere and not reopened by itself', async () => {
    const { all, storage } = windows(2);
    await storage.store.remember('alice', 'secret');
    for (const w of all) {
      await w.manager.login();
    }
    all[0]!.transports[0]!.serverClose({ code: 1006 });
    await until(() => expect(all.map((w) => w.ui.notifiedDisconnected)).toEqual([1, 1]));
    await new Promise((r) => setTimeout(r, 500));
    expect(logins(all)).toBe(1);
  });

  it('reconnect from a window that joined makes it the one with the connection', async () => {
    const { all, storage } = windows(2);
    await storage.store.remember('alice', 'secret');
    const [a, b] = all as [Harness, Harness];
    await a.manager.login();
    await b.manager.login();
    expect(await b.manager.reconnect()).toBe(true);
    expect([a.transports.length, b.transports.length]).toEqual([1, 1]);
    expect(await a.manager.attach()).toBe(true);
    expect(a.manager.state).toBe('ready');
  });
});

describe('the pipe', () => {
  async function hosted(reader: Partial<PttReader> = {}) {
    const { share } = windows(0);
    const host = (await ShareHost.open(share, {
      reader: () => reader as PttReader,
      logout: () => {},
    }))!;
    host.publish({ state: 'ready', username: 'alice' });
    cleanup.push(() => host.close());
    return { host, share };
  }

  /** What a stranger gets back for `text`, until it is hung up on. */
  const talk = (path: string, text: string) =>
    new Promise<string>((resolve) => {
      let got = '';
      const socket = net.connect(path, () => socket.write(text));
      socket.on('data', (d) => (got += String(d)));
      socket.on('error', () => {});
      socket.on('close', () => resolve(got));
    });

  it.each([
    ['a wrong token', '{"token":"nope"}\n'],
    ['a request before the token', '{"id":1,"method":"getFavorites","args":[]}\n'],
    ['something that is not JSON', 'hello\n'],
    ['an endless first line', 'x'.repeat(5000)],
  ])('hangs up on %s, telling it nothing', async (_name, text) => {
    const { share } = await hosted();
    expect(await talk(share.path, text)).toBe('');
  });

  it('runs only the listed methods', async () => {
    const { share } = await hosted({ login: () => 'no' } as Partial<PttReader>);
    const token = await share.secrets.get('vscptt.pipeToken');
    const socket = net.connect(share.path);
    let got = '';
    socket.on('data', (d) => (got += String(d)));
    socket.write(`${JSON.stringify({ token })}\n`);
    await until(() => expect(got).toContain('ready'));
    socket.write(
      '{"id":1,"method":"login","args":[]}\n{"id":2,"method":"constructor","args":[]}\n'
    );
    await until(() => expect(got.match(/invalidArgument/g)).toHaveLength(2));
    socket.destroy();
  });

  it('brings errors over so they read the same', async () => {
    const errors = [
      new ArticleDeletedError(),
      new WaitTimeoutError('the list', 5000, ['screen']),
      new ConnectionClosedError(),
    ];
    const { share } = await hosted({
      getArticle: async ({ listNumber }) => {
        throw errors[listNumber!];
      },
    });
    const link = (await ShareLink.open(share))!;
    cleanup.push(() => link.close());
    for (const [listNumber, error] of errors.entries()) {
      const got = await link.reader.getArticle({ board: 'Dev', listNumber }).catch((e) => e);
      expect(describeError(got)).toBe(describeError(error));
    }
    const last = await link.reader.getArticle({ board: 'Dev', listNumber: 2 }).catch((e) => e);
    expect(last).toBeInstanceOf(ConnectionClosedError);
  });

  it('fails waiting reads when the owner disappears', async () => {
    const { host, share } = await hosted({ getFavorites: () => new Promise(() => {}) });
    const link = (await ShareLink.open(share))!;
    const read = link.reader.getFavorites();
    const failed = expect(read).rejects.toBeInstanceOf(ConnectionClosedError);
    host.close();
    await failed;
    expect(await link.closed).toBeUndefined();
  });
});
