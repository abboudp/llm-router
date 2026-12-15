# llm-router

LLM gateway with a built-in playground UI — routes generation requests across a fleet of model backends and serves a chat interface for internal use.

## Prerequisites

- Docker
- [uv](https://docs.astral.sh/uv/)
- Python 3.12
- Node >= 22
- [k6](https://k6.io/)

## Quickstart

In separate terminals:

```bash
make services   # start the backend fleet
make ui         # build the playground frontend
make dev        # start the router (serves the API and the UI)
```

Open http://localhost:8000.

Other targets:

```bash
make bench       # run the k6 load harness (single-turn /v1/generate)
make bench-chat  # run the multi-turn /v1/chat scenario (per-turn latency)
make e2e         # run the Playwright end-to-end UI tests
```

## Configuration

| Env var | Default | Description |
|---------|---------|-------------|
| `LLM_SERVICE_URLS` | `http://localhost:9001,...9003` | Comma-separated upstream replicas |
| `UPSTREAM_OUTLIER_FACTOR` | `3` | Eject a replica whose median latency (last 5 attempts) exceeds this multiple of its healthy peers' (`0` disables) |
| `UPSTREAM_EJECT_S` | `30` | How long an ejected replica is skipped before being re-tried |
| `UPSTREAM_HEDGE_AFTER_MS` | `400` | Send a backup request to the fastest untried replica if no answer by then (`0` disables) |
| `UPSTREAM_MAX_ATTEMPTS` | `3` | Max attempts (hedges + 5xx retries) per request |
| `UPSTREAM_TIMEOUT_S` | `10` | Per-attempt HTTP timeout (`0` disables) |
| `CHAT_HISTORY_LIMIT` | `20` | Most recent messages sent upstream as chat context (`0` = full history) |

## API

| Method | Path                                       | Description                              |
|--------|---------------------------------------------|-------------------------------------------|
| POST   | `/v1/generate`                               | Forward a single prompt to the backend fleet |
| POST   | `/v1/chat`                                   | Send a message to a conversation and get a reply |
| GET    | `/v1/info`                                   | App name, version, and available models |
| GET    | `/v1/conversations?q=`                       | List conversations, optionally filtered by title |
| POST   | `/v1/conversations`                          | Create a conversation |
| PATCH  | `/v1/conversations/{id}`                     | Rename and/or pin/unpin a conversation |
| DELETE | `/v1/conversations/{id}`                     | Delete a conversation |
| GET    | `/v1/conversations/{id}/messages?limit=&before=` | List messages in a conversation, with optional pagination |
| GET    | `/v1/conversations/{id}/export`              | Download the conversation as a markdown transcript |

## Layout

- `app/` — FastAPI gateway: generate/chat/info routes, conversation store, markdown export, request logging middleware
- `bench/` — k6 load test script and weighted workload
- `docker-compose.yml` — backend fleet service definitions
- `frontend/` — React + TypeScript playground UI (Vite, Vitest, Testing Library, Playwright)
- `Makefile` — `make services` / `make ui` / `make dev` / `make bench` / `make e2e`
- `pyproject.toml` — Python project and dependencies (uv)
- `scripts/` — helper scripts (e2e stack bootstrap)
- `tests/` — backend unit tests (pytest)
- `uv.lock` — locked Python dependencies
