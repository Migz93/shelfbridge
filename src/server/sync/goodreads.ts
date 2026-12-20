import { load, type CheerioAPI } from "cheerio";
import type { TestResult } from "../../shared/types.js";
import { getSetting } from "../db/index.js";
import { CredentialStorageError, GOODREADS_SESSION_COOKIE } from "../security/credentials.js";

const ORIGIN = "https://www.goodreads.com";
const ALL_SHELVES = "#ALL#";
const PAGE_SIZE = 100;
const REQUIRED_BOOK_CELLS = ["title", "author", "isbn", "isbn13", "cover", "rating", "date_added", "date_read"];
const MAX_PAGES = 200;
const STATUS_SHELVES = new Set(["read", "currently-reading", "to-read", "did-not-finish"]);
const STAR_LABELS = new Map([
  ["did not like it", 1], ["it was ok", 2], ["liked it", 3], ["really liked it", 4], ["it was amazing", 5]
]);
const UNEXPECTED_PAGE = "Goodreads returned an unrecognized shelf page. Saved Goodreads data was kept.";
const SESSION_REQUIRED = "Add a signed-in Goodreads session in Settings → Goodreads.";
const SESSION_EXPIRED = "Goodreads requires sign-in. Replace the session in Settings → Goodreads.";

export interface GoodreadsBook {
  goodreadsId: string;
  title: string;
  author: string | null;
  isbn10: string | null;
  isbn13: string | null;
  seriesName: string | null;
  seriesNumber: string | null;
  shelf: string;
  rating: number | null;
  readAt: string | null;
  dateAdded: string | null;
  updatedAt: string | null;
  bookLink: string;
  coverUrl: string | null;
}

type ShelfFilter = { key: "shelf" | "tag"; name: string };

type ShelfPage = {
  username: string;
  shelves: Map<string, ShelfFilter & { count: number }>;
  selected: ShelfFilter & { count: number };
  books: GoodreadsBook[];
};

class UnknownGoodreadsShelfError extends Error {}

function goodreadsSession(): string {
  try {
    const cookie = getSetting(GOODREADS_SESSION_COOKIE, "");
    if (cookie) return cookie;
  } catch (error) {
    if (!(error instanceof CredentialStorageError)) throw error;
    throw new Error("The saved Goodreads session could not be read. Replace it in Settings → Goodreads.");
  }
  throw new Error(SESSION_REQUIRED);
}

function shelfUserId(value: string): string {
  const id = /^([1-9]\d*)(?:-\S+)?$/.exec(value.trim())?.[1];
  if (!id) throw new Error("Enter a numeric Goodreads user ID or a profile slug beginning with that ID.");
  return id;
}

function shelfLink(href: string | undefined, userId: string): ShelfFilter | null {
  if (!href) return null;
  const url = URL.parse(href, ORIGIN);
  const target = /^\/review\/list\/(\d+)(?:-[^/]+)?\/?$/.exec(url?.pathname ?? "")?.[1];
  if (url?.origin !== ORIGIN || target !== userId) return null;
  const tag = url.searchParams.get("tag");
  if (tag) return { key: "tag", name: tag };
  const shelf = url.searchParams.get("shelf");
  return shelf ? { key: "shelf", name: shelf } : null;
}

function bookDate(candidates: string[], allowMonth = false): string | null {
  for (const value of candidates) {
    const monthName = value.match(/\b[A-Z][a-z]{2,8} \d{1,2}, \d{4}\b/g) ?? [];
    const iso = value.match(/\b\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))?\b/g) ?? [];
    const dates = [...iso, ...monthName.map((day) => `${day} UTC`)].map((date) => Date.parse(date)).filter(Number.isFinite)
      .map((date) => new Date(date).toISOString());
    if (allowMonth) {
      const months = value.match(/\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?) \d{4}\b/gi) ?? [];
      for (const month of months) {
        const date = Date.parse(`${month} UTC`);
        if (Number.isFinite(date)) dates.push(new Date(date).toISOString().slice(0, 7));
      }
    }
    if (dates.length) return dates.sort().at(-1)!;
  }
  return null;
}

function normalizeIsbn(value: string, length: 10 | 13): string | null {
  const compact = value.replace(/[\s-]/g, "").toUpperCase();
  const valid = length === 10 ? /^\d{9}[\dX]$/ : /^\d{13}$/;
  return valid.test(compact) ? compact : null;
}

