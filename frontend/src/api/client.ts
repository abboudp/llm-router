import { withQuery } from "../lib/query";
import type { ChatResponse, Conversation, Message } from "./types";

/** An HTTP error response from the API (as opposed to a network failure or an abort). */
export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

async function doFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  if (!resp.ok) {
    let detail = `${resp.status} ${resp.statusText}`;
    try {
      const body = await resp.json();
      if (body.detail) detail = String(body.detail);
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(detail, resp.status);
  }
  if (resp.status === 204) return undefined as T;
  return (await resp.json()) as T;
}

interface InFlightGet {
  promise: Promise<unknown>;
  controller: AbortController;
  waiters: number;
}

/**
 * GETs currently in flight, keyed by `method + path`. Overlapping identical
 * GETs (e.g. two list refreshes fired back to back) share one `fetch`. The
 * shared fetch has its own AbortController and is only aborted once every
 * caller waiting on it has aborted, so one caller cancelling never fails
 * the others.
 */
const inFlightGets = new Map<string, InFlightGet>();

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method ?? "GET").toUpperCase();
  if (method !== "GET") return doFetch<T>(path, init);

  const { signal, ...rest } = init;
  const key = `${method} ${path}`;
  let entry = inFlightGets.get(key);
  if (!entry) {
    const controller = new AbortController();
    const created: InFlightGet = {
      controller,
      waiters: 0,
      promise: doFetch<T>(path, { ...rest, signal: controller.signal }).finally(() => {
        if (inFlightGets.get(key) === created) inFlightGets.delete(key);
      }),
    };
    inFlightGets.set(key, created);
    entry = created;
  }
  const shared = entry;
  shared.waiters += 1;

  return new Promise<T>((resolve, reject) => {
    let released = false;
    const release = (aborted: boolean) => {
      if (released) return;
      released = true;
      signal?.removeEventListener("abort", onAbort);
      shared.waiters -= 1;
      if (aborted && shared.waiters === 0) {
        // The last caller waiting on this fetch gave up: cancel it, and stop
        // new callers from joining a request that is being torn down.
        if (inFlightGets.get(key) === shared) inFlightGets.delete(key);
        shared.controller.abort();
      }
    };
    const onAbort = () => {
      reject(new DOMException("The operation was aborted.", "AbortError"));
      release(true);
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    shared.promise.then(
      (value) => {
        resolve(value as T);
        release(false);
      },
      (err) => {
        reject(err);
        release(false);
      },
    );
  });
}

export const api = {
  listConversations: (q?: string, opts?: { signal?: AbortSignal }) =>
    request<Conversation[]>(withQuery("/v1/conversations", { q }), { signal: opts?.signal }),
  createConversation: (title?: string) =>
    request<Conversation>("/v1/conversations", {
      method: "POST",
      body: JSON.stringify(title ? { title } : {}),
    }),
  renameConversation: (id: string, title: string) =>
    request<Conversation>(`/v1/conversations/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ title }),
    }),
  setPinned: (id: string, pinned: boolean) =>
    request<Conversation>(`/v1/conversations/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ pinned }),
    }),
  deleteConversation: (id: string) =>
    request<void>(`/v1/conversations/${id}`, { method: "DELETE" }),
  listMessages: (id: string, opts?: { limit?: number; before?: string; signal?: AbortSignal }) =>
    request<Message[]>(
      withQuery(`/v1/conversations/${id}/messages`, {
        limit: opts?.limit,
        before: opts?.before,
      }),
      { signal: opts?.signal },
    ),
  sendChat: (params: { conversation_id: string; message: string }) =>
    request<ChatResponse>("/v1/chat", { method: "POST", body: JSON.stringify(params) }),
};
