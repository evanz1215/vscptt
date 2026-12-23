import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ConnectionClosedError,
  InvalidArgumentError,
  NotLoggedInError,
  PttError,
  type PttErrorCode,
} from '../core/errors';
import { WaitTimeoutError } from '../core/queue/waitFor';
import type { PttService } from '../core/service';
import type { SecretStorageLike } from './credentialStore';

/**
 * PTT keeps one connection per account, so VS Code windows share it: the window that owns a local pipe logs in,
 * and the others send it their reads. Messages are JSON, one per line. The password never crosses the pipe.
 */

/** Part of the pipe's name, so windows running incompatible versions never talk to each other. Raise it when a message or a method below changes. */
const PROTOCOL = 1;
const TOKEN_KEY = 'vscptt.pipeToken';
const HELLO_TIMEOUT_MS = 2000;
const MAX_HELLO_LENGTH = 1024;

/** Everything another window may ask for. Reads only. */
const METHODS = [
  'getFavorites',
  'getHotBoards',
  'openBoard',
  'getBoardPage',
  'searchBoard',
  'resolveArticleId',
  'findArticle',
  'getArticle',
  'invalidate',
] as const;

/** What the views read PTT through, whether this window owns the connection or not. */
export type PttReader = Pick<PttService, (typeof METHODS)[number]>;

export interface SharedStatus {
  state: 'disconnected' | 'connecting' | 'ready';
  username?: string;
}

/** Why the owner ended the sharing on purpose. Without one the owner's window went away, and another may take over. */
export type Goodbye = 'logout' | 'lost' | 'failed';

export interface ShareOptions {
  path: string;
  secrets: SecretStorageLike;
}

interface Message {
  token?: string;
  status?: SharedStatus;
  bye?: Goodbye;
  logout?: boolean;
  id?: number;
  method?: string;
  args?: unknown[];
  result?: unknown;
  error?: WireError;
}

interface WireError {
  code: PttErrorCode | 'timeout' | 'unknown';
  message: string;
  reason?: string;
  board?: string;
  description?: string;
  timeoutMs?: number;
  snapshot?: string[];
}

/** One pipe per VS Code profile: `storagePath` is the extension's global storage folder. */
export function pipePath(storagePath: string): string {
  const id = createHash('sha256').update(storagePath).digest('hex').slice(0, 16);
  const name = `vscptt-${id}-v${PROTOCOL}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`);
}

/** Owned by the window that is logged in (or logging in). */
export class ShareHost {
  private readonly peers = new Set<net.Socket>();
  private status: SharedStatus = { state: 'connecting' };

  private constructor(
    private readonly server: net.Server,
    private readonly secrets: SecretStorageLike,
    private readonly handlers: { reader(): PttReader; logout(): void }
  ) {
    server.on('connection', (socket) => this.accept(socket));
    server.on('error', () => {});
  }