function parseBook($: CheerioAPI, element: Parameters<CheerioAPI>[0], userId: string, selected: ShelfFilter): GoodreadsBook {
  const row = $(element);
  const cell = (field: string) => row.find(`td.field.${field} > .value`);
  if (REQUIRED_BOOK_CELLS.some((field) => cell(field).length !== 1)) throw new Error(UNEXPECTED_PAGE);
  const text = (field: string) => cell(field).text().replace(/\s+/g, " ").trim();
  const titleLink = cell("title").find('a[href*="/book/show/"]').first();
  const titleAndSeries = (titleLink.attr("title") ?? titleLink.text()).replace(/\s+/g, " ").trim();
  const bookUrl = URL.parse(titleLink.attr("href") ?? "", ORIGIN);
  const goodreadsId = /^\/book\/show\/(\d+)(?:[-.]|$)/.exec(bookUrl?.pathname ?? "")?.[1];
  if (!bookUrl || bookUrl.origin !== ORIGIN || !goodreadsId || !titleAndSeries) throw new Error(UNEXPECTED_PAGE);

  const rowShelves = cell("shelves").find("a.shelfLink").toArray()
    .map((link) => shelfLink($(link).attr("href"), userId))
    .filter((link) => link !== null);
  const exclusiveShelf = rowShelves.find((link) => link.key === "shelf")?.name;
  const shelf = selected.name === ALL_SHELVES ? exclusiveShelf ?? ALL_SHELVES : selected.name;

  const series = /^(.*?)\s+\(([^()]+),\s*#(\d+(?:\.\d+)?)\)$/.exec(titleAndSeries);
  const author = text("author");
  // Goodreads lists authors as "Surname, Given Names" on shelf pages.
  const authorParts = /^([^,]+),\s*([^,]+)$/.exec(author);
  const ratingCell = cell("rating");
  // Another member's shelf shows their rating as a text label, while the
  // editable shelf uses data-rating. The stars in the shelf chooser belong
  // to the signed-in viewer and must never be read here.
  const staticRating = ratingCell.find("[title]").toArray()
    .map((element) => STAR_LABELS.get($(element).attr("title")?.trim().toLowerCase() ?? ""))
    .find((value) => value !== undefined);
  const starValue = Number(ratingCell.find("[data-rating]").first().attr("data-rating") ?? staticRating ?? 0);
  const rating = Number.isFinite(starValue) && starValue > 0 && starValue <= 5 ? starValue : null;
  const readAt = bookDate([
    cell("date_read").find("span[title]").toArray().map((span) => $(span).attr("title")).join(" "),
    text("date_read")
  ], true);
  const dateAdded = bookDate([cell("date_added").find("span[title]").first().attr("title") ?? "", text("date_added")]);
  const updatedAt = bookDate([text("date_updated")]);
  const cover = URL.parse(cell("cover").find("img").first().attr("src") ?? "", ORIGIN);
  const coverUrl = cover?.protocol === "https:" && !cover.pathname.includes("nophoto") && cover.pathname !== "/"
    ? cover.toString()
    : null;

  return {
    goodreadsId,
    title: series?.[1] ?? titleAndSeries,
    author: authorParts ? `${authorParts[2]} ${authorParts[1]}` : author || null,
    isbn10: normalizeIsbn(text("isbn"), 10),
    isbn13: normalizeIsbn(text("isbn13"), 13),
    seriesName: series?.[2] ?? null,
    seriesNumber: series?.[3] ?? null,
    shelf,
    rating,
    readAt,
    dateAdded,
    updatedAt,
    bookLink: bookUrl.toString(),
    coverUrl
  };
}

export function parseGoodreadsShelfPage(html: string, userId: string, filter: ShelfFilter): ShelfPage {
  const $ = load(html);
  const pageTitle = /^(.+?)[’']s (?:.+ )?books on Goodreads \(([\d,]+) books?\)$/i.exec($("title").text().trim());
  const username = pageTitle?.[1];
  const total = Number(pageTitle?.[2]?.replaceAll(",", ""));
  const sidebar = $("#paginatedShelfList");
  const selectedLink = $("a.selectedShelf");
  const booksBody = $("#booksBody");
  if (!username || !Number.isSafeInteger(total) || sidebar.length !== 1 || selectedLink.length !== 1
    || (total > 0 ? booksBody.length !== 1 : booksBody.length > 1)) {
    throw new Error(UNEXPECTED_PAGE);
  }

  const shelves: ShelfPage["shelves"] = new Map();
  for (const element of sidebar.find("a[href]").add(selectedLink).toArray()) {
    const link = $(element);
    const target = shelfLink(link.attr("href"), userId);
    const countText = /\(([\d,]+)\)\s*$/.exec(link.text().replace(/[\u200e\u200f]/g, ""))?.[1];
    const count = Number(countText?.replaceAll(",", ""));
    if (!target || !Number.isSafeInteger(count)) continue;
    const previous = shelves.get(target.name);
    if (previous && (previous.key !== target.key || previous.count !== count)) throw new Error(UNEXPECTED_PAGE);
    shelves.set(target.name, { ...target, count });
  }

  const selectedTarget = shelfLink(selectedLink.attr("href"), userId);
  const selected = shelves.get(filter.name);
  if (!selectedTarget || selectedTarget.name !== filter.name || !selected || selected.key !== selectedTarget.key) {
    throw new UnknownGoodreadsShelfError("Goodreads did not return the requested user's shelf. Check the user ID, shelf and sharing settings.");
  }
  // The title describes the actual results. The sidebar's All badge can
  // include entries outside those results, so only use it for discovery.
  if (selected.name !== ALL_SHELVES && selected.count !== total) throw new Error(UNEXPECTED_PAGE);
  const books = booksBody.find('tr[id^="review_"]').toArray().map((row) => parseBook($, row, userId, selected));
  return { username, shelves, selected: { ...selected, count: total }, books };
}

async function fetchShelfPage(session: string, userId: string, filter: ShelfFilter, page: number, signal?: AbortSignal): Promise<ShelfPage> {
  signal?.throwIfAborted();
  const url = new URL(ORIGIN);
  url.pathname = `/review/list/${userId}`;
  url.searchParams.set(filter.key, filter.name);
  url.searchParams.set("per_page", String(PAGE_SIZE));
  url.searchParams.set("page", String(page));
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Cookie: session, "User-Agent": "ShelfBridge shelf sync" },
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000)
    });
  } catch {
    throw new Error("Could not reach Goodreads. Try again later.");
  }
  if (response.status !== 200) {
    const redirect = URL.parse(response.headers.get("location") ?? "", ORIGIN)?.pathname;
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || ["/user/sign_in", "/user/new"].includes(redirect ?? "")) {
      throw new Error(SESSION_EXPIRED);
    }
    if (response.status === 403) throw new Error("Goodreads denied access. Check the saved session and the tracked shelf's sharing settings.");
    if (response.status === 202 || response.status === 429) {
      throw new Error("Goodreads temporarily blocked the shelf request. Try again later.");
    }
    throw new Error(`Goodreads returned HTTP ${response.status} while reading the shelf.`);
  }
  let html: string;
  try {
    html = await response.text();
  } catch {
    throw new Error("Goodreads did not return the complete shelf page. Try again later.");
  }
  if (/<title>\s*(?:Sign in|Sign up)\b/i.test(html)) throw new Error(SESSION_EXPIRED);
  return parseGoodreadsShelfPage(html, userId, filter);
}

