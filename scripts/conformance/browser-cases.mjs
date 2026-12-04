import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { startBrowser } from './browser-fixture.mjs';

const route = '/api/tfe/v2/organizations/default/workspaces';
const timeout = 20000;
const fixtureSessions = new WeakMap();
const visible = locator => locator.waitFor({ state: 'visible', timeout }).then(() => true, () => false);

async function runBrowser(fixture, contextFactory, action) {
  const directory = process.env.TERRAPOD_BROWSER_BUILD;
  if (!directory) throw new Error('Pinned browser build is unavailable');
  const app = await startBrowser(fixture, { directory, executablePath: process.env.TERRAPOD_BROWSER_EXECUTABLE });
  try {
    const context = await contextFactory(app, fixture);
    try { return await action(await context.newPage(), app.origin, context, app); }
    finally { await context.close(); }
  } finally { await app.close(); }
}

function responseStatus(page, base, path) {
  return page.waitForResponse(response => new URL(response.url()).origin === base &&
    new URL(response.url()).pathname === path, { timeout: 60000 }).then(response => response.status(), () => 0);
}

async function createWorkspace(fixture) {
  const name = 'conformance-' + randomUUID();
  const response = await fetch(new URL(route, fixture.origin), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
    headers: { authorization: 'Bearer ' + fixture.adminToken, 'content-type': 'application/vnd.api+json' },
    body: JSON.stringify({ data: { type: 'workspaces', attributes: { name } } }),
  });
  const resource = (await response.json().catch(() => null))?.data;
  if (response.status !== 201 || typeof resource?.id !== 'string' || resource.attributes?.name !== name) {
    throw new Error('Browser workspace setup failed');
  }
  return { id: resource.id, name };
}

const anonymous = app => app.browser.newContext({ locale: 'en-US' });
async function browserToken(fixture) {
  const session = fixtureSessions.get(fixture);
  if (session) return session;
  if (!fixture.browserLogin) return fixture.adminToken;
  const verifier = randomBytes(32).toString('base64url');
  const auth = await fetch(new URL('/api/terrapod/v1/auth/local/authorize', fixture.origin), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...fixture.browserLogin, state: randomUUID(),
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' }),
  });
  const code = (await auth.json().catch(() => null))?.code;
  if (!auth.ok || typeof code !== 'string') throw new Error('Browser fixture could not authorize its synthetic user');
  const exchange = await fetch(new URL('/api/terrapod/v1/auth/token', fixture.origin), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier }),
  });
  const token = (await exchange.json().catch(() => null))?.session_token;
  if (!exchange.ok || typeof token !== 'string' || !token) throw new Error('Browser fixture session could not be established');
  fixtureSessions.set(fixture, token);
  return token;
}

async function seeded(app, fixture) {
  const token = await browserToken(fixture);
  const context = await anonymous(app);
  await context.addInitScript(({ origin, token }) => {
    if (location.origin !== origin) return;
    localStorage.setItem('terrapod_auth', JSON.stringify({
      token, email: 'fixture@example.test', userId: 'fixture', roles: ['admin'],
    }));
  }, { origin: app.origin, token });
  return context;
}

export const cases = [{
  id: 'browser.local-login',
  title: 'Pinned browser local provider and session establishment',
  evidence: 'local',
  schema: { providerStatus: 'number', form: 'boolean', authorizeStatus: 'number', exchangeStatus: 'number', session: 'boolean' },
  validateSource: v => v.providerStatus === 200 && v.form && v.authorizeStatus === 200 && v.exchangeStatus === 200 && v.session,
  async run(fixture) {
    return runBrowser(fixture, anonymous, async (page, base) => {
      const providers = responseStatus(page, base, '/api/terrapod/v1/auth/providers');
      await page.goto(base + '/login?redirect=%2Fworkspaces', { timeout: 45000 });
      const providerStatus = await providers;
      const form = providerStatus === 200 && await visible(page.locator('#email'));
      if (!form) return { providerStatus, form, authorizeStatus: 0, exchangeStatus: 0, session: false };
      if (!fixture.browserLogin) throw new Error('Synthetic login credentials unavailable');
      await page.locator('#email').fill(fixture.browserLogin.email);
      await page.locator('#password').fill(fixture.browserLogin.password);
      const authorize = responseStatus(page, base, '/api/terrapod/v1/auth/local/authorize');
      const exchange = responseStatus(page, base, '/api/terrapod/v1/auth/token');
      await page.locator('form button[type=submit]').click();
      const [authorizeStatus, exchangeStatus] = await Promise.all([authorize, exchange]);
      const atWorkspaces = await page.waitForURL(u => u.pathname === '/workspaces', { timeout }).then(() => true, () => false);
      const token = atWorkspaces && await page.evaluate(() => {
        const data = JSON.parse(localStorage.getItem('terrapod_auth') ?? 'null');
        return typeof data?.token === 'string' ? data.token : '';
      });
      if (token) fixtureSessions.set(fixture, token);
      return { providerStatus, form, authorizeStatus, exchangeStatus, session: Boolean(token) };
    });
  },
}, {
  id: 'browser.workspace-navigation',
  title: 'Pinned browser workspace list and detail with fixture session',
  evidence: 'local',
  schema: { listStatus: 'number', listHeading: 'boolean', workspaceVisible: 'boolean', detailNavigation: 'boolean' },
  validateSource: v => v.listStatus === 200 && v.listHeading && v.workspaceVisible && v.detailNavigation,
  async run(fixture) {
    const workspace = await createWorkspace(fixture);
    return runBrowser(fixture, seeded, async (page, base) => {
      const listing = responseStatus(page, base, '/api/v1/workspaces');
      await page.goto(base + '/workspaces', { timeout: 45000 });
      const listStatus = await listing;
      const listHeading = await visible(page.getByRole('heading', { name: 'Workspaces', exact: true }));
      const link = page.getByRole('link', { name: workspace.name, exact: true });
      const workspaceVisible = listStatus === 200 && listHeading && await visible(link);
      let detailNavigation = false;
      if (workspaceVisible) {
        await link.click();
        detailNavigation = await page.waitForURL(u => u.pathname === '/workspaces/' + workspace.id, { timeout })
          .then(() => true, () => false);
      }
      return { listStatus, listHeading, workspaceVisible, detailNavigation };
    });
  },
}];

