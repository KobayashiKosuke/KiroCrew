"""Per-document capabilities and stream authority for the pane relay (RFC
rfc-remote-crew-pane-relay).

A model-written document (a widget or artifact frame, an artifact download) is
never served under the pane capability: the pane relay redirects it to
``/instance-doc/<doc-capability>/<path>``, whose capability fetches only that one
document. Separately, a relayed HTTP stream ends when the capability that opened
it stops validating.
"""

from __future__ import annotations

import asyncio
import types

import aiohttp
import pytest
from aiohttp.test_utils import TestClient, TestServer
from instances_helpers import _enable
from test_instance_pane_relay_route import _GEN, _PORT, _FakeMgr, _FakeUpstream, _state_with

_DOC = "sandbox-doc/d1/t1"
_REMOTE_DOC_CSP = (
    "sandbox allow-scripts allow-same-origin; connect-src 'none'; "
    "frame-ancestors http://127.0.0.1:7777"
)


def _doc_app(tmp_path, monkeypatch, upstream=None):
    """A real app with both relay routes, a minted pane capability, and the route
    shapes the classifier resolves. Returns (app, pane_cap, mgr, store)."""
    from aiohttp import web

    from kiro_crew.dashboard import instance_pane_doc_relay as doc_mod
    from kiro_crew.dashboard import instance_pane_relay as store_mod
    from kiro_crew.dashboard import instance_pane_relay_route as mod

    _enable(tmp_path, monkeypatch, pane_relay=True)
    mgr = _FakeMgr(upstream=upstream)
    app = web.Application()
    app["state"] = _state_with(mgr)
    store = store_mod.init_store(app)
    cap = store.mint(
        instance_id="cdd2",
        forward_generation=_GEN,
        forward_port=_PORT,
        pane_slot="",
        peer="ip:127.0.0.1",
    )

    async def _ok(_request):
        return web.Response(text="ok")

    for method, pattern in (
        ("GET", "/sandbox-doc/{doc_id}/{token}"),
        ("GET", "/api/artifact-downloads/{doc_id}"),
        ("GET", "/api/artifacts/{slug}"),
        ("GET", "/api/ws"),
    ):
        app.router.add_route(method, pattern, _ok)
    app.router.add_route("*", "/instance-pane/{tail:.*}", mod.api_instance_pane_relay)
    app.router.add_get("/instance-doc/{tail:.*}", doc_mod.api_instance_doc_relay)
    return app, cap, mgr, store


async def _doc_location(client, cap, path=_DOC):
    resp = await client.get(f"/instance-pane/{cap}/{path}", allow_redirects=False)
    assert resp.status == 302
    return resp, resp.headers["Location"]


@pytest.mark.asyncio
async def test_a_document_is_redirected_off_the_pane_capability(tmp_path, monkeypatch):
    app, cap, mgr, _store = _doc_app(tmp_path, monkeypatch)
    async with TestClient(TestServer(app)) as client:
        resp, location = await _doc_location(client, cap)
        assert location.startswith("/instance-doc/") and location.endswith("/" + _DOC)
        assert cap not in location, "the document's own URL must not carry the pane capability"
        assert resp.headers["Referrer-Policy"] == "no-referrer"
    assert mgr.calls == [], "the redirect itself forwards nothing"


@pytest.mark.asyncio
async def test_the_document_loads_opaque_with_no_referrer(tmp_path, monkeypatch):
    upstream = _FakeUpstream(
        headers={"Content-Type": "text/html", "Content-Security-Policy": _REMOTE_DOC_CSP},
        chunks=(b"<p>doc</p>",),
    )
    app, cap, mgr, _store = _doc_app(tmp_path, monkeypatch, upstream=upstream)
    async with TestClient(TestServer(app)) as client:
        _resp, location = await _doc_location(client, cap)
        doc = await client.get(location)
        assert doc.status == 200
        assert await doc.read() == b"<p>doc</p>"
        assert cap not in str(doc.url)
        csp = doc.headers["Content-Security-Policy"]
        assert csp.startswith("sandbox allow-scripts") and "allow-same-origin" not in csp
        assert "frame-ancestors" not in csp and "connect-src 'none'" in csp
        assert doc.headers["Referrer-Policy"] == "no-referrer"
        assert "Access-Control-Allow-Origin" not in doc.headers
    assert mgr.calls[-1][1:3] == ("GET", _DOC)


