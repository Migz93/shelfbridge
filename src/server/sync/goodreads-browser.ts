import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { getValidSession } from "../auth.js";
import { openGoodreadsBrowserProxy } from "../security/goodreads-browser-network.js";
import type { GoodreadsBrowserInput } from "../../shared/types.js";

const SIGN_IN_URL = "https://www.goodreads.com/user/sign_in";
const WINDOW = { width: 900, height: 700 };
const TIMEOUT_MS = 10 * 60_000;
const GOODREADS_SHELF_URL = "https://www.goodreads.com/review/list/1";

type SignIn = {
  id: string;
  owner: string;
  savedVersion: string;
  browser?: Browser;
  context?: BrowserContext;
  page?: Page;
  closeProxy?: () => void;
  launch?: Promise<void>;
  timer: NodeJS.Timeout;
  busy: boolean;
  closing: boolean;
};

let active: SignIn | undefined;

export class GoodreadsBrowserError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function close(state: SignIn): Promise<void> {
  if (state.closing) return;
  state.closing = true;
  clearInterval(state.timer);
  state.closeProxy?.();
  await state.launch?.catch(() => {});
  await state.browser?.close().catch(() => {});
  if (active === state) active = undefined;
}

async function launch(state: SignIn): Promise<void> {
  const proxy = await openGoodreadsBrowserProxy();
  if (state.closing) { proxy.close(); return; }
  state.closeProxy = proxy.close;
  const { chromium } = await import("playwright-core");
  if (state.closing) return;
  state.browser = await chromium.launch({
    executablePath: process.env["GOODREADS_BROWSER_PATH"] || undefined,
    proxy: { server: proxy.url, bypass: "<-loopback>" },
    args: ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
    timeout: 20_000,
    env: { PATH: process.env["PATH"], HOME: tmpdir(), LANG: "C.UTF-8" }
  });
  state.browser.once("disconnected", () => { void close(state); });
  if (state.closing) return;
  state.context = await state.browser.newContext({
    viewport: WINDOW, acceptDownloads: false, serviceWorkers: "block"
  });
  const page = await state.context.newPage();
  state.page = page;
  state.context.on("page", (popup) => {
    state.page = popup;
    popup.once("close", () => { if (state.page === popup) state.page = page; });
  });
  await page.goto(SIGN_IN_URL, { waitUntil: "domcontentloaded", timeout: 20_000 });
}

export async function startGoodreadsSignIn(owner: string, savedVersion: string): Promise<string> {
  if (active) throw new GoodreadsBrowserError("A Goodreads sign-in is already open. Finish or cancel it first.", 409);
  const expiresAt = Date.now() + TIMEOUT_MS;
  const timer = setInterval(() => {
    try {
      if (Date.now() >= expiresAt || !getValidSession(owner)) void close(state);
    } catch { void close(state); }
  }, 5_000);
  timer.unref();
  const state: SignIn = { id: randomUUID(), owner, savedVersion, timer, busy: false, closing: false };
  active = state;
  state.launch = launch(state);
  try {
    await state.launch;
    if (!state.closing && state.page) return state.id;
  } catch {
    await close(state);
    throw new GoodreadsBrowserError("The Goodreads sign-in browser could not start. Try again or use manual setup.", 503);
  }
  throw new GoodreadsBrowserError("The Goodreads sign-in was closed.", 404);
}

function ownedSignIn(owner: string, id: string): SignIn {
  if (!active || active.closing || active.owner !== owner || active.id !== id || !active.page || !active.context) {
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

export function readGoodreadsSignInScreen(owner: string, id: string): Promise<Buffer> {
  return withGoodreadsSignIn(owner, id, (_state, page) => page.screenshot({ type: "jpeg", quality: 72, timeout: 5_000 }));
}

export function sendGoodreadsSignInInput(owner: string, id: string, input: GoodreadsBrowserInput): Promise<void> {
  return withGoodreadsSignIn(owner, id, async (_state, page) => {
    if (input.kind === "click") await page.mouse.click(input.x * WINDOW.width, input.y * WINDOW.height);
    else if (input.kind === "wheel") await page.mouse.wheel(0, input.delta);
    else if (input.kind === "text") await page.keyboard.insertText(input.text);
    else await page.keyboard.press(input.key);
  });
}

export async function cancelGoodreadsSignIn(owner: string, id: string): Promise<void> {
  if (active?.owner === owner && active.id === id) await close(active);
}

export function finishGoodreadsSignIn(
  owner: string, id: string, verify: (cookie: string) => Promise<void>, save: (cookie: string, savedVersion: string) => void
): Promise<void> {
  return withGoodreadsSignIn(owner, id, async (state) => {
    const cookies = await state.context!.cookies(GOODREADS_SHELF_URL);
    const cookie = cookies.sort((first, second) => second.path.length - first.path.length)
      .map(({ name, value }) => `${name}=${value}`).join("; ");
    if (!cookie) throw new GoodreadsBrowserError("Sign in to Goodreads before saving the session.", 422);
    await verify(cookie);
    if (state.closing || !getValidSession(owner)) {
      throw new GoodreadsBrowserError("The sign-in session has expired. Start a new one.", 401);
    }
    save(cookie, state.savedVersion);
    await close(state);
  });
}
