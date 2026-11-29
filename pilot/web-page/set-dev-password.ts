import { createReadStream, closeSync, openSync, writeSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { timingSafeEqual } from 'node:crypto';
import { devPasswordPath, provisionDevPassword } from './dev-password';

if (process.argv.length !== 2 || !process.stdin.isTTY) throw Error('DEV_PASSWORD_REQUIRES_INTERACTIVE_TERMINAL');
const fd = openSync('/dev/tty', 'r+');
const ttyState = spawnSync('/bin/stty', ['-g'], { stdio: [fd, 'pipe', 'ignore'], encoding: 'utf8' });
if (ttyState.status !== 0 || !ttyState.stdout.trim()) { closeSync(fd); throw Error('DEV_PASSWORD_TTY'); }
const restore = () => { spawnSync('/bin/stty', [ttyState.stdout.trim()], { stdio: [fd, 'ignore', 'ignore'] }); };
const abort = () => { restore(); process.exit(130); };
process.once('SIGINT', abort);
process.once('SIGTERM', abort);
let password: Buffer | undefined;
let repeat: Buffer | undefined;
const input = createReadStream('/dev/tty', { fd, autoClose: false });
const lines = createInterface({ input, terminal: false, crlfDelay: Infinity });
const line = lines[Symbol.asyncIterator]();
try {
  if (spawnSync('/bin/stty', ['-echo'], { stdio: [fd, 'ignore', 'ignore'] }).status !== 0) throw Error('DEV_PASSWORD_TTY');
  writeSync(fd, 'Локальный пароль (12–256 байт): ');
  const first = await line.next();
  if (first.done) throw Error('DEV_PASSWORD_INPUT');
  password = Buffer.from(first.value, 'utf8');
  writeSync(fd, '\nПовторите пароль: ');
  const second = await line.next();
  if (second.done) throw Error('DEV_PASSWORD_INPUT');
  repeat = Buffer.from(second.value, 'utf8');
  if (password.length !== repeat.length || !timingSafeEqual(password, repeat)) throw Error('DEV_PASSWORD_DIFFERENT');
  await provisionDevPassword(devPasswordPath(), password);
  writeSync(fd, '\nХеш локального пароля сохранён.\n');
} finally {
  password?.fill(0);
  repeat?.fill(0);
  restore();
  lines.close();
  input.destroy();
  closeSync(fd);
  process.removeListener('SIGINT', abort);
  process.removeListener('SIGTERM', abort);
}
