import * as vscode from 'vscode';
import { describe, expect, it } from 'vitest';
import { ArticleMismatchError, ConnectionClosedError } from '../../src/core/errors';
import type { Article, ArticleRef } from '../../src/core/models';
import {
  ARTICLE_SCHEME,
  ArticleContentProvider,
  type ArticleSource,
  type NewPushes,
  articleUri,
  refFromUri,
} from '../../src/vscode/articleProvider';

const article = (): Article => ({
  board: 'Dev',
  id: 'M.1.A.001',
  aid: '#1abc',
  url: 'https://www.ptt.cc/bbs/Dev/M.1.A.001.html',
  title: '[測試] 標題',
  author: 'alice',
  time: 'now',
  bodyLines: ['hello'],
  pushes: [],
  verified: true,
  pinnedMirror: false,
  truncated: false,
});

class FakeSource implements ArticleSource {
  asked: ArticleRef[] = [];
  invalidated: Array<string | undefined> = [];
  fail: unknown;
  async getArticle(ref: ArticleRef): Promise<Article> {
    this.asked.push(ref);
    if (this.fail) {
      throw this.fail;
    }
    return article();
  }
  invalidate(board?: string): void {
    this.invalidated.push(board);
  }
}

const uriWith = (query: string) =>
  vscode.Uri.from({ scheme: ARTICLE_SCHEME, path: '/Dev/x.txt', query });
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

