import logging
import time

from fastapi import APIRouter, HTTPException, Request

from ..config import env_int
from ..middleware.logging import request_id_var
from ..prompting import flatten_history
from ..schemas import ChatRequest, ChatTurnResponse

router = APIRouter(tags=["chat"])

_AUTO_TITLE_LIMIT = 48

logger = logging.getLogger("llm-router.chat")


def _history_limit() -> int | None:
    """Most recent messages sent upstream as context; 0 means unlimited."""
    return env_int("CHAT_HISTORY_LIMIT", 20) or None


@router.post("/v1/chat", response_model=ChatTurnResponse)
async def chat(body: ChatRequest, request: Request):
    store = request.app.state.store
    store_start = time.monotonic()
    conversation = store.get_conversation(body.conversation_id)
    if conversation is None:
        raise HTTPException(status_code=404, detail="conversation not found")

    history = store.list_messages(body.conversation_id, limit=_history_limit())
    prompt = flatten_history(history, body.message)
    store_ms = (time.monotonic() - store_start) * 1000

    start = time.monotonic()
    status, upstream = await request.app.state.pool.forward(
        {"prompt": prompt, "max_tokens": body.max_tokens}
    )
    latency_ms = int((time.monotonic() - start) * 1000)
    store_start = time.monotonic()

    if status != 200:
        raise HTTPException(status_code=status,
                            detail=upstream.get("detail", "upstream error"))

    if not history and conversation["title"] == "New conversation":
        store.update_conversation(body.conversation_id, title=body.message[:_AUTO_TITLE_LIMIT])

    store.add_message(body.conversation_id, "user", body.message)
    assistant = store.add_message(
        body.conversation_id, "assistant", upstream["completion"], latency_ms=latency_ms
    )
    store_ms += (time.monotonic() - store_start) * 1000
    logger.info(
        "chat history_messages=%d prompt_chars=%d upstream_ms=%d store_ms=%.1f request_id=%s",
        len(history), len(prompt), latency_ms, store_ms, request_id_var.get(),
    )
    return {
        "message": assistant,
        "latency_ms": latency_ms,
        "model": upstream.get("model"),
        "usage": upstream.get("usage"),
    }
