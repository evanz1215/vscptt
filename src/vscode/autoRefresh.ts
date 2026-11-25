import type * as vscode from 'vscode';
import { ARTICLE_SCHEME } from './articleProvider';

/** What the timer needs from the editor and the connection, passed in so it can be tested without VS Code. */
export interface AutoRefreshDeps {
  /** Seconds between reads, read again at every scheduling; 0 means off. */
  seconds(): number;
  /** True when logged in. */
  ready(): boolean;
  /** Addresses of the tabs that can be seen now. */
  visible(): readonly vscode.Uri[];
  refresh(uri: vscode.Uri): void;
  isReading(uri: vscode.Uri): boolean;
}

/** Reads the visible article tabs again every few seconds while logged in. */
export class ArticleAutoRefresh implements vscode.Disposable {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(private readonly deps: AutoRefreshDeps) {
    this.schedule();
  }

  /** Start counting again from now, e.g. after the setting changed. */
  restart(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.schedule();
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(): void {
    const seconds = this.deps.seconds();
    if (this.disposed || seconds <= 0) {
      return;
    }
    // A chained timeout rather than an interval, so a new setting takes effect on the next round.
    this.timer = setTimeout(() => this.tick(), seconds * 1000);
  }

  private tick(): void {
    try {
      if (this.deps.ready()) {
        for (const uri of this.deps.visible()) {
          if (uri.scheme === ARTICLE_SCHEME && !this.deps.isReading(uri)) {
            try {
              this.deps.refresh(uri);
            } catch {
              // one tab failing must not stop the others or the timer
            }
          }
        }
      }
    } catch {
      // the timer must keep going whatever the editor state threw
    } finally {
      this.schedule();
    }
  }
}
