import type { Server } from "node:http";
import type { RequestHandler, Request, Response, NextFunction } from "express";
import type { ParamsDictionary } from "express-serve-static-core";

// Work may outlive the HTTP response which initiated it. Track the actual
// promises and keep draining until their follow-up work has also settled.
export class PendingWork {
  private readonly pending = new Set<Promise<unknown>>();

  track<T>(promise: Promise<T>): Promise<T> {
    this.pending.add(promise);
    const remove = () => { this.pending.delete(promise); };
    void promise.then(remove, remove);
    return promise;
  }

  // Preserve Promise.all's normal fail-fast behavior while retaining each
  // sibling for shutdown if an earlier rejection lets the caller return.
  all<T extends readonly unknown[] | []>(promises: T): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
    for (const promise of promises) this.track(Promise.resolve(promise));
    return Promise.all(promises);
  }

  handler<P = ParamsDictionary>(handler: (req: Request<P>, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler<P> {
    return (req, res, next) => this.track(handler(req, res, next));
  }

  async drain(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled(this.pending);
    }
  }
}

export function registerShutdown(options: {
  server: Server;
  stop: () => Promise<void>;
  close: () => Promise<void>;
  timeoutMs?: number;
}) {
  let stopping = false;
  // A connection which is active when close() begins can become idle later.
  // Reap it after the HTTP server completes its own response bookkeeping.
  options.server.on("request", (_req, res) => {
    res.once("finish", () => {
      if (stopping) setImmediate(() => options.server.closeIdleConnections());
    });
  });

  const shutdown = async (signal: NodeJS.Signals) => {
    if (stopping) return;
    stopping = true;
    console.info(`Shutdown requested (${signal})`);
    const deadline = setTimeout(() => {
      console.error("Shutdown deadline exceeded; exiting with unfinished work");
      process.exit(1);
    }, options.timeoutMs ?? 50_000);

    try {
      const serverClosed = new Promise<void>((resolve, reject) => {
        options.server.close(error => error ? reject(error) : resolve());
      });
      await Promise.all([serverClosed, options.stop()]);
      await options.close();
      // Allow the event loop to flush transport writes and exit on its own.
      // The deadline still catches unexpected handles that keep Node alive.
      deadline.unref();
      console.info("Shutdown complete");
      process.exitCode = 0;
    } catch (error) {
      clearTimeout(deadline);
      console.error("Shutdown failed", error);
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
  process.on("SIGINT", () => { void shutdown("SIGINT"); });
}