  /** Undefined when another window owns the pipe already. */
  static async open(
    { path, secrets }: ShareOptions,
    handlers: { reader(): PttReader; logout(): void }
  ): Promise<ShareHost | undefined> {
    const server = net.createServer();
    const host = new ShareHost(server, secrets, handlers);
    const listening = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(path, () => resolve(true));
    });
    if (!listening) {
      return undefined;
    }
    try {
      // Only the owner makes the token, so two windows cannot make different ones.
      if (!(await secrets.get(TOKEN_KEY))) {
        await secrets.store(TOKEN_KEY, randomBytes(32).toString('hex'));
      }
    } catch (error) {
      host.close();
      throw error;
    }
    return host;
  }

  publish(status: SharedStatus): void {
    this.status = status;
    for (const peer of this.peers) {
      write(peer, { status });
    }
  }

  close(bye?: Goodbye): void {
    this.server.close();
    for (const peer of this.peers) {
      if (bye) {
        peer.end(`${JSON.stringify({ bye } satisfies Message)}\n`);
        setTimeout(() => peer.destroy(), 500).unref();
      } else {
        peer.destroy();
      }
    }
    this.peers.clear();
  }

  private accept(socket: net.Socket): void {
    let checked = false;
    const timer = setTimeout(() => socket.destroy(), HELLO_TIMEOUT_MS);
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(timer);
      this.peers.delete(socket);
    });
    onMessages(
      socket,
      (message) => {
        if (this.peers.has(socket)) {
          this.handle(socket, message);
        } else if (checked) {
          socket.destroy(); // a peer waits for the first status before it asks for anything
        } else {
          checked = true;
          void this.admit(socket, message.token).then(() => clearTimeout(timer));
        }
      },
      () => (this.peers.has(socket) ? Infinity : MAX_HELLO_LENGTH)
    );
  }

  private async admit(socket: net.Socket, token: unknown): Promise<void> {
    const expected = await Promise.resolve(this.secrets.get(TOKEN_KEY)).catch(() => undefined);
    if (!expected || typeof token !== 'string' || !sameText(token, expected)) {
      socket.destroy();
    } else if (!this.server.listening) {
      socket.destroy(); // closed while the token was being looked up
    } else if (!socket.destroyed) {
      this.peers.add(socket);
      write(socket, { status: this.status });
    }
  }

  private handle(socket: net.Socket, { id, method, args, logout }: Message): void {
    if (logout) {
      this.handlers.logout();
      return;
    }
    const run = async () => {
      const known = METHODS.find((m) => m === method);
      if (!known || !Array.isArray(args)) {
        throw new InvalidArgumentError('Unknown request');
      }
      const reader = this.handlers.reader();
      return (reader[known] as (...a: unknown[]) => unknown).apply(reader, args);
    };
    void run().then(
      (result) => write(socket, { id, result }),
      (error: unknown) => write(socket, { id, error: toWire(error) })
    );
  }
}

/** A window's link to the one that owns the connection. */
export class ShareLink {
  /** Reads PTT through the owner; errors arrive as the same classes the owner threw. */
  readonly reader: PttReader;
  /** Resolves when the link ends, with the owner's reason if it gave one. */
  readonly closed: Promise<Goodbye | undefined>;
  status: SharedStatus = { state: 'connecting' };

  private readonly pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: unknown): void }
  >();
  private nextId = 1;
  private bye: Goodbye | undefined;
  private onStatus: (status: SharedStatus) => void = () => {};

  private constructor(private readonly socket: net.Socket) {
    const call =
      (method: string) =>
      (...args: unknown[]) =>
        this.request(method, args);
    this.reader = {
      ...Object.fromEntries(METHODS.map((m) => [m, call(m)])),
      invalidate: (...args: unknown[]) => {
        this.request('invalidate', args).catch(() => {});
      },
    } as unknown as PttReader;

    this.closed = new Promise((resolve) => {
      socket.on('close', () => {
        for (const { reject } of this.pending.values()) {
          reject(new ConnectionClosedError());
        }
        this.pending.clear();
        resolve(this.bye);
      });
    });
  }

  /** Undefined when no window owns the pipe, or it would not let us in. */
  static async open({ path, secrets }: ShareOptions): Promise<ShareLink | undefined> {
    const token = await secrets.get(TOKEN_KEY);
    if (!token) {
      return undefined; // no window has ever shared a connection
    }
    const socket = net.connect(path);
    socket.on('error', () => {}); // 'close' always follows
    const link = new ShareLink(socket);
    return new Promise((resolve) => {
      const timer = setTimeout(() => socket.destroy(), HELLO_TIMEOUT_MS);
      socket.on('connect', () => write(socket, { token }));
      onMessages(socket, (message) => {
        if (message.status) {
          clearTimeout(timer);
          link.status = message.status;
          link.onStatus(message.status);
          resolve(link);
        } else {
          link.receive(message);
        }
      });
      void link.closed.then(() => {
        clearTimeout(timer);
        resolve(undefined); // no effect once the link was handed out
      });
    });
  }

  /** Tells `listener` the current status now, and every later one. */
  watch(listener: (status: SharedStatus) => void): void {
    this.onStatus = listener;
    listener(this.status);
  }

  /** Asks the owner to log out for every window; `closed` resolves when it has. */
  logout(): void {
    write(this.socket, { logout: true });
  }

  close(): void {
    this.socket.destroy();
  }

  private receive({ bye, id, result, error }: Message): void {
    if (bye) {
      this.bye = bye;
      this.socket.destroy();
      return;
    }
    const waiting = this.pending.get(id!);
    this.pending.delete(id!);
    if (error) {
      waiting?.reject(fromWire(error));
    } else {
      waiting?.resolve(result);
    }
  }

  private request(method: string, args: unknown[]): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.socket.destroyed) {
        reject(new ConnectionClosedError());
        return;
      }
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      write(this.socket, { id, method, args });
    });
  }
}

