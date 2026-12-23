import * as vscode from 'vscode';
import { LoginFailedError, NotLoggedInError } from '../core/errors';
import { PttService } from '../core/service';
import { Session } from '../core/session/session';
import { Terminal } from '../core/terminal/terminal';
import type { Transport } from '../core/transport/transport';
import { connectSsh } from '../core/transport/sshTransport';
import { connectWs } from '../core/transport/wsTransport';
import type { CredentialStore, SavedLogin } from './credentialStore';
import type { HostKeyStore } from './hostKeys';
import { describeError } from './errorMessages';
import {
  type Goodbye,
  type PttReader,
  ShareHost,
  ShareLink,
  type ShareOptions,
  joinOrHost,
} from './share';
import {
  type TransportKind,
  type VscpttSettings,
  toServiceOptions,
  toSessionOptions,
} from './settings';

export type ConnectionState = 'disconnected' | 'connecting' | 'ready';

export type RememberChoice = 'password' | 'usernameOnly' | 'no' | 'cancel';

/** Everything the connection needs to ask or tell the user. The real one is in ui.ts. */
export interface LoginUi {
  /** Resolves undefined when the user cancels. `saved.username` pre-fills the box. */
  askCredentials(
    saved: SavedLogin | undefined
  ): Promise<{ username: string; password: string } | undefined>;
  /** Asked after a login with typed credentials succeeded. */
  askRemember(): Promise<RememberChoice>;
  /** The account is already logged in elsewhere. Resolve true only if the user agrees to log that connection out. */
  confirmKickOther(): Promise<boolean>;
  showError(message: string): void;
  showInfo(message: string): void;
  /** The connection ended without the user asking. Resolve 'reconnect' if the user wants to try again. */
  notifyDisconnected(): Promise<'reconnect' | undefined>;
}

export interface ConnectionDeps {
  /** Replaces the real connection (tests). Gets the transport the settings ask for. */
  connect?: (kind: TransportKind) => Promise<Transport>;
  /** Decides whether to trust PTT's SSH host key. Without it, SSH connections are refused. */
  hostKeys?: Pick<HostKeyStore, 'check'>;
  /** Where SSH connects; only tests change it. */
  sshTarget?: { host: string; port: number };
  ui: LoginUi;
  store: CredentialStore;
  settings: () => VscpttSettings;
  /** How long shutdown() waits for a polite logout before giving up. */
  shutdownTimeoutMs?: number;
  /** Shares the connection with the other VS Code windows. Without it this window always connects by itself. */
  share?: ShareOptions;
}

/** Windows that lost their owner wait up to this long, so they do not all grab the pipe at once. */
const TAKEOVER_SPREAD_MS = 300;

/**
 * Owns the one PTT connection of the extension: logging in and out, noticing when it drops, and handing the
 * service to the views. It never types anything itself; that is the Session's job.
 *
 * With `share`, only one window has the connection (`host`); in the others `link` leads to that window and the
 * state here follows its state.
 */
