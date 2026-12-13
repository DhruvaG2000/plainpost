import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPasswordVerifier, readPrivateFile } from './access.mjs';
import { Vault } from './vault.mjs';
import { createApp } from './app.mjs';
import { loadB4RelayConfig } from './b4-relay.mjs';
import { loadGitSendEmailConfig } from './git-send-email.mjs';

if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Plainpost requires Node.js 22 or newer.');
const root = fileURLToPath(new URL('../', import.meta.url));
const envFile = resolve(root, '.env');
if (existsSync(envFile)) {
  await readPrivateFile(envFile);
  process.loadEnvFile(envFile);
}
const port = Number(process.env.PORT || 4819);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
const appUrl = (process.env.APP_URL || `http://localhost:${port}`).replace(/\/$/, '');
const url = new URL(appUrl);
if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname) || Number(url.port || 80) !== port || url.pathname !== '/' || url.search || url.hash || url.username || url.password) throw new Error('APP_URL must be an HTTP localhost or 127.0.0.1 URL matching PORT.');
const demoOrigin = process.env.PLAINPOST_DEMO_ORIGIN;
const demoPort = Number(process.env.PLAINPOST_DEMO_PORT || 0);
if (demoOrigin || process.env.PLAINPOST_DEMO_PORT) {
  const demoUrl = new URL(demoOrigin || 'invalid');
  if (!['http:', 'https:'].includes(demoUrl.protocol) || demoUrl.origin !== demoOrigin ||
      !Number.isInteger(demoPort) || demoPort < 1 || demoPort > 65535 || demoPort === port) {
    throw new Error('Set PLAINPOST_DEMO_ORIGIN to an exact HTTP(S) origin and PLAINPOST_DEMO_PORT to a separate loopback port.');
  }
}
const vault = await new Vault(resolve(root, process.env.DATA_DIR || 'data')).init();
const config = {
  appUrl, clientId: process.env.GOOGLE_CLIENT_ID || '', clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
  b4Relay: loadB4RelayConfig(process.env), gitSendEmail: await loadGitSendEmailConfig(process.env),
  hostFiles: process.env.PLAINPOST_HOST_FILES === '1',
  passwordVerifier: await loadPasswordVerifier(vault.dir)
};
const privateServer = await createApp(config, vault);
const listeners = [privateServer];
function listen(server, listenPort, label) {
  server.on('error', error => {
    console.error(label + ': ' + error.message);
    process.exit(1);
  });
  server.listen(listenPort, '127.0.0.1', () => console.log(label));
}
if (demoOrigin) {
  const memoryVault = { data: { accounts: {}, sessions: {} }, async save() {} };
  const demoServer = await createApp({ appUrl: demoOrigin, demoOnly: true }, memoryVault);
  listeners.push(demoServer);
  listen(demoServer, demoPort, 'Plainpost demo: ' + demoOrigin);
}
const access = config.passwordVerifier ? 'password required' : 'run npm run password:set and restart to enable private mail';
listen(privateServer, port, 'Plainpost private: ' + appUrl + ' (' + access + ')');
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
  await Promise.all(listeners.map(server => new Promise(done => server.close(done))));
  process.exit(0);
});