cases.push({
  id: 'browser.workspace-event-reconnect',
  title: 'Workspace events update the loaded browser after reconnect',
  evidence: 'local',
  schema: { streamStatus: 'number', firstUpdate: 'boolean', reconnectStatus: 'number', secondUpdate: 'boolean' },
  validateSource: v => v.streamStatus === 200 && v.firstUpdate && v.reconnectStatus === 200 && v.secondUpdate,
  async run(fixture) {
    return runBrowser(fixture, seeded, async (page, base, _context, app) => {
      const path = '/api/terrapod/v1/workspace-events';
      function listFinished() {
        return page.waitForResponse(response => new URL(response.url()).origin === base &&
          new URL(response.url()).pathname === '/api/v1/workspaces' && response.status() === 200, { timeout: 30000 })
          .then(async response => (await response.finished()) === null, () => false);
      }
      const loaded = listFinished();
      const initial = responseStatus(page, base, path);
      await page.goto(base + '/workspaces', { timeout: 45000 });
      const result = { streamStatus: await initial, firstUpdate: false, reconnectStatus: 0, secondUpdate: false };
      if (result.streamStatus !== 200 || !await loaded) return result;
      const before = await createWorkspace(fixture);
      result.firstUpdate = await visible(page.getByRole('link', { name: before.name, exact: true }));
      const refreshed = listFinished();
      const resumed = responseStatus(page, base, path);
      if (!app.drop(path)) throw new Error('Browser event stream was not open');
      result.reconnectStatus = await resumed;
      if (result.reconnectStatus !== 200 || !await refreshed) return result;
      const after = await createWorkspace(fixture);
      result.secondUpdate = await visible(page.getByRole('link', { name: after.name, exact: true }));
      return result;
    });
  },
});

cases.push({
  id: 'browser.pkce-callback',
  title: 'Pinned browser callback exchanges a code and stores a session',
  evidence: 'local',
  schema: { authorizeStatus: 'number', exchangeStatus: 'number', session: 'boolean' },
  validateSource: v => v.authorizeStatus === 200 && v.exchangeStatus === 200 && v.session,
  async run(fixture) {
    if (!fixture.browserLogin) throw new Error('Disposable browser identity unavailable');
    const credentials = fixture.browserLogin;
    const verifier = randomBytes(32).toString('base64url');
    const state = randomBytes(24).toString('hex');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const authorize = await fetch(new URL('/api/terrapod/v1/auth/local/authorize', fixture.origin), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...credentials, state, code_challenge: challenge, code_challenge_method: 'S256' }),
    });
    const code = (await authorize.json().catch(() => null))?.code;
    if (authorize.status !== 200 || typeof code !== 'string') {
      return { authorizeStatus: authorize.status, exchangeStatus: 0, session: false };
    }
    return runBrowser(fixture, anonymous, async (page, base, context) => {
      await context.addInitScript(({ origin, code, verifier, state }) => {
        if (location.origin !== origin || location.pathname !== '/auth/callback') return;
        sessionStorage.setItem('terrapod_auth_state', state);
        sessionStorage.setItem('terrapod_pkce_verifier', verifier);
        sessionStorage.setItem('terrapod_redirect_after_login', '/workspaces');
        history.replaceState(null, '', '/auth/callback?' + new URLSearchParams({ code, state }));
      }, { origin: base, code, verifier, state });
      const exchanges = [];
      page.on('response', response => {
        const endpoint = new URL(response.url());
        if (endpoint.origin === base && endpoint.pathname === '/api/terrapod/v1/auth/token') exchanges.push(response.status());
      });
      await page.goto(base + '/auth/callback', { timeout: 45000 });
      const completed = await page.waitForURL(u => u.pathname === '/workspaces', { timeout }).then(() => true, () => false);
      const exchangeStatus = exchanges.includes(200) ? 200 : exchanges[0] ?? 0;
      const session = completed && await page.evaluate(() => {
        const value = JSON.parse(localStorage.getItem('terrapod_auth') ?? 'null');
        return typeof value?.token === 'string' && value.token.length > 0 &&
          sessionStorage.getItem('terrapod_pkce_verifier') === null;
      });
      return { authorizeStatus: authorize.status, exchangeStatus, session };
    });
  },
});
