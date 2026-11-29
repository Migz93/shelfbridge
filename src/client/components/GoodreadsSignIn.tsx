import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { ApiError, apiGet, apiPost, apiDelete } from "../lib/api";
import { useModalA11y } from "../lib/useModalA11y";
import { GOODREADS_SIGN_IN_KEYS, type GoodreadsBrowserInput } from "../../shared/types";

const BASE = "/api/settings/goodreads/browser";
const keys = new Set<string>(GOODREADS_SIGN_IN_KEYS);

export function GoodreadsSignIn({ onClose, onSaved }: { onClose: () => void; onSaved: () => Promise<void> }) {
  const [id, setId] = useState<string>();
  const [image, setImage] = useState("");
  const [error, setError] = useState("");
  const [screenError, setScreenError] = useState("");
  const [saving, setSaving] = useState(false);
  const [opening, setOpening] = useState(false);
  const modal = useModalA11y(true, onClose);
  const active = useRef<string | undefined>(undefined);
  const queued = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    const start = setTimeout(() => void open(), 0);
    return () => clearTimeout(start);
  }, []);

  useEffect(() => () => {
    const current = active.current;
    active.current = undefined;
    if (current) void apiDelete(`${BASE}/${current}`).catch(() => {});
  }, []);

  useEffect(() => {
    if (!id) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const result = await enqueue(() => apiGet<{ image: string; warning?: string }>(`${BASE}/${id}/screen`));
        if (!stopped) {
          setImage(result.image);
          setScreenError(result.warning ?? "");
        }
      } catch (failure) {
        if (stopped) return;
        if (failure instanceof ApiError && (failure.status === 401 || failure.status === 404)) {
          setId(undefined);
          setImage("");
          setScreenError("");
          setError("This Goodreads sign-in ended. Open a new sign-in window to try again.");
          return;
        }
        if (!(failure instanceof ApiError && failure.status === 409)) {
          setImage("");
          setScreenError(failure instanceof Error ? failure.message : "Goodreads browser is unavailable.");
        }
      }
      if (!stopped) timer = setTimeout(() => void refresh(), 700);
    }
    void refresh();
    return () => { stopped = true; clearTimeout(timer); };
  }, [id]);

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = queued.current.then(operation);
    queued.current = result.catch(() => {});
    return result;
  }

  async function open() {
    setOpening(true);
    setError("");
    setScreenError("");
    active.current = "";
    try {
      const result = await apiPost<{ id: string }>(BASE, {});
      if (active.current !== "") {
        await apiDelete(`${BASE}/${result.id}`);
        return;
      }
      active.current = result.id;
      setId(result.id);
    } catch (failure) {
      if (active.current === "") setError(failure instanceof Error ? failure.message : "Could not open Goodreads.");
    } finally { setOpening(false); }
  }

  async function save() {
    if (!id) return;
    setSaving(true);
    setError("");
    try {
      await enqueue(() => apiPost(`${BASE}/${id}/finish`, {}));
      active.current = undefined;
      onClose();
      await onSaved();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not save the Goodreads session.");
    } finally { setSaving(false); }
  }

  function send(input: GoodreadsBrowserInput) {
    if (!id || saving) return;
    void enqueue(async () => {
      if (active.current === id) await apiPost(`${BASE}/${id}/input`, input);
    }).catch(() => setError("The browser could not receive that input. Try again."));
  }

  function click(event: MouseEvent<HTMLImageElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    event.currentTarget.parentElement?.focus();
    send({
      kind: "click",
      x: (event.clientX - bounds.left) / bounds.width,
      y: (event.clientY - bounds.top) / bounds.height
    });
  }

  function type(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      modal.current?.querySelector<HTMLElement>("button:not([disabled])")?.focus();
      return;
    }
    const control = event.ctrlKey || event.metaKey;
    if (control && event.key.toLowerCase() === "v") return;
    if (event.nativeEvent.isComposing || event.altKey || (control && event.key.toLowerCase() !== "a")) return;
    const key = control ? "Control+A" : event.key === "Tab" && event.shiftKey ? "Shift+Tab" : event.key;
    if (keys.has(key)) {
      event.preventDefault();
      event.stopPropagation();
      send({ kind: "key", key: key as typeof GOODREADS_SIGN_IN_KEYS[number] });
    } else if ([...event.key].length === 1) {
      event.preventDefault();
      send({ kind: "text", text: event.key });
    }
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center overflow-y-auto bg-black/60 p-4">
      <div
        ref={modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="goodreads-sign-in-title"
        className="w-full max-w-4xl space-y-4 rounded-xl border border-outline-variant/20 bg-background-container p-4"
      >
        <h2 id="goodreads-sign-in-title" className="text-lg font-semibold">Connect Goodreads</h2>
        <p className="text-sm text-on-surface-variant">
          Sign in on the Goodreads page, then select Save connection. ShelfBridge keeps the resulting session for sync.
        </p>
        {image && (
          <>
            <div
              tabIndex={0}
              role="application"
              aria-label="Goodreads browser. Click to focus, then type or paste. Press Escape to return to ShelfBridge controls."
              onKeyDown={type}
              onPaste={(event) => {
                event.preventDefault();
                const text = event.clipboardData.getData("text").slice(0, 1024);
                if (text) send({ kind: "text", text });
              }}
              className="max-h-[64vh] overflow-auto rounded-md bg-background-container-low focus:outline-primary"
            >
              <img
                src={`data:image/jpeg;base64,${image}`}
                width={900}
                height={700}
                onClick={click}
                draggable={false}
                className="block w-full"
                alt="Goodreads sign-in page"
              />
            </div>
            <div className="flex flex-wrap gap-3">
              <button type="button" onClick={() => send({ kind: "back" })} className="text-sm underline">Back</button>
              <button type="button" onClick={() => send({ kind: "wheel", delta: -460 })} className="text-sm underline">Scroll page up</button>
              <button type="button" onClick={() => send({ kind: "wheel", delta: 460 })} className="text-sm underline">Scroll page down</button>
            </div>
            <label className="block text-sm">
              Send text to the selected field
              <input
                type="password"
                value=""
                autoComplete="off"
                aria-label="Type or paste into the selected Goodreads field"
                onChange={(event) => {
                  const text = event.currentTarget.value.slice(0, 1024);
                  if (text) send({ kind: "text", text });
                }}
                className="ml-3 rounded-md border border-outline-variant/20 bg-background-container-low px-2 py-1"
              />
            </label>
          </>
        )}
        {(error || screenError) && <p role="alert" className="text-sm text-error">{error || screenError}</p>}
        <div className="flex flex-wrap gap-3">
          {id ? (
            <button type="button" disabled={!image || saving} onClick={() => void save()} className="rounded-lg bg-primary-dim px-4 py-2 text-sm disabled:opacity-50">
              {saving ? "Verifying connection…" : "Save connection"}
            </button>
          ) : (
            <button type="button" disabled={opening} onClick={() => void open()} className="rounded-lg bg-primary-dim px-4 py-2 text-sm disabled:opacity-50">
              {opening ? "Opening Goodreads…" : "Open sign-in"}
            </button>
          )}
          <button type="button" onClick={onClose} className="rounded-lg border border-outline-variant/20 px-4 py-2 text-sm">Cancel</button>
        </div>
      </div>
    </div>
  );
}
