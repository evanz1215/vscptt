// Live probe: log in, open one article by its id, read it to 100%, press LEFT, and print what PTT shows after.
// Usage: pnpm probe <board> <article id> [--kick] [--rounds N]
//   e.g. pnpm probe LoL M.1795596989.A.36A
// Reads PTT_USER / PTT_PASS from .env.local (git- and vsix-ignored). Log out of the extension first, or PTT asks
// about the duplicate login: the probe stops there unless --kick, which logs out your other sessions.
import { connectWs } from '../src/core/transport/wsTransport';
import { Terminal } from '../src/core/terminal/terminal';
import { waitFor } from '../src/core/queue/waitFor';
import { redactLine } from '../src/core/errors';
import { Keys } from '../src/core/keys';
import { aidFromId } from '../src/core/aid';
import { isMainMenu } from '../src/core/screens/prompts';
import { isBoardList } from '../src/core/screens/boardList';
import { parseArticlePage } from '../src/core/screens/article';

const args = process.argv.slice(2);
const kick = args.includes('--kick');
const roundsAt = args.indexOf('--rounds');
const rounds = roundsAt >= 0 ? Number(args[roundsAt + 1]) : 3;
const [board, id] = args.filter(
  (a, i) => !a.startsWith('--') && (roundsAt < 0 || i !== roundsAt + 1)
);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const term = new Terminal({ encoding: 'big5' });
const t0 = Date.now();
const secrets: string[] = [];
const screen = () => term.lines().map((x) => redactLine(x, secrets));
const show = (tag: string) => {
  const l = screen();
  console.log(`[${Date.now() - t0}ms] ${tag}\n  0| ${l[0]}\n 23| ${l[23]}`);
};
const dump = () => console.log(screen().join('\n'));
const has = (text: string) => term.lines().join('').includes(text);
const until = <T>(p: (l: string[]) => T, d: string, ms = 10000) =>
  waitFor(term, (t) => p(t.lines()), { timeoutMs: ms, description: d });

async function main() {
  const aid = id ? aidFromId(id as never) : undefined;
  if (!board || !aid)
    throw new Error('usage: pnpm probe <board> <article id like M.1795596989.A.36A>');
  const user = process.env.PTT_USER;
  const pass = process.env.PTT_PASS;
  if (!user || !pass) throw new Error('set PTT_USER and PTT_PASS in .env.local');
  secrets.push(user);

  const tr = await connectWs();
  try {
    tr.onData((d) => void term.write(d));
    await until((l) => l.join('').includes('guest'), 'login prompt');
    term.setEncoding('utf-8'); // the comma after the username switches the gateway to UTF-8
    tr.send(`${user},\r`);
    await until((l) => l.join('').includes('密碼'), 'password prompt');
    tr.send(`${pass}\r`);
    for (let i = 0; i < 10; i++) {
      await sleep(2000);
      if (isMainMenu(term.lines())) break;
      if (has('重複登入')) {
        if (!kick) {
          dump();
          throw new Error('duplicate login prompt: log out elsewhere, or pass --kick');
        }
        tr.send('y\r');
        continue;
      }
      tr.send(Keys.SPACE);
    }
    show('menu');

    tr.send('s');
    await sleep(500);
    tr.send(`${board}\r`);
    for (let i = 0; i < 5 && !isBoardList(term.lines()); i++) {
      await sleep(1500);
      if (!isBoardList(term.lines())) tr.send(Keys.SPACE); // the board's entry notice
    }
    show('board');

    tr.send('#');
    await sleep(300);
    tr.send(`${aid.slice(1)}\r`); // the prompt already shows the '#'
    await sleep(1500);
    if (has('找不到這個文章代碼')) {
      dump();
      throw new Error(`article ${id} (${aid}) not found on ${board}: deleted, or the wrong board`);
    }

    for (let round = 1; round <= rounds; round++) {
      tr.send(Keys.RIGHT);
      let page = await until(parseArticlePage, 'article');
      console.log(`round ${round}`, page.status);
      while (page.status.percent < 100) {
        const before = page.status;
        tr.send(Keys.PGDN);
        page = await until(
          (l) => {
            const next = parseArticlePage(l);
            return next && (next.status.to > before.to || next.status.from > before.from)
              ? next
              : false;
          },
          'next page',
          3000
        );
        console.log('  page', page.status);
      }
      tr.send(Keys.LEFT);
      for (const ms of [100, 300, 700, 1500, 3000]) {
        await sleep(ms);
        show(`round ${round} after LEFT +${ms}`);
      }
      if (!isBoardList(term.lines())) {
        console.log('NOT back on the list; full screen:');
        dump();
        process.exitCode = 2;
        break;
      }
    }
  } finally {
    tr.close();
  }
}

main().catch((e: Error) => {
  console.error('ERR', e.message);
  show('at error');
  process.exitCode = 1;
});