async function fetchCompleteShelf(session: string, id: string, filter: ShelfFilter): Promise<ShelfPage> {
  let first: ShelfPage;
  try {
    first = await fetchShelfPage(session, id, filter, 1);
  } catch (error) {
    if (!(error instanceof UnknownGoodreadsShelfError) || filter.key !== "shelf"
      || filter.name === ALL_SHELVES || STATUS_SHELVES.has(filter.name)) throw error;
    first = await fetchShelfPage(session, id, { key: "tag", name: filter.name }, 1);
  }
  const count = first.selected.count;
  const pages = Math.max(1, Math.ceil(count / PAGE_SIZE));
  if (pages > MAX_PAGES) throw new Error("The Goodreads shelf exceeds the pagination limit. Saved Goodreads data was kept.");

  const books = new Map<string, GoodreadsBook>();
  for (let pageNumber = 1; pageNumber <= pages; pageNumber++) {
    const page = pageNumber === 1 ? first : await fetchShelfPage(session, id, first.selected, pageNumber);
    const expected = Math.min(PAGE_SIZE, count - (pageNumber - 1) * PAGE_SIZE);
    if (page.selected.count !== count || page.selected.key !== first.selected.key || page.books.length !== expected) {
      throw new Error("The Goodreads shelf count changed or a page was incomplete. Saved Goodreads data was kept.");
    }
    for (const book of page.books) {
      if (books.has(book.goodreadsId)) {
        throw new Error("Goodreads returned duplicate books across a shelf. Saved Goodreads data was kept.");
      }
      books.set(book.goodreadsId, book);
    }
  }
  return { ...first, books: [...books.values()] };
}

