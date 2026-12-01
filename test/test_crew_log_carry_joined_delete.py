"""A conversation a permanent delete excluded is in no carry of a slot whose ledger joins it.

The shipped shape of ``test_crew_log_retention_joins.py``: a dashboard chat ``chat-x`` resets
once, so its second unit carries the chat's ledger and its first is closed ``superseded``, and
a workflow's fallback tab ``workflow-<run>`` runs under ``dashboard:chat-x``. The tab's first
unit carries the ledger over that join. A permanent delete of the chat records its units as
excluded under the slot their headers name, ``chat-x`` (``session_ledger.exclude_units``, which
the delete runs before it unlinks anything).

Both orders that reach the carry: excluded before the tab's fold, the fold leaves the chat's
units out, so no carry holds them; excluded between the fold and the carry's append, the
append asks the list of every spelling whose units the fold read
(``emit_session._deleted_since_the_fold``) and stands the carry down. Either way the tab's
read shows none of the chat's records, as it did before the carry existed.

Every record goes through ``session_ledger.record_update`` and every unit through the live
emitter, with the session key the dashboard's turn admission states. Unit ids are per test.
"""

from __future__ import annotations

import json
from typing import Any

import pytest
from crew_log_drain import assert_drained, settle

from kiro_crew import crew_log as lg
from kiro_crew import session_ledger
from kiro_crew.crew_log import emit, projection
from kiro_crew.crew_log import session_tree_projection as stp
from kiro_crew.crew_log import store
from kiro_crew.session_ledger import _store_name
from kiro_crew.testing.wait import wait_until

CHAT = "chat-x"
CHAT_KEY = "dashboard:chat-x"


@pytest.fixture(autouse=True)
def _isolated_home(tmp_path, _floor_monkeypatch):
    """Through the floor's own ``MonkeyPatch``, so a test's ``monkeypatch.undo()`` keeps it."""
    _floor_monkeypatch.setenv("KIROCREW_HOME", str(tmp_path / "home"))
    yield


@pytest.fixture
def carrying(monkeypatch):
    """The live emitter, the carry's fold inline, and a session-key probe that maps nothing."""
    monkeypatch.setenv(emit.CREW_LOG_ENV, "1")
    emit.reset_caches()
    stp.reset_for_tests()
    monkeypatch.setattr(emit, "_submit_carry_fold", lambda job: job())
    emit.set_session_key_probe(lambda session_id: None)
    try:
        yield
    finally:
        emit.set_session_key_probe(None)
        settle()
        tree = stp.projection()
        stp.reset_for_tests()
        wait_until(
            lambda: not tree._write_scheduled,
            describe=lambda: "the session tree's debounced checkpoint is still sleeping",
        )


def _open(unit_id: str, slot: str, *, previous: str = "") -> None:
    emit.on_session_opened(
        unit_id, agent="kirocrew", slot=slot, previous_sid=previous, session_key=CHAT_KEY
    )
    assert_drained()


def _chat_reset_once(tag: str) -> "tuple[str, str]":
    """``chat-x`` records into ``a1``, moves to ``a2`` (its carry closes ``a1``), records again."""
    a1, a2 = f"{tag}-a1", f"{tag}-a2"
    _open(a1, CHAT)
    session_ledger.record_update(CHAT, session_id=a1, goal="g-chat", event="e1")
    assert_drained()
    _open(a2, CHAT, previous=a1)
    session_ledger.record_update(CHAT, session_id=a2, next_step="n2", event="e2")
    assert_drained()
    assert store.closed_for_good(store.unit_dir_for(lg.KIND_SESSION, a1))
    return a1, a2


def _tab_records(unit_id: str) -> None:
    session_ledger.record_update(CHAT, session_id=unit_id, event="e3")
    assert_drained()


def _read(live: str) -> tuple:
    projection.forget_slot_folds()
    state = session_ledger.read_state(CHAT, live)
    return state["goal"], state["next"], [event["text"] for event in state["events"]]


def _ledger_carries(unit_id: str, slot: str) -> int:
    path = lg.crew_log_root(lg.KIND_SESSION) / _store_name(unit_id) / "log.jsonl"
    entries = [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
    return sum(
        1
        for entry in entries
        if entry.get("type") == "session/carried"
        and entry["data"].get("fold") == "ledger"
        and entry["data"].get("slot") == slot
    )


@pytest.mark.usefixtures("carrying")
def test_a_chat_deleted_before_the_tabs_fold_is_in_no_carry_of_the_tab(monkeypatch):
    """The fold runs after the exclusion, so it reads none of the chat's units."""
    a1, a2 = _chat_reset_once("before")
    tab, w1 = "workflow-before", "before-w1"
    held: "list[Any]" = []
    monkeypatch.setattr(emit, "_submit_carry_fold", held.append)
    _open(w1, tab)
    _tab_records(w1)
    assert len(held) == 1, "the control: the tab's fold was held back"

    session_ledger.exclude_units(CHAT, (a1, a2))
    held[0]()
    assert_drained()

    assert _ledger_carries(w1, tab) == 0
    goal, _next, events = _read(w1)
    assert goal != "g-chat"
    assert events == ["e3"], "the tab still reads the deleted chat's records"


@pytest.mark.usefixtures("carrying")
def test_a_chat_deleted_between_the_tabs_fold_and_its_append_stands_the_carry_down(monkeypatch):
    """The fold read the chat's units; the exclusion lands before the carry's append.

    Its red is the carry the append wrote: asked only of the tab's own list, it holds the
    chat's goal and events, and the tab's read replaces its fold with them at that carry.
    """
    a1, a2 = _chat_reset_once("between")
    tab, w1 = "workflow-between", "between-w1"
    real_write = emit._write_carries
    excluded: "list[bool]" = []

    def _deleted_first(*args: Any, **kwargs: Any) -> None:
        if not excluded:
            session_ledger.exclude_units(CHAT, (a1, a2))
            excluded.append(True)
        real_write(*args, **kwargs)

    monkeypatch.setattr(emit, "_write_carries", _deleted_first)
    _open(w1, tab)
    _tab_records(w1)

    assert excluded, "the control: the tab's carry reached its append"
    assert _ledger_carries(w1, tab) == 0, "the carry folded over the deleted chat landed"
    goal, _next, events = _read(w1)
    assert goal != "g-chat"
    assert events == ["e3"], "the tab still reads the deleted chat's records"
