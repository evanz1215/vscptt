import { describe, expect, it } from 'vitest';
import type { Article } from '../../src/core/models';
import { buildPrompt, runAiCommand, withModel } from '../../src/vscode/aiSummary';

describe('withModel', () => {
  it.each([
    ['claude -p', 'haiku', 'claude -p --model haiku'],
    ['claude', 'opus', 'claude --model opus'],
    [
      'C:\\Users\\me\\.local\\bin\\claude.exe -p',
      'sonnet',
      'C:\\Users\\me\\.local\\bin\\claude.exe -p --model sonnet',
    ],
    [
      '"C:\\Program Files\\x\\claude.cmd" -p',
      'haiku',
      '"C:\\Program Files\\x\\claude.cmd" -p --model haiku',
    ],
    ['claude -p --model opus', 'haiku', 'claude -p --model opus'],
    ['claude -p --model=opus', 'haiku', 'claude -p --model=opus'],
    ['claude -p', 'default', 'claude -p'],
    ['codex exec', 'haiku', 'codex exec'],
    ['ollama run claude', 'haiku', 'ollama run claude'],
    ['claudette -p', 'haiku', 'claudette -p'],
  ] as const)('%s + %s → %s', (command, model, expected) => {
    expect(withModel(command, model)).toBe(expected);
  });
});

const article: Article = {
  board: 'Gossiping',
  title: '[問卦] 測試標題',
  author: 'alice (Alice)',
  time: 'Mon Nov 30 12:00:00 2026',
  bodyLines: ['第一行內文', '第二行內文'],
  pushes: [
    { kind: '推', userId: 'bob', content: 'first', date: '11/30', time: '12:01' },
    { kind: '噓', userId: 'carol', content: 'second', date: '11/30' },
  ],
  verified: true,
  pinnedMirror: false,
  truncated: false,
};

describe('buildPrompt', () => {
  it.each(['article', 'pushes', 'all'] as const)(
    'asks for 繁體中文 Markdown in %s mode',
    (mode) => {
      const p = buildPrompt(article, mode);
      expect(p).toContain('繁體中文');
      expect(p).toContain('Markdown');
    }
  );

  it('article mode has the article but no pushes', () => {
    const p = buildPrompt(article, 'article');
    expect(p).toContain('[問卦] 測試標題');
    expect(p).toContain('alice (Alice)');
    expect(p).toContain('Gossiping');
    expect(p).toContain('第一行內文\n第二行內文');
    expect(p).not.toContain('推 bob: first');
  });

  it('pushes mode has the pushes but no body', () => {
    const p = buildPrompt(article, 'pushes');
    expect(p).toContain('推 bob: first\n噓 carol: second');
    expect(p).toContain('風向');
    expect(p).not.toContain('第一行內文');
  });

  it('all mode has both', () => {
    const p = buildPrompt(article, 'all');
    expect(p).toContain('第一行內文\n第二行內文');
    expect(p).toContain('推 bob: first');
  });
});

function fakeToken() {
  const listeners: (() => void)[] = [];
  return {
    isCancellationRequested: false,
    onCancellationRequested(listener: () => void) {
      listeners.push(listener);
      return { dispose: () => {} };
    },
    cancel() {
      this.isCancellationRequested = true;
      listeners.forEach((l) => l());
    },
  };
}

describe('runAiCommand', () => {
  it('sends the input on stdin and returns stdout', async () => {
    const out = await runAiCommand(
      'node -e "process.stdin.pipe(process.stdout)"',
      '中文 測試\n第二行'
    );
    expect(out).toBe('中文 測試\n第二行');
  });

  it('rejects with the exit code and stderr', async () => {
    await expect(
      runAiCommand(`node -e "console.error('boom');process.exit(3)"`, '')
    ).rejects.toThrow(/結束碼 3.*boom/s);
  });

  it('rejects when the command prints nothing', async () => {
    await expect(runAiCommand('node -e "0"', 'x')).rejects.toThrow('沒有輸出');
  });

  it('rejects for a command that does not exist', async () => {
    await expect(runAiCommand('vscptt-no-such-cmd-xyz', 'x')).rejects.toThrow(/AI 指令失敗|ENOENT/);
  });

  it('rejects with 已取消 when cancelled', async () => {
    const token = fakeToken();
    const started = Date.now();
    const run = runAiCommand('node -e "setTimeout(()=>{},10000)"', '', token);
    setTimeout(() => token.cancel(), 200);
    await expect(run).rejects.toThrow('已取消');
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('rejects at once when the token is already cancelled', async () => {
    const token = fakeToken();
    token.isCancellationRequested = true;
    await expect(runAiCommand('node -e "setTimeout(()=>{},10000)"', '', token)).rejects.toThrow(
      '已取消'
    );
  });
});
