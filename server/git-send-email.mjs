import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addresses, AppError } from './mail.mjs';

// Independent integration with Git's CLI; no HackerMail source is incorporated.
function runGit(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, {
      ...options, timeout: 60000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
      windowsHide: true
    }, (error, stdout) => error ? reject(error) : resolve(stdout.trim()));
    child.stdin.on('error', () => {});
    child.stdin.end();
  });
}

export async function loadGitSendEmailConfig(env, { run = runGit } = {}) {
  if (env.GIT_SEND_EMAIL !== '1') return null;
  const get = async key => {
    try { return await run(['config', '--global', '--includes', '--get', key]); }
    catch (error) { if (error.code === 1) return ''; throw new Error('Could not read global Git send-email settings. Check Git is installed.'); }
  };
  let from = await get('sendemail.from');
  if (!from) {
    const email = await get('user.email'), name = await get('user.name');
    from = name ? `${name} <${email}>` : email;
  }
  const senders = addresses(from);
  if (senders.length !== 1) throw new Error('Set one sender in git config --global sendemail.from (or user.email).');
  return { from, email: senders[0].email };
}

export async function sendViaGit(config, raw, { run = runGit } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'plainpost-send-'));
  try {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SEND_EMAIL_NOTTY: '1', GIT_ASKPASS: '', SSH_ASKPASS: '' };
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[key];
    for (const [index, message] of (Array.isArray(raw) ? raw : [raw]).entries()) {
      const file = join(dir, String(index).padStart(4, '0') + '.eml');
      await writeFile(file, message, { mode: 0o600, flag: 'wx' });
      const headers = message.replaceAll('\r\n', '\n').split('\n\n', 1)[0].replace(/\n[ \t]+/g, ' ');
      const recipients = name => addresses(headers.match(new RegExp('^' + name + ': *(.*)$', 'mi'))?.[1] || '');
      const from = headers.match(/^From: *(.*)$/mi)?.[1] || '';
      const senders = addresses(from);
      if (senders.length !== 1 || senders[0].email !== config.email) throw new Error('Sender changed.');
      // Supply reviewed recipients explicitly: suppress-cc=all also suppresses
      // Cc headers, so promote those to CLI recipients before suppressing extras.
      await run([
        '-c', 'core.askPass=', '-c', 'sendemail.mailmap=false',
        'send-email', '--confirm=never', '--quiet',
        '--no-validate', '--no-annotate', '--no-format-patch', '--no-thread',
        '--no-to', '--no-cc', '--no-bcc', '--suppress-cc=all',
        '--no-signed-off-by-cc', '--suppress-from',
        // Git has no --no-to-cmd. A fixed no-op Git shell alias overrides it
        // without executing a configured recipient generator (also on Windows).
        '--to-cmd=git -c alias.plainpost-noop=!true plainpost-noop',
        '--no-header-cmd', '--no-to-cover', '--no-cc-cover',
        // Match the reviewed From spelling, or Git may insert a From line in
        // the body even when the underlying email address is unchanged.
        '--transfer-encoding=8bit', '--from=' + from,
        ...recipients('To').map(({ email }) => '--to=' + email),
        ...recipients('Cc').map(({ email }) => '--cc=' + email), file
      ], { cwd: dir, env });
    }
    // Only the reviewed headers choose recipients and threading, not Git defaults
    // or trailers in patch bodies. Authentication remains entirely with Git.
    return { ok: true };
  } catch {
    // Never expose Git output: it may contain credentials or message contents.
    throw new AppError('Could not confirm git send-email delivery. Check Git installation, global SMTP settings and noninteractive credentials on the host. Inspect Sent mail or the list before retrying; a series may have been partially sent.', 502);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
