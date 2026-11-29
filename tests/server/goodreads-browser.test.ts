import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { assertGoodreadsPageAvailable } from "../../src/server/sync/goodreads-browser.js";
import { isGoodreadsBrowserAuthority, openGoodreadsBrowserProxy } from "../../src/server/security/goodreads-browser-network.js";

test("the Goodreads sign-in browser restricts outbound tunnels to HTTPS login and asset hosts", () => {
  for (const authority of ["www.goodreads.com:443", "www.amazon.com:443", "accounts.google.com:443", "appleid.apple.com:443"]) {
    assert.equal(isGoodreadsBrowserAuthority(authority), true, authority);
  }
  for (const authority of ["127.0.0.1:443", "[::1]:443", "169.254.169.254:443", "www.goodreads.com:80",
    "www.goodreads.com.evil.test:443", "notgoodreads.com:443", "www.goodreads.com@evil.test:443"]) {
    assert.equal(isGoodreadsBrowserAuthority(authority), false, authority);
  }
});

test("the browser proxy rejects loopback and closes its listener when sign-in ends", async () => {
  const proxy = await openGoodreadsBrowserProxy();
  const port = Number(new URL(proxy.url).port);
  try {
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = net.createConnection(port, "127.0.0.1", () => {
        socket.write("CONNECT 127.0.0.1:443 HTTP/1.1\r\nHost: 127.0.0.1:443\r\n\r\n");
      });
      socket.setEncoding("utf8");
      socket.once("data", (data) => { resolve(data); socket.destroy(); });
      socket.once("error", reject);
    });
    assert.match(reply, /^HTTP\/1.1 403/);
  } finally { proxy.close(); }
  await assert.rejects(new Promise<void>((resolve, reject) => {
    const socket = net.createConnection(port, "127.0.0.1", () => { socket.destroy(); resolve(); });
    socket.once("error", reject);
  }), { code: "ECONNREFUSED" });
});


test("a blocked Goodreads navigation reports the HTTP error and manual fallback", () => {
  assert.doesNotThrow(() => assertGoodreadsPageAvailable(200));
  assert.doesNotThrow(() => assertGoodreadsPageAvailable(202));
  assert.throws(() => assertGoodreadsPageAvailable(403), { status: 502, message: /HTTP 403.*manual session setup/ });
});