/**
 * Joins the window that owns the connection, or becomes the owner. Undefined if neither works (the owner does
 * not answer, or refuses us): the caller then connects on its own, as if there were no sharing.
 */
export async function joinOrHost(
  options: ShareOptions,
  handlers: { reader(): PttReader; logout(): void }
): Promise<ShareLink | ShareHost | undefined> {
  // An owner that is closing keeps the name busy for a moment, so try for a while.
  for (let attempt = 0; attempt < 20; attempt++) {
    const found = (await ShareLink.open(options)) ?? (await ShareHost.open(options, handlers));
    if (found) {
      return found;
    }
    if (process.platform !== 'win32' && (await isStale(options.path))) {
      // shortcut: two windows doing this at once can both become owner; use a lock file if it ever happens.
      await unlink(options.path).catch(() => {});
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return undefined;
}

/** A crash leaves the socket file behind on macOS and Linux; nobody answers on it. */
function isStale(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.connect(path, () => {
      probe.destroy();
      resolve(false);
    });
    probe.on('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'ECONNREFUSED'));
  });
}

function write(socket: net.Socket, message: Message): void {
  if (socket.writable) {
    socket.write(`${JSON.stringify(message)}\n`);
  }
}

/** Calls `listener` for each line of JSON; hangs up on anything else, or on a line longer than `limit()`. */
function onMessages(
  socket: net.Socket,
  listener: (message: Message) => void,
  limit: () => number = () => Infinity
): void {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    if (buffer.length > limit()) {
      socket.destroy();
      return;
    }
    const lines = buffer.split('\n');
    buffer = lines.pop()!;
    for (const line of lines) {
      if (socket.destroyed) {
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        // handled below
      }
      if (typeof message !== 'object' || message === null) {
        socket.destroy();
        return;
      }
      listener(message);
    }
  });
}

function sameText(a: string, b: string): boolean {
  const digest = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(digest(a), digest(b));
}

function toWire(error: unknown): WireError {
  if (error instanceof WaitTimeoutError) {
    const { message, description, timeoutMs, snapshot } = error;
    return { code: 'timeout', message, description, timeoutMs, snapshot };
  }
  if (error instanceof PttError) {
    const { reason, board } = error as { reason?: string; board?: string };
    return { code: error.code, message: error.message, reason, board };
  }
  return { code: 'unknown', message: error instanceof Error ? error.message : String(error) };
}

/** Rebuilds the classes the views test for; the others are told apart by `code`. */
function fromWire(error: WireError): Error {
  switch (error.code) {
    case 'timeout':
      return new WaitTimeoutError(
        error.description ?? '',
        error.timeoutMs ?? 0,
        error.snapshot ?? []
      );
    case 'connectionClosed':
      return new ConnectionClosedError(error.message);
    case 'notLoggedIn':
      return new NotLoggedInError();
    case 'unknown':
      return new Error(error.message);
    default:
      return Object.assign(new PttError(error.message, error.code), {
        reason: error.reason,
        board: error.board,
      });
  }
}
