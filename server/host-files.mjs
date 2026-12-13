import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, opendir, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { AppError, headerValue } from './mail.mjs';
import { plainMime } from './lore.mjs';
import { hasPatch, seriesSequence } from './patch-series.mjs';

export function hostPath(value) {
  if (typeof value === 'string' && !value.includes('\0')) {
    if (value === '~') return homedir();
    if (value.startsWith('~/')) return join(homedir(), value.slice(2));
    if (isAbsolute(value)) return value;
  }
  throw new AppError('Enter an absolute path on the Plainpost host.');
}

export async function browseDirectories(value) {
  const path = await realpath(value === undefined ? homedir() : hostPath(value)).catch(() => '');
  if (!path) throw new AppError('Could not open that directory on the Plainpost host.');
  const directories = [];
  let limited = false;
  try {
    for await (const entry of await opendir(path)) {
      if (!entry.isDirectory()) continue;
      if (directories.length === 1000) { limited = true; break; }
      directories.push({ name: entry.name, path: join(path, entry.name) });
    }
  } catch { throw new AppError('Could not open that directory on the Plainpost host.'); }
  // shortcut: list at most 1,000 folders; add pagination if direct path entry is insufficient.
  directories.sort((a, b) => a.name.localeCompare(b.name));
  return { path, parent: dirname(path), directories, limited };
}

function run(command, args, { cwd, input, maxBuffer, timeout }) {
  const env = {
    PATH: process.env.PATH, HOME: tmpdir(), LC_ALL: 'C.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0'
  };
  if (input) Object.assign(env, { HOME: cwd, XDG_CACHE_HOME: cwd, XDG_DATA_HOME: cwd, XDG_CONFIG_HOME: cwd, GIT_CEILING_DIRECTORIES: dirname(cwd) });
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { cwd, env, maxBuffer, timeout, killSignal: 'SIGKILL', encoding: 'buffer' },
      (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr: stderr.toString('utf8') }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

async function prepareMailbox(input) {
  const cwd = await mkdtemp(join(tmpdir(), 'plainpost-b4-'));
  try {
    const { stdout, stderr } = await run('b4', ['--offline-mode', 'am', '-m', '-', '-o', '-'], {
      cwd, input, maxBuffer: 24 * 1024 * 1024, timeout: 30000
    });
    const notes = stderr.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim().slice(-4000);
    const envelope = /^From git@z Thu Jan  1 00:00:00 1970\r?\n/gm;
    const text = stdout.toString('latin1'), parts = text.split(envelope);
    if (parts[0] !== '' || parts.length < 2 || /thread incomplete|series incomplete/i.test(notes)) {
      return { notes, warning: 'b4 did not produce a complete patch series.' };
    }
    const orders = parts.slice(1).map(part => {
      const mail = plainMime(Buffer.from(part, 'latin1'));
      const subject = headerValue(mail.headers, 'subject');
      if (!subject || !headerValue(mail.headers, 'from') || !mail.bodies.some(hasPatch)) throw new Error('Invalid patch mailbox');
      return seriesSequence(subject);
    });
    if (!orders.every((order, i) => order ? order.number === i + 1 && order.total === orders.length : orders.length === 1)) {
      return { notes, warning: 'b4 did not produce a complete patch series.' };
    }
    return { mailbox: stdout, notes };
  } catch (error) {
    const notes = error.stderr?.toString('utf8').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim().slice(-4000);
    return { notes, warning: error.code === 'ENOENT' ? 'b4 is not installed on the Plainpost host.' : 'b4 could not prepare an apply mailbox.' };
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

const openDirectory = path => open(path, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY);
// Resolve each write from a held Linux directory descriptor, even if a path is replaced concurrently.
const inside = (dir, name) => `/proc/self/fd/${dir.fd}/${name}`;

export async function saveLoreThread(value, entry) {
  const path = hostPath(value);
  let checkout;
  try {
    const { stdout } = await run('git', ['rev-parse', '--show-toplevel'], { cwd: path, maxBuffer: 16384, timeout: 5000 });
    checkout = await realpath(stdout.toString('utf8').replace(/\n$/, ''));
  } catch { throw new AppError('Choose a directory inside a Git worktree.'); }
  const subject = entry.thread.messages.find(message => !/^(?:re|fwd):/i.test(message.subject))?.subject || entry.thread.messages[0].subject;
  const name = subject.normalize('NFKD').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '').slice(0, 120) || 'lore-thread';
  const relative = `patches/${name}`;
  let root, patches, destination;
  try {
    root = await openDirectory(checkout);
    await mkdir(inside(root, 'patches'), { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    patches = await openDirectory(inside(root, 'patches'));
    await mkdir(inside(patches, name), { mode: 0o700 }).catch(error => {
      if (error.code === 'EEXIST') throw new AppError(`Already exists: ${relative}. Choose another checkout.`, 409);
      throw error;
    });
    destination = await openDirectory(inside(patches, name));
    await writeNew(inside(destination, 'thread.mbox'), entry.mbox);
    let prepared;
    try {
      prepared = await prepareMailbox(entry.mbox);
      if (prepared.mailbox) await writeNew(inside(destination, 'series.mbx'), prepared.mailbox);
    } catch { prepared = { warning: 'Could not save the prepared mailbox.' }; }
    return { checkout, archive: `${relative}/thread.mbox`, notes: prepared.notes, warning: prepared.warning,
      ...(prepared.mailbox ? { command: `git am ${relative}/series.mbx` } : {}) };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('Could not save the thread. Check that patches/ is a writable directory, not a symlink.');
  } finally {
    await Promise.all([destination, patches, root].map(dir => dir?.close()));
  }
}

async function writeNew(path, data) {
  const file = await open(path, 'wx', 0o600);
  try { await file.writeFile(data); }
  catch (error) { await unlink(path); throw error; }
  finally { await file.close(); }
}
