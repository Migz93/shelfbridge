import { runtimeWork } from "../runtime-work.js";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { getValidSession } from "../auth.js";
import { openGoodreadsBrowserProxy } from "../security/goodreads-browser-network.js";
import type { GoodreadsBrowserInput } from "../../shared/types.js";

const SIGN_IN_URL = "https://www.goodreads.com/user/sign_in";
const WINDOW = { width: 900, height: 700 };
const TIMEOUT_MS = 10 * 60_000;
const VERIFICATION_TIMEOUT_MS = 45_000;
const GOODREADS_SHELF_URL = "https://www.goodreads.com/review/list/1";

type SignIn = {
  id: string;
  owner: string;
  savedVersion: string;
  expiresAt: number;
  cancellation: AbortController;
  browser?: Browser;
  context?: BrowserContext;
  page?: Page;
  navigationStatuses: WeakMap<Page, number>;
  closeProxy?: () => void;
  launch?: Promise<void>;
  timer: NodeJS.Timeout;
  busy: boolean;
  closing: boolean;
  closePromise?: Promise<void>;
};

let active: SignIn | undefined;
let stopping = false;

export class GoodreadsBrowserError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

function close(state: SignIn): Promise<void> {
  if (state.closePromise) return state.closePromise;
  state.closing = true;
  state.closePromise = runtimeWork.track(Promise.resolve().then(async () => {
    state.cancellation.abort();
    clearInterval(state.timer);
    state.closeProxy?.();
    // Once Chromium is assigned, close it immediately so stalled context/page
    // setup calls reject. If launch is still obtaining the browser, close the
    // late assignment once launch observes that shutdown has started.
    const browser = state.browser;
    if (browser) await browser.close().catch(() => {});
    await state.launch?.catch(() => {});
    if (state.browser !== browser) await state.browser?.close().catch(() => {});
    if (active === state) active = undefined;
  }));
  return state.closePromise;
}

export async function shutdownGoodreadsBrowser(): Promise<void> {
  stopping = true;
  if (active) await close(active);
}

function failedPageMessage(status?: number): string | undefined {
  if (status !== undefined && status >= 400) {
    return `Goodreads could not load the sign-in page (HTTP ${status}). Try again or use manual session setup.`;
  }
  return undefined;
}

export function assertGoodreadsPageAvailable(status?: number): void {
  const message = failedPageMessage(status);
  if (message) throw new GoodreadsBrowserError(message, 502);
}

async function launch(state: SignIn): Promise<void> {
  const proxy = await openGoodreadsBrowserProxy();
  if (state.closing) { proxy.close(); return; }
  state.closeProxy = proxy.close;
  const { chromium } = await import("playwright-core");
  if (state.closing) return;
  state.browser = await chromium.launch({
    executablePath: process.env["GOODREADS_BROWSER_PATH"] || undefined,
    headless: false,
    // The application shutdown handler owns SIGTERM/SIGINT and closes the browser.
    handleSIGTERM: false,
    handleSIGINT: false,
    chromiumSandbox: true,
    proxy: { server: proxy.url, bypass: "<-loopback>" },
    args: ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
    timeout: 20_000,
    env: {
      PATH: process.env["PATH"], HOME: tmpdir(), LANG: "C.UTF-8",
      DISPLAY: process.env["DISPLAY"], XAUTHORITY: process.env["XAUTHORITY"]
    }
  });
  state.browser.once("disconnected", () => { void close(state); });
  if (state.closing) return;
  const context = await state.browser.newContext({
    viewport: WINDOW, acceptDownloads: false, serviceWorkers: "block"
  });
  state.context = context;
  context.on("page", (page) => {
    state.page = page;
    page.once("close", () => {
      if (state.page === page) state.page = context.pages().filter((candidate) => !candidate.isClosed()).at(-1);
    });
  });
  context.on("response", (response) => {
    const request = response.request();
    if (!request.isNavigationRequest()) return;
    // A popup can start a navigation before Playwright assigns it a frame.
    try {
      const frame = request.frame();
      const owner = frame.page();
      if (frame === owner.mainFrame()) state.navigationStatuses.set(owner, response.status());
    } catch { /* No frame is available for this request yet. */ }
  });
  const page = await context.newPage();
  const response = await page.goto(SIGN_IN_URL, { waitUntil: "domcontentloaded", timeout: 20_000 });
  assertGoodreadsPageAvailable(response?.status());
  try {
    // A screenshot can succeed for an empty response. Wait for a visible
    // sign-in control before telling Settings that the browser is ready.
    await page.locator('a[href*="/ap/signin"]:visible, input[type="password"]:visible, iframe[src*="captcha"]:visible')
      .first().waitFor({ state: "visible", timeout: 8_000 });
  } catch {
    assertGoodreadsPageAvailable(state.navigationStatuses.get(page));
    throw new GoodreadsBrowserError("Goodreads did not display a sign-in form. Try again or use manual session setup.", 502);
  }
}

