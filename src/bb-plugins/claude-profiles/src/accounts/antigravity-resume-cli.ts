import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { ResumeTranslator } from './antigravity-resume.ts';

const newline = 10;

/** Hands over whole lines until `settled`, then pipes the remaining bytes untouched. */
function relay(source: Readable, target: Writable, onLine: (line: string) => void, settled: () => boolean) {
  const endTarget = target !== process.stdout;
  let pending = Buffer.alloc(0);
  const onEnd = () => {
    if (pending.length) target.write(pending);
    if (endTarget) target.end();
  };
  const onData = (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    for (let end = pending.indexOf(newline); end >= 0 && !settled(); end = pending.indexOf(newline)) {
      const line = pending.subarray(0, end).toString('utf8');
      pending = pending.subarray(end + 1);
      onLine(line);
    }
    if (!settled()) return;
    source.off('data', onData);
    source.off('end', onEnd);
    if (pending.length) target.write(pending);
    source.pipe(target, { end: endTarget });
  };
  source.on('data', onData);
  source.on('end', onEnd);
}

const args = process.argv.slice(2);
const translates = args[0] === 'acp' && !args.includes('--login');
const agy = spawn('agy', args, { stdio: [translates ? 'pipe' : 'inherit', translates ? 'pipe' : 'inherit', 'inherit'] });

const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
for (const signal of signals) process.on(signal, () => agy.kill(signal));
agy.on('error', error => {
  console.error(`agy-bb: ${error.message}`);
  process.exit(127);
});
// BB keeps stdin open after agy dies, so the process has to end itself.
agy.on('close', (code, signal) =>
  process.stdout.write('', () => {
    if (!signal) process.exit(code ?? 1);
    for (const name of signals) process.removeAllListeners(name);
    process.kill(process.pid, signal);
  }),
);

if (agy.stdin && agy.stdout) {
  const { stdin, stdout } = agy;
  stdin.on('error', () => {}); // agy closed first; its 'close' event reports why
  process.stdout.on('error', () => agy.kill('SIGTERM'));
  const translator = new ResumeTranslator();
  relay(
    process.stdin,
    stdin,
    line => {
      const routed = translator.request(line);
      (routed.to === 'agy' ? stdin : process.stdout).write(`${routed.line}\n`);
    },
    () => translator.requestsSettled,
  );
  relay(stdout, process.stdout, line => process.stdout.write(`${translator.response(line)}\n`), () => translator.responsesSettled);
}
