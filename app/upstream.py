"""Upstream replica pool: rotation with slow-replica ejection and hedged requests."""
import asyncio
import logging
import statistics
import time
from collections import deque
from dataclasses import dataclass, field

import httpx

from .config import env_float, upstream_urls
from .middleware.logging import request_id_var

logger = logging.getLogger("llm-router.upstream")

_WINDOW = 5
_MIN_SAMPLES = 3
_MIN_OUTLIER_GAP_MS = 250.0
_FAILURES_TO_EJECT = 3


@dataclass
class _Replica:
    url: str
    recent_ms: deque = field(default_factory=lambda: deque(maxlen=_WINDOW))
    failures: int = 0
    ejected_until: float = 0.0

    def available(self, now: float) -> bool:
        return self.ejected_until <= now

    @property
    def latency_ms(self) -> float | None:
        """Median of recent attempts: robust to an occasional slow response."""
        if len(self.recent_ms) < _MIN_SAMPLES:
            return None
        return statistics.median(self.recent_ms)


class UpstreamPool:
    """Forwards completions to a fleet of replicas.

    - Rotation skips replicas ejected for being latency outliers (median of
      recent attempts more than `outlier_factor`x that of healthy peers) or for
      repeated 5xx/transport failures; they are re-admitted after `eject_s`.
    - If no attempt has answered within `hedge_after_ms`, or one fails with a
      5xx, another attempt goes to the fastest untried replica and the first
      good answer wins. Up to `max_attempts` attempts are made per request.
    Setting `outlier_factor`, `hedge_after_ms` or `timeout_s` to 0 disables it.
    """

    def __init__(self, urls: list[str] | None = None,
                 transport: httpx.AsyncBaseTransport | None = None, *,
                 hedge_after_ms: float | None = None,
                 max_attempts: int | None = None,
                 timeout_s: float | None = None,
                 outlier_factor: float | None = None,
                 eject_s: float | None = None):
        self._replicas = [_Replica(u) for u in (urls or upstream_urls())]
        self._next = 0
        self._hedge_after_s = _opt(hedge_after_ms, "UPSTREAM_HEDGE_AFTER_MS", 400) / 1000
        self._max_attempts = max(1, int(_opt(max_attempts, "UPSTREAM_MAX_ATTEMPTS", 3)))
        self._outlier_factor = _opt(outlier_factor, "UPSTREAM_OUTLIER_FACTOR", 3)
        self._eject_s = _opt(eject_s, "UPSTREAM_EJECT_S", 30)
        self._timeout_s = _opt(timeout_s, "UPSTREAM_TIMEOUT_S", 10) or None
        self._client = httpx.AsyncClient(timeout=self._timeout_s, transport=transport)

    async def forward(self, payload: dict) -> tuple[int, dict]:
        tried = [self._pick()]
        pending = {asyncio.create_task(self._attempt(tried[0], payload))}
        result: tuple[int, dict] = (502, {"detail": "no upstream available"})
        try:
            while pending:
                can_add = len(tried) < self._max_attempts
                wait_s = self._hedge_after_s if (can_add and self._hedge_after_s) else None
                done, pending = await asyncio.wait(
                    pending, timeout=wait_s, return_when=asyncio.FIRST_COMPLETED
                )
                for task in done:
                    result = task.result()
                    if result[0] < 500:
                        return result
                if can_add:
                    replica = self._pick(exclude=tried, fastest=True)
                    if replica is not None:
                        tried.append(replica)
                        pending.add(asyncio.create_task(self._attempt(replica, payload)))
            return result
        finally:
            for task in pending:
                task.cancel()

    async def aclose(self) -> None:
        await self._client.aclose()

    def _pick(self, exclude: list[_Replica] = (), fastest: bool = False) -> _Replica | None:
        now = time.monotonic()
        n = len(self._replicas)
        candidates = [
            (self._next + i) % n for i in range(n)
            if self._replicas[(self._next + i) % n] not in exclude
        ]
        healthy = [i for i in candidates if self._replicas[i].available(now)]
        pool = healthy or candidates
        if not pool:
            return None
        if fastest:
            latency = [self._replicas[i].latency_ms for i in pool]
            return self._replicas[pool[min(range(len(pool)), key=lambda k: (
                latency[k] is None, latency[k] or 0))]]
        self._next = (pool[0] + 1) % n
        return self._replicas[pool[0]]

    async def _attempt(self, replica: _Replica, payload: dict) -> tuple[int, dict]:
        start = time.monotonic()
        try:
            resp = await asyncio.wait_for(
                self._client.post(f"{replica.url}/v1/completions", json=payload),
                self._timeout_s,
            )
            status, body = resp.status_code, resp.json()
        except asyncio.CancelledError:
            # Lost the hedge race: elapsed time is a lower bound on its latency.
            self._observe(replica, start, "cancelled", ok=True)
            raise
        except (TimeoutError, httpx.TimeoutException):
            status, body = 504, {"detail": "upstream timeout"}
        except (httpx.HTTPError, ValueError) as exc:
            status, body = 502, {"detail": f"upstream error: {exc.__class__.__name__}"}
        self._observe(replica, start, status, ok=status < 500)
        return status, body

    def _observe(self, replica: _Replica, start: float, outcome, ok: bool) -> None:
        elapsed_ms = (time.monotonic() - start) * 1000
        logger.info(
            "upstream replica=%s outcome=%s upstream_ms=%.1f request_id=%s",
            replica.url, outcome, elapsed_ms, request_id_var.get(),
        )
        replica.recent_ms.append(elapsed_ms)
        replica.failures = 0 if ok else replica.failures + 1
        if (self._outlier_factor and replica.available(time.monotonic())
                and self._is_outlier(replica)):
            self._eject(replica)

    def _is_outlier(self, replica: _Replica) -> bool:
        now = time.monotonic()
        peers = [r for r in self._replicas if r is not replica and r.available(now)]
        if not peers:
            return False  # never eject the last available replica
        if replica.failures >= _FAILURES_TO_EJECT:
            return True
        peer_ms = [r.latency_ms for r in peers if r.latency_ms is not None]
        if replica.latency_ms is None or not peer_ms:
            return False
        baseline = statistics.median(peer_ms)
        return replica.latency_ms > max(self._outlier_factor * baseline,
                                     baseline + _MIN_OUTLIER_GAP_MS)

    def _eject(self, replica: _Replica) -> None:
        logger.warning(
            "upstream ejecting replica=%s latency_ms=%.1f failures=%d for_s=%.0f",
            replica.url, replica.latency_ms or 0, replica.failures, self._eject_s,
        )
        replica.ejected_until = time.monotonic() + self._eject_s
        replica.recent_ms.clear()
        replica.failures = 0


def _opt(value: float | None, env: str, default: float) -> float:
    return value if value is not None else env_float(env, default)
