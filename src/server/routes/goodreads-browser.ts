import { runtimeWork } from "../runtime-work.js";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { GOODREADS_SIGN_IN_KEYS } from "../../shared/types.js";
import { getDb } from "../db/index.js";
import { readGoodreadsSessionRevision } from "../security/credentials.js";
import { GOODREADS_TRANSPORT_ERROR, isGoodreadsTransportSecure } from "../security/goodreads-transport.js";
import {
  GoodreadsBrowserError, cancelGoodreadsSignIn, finishGoodreadsSignIn,
  readGoodreadsSignInScreen, sendGoodreadsSignInInput, startGoodreadsSignIn
} from "../sync/goodreads-browser.js";
import { verifyGoodreadsSessionAccess } from "../sync/goodreads.js";
import { settingsPatchSchema } from "../validation.js";

const inputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("back") }).strict(),
  z.object({ kind: z.literal("click"), x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict(),
  z.object({ kind: z.literal("wheel"), delta: z.number().int().min(-1200).max(1200) }).strict(),
  z.object({ kind: z.literal("text"), text: z.string().min(1).max(1024) }).strict(),
  z.object({ kind: z.literal("key"), key: z.enum(GOODREADS_SIGN_IN_KEYS) }).strict()
]);

function trackedShelves(): { userId: string; shelf: string | null }[] {
  return getDb().prepare(`
    SELECT DISTINCT g.goodreads_user_id AS userId, g.sync_shelf_name AS shelf
    FROM goodreads_connections g JOIN profiles p ON g.profile_id = p.id
    WHERE g.enabled = 1 AND p.enabled = 1 AND trim(g.goodreads_user_id) <> ''
    ORDER BY userId, shelf
  `).all() as { userId: string; shelf: string | null }[];
}

function report(res: Response, error: unknown) {
  const status = error instanceof GoodreadsBrowserError ? error.status : 502;
  const message = error instanceof GoodreadsBrowserError ? error.message : "Goodreads sign-in could not be completed.";
  res.status(status).json({ formErrors: [message] });
}

export function createGoodreadsBrowserRouter(saveSession: (cookie: string) => void): Router {
  const router = Router();

  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!isGoodreadsTransportSecure(req)) {
      res.status(403).json({ formErrors: [GOODREADS_TRANSPORT_ERROR] });
      return;
    }
    next();
  });
  router.post("/", runtimeWork.handler(async (req, res) => {
    try {
      const id = await startGoodreadsSignIn(req.sessionId!, readGoodreadsSessionRevision(getDb()));
      res.status(201).json({ id });
    } catch (error) { report(res, error); }
  }));
  router.get("/:id/screen", runtimeWork.handler(async (req: Request<{ id: string }>, res) => {
    try {
      const { jpeg, warning } = await readGoodreadsSignInScreen(req.sessionId!, req.params.id);
      res.json({ image: jpeg.toString("base64"), warning });
    } catch (error) { report(res, error); }
  }));
  router.post("/:id/input", runtimeWork.handler(async (req: Request<{ id: string }>, res) => {
    const parsed = inputSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ formErrors: ["Invalid browser input."] }); return; }
    try {
      await sendGoodreadsSignInInput(req.sessionId!, req.params.id, parsed.data);
      res.status(204).end();
    } catch (error) { report(res, error); }
  }));
  router.post("/:id/finish", runtimeWork.handler(async (req: Request<{ id: string }>, res) => {
    try {
      const tracked = trackedShelves();
      await finishGoodreadsSignIn(req.sessionId!, req.params.id, async (cookie, signal) => {
        try {
          await verifyGoodreadsSessionAccess(cookie, tracked, signal);
        } catch {
          throw new GoodreadsBrowserError(
            "Could not verify Goodreads access. Finish signing in and check that this account can view the tracked shelves.",
            422
          );
        }
      }, (cookie, savedVersion) => {
        if (savedVersion !== readGoodreadsSessionRevision(getDb()) || JSON.stringify(tracked) !== JSON.stringify(trackedShelves())) {
          throw new GoodreadsBrowserError("Goodreads settings changed. Start sign-in again to verify the current shelves.", 409);
        }
        const parsed = settingsPatchSchema.safeParse({ goodreads: { sessionCookie: cookie } });
        if (!parsed.success) throw new GoodreadsBrowserError("Goodreads returned an unusable session.", 422);
        saveSession(parsed.data.goodreads!.sessionCookie!);
      });
      res.status(204).end();
    } catch (error) { report(res, error); }
  }));
  router.delete("/:id", runtimeWork.handler(async (req: Request<{ id: string }>, res) => {
    await cancelGoodreadsSignIn(req.sessionId!, req.params.id);
    res.status(204).end();
  }));
  return router;
}
