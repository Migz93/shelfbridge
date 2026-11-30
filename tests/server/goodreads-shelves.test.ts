import assert from "node:assert/strict";
import test from "node:test";
import { fetchGoodreadsBooksWithSession, parseGoodreadsShelfPage, verifyGoodreadsSessionAccess } from "../../src/server/sync/goodreads.js";

function bookRow(id: number): string {
  return `<tr id="review_${1000 + id}">
    <td class="field title"><div class="value"><a title="A &amp; B (Series, #2.5)" href="/book/show/${id}-a-b">A &amp; B</a></div></td>
    <td class="field author"><div class="value"><a>Reader, Example</a></div></td>
    <td class="field isbn"><div class="value">0156027801</div></td>
    <td class="field isbn13"><div class="value">9780156027809</div></td>
    <td class="field cover"><div class="value"><img src="https://covers.example.test/image.jpg"></div></td>
    <td class="field rating"><div class="value"><span title="really liked it"></span></div></td>
    <td class="field shelves"><div class="value"><div class="stars" data-rating="1"></div></div></td>
    <td class="field date_added"><div class="value"><span title="October 21, 2026">Oct 21, 2026</span></div></td>
    <td class="field date_read"><div class="value">November 2026</div></td>
  </tr>`;
}

function shelfPage(name: string, ids: number[], count: number, { owner = 42, allBadgeCount = count } = {}): string {
  const filter = encodeURIComponent(name);
  const all = name === "#ALL#";
  const key = name === "want-on-kindle" ? "tag" : "shelf";
  return `<title>Another Reader’s ${all ? "" : `'${name}' `}books on Goodreads (${count} books)</title>
    <a class="selectedShelf" href="/review/list/${owner}?${key}=${filter}">${name} (${allBadgeCount})</a>
    <div id="paginatedShelfList">
      <a href="/review/list/${owner}?shelf=to-read">Want to Read (0)</a>
      <a href="/review/list/${owner}?shelf=currently-reading">Currently Reading (0)</a>
      <a href="/review/list/${owner}?shelf=did-not-finish">Did Not Finish (0)</a>
      ${name === "read" ? "" : `<a href="/review/list/${owner}?shelf=read">Read (${all ? count : 1})</a>`}
    </div>
    <table><tbody id="booksBody">${ids.map(bookRow).join("")}</tbody></table>`;
}

test("a shared shelf uses the tracked member’s rating and preserves partial read dates", () => {
  const result = parseGoodreadsShelfPage(shelfPage("want-on-kindle", [3], 1), "42", { key: "shelf", name: "want-on-kindle" });
  assert.equal(result.selected.key, "tag");
  assert.deepEqual(result.books, [{
    goodreadsId: "3",
    title: "A & B",
    author: "Example Reader",
    isbn10: "0156027801",
    isbn13: "9780156027809",
    seriesName: "Series",
    seriesNumber: "2.5",
    shelf: "want-on-kindle",
    rating: 4,
    readAt: "2026-11",
    dateAdded: "2026-10-21T00:00:00.000Z",
    updatedAt: null,
    bookLink: "https://www.goodreads.com/book/show/3-a-b",
    coverUrl: "https://covers.example.test/image.jpg"
  }]);
});

test("signed-in paging fetches 274 unique books and only sends the session to Goodreads", async (t) => {
  const requests: URL[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    requests.push(url);
    assert.equal(url.origin, "https://www.goodreads.com");
    assert.equal(url.pathname, "/review/list/42");
    assert.equal(init.redirect, "manual");
    assert.equal(new Headers(init.headers).get("cookie"), "session=fixture");
    const page = Number(url.searchParams.get("page"));
    const ids = Array.from({ length: page < 3 ? 100 : 74 }, (_, index) => (page - 1) * 100 + index + 1);
    return new Response(shelfPage("want-on-kindle", ids, 274));
  });
  const books = await fetchGoodreadsBooksWithSession("session=fixture", "42-another-reader", ["want-on-kindle"]);
  assert.equal(books.length, 274);
  assert.equal(new Set(books.map((book) => book.goodreadsId)).size, 274);
  assert.deepEqual(requests.map((url) => url.searchParams.get("page")), ["1", "2", "3"]);
  assert.equal(requests[1]!.searchParams.get("tag"), "want-on-kindle");
});

