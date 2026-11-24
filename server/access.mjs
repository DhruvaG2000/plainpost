import { scrypt, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, lstat, readFile, rename, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const options = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const passwordFile = 'access-password';
export const validPassword = password => typeof password === 'string'
  && password.length >= 16 && Buffer.byteLength(password) <= 256 && !/[\x00-\x1f\x7f]/.test(password);

export async function makePasswordVerifier(password) {
  if (!validPassword(password)) throw new Error('Use a Plainpost password of at least 16 characters and at most 256 bytes.');
  const salt = randomBytes(16);
  const digest = await derive(password, salt, 32, options);
  return 'scrypt-v1:' + salt.toString('hex') + ':' + digest.toString('hex');
}

export async function checkPassword(password, verifier) {
  if (!validPassword(password)) return false;
  const [, salt, expected] = verifier.split(':');
  const digest = await derive(password, Buffer.from(salt, 'hex'), 32, options);
  return timingSafeEqual(digest, Buffer.from(expected, 'hex'));
}

function requirePrivate(info, type, path) {
  const correctType = type === 'directory' ? info.isDirectory() : info.isFile();
  if (!correctType || (process.platform !== 'win32' && ((info.mode & 0o077) || info.uid !== process.getuid()))) {
    throw new Error(path + ' must be a private ' + type + ' owned by the Plainpost user.');
  }
}

export async function privateDirectory(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  requirePrivate(await lstat(dir), 'directory', dir);
}

export async function readPrivateFile(path, encoding) {
  requirePrivate(await lstat(path), 'file', path);
  return readFile(path, encoding);
}

export async function loadPasswordVerifier(dir) {
  const path = join(dir, passwordFile);
  let value;
  try { value = (await readPrivateFile(path, 'utf8')).trim(); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!/^scrypt-v1:[0-9a-f]{32}:[0-9a-f]{64}$/.test(value)) throw new Error('Invalid Plainpost password verifier. Set a new Plainpost password.');
  return value;
}

export async function storePasswordVerifier(dir, verifier) {
  await privateDirectory(dir);
  const temp = join(dir, '.' + passwordFile + '.' + randomBytes(12).toString('hex'));
  await writeFile(temp, verifier + '\n', { flag: 'wx', mode: 0o600 });
  try { await rename(temp, join(dir, passwordFile)); }
  catch (error) { await unlink(temp); throw error; }
}
