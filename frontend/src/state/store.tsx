import { createContext, useCallback, useContext, useEffect, useReducer, useRef } from "react";
import { ApiError, api } from "../api/client";
import type { Conversation, Message, Usage } from "../api/types";

/** Title the backend gives new conversations; it auto-titles them on their first message. */
const DEFAULT_TITLE = "New conversation";

export interface AppState {
  conversations: Conversation[];
  selectedId: string | null;
  messages: Message[];
  pending: boolean;
  error: string | null;
  failedText: string | null;
  searchQuery: string;
  creatingConversation: boolean;
}

export const initialState: AppState = {
  conversations: [],
  selectedId: null,
  messages: [],
  pending: false,
  error: null,
  failedText: null,
  searchQuery: "",
  creatingConversation: false,
};

export type Action =
  | { type: "conversations_loaded"; conversations: Conversation[] }
  | { type: "selected"; id: string | null; messages: Message[] }
  | { type: "send_started"; userText: string }
  | { type: "send_succeeded"; message: Message; usage: Usage | null }
  | { type: "send_failed"; error: string; userText: string }
  | { type: "conversation_updated"; id: string; updatedAt: number; title?: string }
  | { type: "error_dismissed" }
  | { type: "search_changed"; query: string }
  | { type: "conversation_create_started" }
  | { type: "conversation_create_finished" };

export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "conversations_loaded":
      return { ...state, conversations: action.conversations };
    case "selected":
      return {
        ...state,
        selectedId: action.id,
        messages: action.messages,
        error: null,
        // Switching conversations invalidates any pending retry: the
        // stashed text belonged to whatever conversation was selected when
        // it failed to send.
        failedText: null,
      };
    case "send_started": {
      const optimistic: Message = {
        id: `local-${Date.now()}`,
        conversation_id: state.selectedId ?? "",
        role: "user",
        content: action.userText,
        latency_ms: null,
        created_at: Date.now() / 1000,
      };
      return {
        ...state,
        pending: true,
        error: null,
        failedText: null,
        messages: [...state.messages, optimistic],
      };
    }
    case "send_succeeded":
      return {
        ...state,
        pending: false,
        messages: [...state.messages, { ...action.message, usage: action.usage }],
      };
    case "send_failed":
      // A failed send never made it into history server-side, so the
      // optimistic user message it appended is orphaned — drop it, and
      // stash its text so the error toast's retry button can re-send it
      // through the normal send flow.
      return {
        ...state,
        pending: false,
        error: action.error,
        failedText: action.userText,
        messages: state.messages.slice(0, -1),
      };
    case "conversation_updated": {
      // Mirrors the backend's list order (pinned first, then most recently
      // updated): the touched conversation moves to the top of its group.
      const target = state.conversations.find((c) => c.id === action.id);
      if (!target) return state;
      const updated: Conversation = {
        ...target,
        updated_at: action.updatedAt,
        title: action.title ?? target.title,
      };
      const rest = state.conversations.filter((c) => c.id !== action.id);
      const index = updated.pinned ? 0 : rest.filter((c) => c.pinned).length;
      return {
        ...state,
        conversations: [...rest.slice(0, index), updated, ...rest.slice(index)],
      };
    }
    case "error_dismissed":
      return { ...state, error: null };
    case "search_changed":
      return { ...state, searchQuery: action.query };
    case "conversation_create_started":
      return { ...state, creatingConversation: true };
    case "conversation_create_finished":
      return { ...state, creatingConversation: false };
    default:
      return state;
  }
}

const AppContext = createContext<ReturnType<typeof buildValue> | null>(null);

/**
 * Several actions (create, rename, delete, search) end with a
 * conversation-list refresh, and nothing stops two of those from being in
 * flight at once. Likewise, quickly clicking two conversation rows fires two
 * `listMessages` requests that may resolve in either order. Each of
 * `refresh()` and `select()` keeps its in-flight request's AbortController
 * in a ref and aborts it when a newer call starts, so a stale response is
 * cancelled rather than allowed to overwrite newer state.
 */