test("incomplete, repeated, changed and wrong-profile shelf responses are rejected", async (t) => {
  const firstPage = Array.from({ length: 100 }, (_, index) => index + 1);
  for (const [label, secondPage] of [
    ["incomplete", shelfPage("want-on-kindle", [], 101)],
    ["repeated", shelfPage("want-on-kindle", [1], 101)],
    ["missing field", shelfPage("want-on-kindle", [101], 101).replace("field rating", "field unknown")],
    ["changed", shelfPage("want-on-kindle", [101, 102], 102)],
    ["wrong profile", shelfPage("want-on-kindle", [101], 101, { owner: 99 })]
  ]) {
    const mock = t.mock.method(globalThis, "fetch", async (url: URL) => new Response(
      url.searchParams.get("page") === "1" ? shelfPage("want-on-kindle", firstPage, 101) : secondPage
    ));
    try {
      await assert.rejects(fetchGoodreadsBooksWithSession("session=fixture", "42", ["want-on-kindle"]), /Goodreads/, label);
    } finally {
      mock.mock.restore();
    }
  }
});

test("a sign-in redirect is actionable and is never followed with the cookie", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () =>
    new Response(null, { status: 302, headers: { Location: "/user/sign_in" } })
  );
  await assert.rejects(fetchGoodreadsBooksWithSession("session=fixture", "42", ["read"]), /Replace the session in Settings/);
  assert.equal(request.mock.callCount(), 1);
});

test("the All view uses its result count and recovers the tracked member’s exclusive shelves", async (t) => {
  const all = shelfPage("#ALL#", [3, 4], 2, { allBadgeCount: 9 })
    .replace("Read (2)", "Read (1)")
    .replace("</div>\n    <table>", `
      <a href="/review/list/42?tag=want-on-kindle">Want on Kindle (2)</a>
      <a href="/review/list/42?shelf=abandoned">Abandoned (1)</a>
    </div>
    <table>`);
  const requests = t.mock.method(globalThis, "fetch", async (url: URL) => {
    assert.equal(url.searchParams.has("tag"), false, "an overlapping tag must not be fetched for read state");
    switch (url.searchParams.get("shelf")) {
      case "#ALL#": return new Response(all);
      case "read": return new Response(shelfPage("read", [3], 1));
      case "abandoned": return new Response(shelfPage("abandoned", [4], 1));
      default: throw new Error("Unexpected Goodreads shelf request");
    }
  });
  const books = await fetchGoodreadsBooksWithSession("session=fixture", "42");
  assert.equal(requests.mock.callCount(), 3);
  assert.deepEqual(books.map(({ goodreadsId, shelf }) => [goodreadsId, shelf]), [
    ["3", "read"], ["4", "abandoned"]
  ]);
});


test("saving a session requires authentication even when a tracked shelf is public", async (t) => {
  let signedIn = false;
  const requests = t.mock.method(globalThis, "fetch", async (url) => {
    if (url === "https://www.goodreads.com") {
      return new Response(signedIn ? '{"authContextParams":{"signedIn":true}}' : '{"authContextParams":{"signedIn":false}}');
    }
    return new Response(shelfPage("read", [3], 1));
  });
  const shelves = [{ userId: "42", shelf: "read" }];
  await assert.rejects(verifyGoodreadsSessionAccess("session=anonymous", shelves), /sign-in could not be verified/);
  assert.equal(requests.mock.callCount(), 1);
  signedIn = true;
  await verifyGoodreadsSessionAccess("session=signed-in", shelves);
  assert.equal(requests.mock.callCount(), 3);
});

test("verification stops reading tracked shelves when its signal is aborted", async (t) => {
  const controller = new AbortController();
  const requests = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.ok(init.signal);
    if (url === "https://www.goodreads.com") {
      return new Response('{"authContextParams":{"signedIn":true}}');
    }
    controller.abort();
    return new Response(shelfPage("read", [3], 1));
  });
  const shelves = [{ userId: "42", shelf: "read" }, { userId: "42", shelf: "to-read" }];
  await assert.rejects(verifyGoodreadsSessionAccess("session=fixture", shelves, controller.signal), { name: "AbortError" });
  assert.equal(requests.mock.callCount(), 2);
});
