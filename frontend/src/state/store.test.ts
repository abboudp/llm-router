import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "../api/client";
import type { Conversation, Message } from "../api/types";
import { buildValue, initialState } from "./store";

vi.mock("../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/client")>()),
  api: {
    listConversations: vi.fn(),
    listMessages: vi.fn(),
    sendChat: vi.fn(),
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function message(overrides: Partial<Message> = {}): Message {
  return {
    id: "m1",
    conversation_id: "c1",
    role: "user",
    content: "hi",
    latency_ms: null,
    created_at: 0,
    ...overrides,
  };
}

describe("buildValue: select() cancellation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("ignores a slow listMessages response that resolves under a newer selection", async () => {
    const slow = deferred<Message[]>();
    const fast: Message[] = [message({ id: "m2", conversation_id: "c2" })];
    vi.mocked(api.listMessages)
      .mockImplementationOnce(() => slow.promise) // select("c1")
      .mockImplementationOnce(async () => fast); // select("c2")

    const dispatch = vi.fn();
    const refreshAbortRef = { current: null };
    const selectAbortRef = { current: null };
    const { actions } = buildValue(initialState, dispatch, refreshAbortRef, selectAbortRef);

    const firstSelect = actions.select("c1"); // stays pending
    const secondSelect = actions.select("c2"); // resolves before the first
    await secondSelect;

    // The newer selection has already dispatched by the time the older,
    // slower request finally resolves.
    slow.resolve([message({ id: "stale", conversation_id: "c1" })]);
    await firstSelect;

    const selectedDispatches = dispatch.mock.calls
      .map(([action]) => action)
      .filter((action) => action.type === "selected");
    // Only the most-recently-initiated select's result was ever applied —
    // the stale "c1" response is discarded rather than clobbering "c2".
    expect(selectedDispatches).toHaveLength(1);
    expect(selectedDispatches[0]).toMatchObject({ id: "c2", messages: fast });
  });

  it("aborts the previous select's request when a new select starts", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    vi.mocked(api.listMessages).mockImplementation(async (_id, opts) => {
      signals.push(opts?.signal);
      return [];
    });
    const { actions } = buildValue(initialState, vi.fn(), { current: null }, { current: null });

    const first = actions.select("c1");
    const second = actions.select("c2");
    await Promise.all([first, second]);

    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
  });

  it("treats an AbortError as a no-op instead of dispatching or throwing", async () => {
    vi.mocked(api.listMessages).mockRejectedValueOnce(
      new DOMException("The operation was aborted.", "AbortError"),
    );
    const dispatch = vi.fn();
    const { actions } = buildValue(initialState, dispatch, { current: null }, { current: null });

    await expect(actions.select("c1")).resolves.toBeUndefined();
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe("buildValue: send()", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.sendChat).mockResolvedValue({
      message: message({ id: "m2", role: "assistant", content: "reply", created_at: 42 }),
      latency_ms: 5,
      model: null,
      usage: null,
    });
    vi.mocked(api.listConversations).mockResolvedValue([]);
  });

  function conversation(overrides: Partial<Conversation> = {}): Conversation {
    return { id: "c1", title: "Hash maps", created_at: 0, updated_at: 0, pinned: false, ...overrides };
  }

  it("moves the conversation to the top without refetching the list once it has a title", async () => {
    const dispatch = vi.fn();
    const state = { ...initialState, selectedId: "c1", conversations: [conversation()] };
    const { actions } = buildValue(state, dispatch, { current: null }, { current: null });

    await actions.send("hello");

    expect(api.listConversations).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledWith({ type: "conversation_updated", id: "c1", updatedAt: 42 });
  });

  it("refetches the list once on the first message so the auto-title shows up", async () => {
    const dispatch = vi.fn();
    const state = {
      ...initialState,
      selectedId: "c1",
      conversations: [conversation({ title: "New conversation" })],
    };
    const { actions } = buildValue(state, dispatch, { current: null }, { current: null });

    await actions.send("hello");

    expect(api.listConversations).toHaveBeenCalledTimes(1);
  });

  it("reports HTTP errors by their detail and other failures as network errors", async () => {
    const state = { ...initialState, selectedId: "c1", conversations: [conversation()] };

    vi.mocked(api.sendChat).mockRejectedValueOnce(new ApiError("conversation not found", 404));
    const httpDispatch = vi.fn();
    await buildValue(state, httpDispatch, { current: null }, { current: null }).actions.send("hi");
    expect(httpDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "send_failed", error: "conversation not found" }),
    );

    vi.mocked(api.sendChat).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const netDispatch = vi.fn();
    await buildValue(state, netDispatch, { current: null }, { current: null }).actions.send("hi");
    expect(netDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "send_failed", error: "Network error: Failed to fetch" }),
    );
  });
});

describe("buildValue: retryLast()", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does nothing when there is no stashed failedText", async () => {
    const dispatch = vi.fn();
    const refreshAbortRef = { current: null };
    const selectAbortRef = { current: null };
    const { actions } = buildValue(
      { ...initialState, failedText: null },
      dispatch,
      refreshAbortRef,
      selectAbortRef,
    );

    await actions.retryLast();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("re-sends the stashed text through the normal send flow", async () => {
    vi.mocked(api.sendChat).mockResolvedValue({
      message: message({ id: "m2", role: "assistant", content: "reply" }),
      latency_ms: 5,
      model: null,
      usage: null,
    });
    vi.mocked(api.listConversations).mockResolvedValue([]);

    const dispatch = vi.fn();
    const refreshAbortRef = { current: null };
    const selectAbortRef = { current: null };
    const state = {
      ...initialState,
      selectedId: "c1",
      failedText: "what is a hash map?",
      error: "network error",
    };
    const { actions } = buildValue(state, dispatch, refreshAbortRef, selectAbortRef);

    await actions.retryLast();

    expect(api.sendChat).toHaveBeenCalledWith(
      expect.objectContaining({ conversation_id: "c1", message: "what is a hash map?" }),
    );
    // The re-send goes through the normal send flow, which starts by
    // dispatching send_started (clearing failedText/error as a side effect).
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "send_started", userText: "what is a hash map?" }),
    );
  });
});
