"""Stop must end a turn the gateway no longer tracks while the backend runs it.

Regression for B063. ``SessionLifecycleService.stop_turn`` asked the provider to
cancel and, on ``"no_turn"``, returned ``"idle"`` -- reporting no active turn to
stop. ``provider.cancel()`` returns ``"no_turn"`` whenever the provider's
Python-side turn flag (``is_turn_active``) reads inactive, which a prior
``cancel()`` or a synthetic terminal (turn ceiling, cancel-unacked recovery,
consumer abandonment) sets while kiro-cli is still running the prompt on a live
runtime the recovery deliberately did not kill. ``has_unfinished_turn`` reads the
native turn's done boundary independent of that flag, so it stays True while the
backend is still running.

The incident (chat-1795-1796200565): 14 Stops over 21 minutes each logged
``provider.cancel outcome='no_turn'`` -> ``stop_turn outcome=idle (no active
turn)`` while kiro-cli kept running a 48-thread model checker; only
``session_close`` ended it.

These tests drive the real ``stop_turn``. Before the fix the first case fails
(it returns ``"idle"`` and never resets); after the fix ``stop_turn`` escalates
to the hard reset -- which ends THIS session's own backend as ``session_close``
does -- and returns ``"hard"``.
"""

from __future__ import annotations

import asyncio
import logging
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from kiro_crew.session_lifecycle import SessionLifecycleService, SessionLifecycleState
from kiro_crew.session_parts.provider_probes import _provider_has_unfinished_turn

_KEY = "dashboard:chat-b063"


class _FakeProvider:
    """A provider whose cooperative cancel reports ``no_turn``.

    ``turn_survives_disconnect`` is False (a local turn, not a Kiro Cloud one).
    ``has_unfinished_turn`` is the wire-level truth the fix consults.
    """

    def __init__(self, *, unfinished: bool, survives_disconnect: bool = False) -> None:
        self._unfinished = unfinished
        self.turn_survives_disconnect = survives_disconnect
        self.cancel_calls = 0

    async def cancel(self, *, wait_ack_timeout: float = 0.0) -> str:
        self.cancel_calls += 1
        return "no_turn"

    def has_unfinished_turn(self) -> bool:
        return self._unfinished


class _FakeOwner:
    """The slice of the lifecycle owner ``stop_turn`` reaches."""

    def __init__(self, session: SimpleNamespace) -> None:
        self._sessions = {_KEY: session}
        self._compacting: set[str] = set()
        self._background_tasks: set = set()
        # flake-ok on the inner call: a fixed fixture budget, and cancel
        # returns at once so nothing in the test ever waits on it.
        self._cfg = SimpleNamespace(
            agent=SimpleNamespace(soft_stop_budget_secs=10.0)  # flake-ok: fixed fixture budget
        )
        self.reset_calls: list[tuple[str, bool]] = []
        self.abort_calls: list[str] = []

    def _fold_key(self, key: str) -> str:
        return key

    def clear_queue(self, key: str, owned_by=None) -> None:  # pragma: no cover - preserve_queue
        raise AssertionError("clear_queue must not run with preserve_queue=True")

    async def _send_abort_for_session(self, key: str, session) -> None:
        self.abort_calls.append(key)

    async def reset(self, key: str, *, stop_shared_children: bool = False) -> None:
        self.reset_calls.append((key, stop_shared_children))


def _service(owner: _FakeOwner) -> SessionLifecycleService:
    deps = SimpleNamespace(
        logger=logging.getLogger("test.b063"),
        monotonic=time.monotonic,
        provider_has_unfinished_turn=_provider_has_unfinished_turn,
    )
    service = SessionLifecycleService(owner, deps, SessionLifecycleState())
    # The hard path spawns a respawn task; stub it so the test exercises the
    # stop decision, not a real re-allocation.
    service._respawn_as = AsyncMock()
    return service


def _session(provider: _FakeProvider) -> SimpleNamespace:
    return SimpleNamespace(provider=provider, queue=[], prev_turn_cancelled=False)


@pytest.mark.asyncio
async def test_stop_escalates_when_native_turn_still_running(monkeypatch):
    """no_turn + an unfinished native turn -> hard reset, not a false idle."""
    import kiro_crew.session_lifecycle_parts.turn_stop as turn_stop

    monkeypatch.setattr(turn_stop, "allocation_identity", lambda owner, key, session: {})

    provider = _FakeProvider(unfinished=True)
    owner = _FakeOwner(_session(provider))
    service = _service(owner)
    hard_hook = AsyncMock()

    outcome = await service.stop_turn(_KEY, force=False, preserve_queue=True, on_hard=hard_hook)
    # Drain the respawn task the hard path spawned by awaiting it (a signal,
    # not a timed barrier), so the stubbed coroutine is not left pending.
    if owner._background_tasks:
        await asyncio.gather(*list(owner._background_tasks))

    assert provider.cancel_calls == 1
    assert outcome == "hard", "a still-running native turn must be hard-stopped, not called idle"
    assert owner.reset_calls == [(_KEY, True)], "the backend is reset co-tenant-safely"
    assert owner.abort_calls == [_KEY]
    hard_hook.assert_awaited_once()


@pytest.mark.asyncio
async def test_stop_stays_idle_when_no_native_turn_runs(monkeypatch):
    """no_turn + no unfinished native turn -> the honest idle, no reset."""
    import kiro_crew.session_lifecycle_parts.turn_stop as turn_stop

    monkeypatch.setattr(turn_stop, "allocation_identity", lambda owner, key, session: {})

    provider = _FakeProvider(unfinished=False)
    owner = _FakeOwner(_session(provider))
    service = _service(owner)

    outcome = await service.stop_turn(_KEY, force=False, preserve_queue=True)

    assert provider.cancel_calls == 1
    assert outcome == "idle"
    assert owner.reset_calls == [], "a genuinely idle provider turn is nothing to reset"
    assert owner.abort_calls == []


@pytest.mark.asyncio
async def test_a_cloud_turn_is_not_reset_locally(monkeypatch):
    """A turn that survives disconnect runs off this process; a local reset
    would not end it, so no_turn stays idle even while it is unfinished."""
    import kiro_crew.session_lifecycle_parts.turn_stop as turn_stop

    monkeypatch.setattr(turn_stop, "allocation_identity", lambda owner, key, session: {})

    provider = _FakeProvider(unfinished=True, survives_disconnect=True)
    owner = _FakeOwner(_session(provider))
    service = _service(owner)

    outcome = await service.stop_turn(_KEY, force=False, preserve_queue=True)

    assert outcome == "idle"
    assert owner.reset_calls == []
