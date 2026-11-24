import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { stdin, stderr } from 'node:process';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { makePasswordVerifier, readPrivateFile, storePasswordVerifier } from '../server/access.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const envFile = resolve(root, '.env');
if (existsSync(envFile)) {
  await readPrivateFile(envFile);
  process.loadEnvFile(envFile);
}
if (!stdin.isTTY) throw new Error('Run this command in a terminal to enter the password privately.');

const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
const tty = createInterface({ input: stdin, output, terminal: true, historySize: 0 });
const cancel = new AbortController();
tty.on('SIGINT', () => cancel.abort());
async function prompt(label) {
  stderr.write(label);
  try { return await tty.question('', { signal: cancel.signal }); }
  finally { stderr.write('\n'); }
}

try {
  const password = await prompt('New Plainpost password (at least 16 characters): ');
  if (password !== await prompt('Re-enter Plainpost password: ')) throw new Error('Passwords did not match.');
  const verifier = await makePasswordVerifier(password);
  await storePasswordVerifier(resolve(root, process.env.DATA_DIR || 'data'), verifier);
  console.log('Plainpost password saved. Restart Plainpost to apply it.');
} catch (error) {
  console.error(cancel.signal.aborted ? 'Password setup cancelled.' : error.message);
  process.exitCode = 1;
} finally {
  tty.close();
}
