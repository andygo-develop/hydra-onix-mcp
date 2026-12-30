import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { access, chmod, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BrowserLaunchError,
  LoginCancelledError,
  killActiveBrowsers,
  launchChrome,
  LoginTimeoutError,
  NoBrowserError,
  appCookies,
  browserLogin,
  captureSession,
  chromeArgs,
  type BrowserLauncher,
} from '../auth/browser/login.js';
import { connectPipe } from '../auth/browser/cdp-pipe.js';
import { refreshSession, SessionExpiredError, type StoredCookie } from '../auth/session.js';
import { cleanupTempDirs, fakeCdpPeer, isProcessAlive, makeTempHome, startFakeApp, waitFor } from './helpers.js';

const HOST = 'projects.onix.hydra-systems.net';
const APP = `https://${HOST}`;
const P = '__Secure-next-auth.session-token';
const LIVE = '2099-01-01T00:00:00.000Z';
const EXPIRED = '2000-01-01T00:00:00.000Z';

afterEach(cleanupTempDirs);

describe('chromeArgs', () => {
  it('builds the visible and headless argument lists', () => {
    expect(chromeArgs('/p', 'https://x/', false)).toEqual([
      '--user-data-dir=/p',
      '--remote-debugging-pipe',
      '--no-first-run',
      '--no-default-browser-check',
      '--new-window',
      'https://x/',
    ]);
    const headless = chromeArgs('/p', 'https://x/', true);
    expect(headless).toContain('--headless=new');
    for (const a of [...headless, ...chromeArgs('/p', 'u', false)]) {
      expect(a).not.toMatch(/remote-debugging-port|enable-automation/);
    }
  });
});

describe('appCookies', () => {
  it('keeps only app-host session cookies and converts expiry', () => {
    const result = appCookies(
      [
        { name: `${P}.0`, value: 'a', domain: HOST, expires: 1_700_000_000 },
        { name: `${P}.1`, value: 'b', domain: `.${HOST}`, expires: -1 },
        { name: `${P}.0`, value: 'x', domain: 'passport.onix.hydra-systems.net', expires: -1 },
        { name: `${P}.0`, value: 'y', domain: 'onix.hydra-systems.net', expires: -1 },
        { name: `${P}.0`, value: 'z', domain: 'evil-projects.onix.hydra-systems.net', expires: -1 },
        { name: 'other', value: 'o', domain: HOST, expires: -1 },
      ],
      APP,
    );
    expect(result).toEqual([
      { name: `${P}.0`, value: 'a', expires: '2023-11-14T22:13:20.000Z' },
      { name: `${P}.1`, value: 'b' },
    ]);
  });
});

function fakeLauncher(
  handlerFor: (n: number) => (method: string, params?: unknown) => unknown,
  closeOnCreate = false,
): { launch: BrowserLauncher; launches: Array<{ headless: boolean }>; killed: number[]; peers: Array<ReturnType<typeof fakeCdpPeer>> } {
  const launches: Array<{ headless: boolean }> = [];
  const killed: number[] = [];
  const peers: Array<ReturnType<typeof fakeCdpPeer>> = [];
  const launch: BrowserLauncher = async (a) => {
    const n = launches.length;
    launches.push({ headless: a.headless });
    const handler = handlerFor(n);
    // Like a real browser, shut the pipe once told to close.
    const peer: ReturnType<typeof fakeCdpPeer> = fakeCdpPeer((method, params) => {
      if (method === 'Browser.close') setTimeout(() => peer.close(), 1);
      return handler(method, params);
    });
    peers.push(peer);
    if (closeOnCreate) peer.close();
    return { cdp: connectPipe(peer.toBrowser, peer.fromBrowser), kill: () => killed.push(n) };
  };
  return { launch, launches, killed, peers };
}

const cookiesFor = (host: string) => [
  { name: `${P}.0`, value: 'chunk0', domain: host, expires: -1 },
  { name: `${P}.1`, value: 'chunk1', domain: host, expires: -1 },
];
const goodCookies = cookiesFor(HOST);