export function buildValue(
  state: AppState,
  dispatch: React.Dispatch<Action>,
  refreshAbortRef: { current: AbortController | null },
  selectAbortRef: { current: AbortController | null },
) {
  const refresh = async (query = state.searchQuery) => {
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    try {
      const conversations = await api.listConversations(query || undefined, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      dispatch({ type: "conversations_loaded", conversations });
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      throw err;
    } finally {
      if (refreshAbortRef.current === controller) refreshAbortRef.current = null;
    }
  };
  const select = async (id: string | null) => {
    selectAbortRef.current?.abort();
    const controller = new AbortController();
    selectAbortRef.current = controller;
    try {
      const messages = id ? await api.listMessages(id, { signal: controller.signal }) : [];
      if (controller.signal.aborted) return;
      dispatch({ type: "selected", id, messages });
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      throw err;
    } finally {
      if (selectAbortRef.current === controller) selectAbortRef.current = null;
    }
  };
  const actions = {
    refresh,
    select,
    newConversation: async () => {
      // Guards against a burst of clicks firing several concurrent creates
      // before the first one lands.
      if (state.creatingConversation) return;
      dispatch({ type: "conversation_create_started" });
      try {
        const conversation = await api.createConversation();
        await refresh();
        await select(conversation.id);
      } finally {
        dispatch({ type: "conversation_create_finished" });
      }
    },
    rename: async (id: string, title: string) => {
      await api.renameConversation(id, title);
      await refresh();
    },
    remove: async (id: string) => {
      await api.deleteConversation(id);
      await refresh();
      if (state.selectedId === id) await select(null);
    },
    send: async (text: string) => {
      if (!state.selectedId || state.pending || !text.trim()) return;
      const id = state.selectedId;
      dispatch({ type: "send_started", userText: text });
      let resp;
      try {
        resp = await api.sendChat({ conversation_id: id, message: text });
      } catch (err) {
        const error =
          err instanceof ApiError ? err.message : `Network error: ${(err as Error).message}`;
        dispatch({ type: "send_failed", error, userText: text });
        return;
      }
      dispatch({ type: "send_succeeded", message: resp.message, usage: resp.usage });
      // The backend bumps `updated_at` on every message, so the conversation
      // moves to the top locally without a list refetch.
      dispatch({ type: "conversation_updated", id, updatedAt: resp.message.created_at });
      // The chat response doesn't carry the title, and the backend only
      // auto-titles a conversation that still has the default title (its
      // first message) — refetch the list only then.
      const title = state.conversations.find((c) => c.id === id)?.title;
      if (!title || title === DEFAULT_TITLE) await refresh();
    },
    retryLast: async () => {
      // Re-sends the text stashed by the last failed send. Routing this
      // through the normal `send` flow means `send_started` clears both
      // `error` and `failedText` as a side effect of starting the new
      // attempt, and a second failure re-stashes correctly.
      const text = state.failedText;
      if (!text) return;
      await actions.send(text);
    },
    setPinned: async (id: string, pinned: boolean) => {
      await api.setPinned(id, pinned);
      await refresh();
    },
    dismissError: () => dispatch({ type: "error_dismissed" }),
    search: async (query: string) => {
      dispatch({ type: "search_changed", query });
      await refresh(query);
    },
  };
  return { state, actions };
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [state, dispatch] = useReducer(reducer, initialState);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const selectAbortRef = useRef<AbortController | null>(null);
  const value = buildValue(state, dispatch, refreshAbortRef, selectAbortRef);
  const refreshOnce = useCallback(value.actions.refresh, []);
  useEffect(() => {
    void refreshOnce();
  }, [refreshOnce]);
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp() {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp outside provider");
  return ctx;
}
