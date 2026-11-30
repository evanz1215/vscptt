// shell:true because npm-installed CLIs are .cmd files on Windows; the command string only comes from user-scope settings, and the article goes through stdin, never the shell.
import { spawn } from 'node:child_process';
import type { Article } from '../core/models';

export type SummaryMode = 'article' | 'pushes' | 'all';

const TASKS: Record<SummaryMode, string> = {
  article: '請總結這篇 PTT 文章的重點。',
  pushes: '請整理這篇 PTT 文章推文的風向、正反意見與大致比例。',
  all: '請總結這篇 PTT 文章的重點，並整理推文的風向、正反意見與大致比例。',
};

export function buildPrompt(article: Article, mode: SummaryMode): string {
  const parts = [
    `${TASKS[mode]}用繁體中文、Markdown 格式、條列重點回答。`,
    `標題：${article.title}\n作者：${article.author}\n看板：${article.board}`,
  ];
  if (mode !== 'pushes') parts.push(`內文：\n${article.bodyLines.join('\n')}`);
  if (mode !== 'article') {
    parts.push(
      `推文：\n${article.pushes.map((p) => `${p.kind} ${p.userId}: ${p.content}`).join('\n')}`
    );
  }
  return parts.join('\n\n');
}

export const AI_MODELS = ['haiku', 'sonnet', 'opus', 'default'] as const;
export type AiModel = (typeof AI_MODELS)[number];

/** Adds `--model` when the command runs Claude Code and does not pick a model itself; other CLIs are left alone. */
export function withModel(command: string, model: AiModel): string {
  const first = command.startsWith('"')
    ? command.slice(1, command.indexOf('"', 1))
    : command.split(/\s/)[0]!;
  const isClaude = /(^|[\\/])claude(\.exe|\.cmd)?$/i.test(first);
  return model === 'default' || !isClaude || /(^|\s)--model(\s|=|$)/.test(command)
    ? command
    : `${command} --model ${model}`;
}

export interface CancelToken {
  isCancellationRequested: boolean;
  onCancellationRequested(listener: () => void): { dispose(): void };
}

/** Runs the user's AI command with `input` on stdin and resolves with what it printed. */
export function runAiCommand(command: string, input: string, token?: CancelToken): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { shell: true, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let done = false;
    const sub = token?.onCancellationRequested(cancel);
    function settle(err: Error | undefined, value = ''): void {
      if (done) return;
      done = true;
      sub?.dispose();
      if (err) reject(err);
      else resolve(value);
    }
    function cancel(): void {
      // shortcut: on Windows with shell:true this only kills cmd.exe, the CLI may keep running; switch to taskkill /T if that bites.
      child.kill();
      settle(new Error('已取消'));
    }
    child.stdout.setEncoding('utf8').on('data', (s: string) => (stdout += s));
    child.stderr.setEncoding('utf8').on('data', (s: string) => (stderr += s));
    child.on('error', (err) => settle(err));
    child.on('close', (code) => {
      const tail = stderr.slice(-300).trim();
      if (code === 0 && stdout.trim()) settle(undefined, stdout);
      else if (code === 0) settle(new Error(`AI 指令沒有輸出（結束碼 0）：${tail}`));
      else settle(new Error(`AI 指令失敗（結束碼 ${code}）：${tail}`));
    });
    // EPIPE when the command exits before reading everything; 'close' reports the real outcome.
    child.stdin.on('error', () => {});
    child.stdin.end(input, 'utf8');
    if (token?.isCancellationRequested) cancel();
  });
}
