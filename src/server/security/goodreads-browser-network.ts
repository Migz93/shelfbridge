import { lookup } from "node:dns/promises";
import { createServer } from "node:http";
import { connect, type Socket } from "node:net";
import { isPrivateAddress } from "./outbound.js";

const allowedDomains = [
  "goodreads.com", "gr-assets.com", "amazon.com", "amazon.co.uk", "media-amazon.com",
  "ssl-images-amazon.com", "awswaf.com",
  "accounts.google.com", "gstatic.com", "recaptcha.net", "appleid.apple.com",
  "idmsa.apple.com", "cdn-apple.com"
];

export function isGoodreadsBrowserAuthority(authority: string): boolean {
  const match = /^([a-z0-9.-]+):443$/i.exec(authority);
  if (!match) return false;
  const hostname = match[1]!.toLowerCase();
  return allowedDomains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

export async function openGoodreadsBrowserProxy(): Promise<{ url: string; close: () => void }> {
  const sockets = new Set<Socket>();
  const server = createServer((_req, res) => res.writeHead(403).end());

  function track(socket: Socket) {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  }

  server.on("connection", track);
  server.on("connect", async (req, client, head) => {
    client.on("error", () => client.destroy());
    if (!req.url || !isGoodreadsBrowserAuthority(req.url)) {
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const addresses = await lookup(req.url.slice(0, -4), { all: true }).catch(() => []);
    if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    if (client.destroyed) return;
    // A bridge-networked container may have no IPv6 route even when DNS
    // returns both families. Connect to a validated IPv4 address if available.
    const upstreamAddress = addresses.find(({ family }) => family === 4) ?? addresses[0]!;
    const upstream = connect({ host: upstreamAddress.address, port: 443 });
    track(upstream);
    client.on("error", () => upstream.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    upstream.on("close", () => client.destroy());
    upstream.once("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Goodreads sign-in proxy could not start.");
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
    }
  };
}
