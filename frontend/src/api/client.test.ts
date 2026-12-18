import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "./client";

function deferredResponse() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("api client", () => {
  it("shares one fetch between overlapping identical GETs", async () => {
    const pending = deferredResponse();
    const fetchMock = vi.fn(() => pending.promise);
    vi.stubGlobal("fetch", fetchMock);

    const a = api.listConversations("x");
    const b = api.listConversations("x");
    pending.resolve(json([]));

    await expect(Promise.all([a, b])).resolves.toEqual([[], []]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The entry is cleared once settled, so a later call fetches again.
    fetchMock.mockImplementationOnce(async () => json([]));
    await api.listConversations("x");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not share fetches between different paths or non-GET requests", async () => {
    const fetchMock = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", fetchMock);

    await Promise.all([api.listMessages("c1"), api.listMessages("c2")]);
    await Promise.all([api.setPinned("c1", true), api.setPinned("c1", true)]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("aborting one caller rejects only that caller; the shared fetch survives", async () => {
    const pending = deferredResponse();
    const fetchMock = vi.fn((_path: string, _init?: RequestInit) => pending.promise);
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    const aborted = api.listMessages("c1", { signal: controller.signal });
    const kept = api.listMessages("c1");
    controller.abort();

    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(false);
    pending.resolve(json([]));
    await expect(kept).resolves.toEqual([]);
  });

  it("aborts the underlying fetch once every caller has aborted", async () => {
    const fetchMock = vi.fn((_path: string, _init?: RequestInit) => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    const p = api.listConversations(undefined, { signal: controller.signal });
    controller.abort();

    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it("throws an ApiError carrying the status and the response detail", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ detail: "conversation not found" }, 404)));

    const err = await api.listMessages("nope").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 404, message: "conversation not found" });
  });
});