@pytest.mark.asyncio
@pytest.mark.parametrize("other", ["api/artifacts/x", "api/ws", "sandbox-doc/d2/t2", ""])
async def test_a_doc_capability_reaches_nothing_but_its_document(tmp_path, monkeypatch, other):
    app, cap, mgr, _store = _doc_app(tmp_path, monkeypatch)
    async with TestClient(TestServer(app)) as client:
        _resp, location = await _doc_location(client, cap)
        doc_cap = location.split("/")[2]
        resp = await client.get(f"/instance-doc/{doc_cap}/{other}")
        assert resp.status == 404
        query = await client.get(location + "?extra=1")
        assert query.status == 404, "a different query is a different document"
    assert mgr.calls == []


@pytest.mark.asyncio
async def test_a_doc_capability_opens_no_websocket(tmp_path, monkeypatch):
    app, cap, mgr, _store = _doc_app(tmp_path, monkeypatch)
    async with TestClient(TestServer(app)) as client:
        _resp, location = await _doc_location(client, cap)
        with pytest.raises(Exception):
            await client.ws_connect(location, headers={"Origin": "null"})
    assert mgr.calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["POST", "PUT", "DELETE"])
async def test_a_doc_capability_refuses_every_method_but_get(tmp_path, monkeypatch, method):
    app, cap, mgr, _store = _doc_app(tmp_path, monkeypatch)
    async with TestClient(TestServer(app)) as client:
        _resp, location = await _doc_location(client, cap)
        resp = await client.request(method, location, headers={"Origin": "null"})
        assert resp.status == 405
    assert mgr.calls == []


@pytest.mark.asyncio
async def test_a_doc_capability_expires_and_dies_with_its_pane(tmp_path, monkeypatch):
    app, cap, mgr, store = _doc_app(tmp_path, monkeypatch)
    async with TestClient(TestServer(app)) as client:
        _resp, location = await _doc_location(client, cap)
        for entry in store.docs._by_hash.values():
            entry.expires_at = 0.0
        assert (await client.get(location)).status == 404
        _resp, location = await _doc_location(client, cap)
        store._by_hash.clear()  # the pane capability is revoked
        assert (await client.get(location)).status == 404
    assert mgr.calls == []


def test_the_doc_csp_is_always_opaque():
    from kiro_crew.dashboard.instance_pane_doc_relay import doc_csp

    assert doc_csp(None).startswith("sandbox allow-scripts")
    assert "allow-same-origin" not in doc_csp("sandbox allow-same-origin allow-scripts")
    assert doc_csp("default-src 'none'; frame-ancestors 'self'") == (
        "sandbox allow-scripts allow-popups allow-modals allow-downloads; default-src 'none'"
    )


class _EndlessUpstream:
    """A remote stream that sends one chunk, then waits for bytes that never come."""

    status = 200
    headers = {"Content-Type": "text/event-stream"}

    def __init__(self) -> None:
        async def _iter(_n):
            yield b"first"
            await asyncio.Event().wait()

        self.content = types.SimpleNamespace(iter_chunked=_iter)


@pytest.mark.asyncio
async def test_a_stream_ends_when_its_capability_is_revoked(tmp_path, monkeypatch):
    # A watch or event stream is bound to the capability that opened it, like a
    # WebSocket: the recheck runs while the pump waits for upstream bytes.
    from kiro_crew.dashboard import instance_pane_relay_route as mod

    monkeypatch.setattr(
        mod, "_WS_AUTH_RECHECK_SECS", 0.05
    )  # flake-ok: shortens the production recheck cadence; the test awaits the stream end
    app, cap, _mgr, store = _doc_app(tmp_path, monkeypatch, upstream=_EndlessUpstream())
    async with TestClient(TestServer(app)) as client:
        resp = await client.get(f"/instance-pane/{cap}/api/artifacts/x", headers={"Origin": "null"})
        assert await resp.content.readany() == b"first"
        store._by_hash.clear()
        try:
            # The connection is closed under the client; bounded so a stream that
            # keeps going fails the test instead of hanging it.
            await asyncio.wait_for(resp.read(), 5)  # flake-ok: bounded, the close must arrive
        except asyncio.TimeoutError:
            pytest.fail("the stream outlived its capability")
        except aiohttp.ClientError:
            pass  # the closed connection: the expected end
