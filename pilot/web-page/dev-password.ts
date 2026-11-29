import * as crypto from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const devPasswordPath = () => join(homedir(), '.zarya-local-dev', 'owner-argon2id-v1.json');
export const DEV_PASSWORD_BYTES = 256;
const options = { memory: 65_536, passes: 3, parallelism: 1, tagLength: 32 } as const;
const budget = 5, windowMs = 60_000;
const format = 'zarya.local-owner.argon2id/v1';
type Verifier = { format: typeof format; salt: string; hash: string };

// The pilot runtime provides Argon2, whose declaration is absent from our locked Node types.
type Argon2 = (algorithm: 'argon2id', params: typeof options & { message: Uint8Array; nonce: Uint8Array },
  callback: (error: Error | null, key: Buffer) => void) => void;
const { argon2 } = crypto as typeof crypto & { argon2?: Argon2 };

function digest(message: Uint8Array, nonce: Uint8Array): Promise<Buffer> {
  if (!argon2) throw Error('DEV_PASSWORD_RUNTIME');
  return new Promise((resolve, reject) => argon2('argon2id', { ...options, message, nonce }, (error, key) => {
    if (error) reject(error);
    else resolve(key);
  }));
}

function safeDirectory(file: string, create = false) {
  const dir = dirname(file);
  if (create) {
    try { mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o700 || realpathSync(dir) !== dir) {
    throw Error('DEV_PASSWORD_DIRECTORY');
  }
}

export async function provisionDevPassword(file: string, password: Uint8Array) {
  if (password.byteLength < 12 || password.byteLength > DEV_PASSWORD_BYTES) throw Error('DEV_PASSWORD_LENGTH');
  safeDirectory(file, true);
  const salt = crypto.randomBytes(16);
  const hash = await digest(password, salt);
  const verifier: Verifier = { format, salt: salt.toString('hex'), hash: hash.toString('hex') };
  try {
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, JSON.stringify(verifier) + '\n'); }
    finally { closeSync(fd); }
  } finally { hash.fill(0); }
}

function loadVerifier(file: string): Verifier | null {
  let fd: number;
  try {
    safeDirectory(file);
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || stat.size > 512) {
      throw Error('DEV_PASSWORD_FILE');
    }
    const bytes = Buffer.alloc(513);
    const count = readSync(fd, bytes);
    if (count !== stat.size) throw Error('DEV_PASSWORD_FILE');
    const value = JSON.parse(bytes.toString('utf8', 0, count));
    if (value?.format !== format || Object.keys(value).length !== 3
      || typeof value.salt !== 'string' || !/^[a-f0-9]{32}$/.test(value.salt)
      || typeof value.hash !== 'string' || !/^[a-f0-9]{64}$/.test(value.hash)) throw Error('DEV_PASSWORD_FORMAT');
    return value;
  } finally { closeSync(fd); }
}

export type DevPasswordResult = 'ok' | 'denied' | 'limited' | 'unconfigured';

export function createDevPasswordGate(file: string, now = Date.now) {
  let inFlight = false;
  let failures = 0;
  let until = 0;
  return async (password: Uint8Array): Promise<DevPasswordResult> => {
    const time = now();
    if (inFlight) return 'limited';
    if (time >= until) { failures = 0; until = time + windowMs; }
    if (failures >= budget) return 'limited';
    inFlight = true;
    try {
      const stored = loadVerifier(file);
      if (!stored) return 'unconfigured';
      if (password.byteLength >= 12 && password.byteLength <= DEV_PASSWORD_BYTES) {
        const key = await digest(password, Buffer.from(stored.salt, 'hex'));
        const same = crypto.timingSafeEqual(key, Buffer.from(stored.hash, 'hex'));
        key.fill(0);
        if (same) { failures = 0; return 'ok'; }
      }
      failures++;
      return 'denied';
    } finally { inFlight = false; }
  };
}