const base = { appUrl: APP, executable: '/bin/browser', profileDir: '/tmp/unused', headless: true, pollMs: 5 };

describe('captureSession', () => {
  it('resolves once cookies appear on poll 3 and closes the browser', async () => {
    const app = await startFakeApp();
    try {
      let polls = 0;
      const f = fakeLauncher(() => (method) => {
        if (method === 'Storage.getCookies') return { cookies: ++polls >= 3 ? cookiesFor('127.0.0.1') : [] };
        return {};
      });
      const result = await captureSession({
        ...base,
        appUrl: app.url,
        timeoutMs: 2000,
        launch: f.launch,
        validate: (c) => refreshSession(app.url, c),
      });
      expect(result.accessToken).toBe(app.state.issued[0]);
      expect(polls).toBe(3);
      expect(f.peers[0]?.calls).toContain('Browser.close');
      expect(f.killed).toEqual([0]);
    } finally {
      await app.close();
    }
  });

  it('keeps polling while validation says the session expired', async () => {
    let validations = 0;
    const f = fakeLauncher(() => (method) => {
      if (method !== 'Storage.getCookies') return {};
      return { cookies: [{ ...goodCookies[0], value: `v${validations}` }] };
    });
    const result = await captureSession({
      ...base,
      timeoutMs: 2000,
      launch: f.launch,
      validate: async (c: StoredCookie[]) => {
        validations += 1;
        if (validations < 3) throw new SessionExpiredError();
        return { accessToken: 't', accessTokenExpires: LIVE, cookies: c };
      },
    });
    expect(result.accessToken).toBe('t');
    expect(validations).toBe(3);
  });

  it('only revalidates when the cookie set changed', async () => {
    let validations = 0;
    const f = fakeLauncher(() => (method) => (method === 'Storage.getCookies' ? { cookies: goodCookies } : {}));
    await expect(
      captureSession({
        ...base,
        timeoutMs: 60,
        launch: f.launch,
        validate: async () => {
          validations += 1;
          throw new SessionExpiredError();
        },
      }),
    ).rejects.toBeInstanceOf(LoginTimeoutError);
    expect(validations).toBe(1);
  });

  it('rejects with LoginCancelledError when the browser goes away', async () => {
    const f = fakeLauncher(() => () => ({ cookies: [] }));
    const promise = captureSession({ ...base, timeoutMs: 2000, launch: f.launch });
    setTimeout(() => f.peers[0]?.close(), 20);
    await expect(promise).rejects.toBeInstanceOf(LoginCancelledError);
    expect(f.killed).toEqual([0]);
  });

  it('times out, kills the browser and reports the last validation error without secrets', async () => {
    const f = fakeLauncher(() => (method) => (method === 'Storage.getCookies' ? { cookies: goodCookies } : {}));
    const error = await captureSession({
      ...base,
      timeoutMs: 60,
      launch: f.launch,
      validate: async () => {
        throw new Error('Hydra is down');
      },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LoginTimeoutError);
    expect((error as LoginTimeoutError).hint).toContain('npx @andygo.dev/hydra-onix-mcp auth login');
    expect((error as LoginTimeoutError).hint).toContain('Hydra is down');
    expect((error as LoginTimeoutError).hint).not.toContain('chunk0');
    expect(f.killed).toEqual([0]);
  });
});

describe('browserLogin', () => {
  const ok = { accessToken: 't', accessTokenExpires: LIVE, cookies: [] as StoredCookie[] };
  const cookiesHandler = () => (method: string) => (method === 'Storage.getCookies' ? { cookies: goodCookies } : {});
  const emptyHandler = () => () => ({ cookies: [] });

  /** A profile directory that already exists, as after an earlier login. */
  async function usedProfile(): Promise<string> {
    const { paths } = await makeTempHome();
    const profileDir = `${paths.home}/profile`;
    await mkdir(profileDir, { recursive: true });
    return profileDir;
  }

  it('uses a single headless launch when the silent attempt succeeds, saying what it checks', async () => {
    const f = fakeLauncher(cookiesHandler);
    const messages: string[] = [];
    const result = await browserLogin({
      appUrl: APP,
      profileDir: await usedProfile(),
      interactive: true,
      executable: '/bin/browser',
      launch: f.launch,
      validate: async () => ok,
      log: (m) => messages.push(m),
    });
    expect(result.accessToken).toBe('t');
    expect(f.launches).toEqual([{ headless: true }]);
    expect(messages).toEqual(['Checking for an existing Hydra sign-in...']);
  });

  it('skips the silent attempt on a profile it has just created', async () => {
    const { paths } = await makeTempHome();
    const profileDir = `${paths.home}/profile`;
    const f = fakeLauncher(cookiesHandler);
    const messages: string[] = [];
    await browserLogin({
      appUrl: APP,
      profileDir,
      interactive: true,
      executable: '/bin/browser',
      launch: f.launch,
      validate: async () => ok,
      closeDelayMs: 0,
      log: (m) => messages.push(m),
    });
    expect(f.launches).toEqual([{ headless: false }]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('Opening');
    await expect(access(profileDir)).resolves.toBeUndefined();
  });

  it('does not launch at all for a new profile when not interactive', async () => {
    const { paths } = await makeTempHome();
    const profileDir = `${paths.home}/profile`;
    const f = fakeLauncher(cookiesHandler);
    await expect(
      browserLogin({
        appUrl: APP,
        profileDir,
        interactive: false,
        executable: '/bin/browser',
        launch: f.launch,
        silentTimeoutMs: 40,
      }),
    ).rejects.toMatchObject({ name: 'HarnessError', hint: expect.stringContaining('auth login') });
    expect(f.launches).toEqual([]);
    expect(existsSync(profileDir)).toBe(false);
  });

  it('falls back to a visible window and logs the profile path', async () => {
    const profileDir = await usedProfile();
    const f = fakeLauncher((n) => (n === 0 ? emptyHandler() : cookiesHandler()));
    const messages: string[] = [];
    await browserLogin({
      appUrl: APP,
      profileDir,
      interactive: true,
      executable: '/bin/browser',
      launch: f.launch,
      validate: async () => ok,
      silentTimeoutMs: 40,
      timeoutMs: 2000,
      closeDelayMs: 0,
      log: (m) => messages.push(m),
    });
    expect(f.launches).toEqual([{ headless: true }, { headless: false }]);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toBe('Checking for an existing Hydra sign-in...');
    expect(messages[1]).toContain('Opening');
    expect(messages[1]).toContain(profileDir);
  });

  it('does not open a window when not interactive', async () => {
    const f = fakeLauncher(emptyHandler);
    await expect(
      browserLogin({
        appUrl: APP,
        profileDir: await usedProfile(),
        interactive: false,
        executable: '/bin/browser',
        launch: f.launch,
        silentTimeoutMs: 40,
      }),
    ).rejects.toBeInstanceOf(LoginTimeoutError);
    expect(f.launches).toHaveLength(1);
  });

  it('rejects with NoBrowserError when no browser is found', async () => {
    const f = fakeLauncher(emptyHandler);
    const error = await browserLogin({
      appUrl: APP,
      profileDir: '/tmp/unused',
      interactive: true,
      find: async () => undefined,
      launch: f.launch,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NoBrowserError);
    expect((error as NoBrowserError).hint).toContain('auth login --manual');
    expect((error as NoBrowserError).hint).toContain('HYDRA_ONIX_MCP_BROWSER');
    expect(f.launches).toHaveLength(0);
  });
});

interface JarCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  secure: boolean;
  httpOnly: boolean;
}

/**
 * A browser with a cookie jar and tabs, holding a Hydra session whose access
 * token has expired. `signIn(n)` is the session cookie value the n-th opening
 * of the app without one yields (undefined: it stays on the sign-in page).
 */
function staleBrowser(signIn: (n: number) => string | undefined) {
  const cookie = (name: string, value: string, domain: string): JarCookie => ({
    name,
    value,
    domain,
    path: '/',
    expires: -1,
    secure: true,
    httpOnly: true,
  });
  const PASSPORT = 'passport.onix.hydra-systems.net';
  let jar = [
    cookie(`${P}.0`, 'stale', HOST),
    cookie(`${P}.1`, 'stale', HOST),
    cookie(`${P}.0`, 'idp', PASSPORT),
    cookie('theme', 'dark', HOST),
  ];
  let tabs = ['tab-0'];
  let opened = 0;
  const urls: string[] = [];
  const handler = (method: string, params?: unknown): unknown => {
    if (method === 'Storage.getCookies') return { cookies: jar };
    if (method === 'Storage.setCookies') {
      for (const c of (params as { cookies: JarCookie[] }).cookies) {
        jar = jar.filter((x) => !(x.name === c.name && x.domain === c.domain && x.path === c.path));
        if (c.expires < 0 || c.expires * 1000 > Date.now()) jar.push(c);
      }
      return {};
    }
    if (method === 'Target.getTargets') {
      return { targetInfos: [...tabs.map((targetId) => ({ targetId, type: 'page' })), { targetId: 'sw', type: 'service_worker' }] };
    }
    if (method === 'Target.createTarget') {
      const targetId = `tab-${++opened}`;
      tabs.push(targetId);
      urls.push((params as { url: string }).url);
      const value = signIn(opened);
      if (value && !jar.some((c) => c.domain === HOST && c.name.startsWith(P))) jar.push(cookie(P, value, HOST));
      return { targetId };
    }
    if (method === 'Target.closeTarget') {
      tabs = tabs.filter((t) => t !== (params as { targetId: string }).targetId);
      return { success: true };
    }
    return {};
  };
  return { handler, urls, jar: () => jar.map((c) => `${c.domain} ${c.name}=${c.value}`), tabs: () => tabs };
}

/** The session endpoint: a token that is live only for a cookie from a new sign-in. */
const staleAware = async (cookies: StoredCookie[]) => {
  const live = cookies.every((c) => c.value === 'fresh');
  return { accessToken: live ? 'live-token' : 'dead-token', accessTokenExpires: live ? LIVE : EXPIRED, cookies };
};

describe('a web session whose access token has expired', () => {
  it('is dropped from the browser and replaced by signing in again', async () => {
    const browser = staleBrowser(() => 'fresh');
    const f = fakeLauncher(() => browser.handler);
    const result = await captureSession({ ...base, timeoutMs: 2000, launch: f.launch, validate: staleAware });
    expect(result.accessToken).toBe('live-token');
    // Only the app's own session goes: the identity provider still knows the user.
    expect(browser.jar()).toEqual([
      `passport.onix.hydra-systems.net ${P}.0=idp`,
      `${HOST} theme=dark`,
      `${HOST} ${P}=fresh`,
    ]);
    expect(browser.urls).toEqual([`${APP}/`]);
    expect(browser.tabs()).toEqual(['tab-1']);
  });

  it('is dropped again when a request already in flight brings it back', async () => {
    const browser = staleBrowser((n) => (n === 1 ? 'stale-again' : 'fresh'));
    const f = fakeLauncher(() => browser.handler);
    const result = await captureSession({ ...base, timeoutMs: 2000, launch: f.launch, validate: staleAware });
    expect(result.accessToken).toBe('live-token');
  });

  it('opens a visible window when the silent attempt cannot get a live token', async () => {
    const { paths } = await makeTempHome();
    const profileDir = `${paths.home}/profile`;
    await mkdir(profileDir, { recursive: true });
    // Silent: nobody there to sign in. Visible: the profile still holds the stale session.
    const f = fakeLauncher((n) => staleBrowser(() => (n === 0 ? undefined : 'fresh')).handler);
    const result = await browserLogin({
      appUrl: APP,
      profileDir,
      interactive: true,
      executable: '/bin/browser',
      launch: f.launch,
      validate: staleAware,
      pollMs: 5,
      silentTimeoutMs: 60,
      timeoutMs: 2000,
      closeDelayMs: 0,
    });
    expect(f.launches).toEqual([{ headless: true }, { headless: false }]);
    expect(result.accessToken).toBe('live-token');
  });

  it('is not retried for ever when every sign-in yields an expired token', async () => {
    const browser = staleBrowser((n) => `stale-${n}`);
    const f = fakeLauncher(() => browser.handler);
    const error = await captureSession({ ...base, timeoutMs: 200, launch: f.launch, validate: staleAware }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(LoginTimeoutError);
    expect((error as LoginTimeoutError).hint).toContain('already expired');
    expect((error as LoginTimeoutError).hint).not.toContain('dead-token');
    expect(browser.urls).toHaveLength(3);
  });
});

describe('pause before closing the login window', () => {
  const signedIn = () => (method: string) => (method === 'Storage.getCookies' ? { cookies: goodCookies } : {});
  const validate = async (cookies: StoredCookie[]) => ({ accessToken: 't', accessTokenExpires: LIVE, cookies });

  it('keeps a visible window open for a while and says why', async () => {
    const f = fakeLauncher(signedIn);
    const messages: string[] = [];
    let done = false;
    const login = captureSession({
      ...base,
      headless: false,
      timeoutMs: 2000,
      closeDelayMs: 300,
      launch: f.launch,
      validate,
      log: (m) => messages.push(m),
    }).finally(() => (done = true));
    await waitFor(() => messages.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(done).toBe(false);
    expect(f.peers[0]?.calls).not.toContain('Browser.close');
    expect(messages).toEqual([expect.stringMatching(/closes in .* save your password/)]);

    expect((await login).accessToken).toBe('t');
    expect(f.peers[0]?.calls).toContain('Browser.close');
  });

  it('ends early, still signed in, when the user closes the browser', async () => {
    const f = fakeLauncher(signedIn);
    const login = captureSession({
      ...base,
      headless: false,
      timeoutMs: 2000,
      closeDelayMs: 60_000,
      launch: f.launch,
      validate,
      log: () => setTimeout(() => f.peers[0]?.close(), 20),
    });
    expect((await login).accessToken).toBe('t');
  });

  it('does not hold up a headless login', async () => {
    const f = fakeLauncher(signedIn);
    const messages: string[] = [];
    const login = captureSession({
      ...base,
      timeoutMs: 2000,
      closeDelayMs: 60_000,
      launch: f.launch,
      validate,
      log: (m) => messages.push(m),
    });
    expect((await login).accessToken).toBe('t');
    expect(messages).toEqual([]);
  });
});

describe('launch failures', () => {
  it('launchChrome rejects with BrowserLaunchError naming the errno for a missing executable', async () => {
    const error = await launchChrome({
      executable: '/nonexistent/chrome',
      profileDir: '/tmp/unused',
      url: 'https://x/',
      headless: true,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BrowserLaunchError);
    expect((error as Error).message).toContain('ENOENT');
    expect((error as Error).message).toContain('/nonexistent/chrome');
  });

  it('browserLogin does not retry visibly after a launch failure', async () => {
    const { paths } = await makeTempHome();
    await mkdir(`${paths.home}/profile`, { recursive: true });
    let launches = 0;
    const launch: BrowserLauncher = async () => {
      launches += 1;
      throw new BrowserLaunchError('boom');
    };
    await expect(
      browserLogin({
        appUrl: APP,
        profileDir: `${paths.home}/profile`,
        interactive: true,
        executable: '/bin/browser',
        launch,
      }),
    ).rejects.toBeInstanceOf(BrowserLaunchError);
    expect(launches).toBe(1);
  });

  it('reports an immediate pipe close as a launch failure, not a cancel', async () => {
    const peer = fakeCdpPeer(() => ({}));
    peer.close();
    const failure = new BrowserLaunchError('exited immediately');
    const launch: BrowserLauncher = async () => ({
      cdp: connectPipe(peer.toBrowser, peer.fromBrowser),
      kill: () => undefined,
      launchFailure: () => failure,
    });
    await expect(captureSession({ ...base, timeoutMs: 1000, launch })).rejects.toBe(failure);
  });
});

describe('shutdown', () => {
  it('waits for the browser to close its pipe before killing it', async () => {
    const events: string[] = [];
    const peer = fakeCdpPeer((method) => {
      if (method === 'Browser.close') {
        setTimeout(() => {
          events.push('closed');
          peer.close();
        }, 50);
        return {};
      }
      return { cookies: goodCookies };
    });
    const launch: BrowserLauncher = async () => ({
      cdp: connectPipe(peer.toBrowser, peer.fromBrowser),
      kill: () => events.push('kill'),
    });
    await captureSession({
      ...base,
      timeoutMs: 2000,
      launch,
      validate: async (cookies) => ({ accessToken: 't', accessTokenExpires: LIVE, cookies }),
    });
    expect(events).toEqual(['closed', 'kill']);
  });
});

describe.skipIf(process.platform === 'win32')('real pipe fds', () => {
  const wrapper = fileURLToPath(new URL('./fixtures/fake-chrome-bin.sh', import.meta.url));
  const killers: Array<() => void> = [];
  afterEach(() => {
    for (const kill of killers.splice(0)) kill();
  });

  it('captures a session from a spawned fake browser over fds 3 and 4', async () => {
    await chmod(wrapper, 0o755);
    const app = await startFakeApp();
    const previous = process.env.FAKE_CHROME_COOKIES;
    process.env.FAKE_CHROME_COOKIES = JSON.stringify(cookiesFor('127.0.0.1'));
    try {
      const result = await captureSession({
        appUrl: app.url,
        executable: wrapper,
        profileDir: '/tmp/unused',
        headless: true,
        timeoutMs: 10_000,
        pollMs: 20,
        launch: async (a) => {
          const launched = await launchChrome(a);
          killers.push(launched.kill);
          return launched;
        },
        validate: (c) => refreshSession(app.url, c),
      });
      expect(result.accessToken).toBe(app.state.issued[0]);
    } finally {
      if (previous === undefined) delete process.env.FAKE_CHROME_COOKIES;
      else process.env.FAKE_CHROME_COOKIES = previous;
      await app.close();
    }
  });

  // Keep last in this file: killActiveBrowsers also marks the process as shutting down.
  it('killActiveBrowsers kills every launched browser that is still running', async () => {
    await chmod(wrapper, 0o755);
    const { paths } = await makeTempHome();
    const markers = [join(paths.home, 'a.pid'), join(paths.home, 'b.pid')];
    const launched = [];
    const previous = process.env.FAKE_CHROME_MARKER;
    try {
      for (const marker of markers) {
        process.env.FAKE_CHROME_MARKER = marker;
        const browser = await launchChrome({ executable: wrapper, profileDir: '/tmp/unused', url: 'x', headless: true });
        killers.push(browser.kill);
        launched.push(browser);
        await waitFor(() => existsSync(marker), 5_000, 'the fake browser to start');
      }
    } finally {
      if (previous === undefined) delete process.env.FAKE_CHROME_MARKER;
      else process.env.FAKE_CHROME_MARKER = previous;
    }
    const pids = markers.map((m) => Number(readFileSync(m, 'utf8')));
    expect(pids.every(isProcessAlive)).toBe(true);

    killActiveBrowsers();

    await Promise.all(launched.map((b) => b.cdp.closed));
    await waitFor(() => !pids.some(isProcessAlive), 3_000, 'the fake browsers to exit');
    for (const b of launched) b.cdp.dispose();
  });
});
