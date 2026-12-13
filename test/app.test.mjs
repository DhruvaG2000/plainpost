import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { gzipSync } from 'node:zlib';
import { loadPasswordVerifier, makePasswordVerifier, storePasswordVerifier } from '../server/access.mjs';
import { Vault } from '../server/vault.mjs';
import { createApp } from '../server/app.mjs';
import { Gmail, GMAIL_SCOPE } from '../server/gmail.mjs';
import { toMbox } from '../server/mail.mjs';
import { loadB4RelayConfig } from '../server/b4-relay.mjs';

const password = 'a test password specific to plainpost';
const passwordVerifier = await makePasswordVerifier(password);

async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'plainpost-test-'));
  const vault = await new Vault(dir).init();
  const config = { appUrl: '', clientId: '', clientSecret: '', passwordVerifier, ...options.config };
  const server = await createApp(config, vault, { mailConfigLoader: async () => ({ configured: false, path: '/test/home/mail.conf' }), ...options });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  config.appUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections(); await new Promise(r => server.close(r));
    if (!resolve(dir).startsWith(resolve(tmpdir()) + sep) || !dir.includes('plainpost-test-')) throw new Error('Unsafe test cleanup path.');
    await rm(dir, { recursive: true });
  });
  let cookie = '', csrf = '';
  async function request(path, { method = 'GET', body, headers = {}, redirect = 'follow' } = {}) {
    const response = await fetch(config.appUrl + path, { method, redirect, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(method !== 'GET' ? { Origin: config.appUrl, 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
    return response;
  }
  async function status() { const data = await (await request('/api/status')).json(); csrf = data.csrf; return data; }
  async function demo() { await status(); const response = await request('/api/demo', { method: 'POST', body: {} }); assert.equal(response.status, 200); await status(); }
  async function unlock() {
    await status();
    assert.equal((await request('/api/unlock', { method: 'POST', body: { password } })).status, 200);
    return status();
  }
  return { dir, vault, config, request, status, demo, unlock, get cookie() { return cookie; } };
}

test('static app loads with strict CSP, no secrets or directory traversal exposed', async t => {
  const f = await fixture(t);
  const response = await f.request('/');
  assert.equal(response.status, 200); assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(await response.text(), /Plainpost/);
  for (const path of ['/data/key', '/.env', '/server/app.mjs', '/missing']) assert.equal((await f.request(path)).status, 404);
  assert.equal((await f.request('/api/threads')).status, 401);
  const status = await f.status();
  assert.equal(status.configured, false);
  assert.equal(status.b4Relay, false);
  assert.equal(status.gitSendEmail, false);
  assert.equal(status.access, 'locked');
  assert.equal((await f.request('/api/connect/b4', { method: 'POST', body: {} })).status, 403);
  assert.equal((await f.request('/api/connect/git', { method: 'POST', body: {} })).status, 403);
  await f.unlock();
  assert.equal((await f.request('/api/connect/b4', { method: 'POST', body: {} })).status, 400);
  assert.equal((await f.request('/api/connect/git', { method: 'POST', body: {} })).status, 400);
  assert.match((await f.request('/auth/start', { redirect: 'manual' })).headers.get('location'), /setup_required/);
});

test('public lore digest bounds requests and groups cross-posts and replies across feeds', async t => {
  const calls = [];
  const entry = (list, id, date, title, parent = '') => `<entry>
    <title>${title}</title><updated>2026-01-01T00:${date}:00Z</updated><author><name>A &amp; B</name></author>
    <link href="https://lore.kernel.org/${list}/${id}@example.org/"/>
    ${parent && `<thr:in-reply-to href="https://lore.kernel.org/${list}/${parent}@example.org/"/>`}
    <content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">Ignore the message body</div></content>
  </entry>`;
  const feed = entries => `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:thr="http://purl.org/syndication/thread/1.0">${entries}</feed>`;
  const f = await fixture(t, { config: { demoOnly: true }, fetcher: async (url, options) => {
    calls.push(url);
    assert.equal(options.redirect, 'error');
    const list = new URL(url).pathname.split('/')[1];
    if (list === 'slow') return new Response(null, { status: 503 });
    if (list === 'bad') return new Response(`<!DOCTYPE feed>${feed('')}`);
    if (list === 'large') return new Response('x'.repeat(2 * 1024 * 1024 + 1));
    if (list === 'one') return new Response(feed(
      entry('one', 'first', '01', '[RFC PATCH] Fix &lt;foo&gt;', 'outside') +
      entry('one', 'other', '02', 'A question')
    ));
    return new Response(feed(
      entry('two', 'first', '01', '[RFC PATCH] Fix &lt;foo&gt;', 'outside') +
      entry('two', 'second', '04', 'Re: [RFC PATCH] Fix &lt;foo&gt;', 'outside')
    ));
  } });
  assert.equal((await f.status()).access, 'demo-only');
  const post = (lists, headers) => f.request('/api/lore/digest', { method: 'POST', body: { lists }, headers });
  assert.equal((await post(['one'], { 'X-CSRF-Token': '' })).status, 403);
  for (const lists of [[], Array(9).fill('one'), ['../one'], ['https://elsewhere.example'], [null]]) {
    assert.equal((await post(lists)).status, 400);
  }
  assert.deepEqual(calls, []);
  const response = await post(['one', 'two', 'one', 'slow', 'bad', 'large']);
  assert.equal(response.status, 200);
  const digest = await response.json();
  assert.deepEqual(calls, ['one', 'two', 'slow', 'bad', 'large'].map(list => `https://lore.kernel.org/${list}/new.atom`));
  assert.deepEqual(digest.coverage, [
    { list: 'one', count: 2, oldest: Date.parse('2026-01-01T00:01Z'), newest: Date.parse('2026-01-01T00:02Z') },
    { list: 'two', count: 2, oldest: Date.parse('2026-01-01T00:01Z'), newest: Date.parse('2026-01-01T00:04Z') },
    { list: 'slow', error: 'Lore returned HTTP 503.' },
    { list: 'bad', error: 'Could not read the Atom feed from lore.' },
    { list: 'large', error: 'Feed exceeds 2 MiB.' }
  ]);
  assert.deepEqual(digest.threads[0], {
    subject: '[RFC PATCH] Fix <foo>', author: 'A & B', url: 'https://lore.kernel.org/all/first%40example.org/',
    date: Date.parse('2026-01-01T00:04Z'), count: 2, lists: ['one', 'two'], patch: true
  });
  assert.equal(digest.threads[1].subject, 'A question');
  assert.equal(digest.threads[1].patch, false);
  assert.doesNotMatch(JSON.stringify(digest), /Ignore the message body/);
});

test('home IMAP connection protects secrets, verifies login, tracks replacement draft IDs and account changes', async t => {
  let mail = { configured: true, path: '/home/test/.config/plainpost/mail.conf', email: 'kernel@gmail.com', from: 'Kernel Hacker <kernel@gmail.com>', imap: { auth: { pass: 'secret-password' } } };
  let verified = 0, sent = 0;
  const f = await fixture(t, { mailConfigLoader: async () => mail, imapFactory: () => ({
    from: mail.from, async verify() { verified++; }, async list() { return { threads: [] }; },
    async saveDraft(raw, thread, id) { assert.match(raw, /From: "Kernel Hacker" <kernel@gmail.com>/); assert.equal(id, 'old-draft'); return { id: 'new-draft' }; },
    async sendDraft(id) { assert.equal(id, 'new-draft'); sent++; return { ok: true }; }
  }) });
  const status = await f.unlock(); assert.equal(status.mail.configured, true); assert.doesNotMatch(JSON.stringify(status), /secret-password|auth/);
  assert.equal((await f.request('/api/connect/imap', { method: 'POST', body: {}, headers: { 'X-CSRF-Token': '' } })).status, 403);
  assert.equal(verified, 0);
  assert.equal((await f.request('/api/connect/imap', { method: 'POST', body: {} })).status, 200);
  assert.equal(verified, 1); assert.equal((await f.status()).provider, 'imap');
  const input = { to: 'list@kernel.org', subject: 'patch', body: 'text', draftId: 'old-draft', sendKey: 'imap-send-request-key' };
  assert.equal((await f.request('/api/send', { method: 'POST', body: input })).status, 200);
  assert.equal((await f.request('/api/send', { method: 'POST', body: input })).status, 200); assert.equal(sent, 1);
  mail = { ...mail, email: 'other@gmail.com' };
  assert.equal((await f.status()).connected, false);
  assert.equal((await f.request('/api/threads')).status, 401);
});
test('b4 relay config requires an HTTPS endpoint and a single sender', () => {
  assert.equal(loadB4RelayConfig({}), null);
  const env = { B4_RELAY_URL: 'https://relay.example.org/_b4_submit', B4_RELAY_FROM: 'Patch Author <author@example.org>' };
  assert.deepEqual(loadB4RelayConfig(env), {
    endpoint: env.B4_RELAY_URL, from: env.B4_RELAY_FROM, email: 'author@example.org', patatt: 'patatt'
  });
  assert.throws(() => loadB4RelayConfig({ ...env, B4_RELAY_URL: 'http://relay.example.org' }), /HTTPS/);
  assert.throws(() => loadB4RelayConfig({ ...env, B4_RELAY_FROM: 'a@example.org, b@example.org' }), /one verified email/);
});

test('Git send-only gates private access, preserves lore, deduplicates replies and blocks mailbox APIs', async t => {
  const gitSendEmail = { from: 'Patch Author <author@example.org>', email: 'author@example.org' };
  const sent = [];
  const f = await fixture(t, { config: { gitSendEmail }, gitSender: async (settings, raw) => {
    assert.equal(settings, gitSendEmail);
    sent.push(raw);
    return { ok: true };
  }, fetcher: async () => new Response(gzipSync(toMbox([
    'From: Other <other@example.org>\nTo: list@example.org\nSubject: Thread\nMessage-ID: <root@example.org>\n\nPublic thread\n'
  ]))) });
  const post = (path, body = {}, headers) => f.request(path, { method: 'POST', body, headers });
  assert.equal((await f.status()).gitSendEmail, false);
  assert.equal((await post('/api/connect/git')).status, 403);
  const archive = await (await post('/api/lore/import', { url: 'https://lore.kernel.org/lkml/root@example.org/' })).json();
  assert.equal((await f.unlock()).gitSendEmail, true);
  assert.equal((await post('/api/connect/git', {}, { 'X-CSRF-Token': '' })).status, 403);
  assert.equal((await post('/api/connect/git')).status, 200);
  const status = await f.status();
  assert.equal(status.provider, 'git');
  assert.equal(status.from, gitSendEmail.from);
  assert.equal(sent.length, 0); // Connecting never sends an authentication probe.
  assert.equal((await f.request('/api/lore/threads/' + archive.id + '/mbox')).status, 200);
  for (const path of ['/api/labels', '/api/threads', '/api/drafts']) assert.equal((await f.request(path)).status, 405);
  assert.equal((await post('/api/drafts')).status, 405);
  const input = { to: 'list@example.org', cc: 'reviewer@example.org', subject: 'Re: Thread',
    body: 'Café\n+\tpatch  \n', inReplyTo: '<root@example.org>', references: '<root@example.org>', sendKey: 'git-send-only-reply-1' };
  for (const extra of [{ bcc: 'private@example.org' }, { draftId: 'gmail-draft' }]) assert.equal((await post('/api/send', { ...input, ...extra })).status, 400);
  const result = await Promise.all([post('/api/send', input), post('/api/send', input)]);
  assert.deepEqual(result.map(response => response.status), [200, 200]);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /From: "Patch Author" <author@example.org>/);
  assert.match(sent[0], /In-Reply-To: <root@example.org>/);
  assert.ok(sent[0].endsWith('Café\r\n+\tpatch  \r\n'));
  assert.equal((await post('/api/send', { ...input, body: 'changed' })).status, 409);
  await post('/api/lock'); await f.status();
  assert.equal((await post('/api/send', { ...input, sendKey: 'git-send-only-reply-2' })).status, 401);
  assert.equal((await f.unlock()).provider, 'git');
  f.config.gitSendEmail = { ...gitSendEmail, email: 'changed@example.org' };
  assert.equal((await f.status()).connected, false);
  assert.equal((await post('/api/send', { ...input, sendKey: 'git-send-only-reply-2' })).status, 401);
  assert.equal(sent.length, 1);
});

test('anonymous lore export selects the linked worktree, preserves the thread, and never overwrites', { skip: process.platform !== 'linux' }, async t => {
  const patch = 'From: Author <author@example.org>\nDate: Sun, 13 Dec 2026 08:00:00 +0000\nMessage-ID: <root@example.org>\nSubject: [PATCH] test: add a file\n\nAdd a file.\n\nSigned-off-by: Author <author@example.org>\n---\n f | 1 +\n 1 file changed, 1 insertion(+)\n create mode 100644 f\n\ndiff --git a/f b/f\nnew file mode 100644\nindex 0000000..ce01362\n--- /dev/null\n+++ b/f\n@@ -0,0 +1 @@\n+hello\n';
  const reply = 'From: Reviewer <reviewer@example.org>\nDate: Sun, 13 Dec 2026 09:00:00 +0000\nMessage-ID: <review@example.org>\nIn-Reply-To: <root@example.org>\nSubject: Re: [PATCH] test: add a file\n\nReviewed-by: Reviewer <reviewer@example.org>\n';
  const archive = toMbox([patch, reply]);
  const f = await fixture(t, { config: { hostFiles: true }, fetcher: async url => new Response(gzipSync(url.includes('incomplete') ?
    toMbox([patch.replace('[PATCH]', '[PATCH 1/2]').replace('root@', 'incomplete@')]) : archive)) });
  const repo = join(f.dir, 'repo'), worktree = join(f.dir, 'work tree'), subdir = join(worktree, 'nested');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.org'];
  git('init', '-q', repo);
  git('-C', repo, ...identity, 'commit', '-q', '--allow-empty', '-m', 'base');
  git('-C', repo, 'worktree', 'add', '-q', '--detach', worktree);
  await mkdir(subdir);

  const post = (route, body, headers) => f.request(route, { method: 'POST', body, headers });
  const browse = '/api/host/directories';
  assert.equal((await f.status()).hostFiles, true);
  assert.equal((await post(browse, { path: f.dir }, { 'X-CSRF-Token': '' })).status, 403);
  assert.equal((await post(browse, { path: 'relative' })).status, 400);
  const folders = await (await post(browse, { path: f.dir })).json();
  assert.ok(folders.directories.some(item => item.path === worktree));
  const importThread = async id => (await post('/api/lore/import', { url: `https://lore.kernel.org/all/${id}@example.org/` })).json();
  const thread = await importThread('root');
  const save = `/api/lore/threads/${thread.id}/save`;
  assert.equal((await post(save, { path: f.dir })).status, 400);
  await symlink(f.dir, join(worktree, 'patches'));
  assert.equal((await post(save, { path: subdir })).status, 400);
  await rm(join(worktree, 'patches'));
  await mkdir(join(worktree, 'patches'));
  await symlink(f.dir, join(worktree, 'patches/PATCH-test-add-a-file'));
  assert.equal((await post(save, { path: subdir })).status, 409);
  await rm(join(worktree, 'patches/PATCH-test-add-a-file'));
  const before = git('-C', worktree, 'rev-parse', 'HEAD');
  const responses = await Promise.all([post(save, { path: subdir }), post(save, { path: subdir })]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const saved = await responses.find(r => r.ok).json();
  assert.equal(saved.checkout, worktree);
  assert.equal(saved.archive, 'patches/PATCH-test-add-a-file/thread.mbox');
  assert.deepEqual(await readFile(join(worktree, saved.archive)), archive);
  assert.equal(git('-C', worktree, 'rev-parse', 'HEAD'), before);
  assert.equal(git('-C', worktree, 'status', '--porcelain', '--untracked-files=no'), '');
  if (process.env.PLAINPOST_TEST_B4 === '1' || saved.command) {
    assert.equal(saved.command, 'git am patches/PATCH-test-add-a-file/series.mbx', saved.warning + '\n' + saved.notes);
    git('-C', worktree, ...identity, 'am', saved.command.slice('git am '.length));
    assert.equal(await readFile(join(worktree, 'f'), 'utf8'), 'hello\n');
  } else assert.match(saved.warning, /b4/);
  const incomplete = await importThread('incomplete');
  const result = await (await post(`/api/lore/threads/${incomplete.id}/save`, { path: subdir })).json();
  assert.match(result.warning, /b4/);
  assert.equal(result.command, undefined);
  assert.match(await readFile(join(worktree, result.archive), 'utf8'), /\[PATCH 1\/2\]/);
});

test('host folder access is opt-in and unavailable on the public demo listener', async t => {
  for (const config of [{}, { hostFiles: true, demoOnly: true }]) {
    const f = await fixture(t, { config });
    assert.equal((await f.status()).hostFiles, false);
    for (const path of ['/api/host/directories', '/api/lore/threads/placeholder/save', '/api/patch-series/import']) {
      assert.equal((await f.request(path, { method: 'POST', body: { path: f.dir } })).status, 403);
    }
  }
});

test('Git patch series sends only the reviewed snapshot and retains uncertain failures without retries', async t => {
  const attempts = [];
  const f = await fixture(t, { config: { gitSendEmail: { from: 'Author <author@example.org>', email: 'author@example.org' } },
    gitSender: async (config, raw) => { attempts.push(raw); throw Object.assign(new Error('Delivery uncertain; inspect Sent.'), { status: 502 }); } });
  const file = join(f.dir, 'patch.eml');
  await writeFile(file, 'From: Author <author@example.org>\nTo: list@example.org\nSubject: [PATCH] change\n\ndiff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+\tpatch  \n');
  const post = (route, body) => f.request('/api/patch-series/' + route, { method: 'POST', body });
  await f.unlock();
  await f.request('/api/connect/git', { method: 'POST', body: {} }); await f.status();
  const loaded = await (await post('load', { path: file })).json();
  const input = { id: loaded.id, messages: loaded.messages.map(({ to, cc, subject, body }) => ({ to, cc, subject, body })) };
  const stale = await (await post('preview', input)).json();
  input.messages[0].body += '\nReviewed edit\n';
  const preview = await (await post('preview', input)).json();
  assert.equal((await post('send', { id: stale.id })).status, 409);
  const responses = await Promise.all([post('send', { id: preview.id }), post('send', { id: preview.id })]);
  assert.deepEqual(responses.map(response => response.status), [502, 502]);
  assert.deepEqual(attempts, [preview.messages.map(message => message.raw)]);
  assert.equal((await post('preview', input)).status, 409);
});

test('b4 relay signs and submits reviewed plain mail without a Gmail connection', { skip: process.platform === 'win32' }, async t => {
  const b4Relay = loadB4RelayConfig({ B4_RELAY_URL: 'https://relay.example.org/_b4_submit', B4_RELAY_FROM: 'Patch Author <author@example.org>' });
  const archive = Buffer.from('From: Other Author <other@example.org>\nTo: list@kernel.org\nSubject: [PATCH] first version\nMessage-ID: <root@example.org>\n\nInitial message\n');
  const submissions = [];
  const f = await fixture(t, {
    config: { b4Relay },
    fetcher: async (url, options) => {
      if (String(url).startsWith('https://lore.kernel.org/')) return new Response(gzipSync(toMbox([archive])));
      assert.equal(url, b4Relay.endpoint);
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      const { action, messages } = JSON.parse(options.body);
      assert.equal(action, 'receive');
      assert.equal(messages.length, 1);
      submissions.push(messages[0]);
      if (messages[0].includes('Subject: [PATCH] rejected')) {
        return Response.json({ result: 'error', message: 'Destinations must include a recognized list.' }, { status: 500 });
      }
      return Response.json({ result: 'success' });
    }
  });
  b4Relay.patatt = join(f.dir, 'patatt');
  await writeFile(b4Relay.patatt, "#!/bin/sh\n[ \"$1\" = sign ] || exit 1\nprintf 'X-Developer-Signature: test\\n'\ncat\n", { mode: 0o700 });
  const post = (path, body, headers) => f.request(path, { method: 'POST', body, headers });
  const status = await f.unlock();
  assert.equal(status.b4Relay, true);
  assert.equal(status.configured, false);
  assert.equal(status.connected, false);
  assert.equal((await post('/api/send', {})).status, 401);
  const thread = await (await post('/api/lore/import', { url: 'https://lore.kernel.org/lkml/root@example.org/' })).json();
  assert.equal((await post('/api/connect/b4', {}, { 'X-CSRF-Token': '' })).status, 403);
  assert.equal((await post('/api/connect/b4', {})).status, 200);
  const connected = await f.status();
  assert.equal(connected.provider, 'b4');
  assert.equal(connected.email, 'author@example.org');
  assert.equal(connected.from, 'Patch Author <author@example.org>');
  assert.doesNotMatch(JSON.stringify(connected), /relay\.example\.org|patatt/);
  assert.equal((await f.request('/api/lore/threads/' + thread.id + '/mbox')).status, 200);
  assert.equal((await f.request('/api/threads')).status, 405);
  assert.equal((await post('/api/drafts', {})).status, 405);

  const body = 'Café fixes spacing.\n\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+\tnew  \n';
  const message = {
    to: 'list@kernel.org', cc: 'reviewer@example.org', subject: '[PATCH v2] preserve formatting',
    body, inReplyTo: '<root@example.org>', references: '<root@example.org>', sendKey: 'b4-relay-send-test-1'
  };
  assert.equal((await post('/api/send', { ...message, bcc: 'private@example.org' })).status, 400);
  assert.equal((await post('/api/send', { ...message, draftId: 'gmail-draft' })).status, 400);
  const sends = await Promise.all([post('/api/send', message), post('/api/send', message)]);
  assert.deepEqual(sends.map(response => response.status), [200, 200]);
  assert.equal(submissions.length, 1);
  const headers = submissions[0].split('\n\n', 1)[0];
  assert.match(headers, /^X-Developer-Signature: test$/m);
  assert.match(headers, /^From: "Patch Author" <author@example\.org>$/m);
  assert.match(headers, /^To: list@kernel\.org$/m);
  assert.match(headers, /^Cc: reviewer@example\.org$/m);
  assert.match(headers, /^In-Reply-To: <root@example\.org>$/m);
  assert.match(headers, /^References: <root@example\.org>$/m);
  assert.match(headers, /^Content-Type: text\/plain; charset=UTF-8$/m);
  assert.doesNotMatch(submissions[0], /\r/);
  assert.equal(submissions[0].slice(headers.length + 2), body);

  const rejected = { ...message, subject: '[PATCH] rejected', sendKey: 'b4-relay-send-test-2' };
  for (let i = 0; i < 2; i++) {
    const response = await post('/api/send', rejected);
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /Destinations must include a recognized list/);
  }
  assert.equal(submissions.length, 2);
  b4Relay.patatt += '-missing';
  const unsigned = await post('/api/send', { ...message, sendKey: 'b4-relay-send-test-3' });
  assert.equal(unsigned.status, 502);
  assert.match((await unsigned.json()).error, /Could not sign with patatt/);
  assert.equal(submissions.length, 2);
});

test('writes reject missing CSRF, foreign origin, cross-site requests and DNS rebinding hosts', async t => {
  const f = await fixture(t); await f.status();
  for (const headers of [{ 'X-CSRF-Token': '' }, { 'X-CSRF-Token': 'é'.repeat(43) }, { Origin: 'https://evil.example.org' }, { 'Sec-Fetch-Site': 'cross-site' }]) assert.equal((await f.request('/api/demo', { method: 'POST', body: {}, headers })).status, 403, JSON.stringify(headers));
  // Native fetch normalizes Host; use HTTP to exercise an actual rebinding request.
  const hostStatus = await new Promise((resolve, reject) => {
    const request = httpRequest(f.config.appUrl + '/api/status', { headers: { Host: 'evil.example.org' } }, response => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject); request.end();
  });
  assert.equal(hostStatus, 403);
  assert.equal((await f.request('/api/status', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
});
test('password gates configured mail, rotates cookies, and revokes private access on lock', async t => {
  let reads = 0, connections = 0;
  const email = 'private@gmail.com';
  const f = await fixture(t, {
    config: { clientId: 'client', clientSecret: 'secret', b4Relay: { email } },
    mailConfigLoader: async () => { reads++; return { configured: true, email, from: email, path: '/private/config' }; },
    imapFactory: () => ({ async verify() { connections++; }, async list() { return { threads: [] }; } })
  });
  const write = (path, body, headers) => f.request(path, { method: 'POST', body, headers });
  const status = await f.status();
  const anonymousCookie = f.cookie;
  assert.equal(status.access, 'locked');
  assert.equal(status.configured, false);
  assert.equal(status.b4Relay, false);
  assert.doesNotMatch(JSON.stringify(status), /private/);
  assert.equal(reads, 0);
  assert.equal((await write('/api/unlock', { password }, { Origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await write('/api/unlock', { password: 'wrong' })).status, 401);
  for (const path of ['/api/connect/imap', '/api/connect/b4', '/api/connect/git']) assert.equal((await write(path, {})).status, 403);
  for (const path of ['/api/send', '/api/drafts', '/api/patch-series/load']) assert.equal((await write(path, {})).status, 401);
  assert.equal((await f.request('/auth/start', { redirect: 'manual' })).status, 403);
  assert.equal(connections, 0);
  assert.equal((await f.unlock()).access, 'unlocked');
  assert.notEqual(f.cookie, anonymousCookie);
  assert.equal((await write('/api/connect/imap', {})).status, 200);
  assert.equal(connections, 1);
  assert.equal((await f.status()).email, email);
  assert.equal((await f.request('/api/threads')).status, 200);
  assert.equal((await f.request('/api/threads', { headers: { Cookie: anonymousCookie } })).status, 401);
  const connectedCookie = f.cookie;
  assert.equal((await write('/api/lock', {})).status, 200);
  assert.notEqual(f.cookie, connectedCookie);
  assert.equal((await f.status()).access, 'locked');
  assert.equal((await f.request('/api/threads', { headers: { Cookie: connectedCookie } })).status, 401);
  assert.equal((await f.unlock()).email, email);
  assert.equal((await f.request('/api/threads')).status, 200);
  assert.equal(connections, 1);
});

test('unconfigured and demo-only listeners cannot unlock or read private settings', async t => {
  for (const [access, config] of [['setup', { passwordVerifier: null }], ['demo-only', { demoOnly: true }]]) {
    const f = await fixture(t, { config: { ...config, b4Relay: { email: 'private@example.org' }, gitSendEmail: { email: 'private@example.org' } },
      mailConfigLoader: () => assert.fail('Public or locked access loaded private settings.') });
    assert.equal((await f.status()).access, access);
    assert.equal((await f.request('/api/unlock', { method: 'POST', body: { password } })).status, 403);
    await f.demo();
    assert.equal((await f.status()).access, access);
    assert.equal((await f.request('/api/connect/b4', { method: 'POST', body: {} })).status, 403);
    assert.equal((await f.request('/api/connect/git', { method: 'POST', body: {} })).status, 403);
    assert.equal((await f.request('/api/threads')).status, 200);
    if (config.demoOnly) assert.match(f.cookie, /^plainpost_demo=/);
  }
});

test('password guessing is throttled even when the browser rotates its session', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 5; i++) {
    await f.status();
    assert.equal((await f.request('/api/unlock', { method: 'POST', body: { password: 'wrong' } })).status, 401);
  }
  await f.demo();
  assert.equal((await f.request('/api/unlock', { method: 'POST', body: { password } })).status, 429);
});

test('password verifier and vault require owner-only permissions', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  await storePasswordVerifier(f.dir, passwordVerifier);
  assert.equal(await loadPasswordVerifier(f.dir), passwordVerifier);
  await chmod(join(f.dir, 'access-password'), 0o644);
  await assert.rejects(loadPasswordVerifier(f.dir), /private file/);
  await chmod(join(f.dir, 'key'), 0o644);
  await assert.rejects(new Vault(f.dir).init(), /private file/);
});

test('anonymous lore imports require CSRF; raw and mbox downloads are session scoped and bounded', async t => {
  const raw = Buffer.from('From: Author <author@example.org>\nTo: list@kernel.org\nSubject: [PATCH] archive only\nMessage-ID: <root@example.org>\nContent-Type: text/plain; charset=UTF-8\n\n+\tpreserve tabs  \n');
  let calls = 0;
  const fetcher = async url => { calls++; assert.match(url, /^https:\/\/lore\.kernel\.org\/all\//); return new Response(gzipSync(toMbox([raw]))); };
  const f = await fixture(t, { fetcher });
  assert.equal((await f.status()).connected, false);
  const stranger = await fetch(f.config.appUrl + '/api/status');
  const strangerCookie = stranger.headers.get('set-cookie').split(';')[0];
  await stranger.arrayBuffer();
  const input = { url: 'https://lore.kernel.org/lkml/root@example.org/' };
  assert.equal((await f.request('/api/lore/import', { method: 'POST', body: input, headers: { 'X-CSRF-Token': '' } })).status, 403);
  assert.equal(calls, 0);
  const response = await f.request('/api/lore/import', { method: 'POST', body: input }); assert.equal(response.status, 200);
  const thread = await response.json(); assert.equal(thread.source, 'lore'); assert.equal(thread.messages[0].threadId, '');
  const path = `/api/lore/threads/${thread.id}`;
  assert.equal(await (await f.request(`${path}/messages/${thread.messages[0].id}/raw`)).text(), raw.toString());
  assert.match(await (await f.request(`${path}/mbox`)).text(), /\+\tpreserve tabs  /);
  assert.equal((await f.request(`${path}/mbox`, { headers: { Cookie: strangerCookie } })).status, 404);
  assert.equal((await f.request(`/api/threads/${thread.id}`)).status, 401);
  assert.equal((await f.request('/api/lore/import', { method: 'POST', body: { url: 'https://localhost/private' } })).status, 400);
  assert.equal(calls, 1);
  for (let i = 1; i <= 3; i++) assert.equal((await f.request('/api/lore/import', { method: 'POST', body: { url: `https://lore.kernel.org/all/other${i}@example.org/` } })).status, 200);
  assert.equal((await f.request(`${path}/mbox`)).status, 404);
  assert.equal((await f.request('/threading.js')).status, 200);
});

test('demo can retain an open lore thread and fetch a different one', async t => {
  const urls = ['first', 'second'].map(name => 'https://lore.kernel.org/lkml/' + name + '@example.org/');
  const visited = [];
  const f = await fixture(t, { fetcher: async url => {
    const name = String(url).match(/(first|second)(?:%40|@)example\.org/)?.[1];
    assert.ok(name);
    visited.push(name);
    const raw = Buffer.from('From: Author <author@example.org>\nSubject: ' + name
      + '\nMessage-ID: <' + name + '@example.org>\n\n+\tpreserve tabs  \n');
    return new Response(gzipSync(toMbox([raw])));
  } });
  const fetchThread = async url => {
    const response = await f.request('/api/lore/import', { method: 'POST', body: { url } });
    assert.equal(response.status, 200);
    return response.json();
  };
  await f.status();
  const first = await fetchThread(urls[0]);
  await f.demo();
  assert.equal((await f.request('/api/lore/threads/' + first.id + '/mbox')).status, 200);
  const second = await fetchThread(urls[1]);
  assert.deepEqual(visited, ['first', 'second']);
  assert.equal(second.messages[0].subject, 'second');
  assert.equal(second.messages[0].body, '+\tpreserve tabs  \n');
  assert.equal((await f.status()).provider, 'demo');
});

test('demo previews and sends one isolated thread containing the exact reviewed series', async t => {
  const b4Relay = loadB4RelayConfig({
    B4_RELAY_URL: 'https://relay.example.org/_b4_submit', B4_RELAY_FROM: 'author@example.org'
  });
  const f = await fixture(t, { config: { b4Relay }, fetcher: () => assert.fail('Demo called the external relay.') });
  const post = (route, body) => f.request('/api/patch-series/' + route, { method: 'POST', body });
  await f.demo();
  const loaded = await post('load', { path: '/nonexistent/real-patches' });
  assert.equal(loaded.status, 200);
  const { id, messages } = await loaded.json();
  assert.deepEqual(messages.map(message => message.sequence.number), [0, 1, 2]);
  assert.equal((await post('send', { id })).status, 409);
  const edits = messages.map(({ to, cc, subject, body }) => ({ to, cc, subject, body }));
  edits[2].subject += ' résumé';
  edits[1].body += '\n+\tkeep trailing spaces  \n';
  const reviewedResponse = await post('preview', { id, messages: edits });
  assert.equal(reviewedResponse.status, 200);
  const reviewed = await reviewedResponse.json();
  assert.match(reviewed.messages[0].raw, /^From: you@example.org$/m);
  assert.ok(reviewed.messages[1].raw.endsWith(edits[1].body));
  assert.ok(reviewed.messages[2].raw.includes('In-Reply-To: ' + reviewed.messages[0].messageId));
  const responses = await Promise.all([post('send', { id: reviewed.id }), post('send', { id: reviewed.id })]);
  for (const response of responses) assert.deepEqual(await response.json(), { ok: true, count: 3 });
  const sent = await (await f.request('/api/threads?q=in:sent')).json();
  assert.equal(sent.threads.length, 1);
  const thread = await (await f.request('/api/threads/' + sent.threads[0].id)).json();
  assert.deepEqual(thread.messages.map(message => message.subject), edits.map(message => message.subject));
  for (const [i, message] of thread.messages.entries()) {
    assert.equal(await (await f.request('/api/messages/' + message.id + '/raw')).text(), reviewed.messages[i].raw);
  }
  await f.demo();
  assert.equal((await post('send', { id: reviewed.id })).status, 409);
  assert.deepEqual((await (await f.request('/api/threads?q=in:sent')).json()).threads, []);
});

test('isolated demo supports list filters, read/star/archive/trash/restore and raw exports', async t => {
  const f = await fixture(t); await f.demo();
  const result = await (await f.request('/api/threads?q=in:inbox')).json(); assert.equal(result.threads.length, 10);
  const filtered = await (await f.request('/api/threads?q=list:linux-mm.kvack.org')).json(); assert.equal(filtered.threads.length, 2);
  const id = result.threads[0].id;
  let thread = await (await f.request(`/api/threads/${id}`)).json(); assert.match(thread.messages[0].body, /\+\t/);
  for (const body of [{ add: ['STARRED'], remove: ['UNREAD'] }, { remove: ['INBOX'] }, { add: ['TRASH'] }, { add: ['INBOX'], remove: ['TRASH'] }]) assert.equal((await f.request(`/api/threads/${id}/modify`, { method: 'POST', body })).status, 200);
  assert.equal((await f.request(`/api/threads/${id}/modify`, { method: 'POST', body: { add: ['PERMANENT_DELETE'] } })).status, 400);
  assert.match(await (await f.request(`/api/messages/${thread.messages[0].id}/raw`)).text(), /Content-Type: text\/plain/);
  assert.match(await (await f.request(`/api/threads/${id}/mbox`)).text(), /^From plainpost@localhost/);
});
test('send attempts are deduplicated and messages are threaded with plain text', async t => {
  const f = await fixture(t); await f.demo();
  const message = { to: 'reviewer@example.org', subject: 'Re: [PATCH v3 1/2] sched: recheck affinity during task wakeup', body: 'Reviewed-by: You <you@example.org>\n\tSpacing  \n', inReplyTo: '<demo-1.1@example.org>', references: '<demo-1.1@example.org>', threadId: 'demo-1', sendKey: 'dedupe-send-test-0001' };
  const responses = await Promise.all([f.request('/api/send', { method: 'POST', body: message }), f.request('/api/send', { method: 'POST', body: message })]);
  const ids = await Promise.all(responses.map(r => r.json())); assert.equal(ids[0].id, ids[1].id);
  assert.equal((await (await f.request('/api/threads/demo-1')).json()).messages.length, 4);
  const raw = await (await f.request(`/api/messages/${ids[0].id}/raw`)).text(); assert.match(raw, /In-Reply-To: <demo-1.1@example.org>/); assert.match(raw, /\tSpacing  /);
  assert.equal((await f.request('/api/send', { method: 'POST', body: { ...message, body: 'Changed message' } })).status, 409);
  assert.equal((await f.request('/api/send', { method: 'POST', body: { ...message, to: 'invalid', sendKey: 'another-send-key-0002' } })).status, 400);
});
test('draft creation, update and send consumes the draft once; logout clears access', async t => {
  const f = await fixture(t); await f.demo();
  const input = { to: 'reviewer@example.org', cc: 'list@kernel.org', bcc: 'private@example.org', subject: 'Draft', body: 'original\n' };
  const draft = await (await f.request('/api/drafts', { method: 'POST', body: input })).json();
  const saved = await (await f.request(`/api/drafts/${draft.id}`)).json(); assert.equal(saved.bcc, 'private@example.org');
  const updated = { ...input, body: 'updated\n', draftId: draft.id };
  const update = await (await f.request('/api/drafts', { method: 'POST', body: updated })).json(); assert.equal(update.id, draft.id);
  const sent = await f.request('/api/send', { method: 'POST', body: { ...updated, sendKey: 'draft-send-key-0000001' } }); assert.equal(sent.status, 200);
  assert.equal((await (await f.request('/api/drafts')).json()).drafts.length, 0);
  assert.equal((await f.request('/api/logout', { method: 'POST', body: {} })).status, 200);
  assert.equal((await f.request('/api/threads')).status, 401);
});
test('OAuth uses state and PKCE, validates scopes, stores tokens encrypted, and survives restart', async t => {
  let exchange;
  const fetcher = async (url, options) => {
    if (String(url).includes('/token')) { exchange = new URLSearchParams(options.body); return Response.json({ access_token: 'secret-access-token', refresh_token: 'secret-refresh-token', expires_in: 3600, scope: GMAIL_SCOPE }); }
    if (String(url).endsWith('/profile')) return Response.json({ emailAddress: 'developer@gmail.com' });
    throw new Error('Unexpected Google API request');
  };
  const f = await fixture(t, { config: { clientId: 'client', clientSecret: 'secret' }, fetcher }); await f.unlock();
  const response = await f.request('/auth/start', { redirect: 'manual' }); const auth = new URL(response.headers.get('location'));
  assert.equal(auth.hostname, 'accounts.google.com'); assert.equal(auth.searchParams.get('code_challenge_method'), 'S256'); assert.equal(auth.searchParams.get('access_type'), 'offline');
  const state = auth.searchParams.get('state'); assert.ok(state.length > 32);
  const invalid = await f.request('/auth/callback?state=wrong&code=test', { redirect: 'manual' }); assert.match(invalid.headers.get('location'), /invalid_state/);
  const callback = await f.request(`/auth/callback?state=${state}&code=test`, { redirect: 'manual' }); assert.equal(callback.headers.get('location'), '/');
  assert.equal(exchange.get('code'), 'test'); assert.equal(exchange.get('redirect_uri'), `${f.config.appUrl}/auth/callback`); assert.ok(exchange.get('code_verifier'));
  assert.equal((await f.status()).email, 'developer@gmail.com');
  const text = await readFile(join(f.dir, 'vault.json'), 'utf8'); assert.doesNotMatch(text, /secret-access-token|secret-refresh-token|developer@gmail.com/);
  const restored = await new Vault(f.dir).init(); assert.equal(restored.data.accounts['developer@gmail.com'].refreshToken, 'secret-refresh-token');
  assert.match((await f.request(`/auth/callback?state=${state}&code=test`, { redirect: 'manual' })).headers.get('location'), /invalid_state/);
  await f.request('/api/logout', { method: 'POST', body: {} }); assert.equal(Object.keys(f.vault.data.accounts).length, 0);
});
test('OAuth with a different browser session cannot complete the flow', async t => {
  const f = await fixture(t, { config: { clientId: 'client', clientSecret: 'secret' } }); await f.unlock();
  const auth = new URL((await f.request('/auth/start', { redirect: 'manual' })).headers.get('location'));
  const response = await f.request(`/auth/callback?state=${auth.searchParams.get('state')}&code=test`, { redirect: 'manual', headers: { Cookie: 'plainpost_session=wrong-session' } });
  assert.match(response.headers.get('location'), /invalid_state/);
});
test('parallel Gmail reads share refresh, include Bearer auth, decode plain parts and external bodies', async t => {
  const f = await fixture(t); let refreshes = 0, attachments = 0;
  f.vault.data.accounts['dev@gmail.com'] = { refreshToken: 'refresh', expiresAt: 0 };
  const fetcher = async (url, options) => {
    if (String(url).includes('/token')) { ++refreshes; await new Promise(r => setTimeout(r, 10)); return Response.json({ access_token: 'fresh', expires_in: 3600 }); }
    assert.equal(options.headers.Authorization, 'Bearer fresh');
    if (String(url).includes('/attachments/')) { ++attachments; return Response.json({ data: Buffer.from('patch\n+\tline  \n').toString('base64url') }); }
    return Response.json({ id: 't', messages: [{ id: 'm', threadId: 't', labelIds: ['INBOX'], internalDate: '1', payload: { mimeType: 'multipart/alternative', headers: [{ name: 'Subject', value: 'Test' }], parts: [{ mimeType: 'text/html', body: { data: 'aW52YWxpZA' } }, { mimeType: 'text/plain', body: { attachmentId: 'external-body' } }] } }] });
  };
  const gmail = new Gmail(f.config, f.vault, 'dev@gmail.com', fetcher);
  const threads = await Promise.all([gmail.thread('t'), gmail.thread('t')]);
  assert.equal(refreshes, 1); assert.equal(attachments, 2); assert.equal(threads[0].messages[0].body, 'patch\n+\tline  \n');
});
test('Gmail mutations are never retried automatically after an uncertain error', async t => {
  const f = await fixture(t); f.vault.data.accounts['dev@gmail.com'] = { accessToken: 'valid', expiresAt: Date.now() + 3600000 }; let attempts = 0;
  const gmail = new Gmail(f.config, f.vault, 'dev@gmail.com', async () => { ++attempts; throw new Error('network interrupted'); });
  await assert.rejects(() => gmail.send('message'), /may have completed/); assert.equal(attempts, 1);
});

test('Gmail draft resources retain the draft ID independently from their message ID', async t => {
  const f = await fixture(t); f.vault.data.accounts['dev@gmail.com'] = { accessToken: 'valid', expiresAt: Date.now() + 3600000 };
  const calls = [];
  const gmail = new Gmail(f.config, f.vault, 'dev@gmail.com', async (url, options) => {
    calls.push({ path: new URL(url).pathname, method: options.method });
    return Response.json({ id: 'draft-123', message: { id: 'message-456', threadId: 'thread-789', payload: { mimeType: 'text/plain', headers: [{ name: 'Subject', value: 'Draft' }], body: { data: Buffer.from('patch\n').toString('base64url') } } } });
  });
  const draft = await gmail.draft('draft-123'); assert.equal(draft.id, 'draft-123'); assert.equal(draft.messageIdResource, 'message-456');
  await gmail.saveDraft('plain message', draft.threadId, draft.id);
  assert.equal(calls[1].path, '/gmail/v1/users/me/drafts/draft-123'); assert.equal(calls[1].method, 'PUT');
});

test('b4 patch series previews all messages and signs the reviewed snapshot in one request', { skip: process.platform === 'win32' }, async t => {
  const b4Relay = loadB4RelayConfig({ B4_RELAY_URL: 'https://relay.example.org/_b4_submit', B4_RELAY_FROM: 'Author <author@example.org>' });
  const submissions = [];
  const f = await fixture(t, { config: { b4Relay }, fetcher: async (url, options) => {
    assert.equal(url, b4Relay.endpoint);
    submissions.push(JSON.parse(options.body));
    return Response.json({ result: 'success' });
  } });
  b4Relay.patatt = join(f.dir, 'patatt');
  const signedHeader = 'X-Developer-Signature: test\n';
  await writeFile(b4Relay.patatt, "#!/bin/sh\n[ \"$1\" = sign ] || exit 1\nprintf 'X-Developer-Signature: test\\n'\ncat\n", { mode: 0o700 });
  const cover = '[PATCH v2 0/2] Cover';
  const first = '[PATCH v2 1/2] Change C';
  const second = '[PATCH v2 2/2] Change Python';
  const c = 'diff --git a/a.c b/a.c\n--- a/a.c\n+++ b/a.c\n@@ -1 +1 @@\n-\treturn 1;\n+\treturn 2;  \n';
  const python = 'diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-return 1\n+return 2\n';
  const source = (subject, body, headers = '') => `From: Author <author@example.org>\nTo: list@example.org\nSubject: ${subject}\n${headers}\n${body}`;
  const coverFile = join(f.dir, 'z-cover.eml');
  await writeFile(coverFile, source(cover, 'Cover letter\n', 'Message-ID: <series@example.org>\nX-B4-Tracking: v=1; b=ZXhh\n bXBsZQ==\nX-Change-ID: 20261124-example\n'));
  await writeFile(join(f.dir, 'y-first.patch'), source(first, c));
  await writeFile(join(f.dir, 'x-second.eml'), source(second, python).replace('Author <author@example.org>', 'Other Author <other@example.org>'));
  const post = (route, body) => f.request('/api/patch-series/' + route, { method: 'POST', body });
  await f.status();
  assert.equal((await post('load', { path: f.dir })).status, 401);
  await f.unlock();
  assert.equal((await f.request('/api/connect/b4', { method: 'POST', body: {} })).status, 200);
  await f.status();
  assert.equal((await post('load', { path: coverFile })).status, 400);
  const loaded = await post('load', { path: f.dir });
  assert.equal(loaded.status, 200);
  const { id, messages } = await loaded.json();
  assert.deepEqual(messages.map(message => message.subject), [cover, first, second]);
  const edits = messages.map(({ to, cc, subject, body }) => ({ to, cc, subject, body }));
  edits[1].to = 'list@example.org, LIST@example.org';
  edits[1].cc = 'list@example.org, maintainer@example.org';
  edits[0].body = 'Reviewed cover\n';
  const stale = await (await post('preview', { id, messages: edits })).json();
  edits[1].body += '\nEdited before final review.\n';
  const reviewed = await (await post('preview', { id, messages: edits })).json();
  assert.match(reviewed.messages[0].raw, /Message-ID: <series@example.org>/);
  assert.match(reviewed.messages[0].raw, /X-B4-Tracking: v=1; b=ZXhh bXBsZQ==\nX-Change-ID: 20261124-example\n/);
  assert.match(reviewed.messages[1].raw, /To: list@example.org\nCc: maintainer@example.org\n/);
  assert.match(reviewed.messages[1].raw, /In-Reply-To: <series@example.org>\nReferences: <series@example.org>\n/);
  assert.ok(reviewed.messages[1].raw.endsWith(c + '\nEdited before final review.\n'));
  assert.ok(reviewed.messages[2].raw.endsWith('From: Other Author <other@example.org>\n\n' + python));
  assert.equal((await post('send', { id: stale.id })).status, 409);
  assert.deepEqual(submissions, []);
  const result = await Promise.all([post('send', { id: reviewed.id }), post('send', { id: reviewed.id })]);
  for (const response of result) assert.deepEqual(await response.json(), { ok: true, count: 3 });
  assert.deepEqual(submissions, [{ action: 'receive', messages: reviewed.messages.map(message => signedHeader + message.raw) }]);
});

test('b4 patch import accepts a git format-patch stdout file', async t => {
  const { loadPatchSeries } = await import('../server/patch-series.mjs');
  const f = await fixture(t);
  const path = join(f.dir, 'series.mbox');
  const message = number => `From ${'0'.repeat(40)} Mon Sep 17 00:00:00 2001\r\nFrom: Author <author@example.org>\r\nSubject: [fixture] [PATCH ${number}/2] Update file\r\n\r\ndiff --git a/a b/a\r\n--- a/a\r\n+++ b/a\r\n@@ -1 +1 @@\r\n-old\r\n+new\r\n`;
  await writeFile(path, message(2) + message(1));
  assert.deepEqual((await loadPatchSeries(path)).map(item => item.sequence.number), [1, 2]);
  await writeFile(path, message(1) + message(1));
  await assert.rejects(loadPatchSeries(path), /missing or duplicate patch numbers/);
});

test('anonymous host import survives unlock and transport changes with a fresh recipient review', { skip: process.platform !== 'linux' }, async t => {
  const gitSendEmail = { from: 'Git Author <author@example.org>', email: 'author@example.org' };
  const b4Relay = { from: 'Relay Author <author@example.org>', email: 'author@example.org' };
  const sent = [];
  const f = await fixture(t, { config: { hostFiles: true, gitSendEmail, b4Relay }, gitSender: async (_settings, raws) => {
    sent.push(...raws);
    return { ok: true };
  } });
  const cover = '[PATCH 0/1] Cover letter', patch = '[PATCH 1/1] Change text';
  const diff = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new\n';
  const source = (subject, body, headers) => `From: Author <author@example.org>\nSubject: ${subject}\n${headers}\n\n${body}`;
  await writeFile(join(f.dir, 'cover.patch'), source(cover, 'Series description\n', 'To: list@example.org\nCc: doc@example.org'));
  await writeFile(join(f.dir, 'change.patch'), source(patch,
    `Signed-off-by: Author <author@example.org>\nSigned-off-by: AUTHOR@example.org\n---\n${diff}\nSigned-off-by: diff-only@example.org\n`,
    'To: patch@example.org\nCc: LIST@example.org'));
  const post = (path, body = {}, headers = {}) => f.request(path, { method: 'POST', body, headers });
  const route = '/api/patch-series/';
  const input = { path: f.dir };
  assert.equal((await f.status()).provider, 'anonymous');
  assert.equal((await post(route + 'import', input, { 'X-CSRF-Token': '' })).status, 403);
  const { id, messages, signoffs } = await (await post(route + 'import', input)).json();
  assert.deepEqual(signoffs, ['author@example.org']);
  assert.deepEqual(messages.map(message => message.subject), [cover, patch]);
  const edits = [
    { ...messages[0], subject: `${cover}, edited` },
    { ...messages[1], to: 'patch@example.org, LIST@example.org', cc: 'list@example.org, doc@example.org, author@example.org' }
  ];
  assert.equal((await post(route + 'preview', { id, messages: edits })).status, 401);
  await f.unlock();
  assert.equal((await post('/api/connect/b4')).status, 200);
  await f.status();
  const before = await (await post(route + 'preview', { id, messages: edits })).json();
  assert.match(before.messages[0].raw, /From: "Relay Author"/);
  assert.equal((await post('/api/connect/git')).status, 200);
  await f.status();
  assert.equal((await post(route + 'send', { id: before.id })).status, 409);
  const reviewed = await (await post(route + 'preview', { id, messages: edits })).json();
  assert.deepEqual(reviewed.commonRecipients, { to: ['list@example.org'], cc: ['doc@example.org'] });
  assert.match(reviewed.messages[0].raw, /From: "Git Author".*\nTo: list@example.org\nCc: doc@example.org\nSubject: \[PATCH 0\/1\] Cover letter, edited/);
  assert.match(reviewed.messages[1].raw, /To: patch@example.org,\n LIST@example.org\nCc: doc@example.org,\n author@example.org\n/);
  assert.deepEqual(await (await post(route + 'send', { id: reviewed.id })).json(), { ok: true, count: 2 });
  assert.deepEqual(sent, reviewed.messages.map(message => message.raw));
});