export async function startGoodreadsSignIn(owner: string, savedVersion: string): Promise<string> {
  if (stopping) throw new GoodreadsBrowserError("Server is shutting down.", 503);
  // A tab reload can lose its sign-in ID even if the browser is still open.
  if (active?.owner === owner && !active.closing) await close(active);
  if (stopping) throw new GoodreadsBrowserError("Server is shutting down.", 503);
  if (active) throw new GoodreadsBrowserError("A Goodreads sign-in is already open. Finish or cancel it first.", 409);
  const expiresAt = Date.now() + TIMEOUT_MS;
  const timer = setInterval(() => {
    try {
      if (Date.now() >= state.expiresAt || !getValidSession(owner)) void close(state);
    } catch { void close(state); }
  }, 5_000);
  timer.unref();
  const state: SignIn = {
    id: randomUUID(), owner, savedVersion, expiresAt, cancellation: new AbortController(),
    navigationStatuses: new WeakMap(), timer, busy: false, closing: false
  };
  active = state;
  state.launch = launch(state);
  try {
    await state.launch;
    if (!state.closing && Date.now() < state.expiresAt && state.page) return state.id;
    await close(state);
  } catch (error) {
    await close(state);
    if (error instanceof GoodreadsBrowserError) throw error;
    throw new GoodreadsBrowserError("The sandboxed Goodreads browser could not start. Check your deployment setup or use manual session setup over HTTPS.", 503);
  }
  throw new GoodreadsBrowserError("The Goodreads sign-in was closed.", 404);
}

function ownedSignIn(owner: string, id: string): SignIn {
  if (!active || active.closing || active.owner !== owner || active.id !== id || !active.page || !active.context
      || Date.now() >= active.expiresAt) {
    throw new GoodreadsBrowserError("This Goodreads sign-in has ended. Start a new one.", 404);
  }
  return active;
}

export async function withGoodreadsSignIn<T>(owner: string, id: string, operation: (state: SignIn, page: Page) => Promise<T>): Promise<T> {
  const state = ownedSignIn(owner, id);
  if (state.busy) throw new GoodreadsBrowserError("The sign-in browser is busy.", 409);
  state.busy = true;
  try {
    return await operation(state, state.page!);
  } catch (error) {
    if (error instanceof GoodreadsBrowserError) throw error;
    throw new GoodreadsBrowserError("The Goodreads sign-in browser could not complete that action.", 502);
  } finally {
    state.busy = false;
  }
}

export function readGoodreadsSignInScreen(owner: string, id: string): Promise<{ jpeg: Buffer; warning?: string }> {
  return withGoodreadsSignIn(owner, id, async (state, page) => ({
    jpeg: await page.screenshot({ type: "jpeg", quality: 72, timeout: 5_000 }),
    warning: failedPageMessage(state.navigationStatuses.get(page))
  }));
}

export function sendGoodreadsSignInInput(owner: string, id: string, input: GoodreadsBrowserInput): Promise<void> {
  return withGoodreadsSignIn(owner, id, async (_state, page) => {
    if (input.kind === "back") {
      const options = { waitUntil: "domcontentloaded", timeout: 12_000 } as const;
      if (!(await page.goBack(options))) await page.goto(SIGN_IN_URL, options);
    } else if (input.kind === "click") await page.mouse.click(input.x * WINDOW.width, input.y * WINDOW.height);
    else if (input.kind === "wheel") await page.mouse.wheel(0, input.delta);
    else if (input.kind === "text") await page.keyboard.insertText(input.text);
    else await page.keyboard.press(input.key);
  });
}

export async function cancelGoodreadsSignIn(owner: string, id: string): Promise<void> {
  if (active?.owner === owner && active.id === id) await close(active);
}

export function finishGoodreadsSignIn(
  owner: string, id: string, verify: (cookie: string, signal: AbortSignal) => Promise<void>, save: (cookie: string, savedVersion: string) => void
): Promise<void> {
  return withGoodreadsSignIn(owner, id, async (state) => {
    const cookies = await state.context!.cookies(GOODREADS_SHELF_URL);
    const cookie = cookies.sort((first, second) => second.path.length - first.path.length)
      .map(({ name, value }) => `${name}=${value}`).join("; ");
    if (!cookie) throw new GoodreadsBrowserError("Sign in to Goodreads before saving the session.", 422);
    function checkStillOpen() {
      if (state.closing || Date.now() >= state.expiresAt || !getValidSession(owner)) {
        throw new GoodreadsBrowserError("The sign-in session has expired. Start a new one.", 401);
      }
    }

    checkStillOpen();
    const verificationDeadline = Math.min(state.expiresAt, Date.now() + VERIFICATION_TIMEOUT_MS);
    const timeout = Math.max(1, verificationDeadline - Date.now());
    const signal = AbortSignal.any([state.cancellation.signal, AbortSignal.timeout(timeout)]);
    try {
      await verify(cookie, signal);
    } catch (error) {
      checkStillOpen();
      if (signal.aborted || Date.now() >= verificationDeadline) throw new GoodreadsBrowserError("Goodreads verification timed out. Try saving the connection again.", 504);
      throw error;
    }
    checkStillOpen();
    if (signal.aborted || Date.now() >= verificationDeadline) throw new GoodreadsBrowserError("Goodreads verification timed out. Try saving the connection again.", 504);
    save(cookie, state.savedVersion);
    await close(state);
  });
}