export class ConnectionManager implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<ConnectionState>();
  readonly onDidChangeState = this.changed.event;

  private session: Session | undefined;
  private current: PttService | undefined;
  private currentState: ConnectionState = 'disconnected';
  private currentUser: string | undefined;
  private loginInFlight: Promise<boolean> | undefined;
  private closingOnPurpose = false;
  private host: ShareHost | undefined;
  private link: ShareLink | undefined;
  private attaching: Promise<boolean> | undefined;
  private shuttingDown: Promise<void> | undefined;

  constructor(private readonly deps: ConnectionDeps) {}

  get state(): ConnectionState {
    return this.currentState;
  }

  /** The account name while logged in. */
  get username(): string | undefined {
    return this.currentUser;
  }

  /** The service to read PTT with. Throws if there is no usable connection. */
  get service(): PttReader {
    const reader = this.link?.reader ?? this.current;
    if (this.currentState !== 'ready' || !reader) {
      throw new NotLoggedInError();
    }
    return reader;
  }

  /** Uses another window's connection if there is one. Never connects to PTT, asks or shows anything. */
  attach(): Promise<boolean> {
    if (this.link) {
      return Promise.resolve(true);
    }
    const { share } = this.deps;
    if (!share || this.host || this.current || this.shuttingDown) {
      return Promise.resolve(false);
    }
    this.attaching ??= ShareLink.open(share)
      .then(
        (link) => (link ? this.follow(link) : false),
        () => false // the secret store is unavailable: no sharing
      )
      .finally(() => {
        this.attaching = undefined;
      });
    return this.attaching;
  }

  /**
   * Logs in. A remembered password is used without asking (pass `useSaved: false` to be asked anyway); with none
   * remembered the user is asked. Resolves true when logged in. Failures are shown to the user, never thrown. Concurrent calls share one attempt.
   */
  login(options: { useSaved?: boolean } = {}): Promise<boolean> {
    if (this.currentState === 'ready') {
      return Promise.resolve(true);
    }
    this.loginInFlight ??= this.doLogin(options)
      .catch((error: unknown) => {
        this.setState('disconnected');
        this.deps.ui.showError(describeError(error));
        return false;
      })
      .then((ok) => {
        if (!ok) {
          this.setState('disconnected');
          this.releaseHost(this.shuttingDown ? undefined : 'failed');
        }
        return ok;
      })
      .finally(() => {
        this.loginInFlight = undefined;
      });
    return this.loginInFlight;
  }

  /** Joins a window that is logged in; otherwise logs in if auto-login is on and a password is remembered. */
  async autoLogin(): Promise<void> {
    if ((await this.attach()) || !this.deps.settings().autoLogin) {
      return;
    }
    const saved = await this.deps.store.load();
    if (saved?.password) {
      await this.login({ useSaved: true });
    }
  }

  /** Logs out in every window that shares the connection. */
  async logout(): Promise<void> {
    await this.closeConnection('logout');
  }

  /** Ends the current connection (politely) and logs in again. */
  async reconnect(): Promise<boolean> {
    await this.closeConnection('logout');
    const saved = await this.deps.store.load();
    return this.login({ useSaved: Boolean(saved?.password) });
  }

  /**
   * Politely logs out, but never waits longer than `shutdownTimeoutMs`. Safe to call more than once. A connection
   * that belongs to another window is left alone; one that is ours is given up for another window to take over.
   */
  shutdown(): Promise<void> {
    this.shuttingDown ??= (async () => {
      await undefined; // let `shuttingDown` be set first: everything below looks at it
      this.link?.close();
      const limit = new Promise<void>((resolve) =>
        setTimeout(resolve, this.deps.shutdownTimeoutMs ?? 4000).unref?.()
      );
      await Promise.race([this.closeConnection(), limit]);
      this.releaseHost();
      this.session?.dispose();
      this.changed.dispose();
    })();
    return this.shuttingDown;
  }

  dispose(): void {
    void this.shutdown();
  }

  // ---- internals ----

  private setState(state: ConnectionState): void {
    if (state !== this.currentState) {
      this.currentState = state;
      if (state !== 'disconnected') {
        this.host?.publish({ state, username: this.currentUser }); // the end is told by releaseHost()
      }
      this.changed.fire(state);
    }
  }

  private releaseHost(bye?: Goodbye): void {
    this.host?.close(bye);
    this.host = undefined;
  }

  /** From now on this window uses the connection at the other end of `link`. */
  private follow(link: ShareLink): boolean {
    if (this.shuttingDown) {
      link.close();
      return false;
    }
    this.link = link;
    link.watch(({ state, username }) => {
      this.currentUser = username;
      this.setState(state);
    });
    void link.closed.then((bye) => this.handleOwnerGone(link, bye));
    return true;
  }

  /** Resolves true once the owner is logged in, false if it gives up or goes away first. */
  private async followedLogin(link: ShareLink): Promise<boolean> {
    if (this.currentState === 'ready') {
      return true;
    }
    let subscription: vscode.Disposable | undefined;
    const ready = new Promise<true>((resolve) => {
      subscription = this.onDidChangeState((s) => s === 'ready' && resolve(true));
    });
    const outcome = await Promise.race([ready, link.closed]);
    subscription?.dispose();
    if (outcome === 'failed') {
      this.deps.ui.showError('另一個 VS Code 視窗登入 PTT 沒有成功，請再試一次。');
    }
    return outcome === true;
  }

  private async handleOwnerGone(link: ShareLink, bye: Goodbye | undefined): Promise<void> {
    if (this.link !== link) {
      return;
    }
    this.link = undefined;
    this.currentUser = undefined;
    if (bye || this.closingOnPurpose || this.shuttingDown) {
      this.setState('disconnected');
      if (bye === 'lost' && !this.closingOnPurpose) {
        await this.offerReconnect();
      }
      return;
    }

    // The owner's window was closed (or crashed). One of the windows left logs in again; the others join it.
    this.setState('connecting');
    await new Promise((resolve) => setTimeout(resolve, Math.random() * TAKEOVER_SPREAD_MS));
    if (this.shuttingDown || this.link || this.current || this.loginInFlight) {
      return; // the user was faster
    }
    const saved = await this.deps.store.load();
    if (saved?.password) {
      await this.login({ useSaved: true });
    } else if (!(await this.attach()) && !this.loginInFlight) {
      this.setState('disconnected');
      await this.offerReconnect();
    }
  }

  private open(kind: TransportKind): Promise<Transport> {
    const keys = this.deps.hostKeys;
    return kind === 'ssh'
      ? connectSsh({ ...this.deps.sshTarget, verifyHostKey: (fp) => keys?.check(fp) ?? false })
      : connectWs();
  }

  private async doLogin(options: { useSaved?: boolean }): Promise<boolean> {
    const { ui, store, settings, share } = this.deps;
    if (await this.attach()) {
      return this.followedLogin(this.link!);
    }
    const saved = await store.load();

    let credentials: { username: string; password: string } | undefined;
    const typed = !((options.useSaved ?? true) && saved?.password);
    if (!typed) {
      credentials = { username: saved!.username, password: saved!.password! };
    } else {
      credentials = await ui.askCredentials(saved);
      if (!credentials) {
        return false; // cancelled
      }
    }

    if (share) {
      const handlers = { reader: () => this.service, logout: () => void this.logout() };
      const found = await joinOrHost(share, handlers).catch(() => undefined); // no secret store: no sharing
      if (found instanceof ShareLink) {
        return this.follow(found) && this.followedLogin(found); // another window was faster
      }
      this.host = found;
      if (this.shuttingDown) {
        return false;
      }
    }

    this.setState('connecting');
    const current = settings();
    let transport: Transport;
    try {
      transport = await (this.deps.connect ?? ((kind) => this.open(kind)))(current.transport);
    } catch (error) {
      this.setState('disconnected');
      ui.showError(describeError(error));
      return false;
    }
    const session = new Session(transport, {
      ...toSessionOptions(current, () => ui.confirmKickOther()),
      // SSH is UTF-8 from the first byte; the WebSocket gateway starts in Big5 (the Session default).
      ...(current.transport === 'ssh' ? { terminal: new Terminal({ encoding: 'utf-8' }) } : {}),
    });
    const service = new PttService(session, toServiceOptions(current));

    try {
      await service.login(credentials);
    } catch (error) {
      session.dispose();
      this.setState('disconnected');
      ui.showError(describeError(error));
      // A remembered password that no longer works must not be tried again by auto-login.
      if (!typed && error instanceof LoginFailedError && error.reason === 'wrongPassword') {
        await store.forgetPassword();
      }
      return false;
    }

    if (this.shuttingDown) {
      session.dispose(); // VS Code is closing; nobody would log this connection out later
      this.setState('disconnected');
      return false;
    }
    this.session = session;
    this.current = service;
    this.currentUser = credentials.username;
    session.onStateChange((s) => {
      if (s === 'disconnected' && !this.closingOnPurpose && this.session === session) {
        void this.handleLostConnection();
      }
    });
    this.setState('ready');

    if (typed) {
      try {
        await this.offerToRemember(credentials, saved);
      } catch {
        // The login worked; failing to save (for example no keyring) must not undo it.
        ui.showError('登入成功，但無法儲存帳密（VS Code 的安全儲存空間不可用）。');
      }
    }
    return true;
  }

  private async offerToRemember(
    credentials: { username: string; password: string },
    saved: SavedLogin | undefined
  ): Promise<void> {
    const { ui, store } = this.deps;
    const choice = await ui.askRemember();
    if (choice === 'password') {
      await store.remember(credentials.username, credentials.password);
    } else if (choice === 'usernameOnly') {
      await store.rememberUsername(credentials.username);
      await store.forgetPassword(); // never keep a password the user did not agree to keep
    } else if (choice === 'no' && saved?.password) {
      await store.forgetPassword(); // the old password belongs to a login the user is replacing
    }
  }

  private async closeConnection(bye?: Goodbye): Promise<void> {
    if (!this.link) {
      // A login that is still being set up would otherwise finish after we claimed to be logged out.
      await this.loginInFlight?.catch(() => undefined);
    }
    const { link } = this;
    if (link) {
      this.closingOnPurpose = true;
      if (bye) {
        link.logout();
      }
      await link.closed;
      this.closingOnPurpose = false;
      if (this.link === link) {
        this.link = undefined;
        this.currentUser = undefined;
        this.setState('disconnected');
      }
      return;
    }
    const service = this.current;
    if (!service) {
      this.setState('disconnected');
      return;
    }
    this.closingOnPurpose = true;
    try {
      await service.logout();
    } catch {
      // The connection may already be gone; either way we are done.
    } finally {
      this.session?.dispose();
      this.session = undefined;
      this.current = undefined;
      this.currentUser = undefined;
      this.closingOnPurpose = false;
      this.setState('disconnected');
      this.releaseHost(bye);
    }
  }

  private async handleLostConnection(): Promise<void> {
    this.session?.dispose();
    this.session = undefined;
    this.current = undefined;
    this.currentUser = undefined;
    this.setState('disconnected');
    this.releaseHost('lost');
    await this.offerReconnect();
  }

  private async offerReconnect(): Promise<void> {
    if ((await this.deps.ui.notifyDisconnected()) === 'reconnect') {
      const saved = await this.deps.store.load();
      await this.login({ useSaved: Boolean(saved?.password) });
    }
  }
}