describe('article addresses', () => {
  const refs: ArticleRef[] = [
    { board: 'Dev', listNumber: 36731, title: '[請益] 中高齡找短期約聘軟工' },
    { board: 'Soft_Job', isPinned: true, pinnedIndex: 2, title: '[公告] 本板板規' },
    { board: 'Dev', listNumber: 5, title: '100% 真的?/\\:*"<>| #1 ?q=1&x=%20', id: 'M.1.A.001' },
  ];

  it.each(refs)('round-trips $title', (ref) => {
    const uri = articleUri(ref, ref.title ?? 'x');
    const restored = refFromUri(uri);
    expect(restored).toMatchObject(ref);
  });

  it('survives being turned into text and parsed again, as when a tab is restored', () => {
    for (const ref of refs) {
      const again = vscode.Uri.parse(articleUri(ref, ref.title ?? 'x').toString());
      expect(refFromUri(again)).toMatchObject(ref);
    }
  });

  it('names the tab after the board and a safe version of the title', () => {
    const uri = articleUri(refs[2]!, refs[2]!.title!);
    expect(uri.scheme).toBe('vscptt');
    const [, board, file, ...rest] = uri.path.split('/');
    expect(board).toBe('Dev');
    expect(rest).toEqual([]); // the title cannot add path segments
    expect(file).toMatch(/\.ptt$/);
    expect(file).not.toMatch(/[\\?#%:*"<>|]/);
    expect(file!.length).toBeLessThanOrEqual(60);
  });

  it('falls back to a plain name for an empty or all-unsafe title', () => {
    expect(articleUri({ board: 'Dev', listNumber: 1 }, '///').path).toBe('/Dev/article.ptt');
  });

  it('gives different articles different addresses', () => {
    const a = articleUri({ board: 'Dev', listNumber: 1, title: 'same' }, 'same').toString();
    const b = articleUri({ board: 'Dev', listNumber: 2, title: 'same' }, 'same').toString();
    expect(a).not.toBe(b);
  });
});

describe('addresses that are not ours are refused', () => {
  const bad: Array<[string, vscode.Uri]> = [
    ['wrong scheme', vscode.Uri.from({ scheme: 'file', path: '/x', query: b64({ board: 'Dev' }) })],
    ['empty query', uriWith('')],
    ['not base64 json', uriWith('!!!not-base64!!!')],
    ['json null', uriWith(b64(null))],
    ['json array', uriWith(b64([1, 2]))],
    ['board is not a string', uriWith(b64({ board: 5 }))],
    ['listNumber is a string', uriWith(b64({ board: 'Dev', listNumber: '3' }))],
    ['isPinned is a string', uriWith(b64({ board: 'Dev', isPinned: 'yes' }))],
    ['title is a number', uriWith(b64({ board: 'Dev', title: 3 }))],
    ['author is a number', uriWith(b64({ board: 'Dev', author: 3 }))],
    ['search is a string', uriWith(b64({ board: 'Dev', search: 'x' }))],
    [
      'search of an unknown kind',
      uriWith(b64({ board: 'Dev', search: { kind: 'body', text: 'x' } })),
    ],
    [
      'search text with a control character',
      uriWith(b64({ board: 'Dev', search: { kind: 'title', text: 'a\rb' } })),
    ],
    [
      'push search that is not a number',
      uriWith(b64({ board: 'Dev', search: { kind: 'push', threshold: '5' } })),
    ],
  ];

  it('keeps a valid search in the address', () => {
    const ref: ArticleRef = {
      board: 'Dev',
      listNumber: 4,
      title: 't',
      author: 'bob',
      search: { kind: 'author', text: 'bob' },
    };
    expect(refFromUri(articleUri(ref, 't'))).toMatchObject(ref);
  });
  it.each(bad)('%s', (_name, uri) => {
    expect(refFromUri(uri)).toBeUndefined();
  });

  it('drops fields it does not know', () => {
    const ref = refFromUri(uriWith(b64({ board: 'Dev', listNumber: 3, evil: 'x' })));
    expect(ref).toEqual({
      board: 'Dev',
      listNumber: 3,
      pinnedIndex: undefined,
      isPinned: undefined,
      title: undefined,
      id: undefined,
    });
    expect(ref).not.toHaveProperty('evil');
  });
});

describe('ArticleContentProvider', () => {
  const uri = articleUri({ board: 'Dev', listNumber: 3, title: 't' }, 't');

  it('shows the article text', async () => {
    const source = new FakeSource();
    const text = await new ArticleContentProvider(() => source).provideTextDocumentContent(uri);
    expect(text).toContain('標題：[測試] 標題');
    expect(text).toContain('hello');
    expect(source.asked).toEqual([
      expect.objectContaining({ board: 'Dev', listNumber: 3, title: 't' }),
    ]);
  });

  it('shows a failure inside the document and also reports it, so a tab is never blank', async () => {
    const source = new FakeSource();
    source.fail = new ArticleMismatchError('internal detail');
    const reported: string[] = [];
    const provider = new ArticleContentProvider(
      () => source,
      (m) => reported.push(m)
    );

    const text = await provider.provideTextDocumentContent(uri);

    expect(text).toContain('無法開啟這篇文章');
    expect(text).toContain('清單已經變動');
    expect(text).not.toContain('internal detail');
    expect(reported).toEqual([expect.stringContaining('清單已經變動')]);
  });

  it('survives having no connection at all', async () => {
    const provider = new ArticleContentProvider(() => {
      throw new ConnectionClosedError();
    });
    expect(await provider.provideTextDocumentContent(uri)).toContain('連線已中斷');
  });

  it('does not ask the service for an address it did not make', async () => {
    const source = new FakeSource();
    const text = await new ArticleContentProvider(() => source).provideTextDocumentContent(
      uriWith('garbage')
    );
    expect(text).toContain('不是 vscptt 產生的');
    expect(source.asked).toEqual([]);
  });

  it('refresh() makes the editor read the article again and drops the cached copy', () => {
    const source = new FakeSource();
    const provider = new ArticleContentProvider(() => source);
    const changed: string[] = [];
    provider.onDidChange((u) => changed.push(u.toString()));

    provider.refresh(uri);

    expect(changed).toEqual([uri.toString()]);
    expect(source.invalidated).toEqual(['Dev']);
  });

  it.each([
    ['succeeds', (d: { resolve: (a: Article) => void }) => d.resolve(article())],
    ['fails', (d: { reject: (e: unknown) => void }) => d.reject(new ConnectionClosedError())],
  ] as const)(
    'isReading() is true only while a read is pending, and false after it %s',
    async (_name, settle) => {
      let resolve!: (a: Article) => void;
      let reject!: (e: unknown) => void;
      const source: ArticleSource = {
        getArticle: () =>
          new Promise<Article>((res, rej) => {
            resolve = res;
            reject = rej;
          }),
        invalidate: () => {},
      };
      const provider = new ArticleContentProvider(() => source);
      const other = articleUri({ board: 'Dev', listNumber: 4 }, 'o');
      expect(provider.isReading(uri)).toBe(false);

      const pending = provider.provideTextDocumentContent(uri);
      expect(provider.isReading(uri)).toBe(true);
      expect(provider.isReading(other)).toBe(false);

      settle({ resolve, reject });
      await pending;
      expect(provider.isReading(uri)).toBe(false);
    }
  );

  it('refresh() still redraws when there is no connection to forget anything on', () => {
    const provider = new ArticleContentProvider(() => {
      throw new ConnectionClosedError();
    });
    const changed: string[] = [];
    provider.onDidChange((u) => changed.push(u.toString()));
    expect(() => provider.refresh(uri)).not.toThrow();
    expect(changed).toHaveLength(1);
  });
});

describe('new pushes', () => {
  const push = (content: string) => ({
    kind: '推' as const,
    userId: 'bob',
    content,
    date: '11/01',
  });

  class GrowingSource extends FakeSource {
    pushes = [push('a')];
    override async getArticle(ref: ArticleRef): Promise<Article> {
      await super.getArticle(ref);
      return { ...article(), pushes: [...this.pushes] };
    }
  }

  const setup = () => {
    const source = new GrowingSource();
    const provider = new ArticleContentProvider(() => source);
    const found: NewPushes[] = [];
    provider.onDidFindNewPushes((e) => void found.push(e));
    const uri = articleUri({ board: 'Dev', listNumber: 1 }, 'x');
    return { source, provider, found, uri };
  };

  it('says nothing the first time an article is shown', async () => {
    const { provider, found, uri } = setup();
    await provider.provideTextDocumentContent(uri);
    expect(found).toEqual([]);
  });

  it('says nothing when a re-read has the same pushes, or fewer', async () => {
    const { source, provider, found, uri } = setup();
    await provider.provideTextDocumentContent(uri);
    await provider.provideTextDocumentContent(uri);
    source.pushes = [];
    await provider.provideTextDocumentContent(uri);
    expect(found).toEqual([]);
  });

  it('points at the first new push when there are more', async () => {
    const { source, provider, found, uri } = setup();
    await provider.provideTextDocumentContent(uri);
    source.pushes.push(push('b'), push('c'));
    const text = await provider.provideTextDocumentContent(uri);
    expect(found).toHaveLength(1);
    expect(found[0]!.added).toBe(2);
    expect(text.split('\n')[found[0]!.line]).toMatch(/^推 bob: b/);
  });

  it('forgets a closed tab, so opening it again is a first showing', async () => {
    const { source, provider, found, uri } = setup();
    await provider.provideTextDocumentContent(uri);
    provider.forget(uri);
    expect(provider.shownAt(uri)).toBeUndefined();
    source.pushes.push(push('b'));
    await provider.provideTextDocumentContent(uri);
    expect(found).toEqual([]);
  });

  it('remembers nothing for a tab that failed to load', async () => {
    const { source, provider, uri } = setup();
    source.fail = new ConnectionClosedError();
    await provider.provideTextDocumentContent(uri);
    expect(provider.shownAt(uri)).toBeUndefined();
  });
});
