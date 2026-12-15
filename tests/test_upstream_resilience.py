import asyncio

import httpx

from app.upstream import UpstreamPool

URLS = ["http://u1:9000", "http://u2:9000", "http://u3:9000"]


def _transport(delays_ms: dict[str, float], hits: list[str], statuses: dict[str, int] | None = None):
    async def handler(request: httpx.Request) -> httpx.Response:
        host = request.url.host
        hits.append(host)
        await asyncio.sleep(delays_ms.get(host, 0) / 1000)
        status = (statuses or {}).get(host, 200)
        return httpx.Response(status, json={"completion": host} if status == 200 else {"detail": "x"})

    return httpx.MockTransport(handler)


def _pool(transport, **kw):
    defaults = dict(hedge_after_ms=0, outlier_factor=0, max_attempts=1)
    return UpstreamPool(urls=URLS, transport=transport, **{**defaults, **kw})


def test_slow_replica_is_ejected_from_rotation():
    hits: list[str] = []
    pool = _pool(_transport({"u1": 5, "u2": 5, "u3": 300}, hits), outlier_factor=3, eject_s=60)

    async def run():
        for _ in range(15):
            await pool.forward({"prompt": "p"})
        await pool.aclose()

    asyncio.run(run())
    # u3 gets sampled until it is judged an outlier, then is skipped
    assert hits[-6:].count("u3") == 0
    assert hits.count("u3") == 3


def test_ejected_replica_is_readmitted_after_cooldown():
    hits: list[str] = []
    pool = _pool(_transport({"u1": 5, "u2": 5, "u3": 300}, hits), outlier_factor=3, eject_s=0.05)

    async def run():
        for _ in range(9):
            await pool.forward({"prompt": "p"})
        await asyncio.sleep(0.1)
        for _ in range(3):
            await pool.forward({"prompt": "p"})
        await pool.aclose()

    asyncio.run(run())
    assert "u3" in hits[-3:]


def test_last_available_replica_is_never_ejected():
    hits: list[str] = []
    pool = UpstreamPool(urls=["http://u1:9000"], transport=_transport({"u1": 50}, hits),
                        hedge_after_ms=0, outlier_factor=3, max_attempts=1)

    async def run():
        results = [await pool.forward({"prompt": "p"}) for _ in range(3)]
        await pool.aclose()
        return results

    assert all(status == 200 for status, _ in asyncio.run(run()))


def test_hedge_returns_fast_backup_when_primary_is_slow():
    hits: list[str] = []
    pool = _pool(_transport({"u1": 1000, "u2": 5}, hits), hedge_after_ms=30, max_attempts=2)

    async def run():
        loop = asyncio.get_running_loop()
        start = loop.time()
        result = await pool.forward({"prompt": "p"})
        elapsed = loop.time() - start
        await pool.aclose()
        return result, elapsed

    (status, body), elapsed = asyncio.run(run())
    assert status == 200 and body == {"completion": "u2"}
    assert hits == ["u1", "u2"]
    assert elapsed < 0.5


def test_hedge_goes_to_fastest_known_replica():
    hits: list[str] = []
    pool = _pool(_transport({"u1": 5, "u2": 300, "u3": 5}, hits), hedge_after_ms=50, max_attempts=2)

    async def run():
        for _ in range(9):  # warm up latency stats: u2 is slow
            await pool.forward({"prompt": "p"})
        hits.clear()
        pool._next = 1  # next primary is u2
        result = await pool.forward({"prompt": "p"})
        await pool.aclose()
        return result

    status, _ = asyncio.run(run())
    assert status == 200
    assert hits[0] == "u2" and hits[1] in ("u1", "u3")


def test_no_hedge_when_primary_is_fast():
    hits: list[str] = []
    pool = _pool(_transport({"u1": 5}, hits), hedge_after_ms=200, max_attempts=2)

    async def run():
        result = await pool.forward({"prompt": "p"})
        await pool.aclose()
        return result

    assert asyncio.run(run()) == (200, {"completion": "u1"})
    assert hits == ["u1"]


def test_5xx_is_retried_on_another_replica():
    hits: list[str] = []
    pool = _pool(_transport({}, hits, statuses={"u1": 503}), max_attempts=2)

    async def run():
        result = await pool.forward({"prompt": "p"})
        await pool.aclose()
        return result

    assert asyncio.run(run()) == (200, {"completion": "u2"})
    assert hits == ["u1", "u2"]


def test_all_attempts_failing_returns_last_error():
    hits: list[str] = []
    pool = _pool(_transport({}, hits, statuses={"u1": 503, "u2": 503, "u3": 503}), max_attempts=2)

    async def run():
        result = await pool.forward({"prompt": "p"})
        await pool.aclose()
        return result

    status, _ = asyncio.run(run())
    assert status == 503
    assert len(hits) == 2


def test_upstream_timeout_maps_to_504():
    hits: list[str] = []
    pool = _pool(_transport({"u1": 500}, hits), timeout_s=0.05)

    async def run():
        result = await pool.forward({"prompt": "p"})
        await pool.aclose()
        return result

    status, body = asyncio.run(run())
    assert status == 504
