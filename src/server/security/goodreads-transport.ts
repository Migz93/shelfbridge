import { BlockList, isIP } from "node:net";
import { TLSSocket } from "node:tls";
import type { Request } from "express";

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

export const GOODREADS_TRANSPORT_ERROR =
  "Use HTTPS to connect Goodreads. Behind a reverse proxy, configure its address and enable Trust Proxy.";

function matchesAddress(list: BlockList, address: string | undefined): boolean {
  const family = address ? isIP(address) : 0;
  return family !== 0 && list.check(address!, family === 4 ? "ipv4" : "ipv6");
}

export function isGoodreadsTransportSecure(req: Request): boolean {
  if (req.socket instanceof TLSSocket && req.socket.encrypted) return true;
  const peer = req.socket.remoteAddress;
  if (matchesAddress(loopback, req.app.get("listener address")) && matchesAddress(loopback, peer)) return true;

  const proxy = req.app.get("goodreads trusted proxy") as BlockList | undefined;
  return Boolean(proxy && matchesAddress(proxy, peer) && req.secure && req.get("X-Forwarded-Proto") === "https");
}

export function goodreadsTrustedProxy(address: string | undefined): BlockList | undefined {
  if (!address) return undefined;
  const family = isIP(address);
  if (!family) throw new Error("SHELFBRIDGE_GOODREADS_TRUSTED_PROXY must be a single IP address.");
  const proxy = new BlockList();
  proxy.addAddress(address, family === 4 ? "ipv4" : "ipv6");
  return proxy;
}