export async function fetchGoodreadsBooksWithSession(session: string, userId: string, shelves?: string[]): Promise<GoodreadsBook[]> {
  const id = shelfUserId(userId);
  if (shelves) {
    const books = new Map<string, GoodreadsBook>();
    for (const name of shelves) {
      const shelf = await fetchCompleteShelf(session, id, { key: "shelf", name });
      for (const book of shelf.books) if (!books.has(book.goodreadsId)) books.set(book.goodreadsId, book);
    }
    return [...books.values()];
  }

  const library = await fetchCompleteShelf(session, id, { key: "shelf", name: ALL_SHELVES });
  if (library.books.every((book) => book.shelf !== ALL_SHELVES)) return library.books;

  // When viewing another account the All view can show the viewer's shelves
  // instead of the tracked member's. Goodreads links exclusive shelves
  // (including custom ones) with shelf= and overlapping tags with tag=.
  // Keep All authoritative for membership and recover state from the shelves.
  const books = new Map(library.books.map((book) => [book.goodreadsId, book]));
  const classified = new Set<string>();
  for (const shelf of library.shelves.values()) {
    if (shelf.name === ALL_SHELVES || shelf.key !== "shelf" || shelf.count === 0) continue;
    const snapshot = await fetchCompleteShelf(session, id, shelf);
    for (const book of snapshot.books) {
      if (classified.has(book.goodreadsId) || !books.has(book.goodreadsId)) {
        throw new Error("The Goodreads library changed across shelves. Saved Goodreads data was kept.");
      }
      classified.add(book.goodreadsId);
      books.set(book.goodreadsId, book);
    }
  }
  return [...books.values()].map((book) => book.shelf === ALL_SHELVES ? { ...book, shelf: "all" } : book);
}

export async function fetchAllGoodreadsBooks(userId: string, shelves?: string[]): Promise<GoodreadsBook[]> {
  return fetchGoodreadsBooksWithSession(goodreadsSession(), userId, shelves);
}

export async function fetchGoodreadsCustomShelves(userId: string): Promise<string[]> {
  const page = await fetchShelfPage(goodreadsSession(), shelfUserId(userId), { key: "shelf", name: ALL_SHELVES }, 1);
  return [...page.shelves.keys()].filter((name) => name !== ALL_SHELVES && !STATUS_SHELVES.has(name)).sort();
}

export async function testGoodreadsUser(userId: string): Promise<TestResult> {
  if (!userId.trim()) return { ok: false, message: "No Goodreads user ID provided." };
  try {
    const page = await fetchShelfPage(goodreadsSession(), shelfUserId(userId), { key: "shelf", name: ALL_SHELVES }, 1);
    return { ok: true, message: `Goodreads shelves are accessible for ${page.username}.`, username: page.username };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Could not read Goodreads shelves." };
  }
}


export async function verifyGoodreadsSessionAccess(
  session: string, tracked: { userId: string; shelf: string | null }[], signal: AbortSignal = AbortSignal.timeout(45_000)
): Promise<void> {
  signal.throwIfAborted();
  const response = await fetch(ORIGIN, {
    headers: { Cookie: session, "User-Agent": "ShelfBridge shelf sync" },
    redirect: "manual",
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)])
  });
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Goodreads sign-in could not be verified.");
  }
  const html = await response.text();
  if (!html.includes(":signed_in'") && !html.includes('"authContextParams":{"signedIn":true')) {
    throw new Error("Goodreads sign-in could not be verified.");
  }

  for (const { userId, shelf } of tracked) {
    const id = shelfUserId(userId);
    const name = shelf?.trim() || ALL_SHELVES;
    try {
      await fetchShelfPage(session, id, { key: "shelf", name }, 1, signal);
    } catch (error) {
      if (!(error instanceof UnknownGoodreadsShelfError) || name === ALL_SHELVES || STATUS_SHELVES.has(name)) throw error;
      await fetchShelfPage(session, id, { key: "tag", name }, 1, signal);
    }
  }
}
