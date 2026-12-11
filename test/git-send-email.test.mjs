import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadGitSendEmailConfig, sendViaGit } from '../server/git-send-email.mjs';
import { buildRawMail } from '../server/mail.mjs';

const sender = { from: 'Patch Author <author@example.org>', email: 'author@example.org' };
const message = buildRawMail({
  to: 'list@example.org', cc: 'Reviewer <reviewer@example.org>, author@example.org',
  subject: '[PATCH] preserve bytes', body: 'Café\n\n+\tnew  \nSigned-off-by: Other <other@example.org>\n',
  inReplyTo: '<root@example.org>', references: '<root@example.org>'
}, sender.from);

test('send-only config is opt-in, reads only global identity and never loads SMTP credentials', async () => {
  const calls = [];
  const run = async args => {
    calls.push(args);
    return sender.from;
  };
  assert.equal(await loadGitSendEmailConfig({}, { run }), null);
  assert.deepEqual(calls, []);
  assert.deepEqual(await loadGitSendEmailConfig({ GIT_SEND_EMAIL: '1' }, { run }), sender);
  assert.deepEqual(calls, [['config', '--global', '--includes', '--get', 'sendemail.from']]);
  const fallback = async args => {
    const key = args.at(-1);
    if (key === 'sendemail.from') throw Object.assign(new Error(), { code: 1 });
    return key === 'user.email' ? sender.email : 'Patch Author';
  };
  assert.deepEqual(await loadGitSendEmailConfig({ GIT_SEND_EMAIL: '1' }, { run: fallback }), sender);
  for (const from of ['', 'a@example.org, b@example.org', 'a@example.org\nBcc: victim@example.org']) {
    await assert.rejects(loadGitSendEmailConfig({ GIT_SEND_EMAIL: '1' }, { run: async () => from }));
  }
  await assert.rejects(loadGitSendEmailConfig({ GIT_SEND_EMAIL: '1' }, { run: async () => { throw new Error('secret'); } }), /Check Git/);
});

test('Git receives exact private message files, reviewed recipients and noninteractive safety flags; files are removed', async () => {
  let directory, calls = 0;
  await sendViaGit(sender, [message, message], { run: async (args, options) => {
    directory = options.cwd;
    const path = args.at(-1);
    assert.equal(await readFile(path, 'utf8'), message);
    if (process.platform !== 'win32') {
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      assert.equal((await stat(directory)).mode & 0o777, 0o700);
    }
    for (const flag of ['--confirm=never', '--no-thread', '--no-to', '--no-cc', '--no-bcc', '--no-header-cmd', 'sendemail.mailmap=false', '--suppress-cc=all', '--transfer-encoding=8bit', '--to=list@example.org', '--cc=reviewer@example.org', '--cc=author@example.org']) assert.ok(args.includes(flag), flag);
    assert.ok(!args.some(arg => arg.includes('other@example.org')));
    assert.equal(options.env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(options.env.GIT_SEND_EMAIL_NOTTY, '1');
    assert.equal(options.env.GIT_DIR, undefined);
    assert.equal(options.env.GIT_WORK_TREE, undefined);
    calls++;
  } });
  assert.equal(calls, 2);
  await assert.rejects(stat(directory), { code: 'ENOENT' });
});

test('uncertain/partial Git failures stop the series, hide output and clean temporary messages', async () => {
  let calls = 0, directory;
  await assert.rejects(sendViaGit(sender, [message, message, message], { run: async (args, options) => {
    directory = options.cwd;
    if (++calls === 2) throw new Error('SMTP password=secret and private message');
  } }), error => error.status === 502 && /partially sent/.test(error.message) && !/password=secret/.test(error.message));
  assert.equal(calls, 2);
  await assert.rejects(stat(directory), { code: 'ENOENT' });
});

const exec = promisify(execFile);
let gitSendEmailAvailable = false;
if (process.platform !== 'win32') {
  try { gitSendEmailAvailable = /--smtp-server/.test((await exec('git', ['send-email', '-h'])).stdout); }
  catch (error) { gitSendEmailAvailable = /--smtp-server/.test(error.stdout || ''); }
}
test('real git send-email preserves patch bytes/threading and overrides unreviewed recipient settings', { skip: !gitSendEmailAvailable }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'plainpost-git-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, 'received.eml'), envelope = join(dir, 'envelope');
  const sendmail = join(dir, 'sendmail');
  await writeFile(sendmail, `#!/bin/sh\nprintf '%s\\n' "$@" > '${envelope}'\ncat > '${output}'\n`, { mode: 0o700 });
  const config = join(dir, 'gitconfig');
  await writeFile(config, `[sendemail]\n smtpServer = ${sendmail}\n from = ignored@example.org\n to = extra@example.org\n cc = extra-cc@example.org\n bcc = hidden@example.org\n toCmd = echo generated@example.org\n ccCmd = echo generated-cc@example.org\n headerCmd = echo Bcc: generated-bcc@example.org\n thread = true\n signedOffCc = true\n suppressFrom = false\n`, { mode: 0o600 });
  const saved = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.GIT_CONFIG_GLOBAL = config;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  const globalConfig = join(dir, 'global-gitconfig');
  await writeFile(globalConfig, `[include]\n path = ${config}\n`, { mode: 0o600 });
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  assert.deepEqual(await loadGitSendEmailConfig({ GIT_SEND_EMAIL: '1' }), {
    from: 'ignored@example.org', email: 'ignored@example.org'
  });
  for (const from of [sender.from, 'René Author <author@example.org>', '"Author, Patch" <author@example.org>']) {
    const raw = buildRawMail({
      to: 'list@example.org', cc: 'reviewer@example.org, author@example.org',
      subject: '[PATCH] preserve bytes', body: 'Café\n\n+\tnew  \nSigned-off-by: Other <other@example.org>\n',
      inReplyTo: '<root@example.org>', references: '<root@example.org>'
    }, from);
    await sendViaGit({ ...sender, from }, raw);
    const received = (await readFile(output, 'utf8')).replaceAll('\r\n', '\n');
    assert.equal(received.split('\n\n').slice(1).join('\n\n'), raw.replaceAll('\r\n', '\n').split('\n\n').slice(1).join('\n\n'));
    for (const name of ['Message-ID', 'In-Reply-To', 'References']) {
      assert.equal(received.match(new RegExp('^' + name + ': (.*)$', 'm'))?.[1], raw.match(new RegExp('^' + name + ': (.*)\\r$', 'm'))?.[1]);
    }
    const recipients = await readFile(envelope, 'utf8');
    for (const email of ['list@example.org', 'reviewer@example.org', 'author@example.org']) assert.ok(recipients.includes(email));
    assert.doesNotMatch(recipients + received.split('\n\n')[0], /extra|hidden|generated|other@example.org/);
  }
});
