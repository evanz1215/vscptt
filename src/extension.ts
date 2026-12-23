import * as vscode from 'vscode';
import type { Transport } from './core/transport/transport';
import { ARTICLE_SCHEME, ArticleContentProvider } from './vscode/articleProvider';
import { withModel } from './vscode/aiSummary';
import { ArticleAutoRefresh } from './vscode/autoRefresh';
import { BoardsTreeProvider } from './vscode/boardsTree';
import { registerCommands } from './vscode/commands';
import { ConnectionManager } from './vscode/connection';
import { setErrorLogger } from './vscode/errorMessages';
import { CredentialStore } from './vscode/credentialStore';
import { HostKeyStore } from './vscode/hostKeys';
import { ImageHoverProvider } from './vscode/imageHover';
import { OpenedBoards } from './vscode/openedBoards';
import { type VscpttSettings, readSettings } from './vscode/settings';
import { pipePath } from './vscode/share';
import { StatusBarController } from './vscode/statusBar';
import { VscodeLoginUi } from './vscode/ui';

/** Only tests change these. */
export interface ExtensionOverrides {
  connect?: (kind: 'websocket' | 'ssh') => Promise<Transport>;
}

/** Read fresh on every login, so a changed setting applies the next time you log in. */
function currentSettings(): VscpttSettings {
  const config = vscode.workspace.getConfiguration('vscptt');
  return readSettings((key) => config.get(key));
}

/** Wires everything together. Split from `activate` so tests can plug in a fake server. */
export function createExtension(
  context: vscode.ExtensionContext,
  overrides: ExtensionOverrides = {}
) {
  const ui = new VscodeLoginUi();
  const store = new CredentialStore(context.secrets, context.globalState);
  const hostKeys = new HostKeyStore(context.globalState, (fp) =>
    ui.showInfo(`第一次以 SSH 連線，已記住 PTT 的主機金鑰：${fp}`)
  );
  const connection = new ConnectionManager({
    ui,
    store,
    hostKeys,
    settings: currentSettings,
    connect: overrides.connect,
    share: { path: pipePath(context.globalStorageUri.fsPath), secrets: context.secrets },
  });

  const opened = new OpenedBoards(context.globalState);
  const tree = new BoardsTreeProvider(connection, opened, () => currentSettings().searchMaxSaved);
  const articles = new ArticleContentProvider(
    () => connection.service,
    (message) => ui.showError(message)
  );
  const statusBar = new StatusBarController(connection);
  const autoRefresh = new ArticleAutoRefresh({
    seconds: () => currentSettings().articleAutoRefreshSeconds,
    ready: () => connection.state === 'ready',
    visible: () => vscode.window.visibleTextEditors.map((e) => e.document.uri),
    refresh: (uri) => articles.refresh(uri),
    isReading: (uri) => articles.isReading(uri),
  });
  const output = vscode.window.createOutputChannel('PTT');
  setErrorLogger((text) => output.appendLine(text));

  const showLoggedInContext = () =>
    vscode.commands.executeCommand('setContext', 'vscptt.loggedIn', connection.state === 'ready');
  void showLoggedInContext();

  context.subscriptions.push(
    output,
    { dispose: () => setErrorLogger(undefined) },
    connection,
    tree,
    articles,
    statusBar,
    autoRefresh,
    // Unlike the login settings, this one applies at once.
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('vscptt.article.autoRefreshSeconds')) {
        autoRefresh.restart();
      }
    }),
    connection.onDidChangeState(() => void showLoggedInContext()),
    // Another window may have logged in since this one was last used.
    vscode.window.onDidChangeWindowState((e) => {
      if (e.focused) {
        void connection.attach();
      }
    }),
    vscode.window.createTreeView('vscptt.boards', {
      treeDataProvider: tree,
      showCollapseAll: true,
    }),
    vscode.workspace.registerTextDocumentContentProvider(ARTICLE_SCHEME, articles),
    vscode.languages.registerHoverProvider(
      { scheme: ARTICLE_SCHEME },
      new ImageHoverProvider(() => currentSettings().previewImages)
    ),
    ...registerCommands({
      connection,
      tree,
      articles,
      opened,
      store,
      ui,
      hostKeys,
      aiCommand: () => {
        const s = currentSettings();
        return withModel(s.aiCommand, s.aiModel);
      },
    })
  );

  void connection.autoLogin().catch(() => undefined);
  const created = { connection, tree, articles, opened, store, ui, statusBar, hostKeys };
  active = created;
  return created;
}

let active: { connection: ConnectionManager } | undefined;

export function activate(context: vscode.ExtensionContext): void {
  createExtension(context);
}

/** VS Code waits for this, so the connection is logged out politely instead of just dropped. */
export function deactivate(): Promise<void> | undefined {
  return active?.connection.shutdown();
}
