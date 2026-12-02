"""Copy selected memories from one bot's memory to another's through ``POST /api/memory/seed``."""

from __future__ import annotations

import json
import threading

import pytest
from member_memory_helpers import env as _member_env
from member_memory_helpers import request

from kiro_crew import memory_edit
from kiro_crew._sqlite_compat import sqlite3
from kiro_crew.dashboard.handlers import memory_member
from kiro_crew.memory_record_metadata import get_record_metadata

pytestmark = pytest.mark.xdist_group("member_memory_api")

env = _member_env


def _push(*items, selection=None, source="member-bob", target="member-alice"):
    body: dict = {"source_store": source, "store": target}
    if items:
        body["items"] = list(items)
    if selection is not None:
        body["selection"] = selection
    return body


async def _seed(env, body, **kwargs):
    response = await memory_member.api_memory_seed(request(env, body=body, owner=True, **kwargs))
    return response.status, json.loads(response.text)


def _fill_bob(env) -> str:
    bob = env.tiers["member-bob"]
    bob.set_semantic("project.database", "PostgreSQL", 1.0, "user_explicit")
    bob.set_semantic("lesson.review", "Run the gate before review", 1.0, "user_explicit")
    assert bob.write_episodic("Reviewed the database migration", defer_embedding=True)
    return bob.get_episodic_list()[0]["id"]


@pytest.mark.asyncio
async def test_push_copies_each_kind_once_and_returns_what_it_wrote(env):
    episode = _fill_bob(env)
    items = [
        {"kind": "fact", "id": "project.database"},
        {"kind": "directive", "id": "lesson.review"},
        {"kind": "episode", "id": episode},
    ]
    status, data = await _seed(env, _push(*items))
    assert status == 200, data
    assert (data["imported"], data["existing"], data["failed"]) == (3, 0, [])
    alice = env.tiers["member-alice"]
    refreshed = memory_edit.refresh_records(
        alice, [{"kind": row["kind"], "id": row["id"]} for row in data["created"]]
    )
    assert refreshed["missing"] == []
    # The revisions are the ones the bulk forget checks, so undo reaches exactly these rows.
    assert sorted((row["kind"], row["id"], row["revision"]) for row in data["created"]) == sorted(
        (row["kind"], row["id"], row["revision"]) for row in refreshed["entries"]
    )
    assert {row["kind"] for row in data["created"]} == {"fact", "directive", "episode"}
    assert env.tiers["member-bob"].get_semantic("project.database") is not None

    status, again = await _seed(env, _push(*items))
    assert status == 200
    assert (again["imported"], again["existing"], again["created"]) == (0, 3, [])


@pytest.mark.asyncio
async def test_a_row_forgotten_since_selection_fails_alone(env):
    _fill_bob(env)
    env.tiers["member-bob"].delete_semantic("lesson.review", "user_explicit")
    status, data = await _seed(
        env,
        _push(
            {"kind": "fact", "id": "project.database"}, {"kind": "directive", "id": "lesson.review"}
        ),
    )
    assert status == 200
    assert data["imported"] == 1
    assert data["failed"] == [
        {"kind": "directive", "id": "lesson.review", "reason": "source_forgotten"}
    ]
    assert env.tiers["member-alice"].get_semantic("lesson.review") is None


@pytest.mark.asyncio
async def test_a_query_selection_is_resolved_on_the_server_against_the_source(env):
    _fill_bob(env)
    env.tiers["member-bob"].set_semantic("project.region", "us-east", 1.0, "user_explicit")
    env.tiers["member-alice"].set_semantic("project.region", "eu-west", 1.0, "user_explicit")
    selection = {
        "query": {"q": "project", "kind": "fact"},
        "exclude": [{"kind": "fact", "id": "project.unknown"}],
    }
    status, data = await _seed(env, _push(selection=selection))
    assert status == 200, data
    assert (data["imported"], data["existing"]) == (1, 1)
    assert [row["id"] for row in data["created"]] == ["project.database"]
    assert env.tiers["member-alice"].get_semantic("lesson.review") is None

    excluded = {**selection, "exclude": [{"kind": "fact", "id": "project.database"}]}
    env.tiers["member-alice"].delete_semantic("project.database", "user_explicit")
    status, data = await _seed(env, _push(selection=excluded))
    assert (data["imported"], data["existing"]) == (0, 1)


@pytest.mark.asyncio
async def test_a_query_selection_over_the_cap_is_refused_without_writes(env, monkeypatch):
    _fill_bob(env)
    monkeypatch.setattr(memory_edit, "MAX_BATCH_ROWS", 2)
    status, data = await _seed(env, _push(selection={"query": {"q": ""}}))
    assert status == 413
    assert data["code"] == "memory_selection_too_large"
    assert env.tiers["member-alice"].get_all_semantic() == []


@pytest.mark.asyncio
async def test_items_and_a_selection_together_are_refused(env):
    _fill_bob(env)
    status, data = await _seed(
        env, _push({"kind": "fact", "id": "project.database"}, selection={"query": {"q": ""}})
    )
    assert (status, data["code"]) == (400, "invalid_seed_items")
    assert env.tiers["member-alice"].get_all_semantic() == []


@pytest.mark.asyncio
async def test_the_global_store_is_not_a_target(env):
    _fill_bob(env)
    status, data = await _seed(
        env, _push({"kind": "fact", "id": "project.database"}, target="default")
    )
    # Global resolves to the unnamed store, which `_private_tier` refuses before any read.
    assert (status, data["code"]) == (400, "member_memory_required")
    assert env.tiers[""].get_semantic("project.database") is None


@pytest.mark.asyncio
async def test_the_internal_secret_path_cannot_copy(env):
    _fill_bob(env)
    response = await memory_member.api_memory_seed(
        request(env, body=_push(selection={"query": {"q": ""}}), internal=True)
    )
    assert response.status == 403
    assert json.loads(response.text)["code"] == "owner_only"
    assert env.tiers["member-alice"].get_all_semantic() == []


@pytest.mark.asyncio
async def test_the_copy_keeps_the_source_category_and_validity_window(env):
    window = {
        "category": "infra",
        "valid_from": "2026-01-01T00:00:00+00:00",
        "valid_until": "2026-02-01T00:00:00+00:00",
    }
    env.tiers["member-bob"].set_semantic(
        "project.database", "PostgreSQL", 1.0, "user_explicit", metadata=window
    )
    status, data = await _seed(env, _push({"kind": "fact", "id": "project.database"}))
    assert (status, data["imported"]) == (200, 1)
    source = get_record_metadata(env.tiers["member-bob"].db, "key:project.database")
    copied = get_record_metadata(env.tiers["member-alice"].db, "key:project.database")
    assert copied["category"] == "infra"
    assert copied["valid_from"].startswith("2026-01-01")
    assert {key: copied[key] for key in window} == {key: source[key] for key in window}


@pytest.mark.asyncio
async def test_the_security_log_names_both_stores_the_counts_and_the_surface(env, monkeypatch):
    _fill_bob(env)
    env.tiers["member-bob"].delete_semantic("lesson.review", "user_explicit")
    env.tiers["member-alice"].set_semantic("project.database", "MySQL", 1.0, "user_explicit")
    audits: list = []

    async def record(request, operation, outcome, resources):
        audits.append((operation, outcome, resources))

    monkeypatch.setattr(memory_member, "_audit", record)
    episode = env.tiers["member-bob"].get_episodic_list()[0]["id"]
    await _seed(
        env,
        _push(
            {"kind": "fact", "id": "project.database"},
            {"kind": "directive", "id": "lesson.review"},
            {"kind": "episode", "id": episode},
        ),
    )
    assert audits == [("memory.seed", "partial", "member-bob->member-alice:1/1/1 via=page")]


def _undo(store, created):
    """The page's undo (`forgetCopies`): forget the copies whose revision is unchanged."""
    wrote = {(row["kind"], row["id"]): row["revision"] for row in created}
    now = memory_edit.refresh_records(store, [{"kind": k, "id": i} for k, i in wrote])["entries"]
    unchanged = [row for row in now if wrote[(row["kind"], row["id"])] == row["revision"]]
    items = [{"kind": r["kind"], "id": r["id"], "revision": r["revision"]} for r in unchanged]
    preview = memory_edit.preview_edit(
        store,
        "member-alice",
        b"secret",
        {"selection": {"items": items}, "operation": {"type": "forget"}},
    )
    forgot = memory_edit.apply_edit(store, "member-alice", b"secret", preview["preview_id"])
    return forgot["changed_count"], len(now) - len(unchanged)


@pytest.mark.asyncio
async def test_an_undo_keeps_a_copy_another_connection_edited_during_the_copy(env, monkeypatch):
    from kiro_crew.vector_memory import open_member_database

    bob, alice = env.tiers["member-bob"], env.tiers["member-alice"]
    bob.set_semantic("project.database", "PostgreSQL", 1.0, "user_explicit")
    bob.set_semantic("project.region", "us-east", 1.0, "user_explicit")
    # A second writer on the same file, as the consolidation child is.
    other = open_member_database(
        env.home / "memory_stores" / "member-alice" / "memory.db",
        member_id="alice",
        store_id="member-alice",
    )
    original = alice.seed_item_if_absent

    def seed_then_edit(item, **kwargs):
        result = original(item, **kwargs)
        if kwargs["source_id"] == "project.database":
            # The other writer edits the copy before this request ends.
            other.set_semantic("project.database", "Edited", 1.0, "user_explicit")
        return result

    monkeypatch.setattr(alice, "seed_item_if_absent", seed_then_edit)
    try:
        status, data = await _seed(
            env,
            _push(
                {"kind": "fact", "id": "project.database"}, {"kind": "fact", "id": "project.region"}
            ),
        )
    finally:
        other.close()
    assert status == 200, data
    assert sorted(row["id"] for row in data["created"]) == ["project.database", "project.region"]
    assert _undo(alice, data["created"]) == (1, 1)
    assert json.loads(alice.get_semantic("project.database")["value_json"]) == "Edited"
    assert alice.get_semantic("project.region") is None


@pytest.mark.asyncio
async def test_an_unreadable_source_window_fails_the_item(env, monkeypatch):
    from kiro_crew import memory_record_metadata

    _fill_bob(env)
    bob = env.tiers["member-bob"]
    original = memory_record_metadata.get_record_metadata

    def broken_for_bob(db, record_id):
        if db is bob.db:
            raise sqlite3.OperationalError("disk I/O error")
        return original(db, record_id)

    monkeypatch.setattr(memory_record_metadata, "get_record_metadata", broken_for_bob)
    status, data = await _seed(env, _push({"kind": "fact", "id": "project.database"}))
    assert status == 200, data
    assert data["imported"] == 0
    assert data["failed"] == [
        {"kind": "fact", "id": "project.database", "reason": "metadata_unreadable"}
    ]
    assert env.tiers["member-alice"].get_semantic("project.database") is None


@pytest.mark.asyncio
async def test_the_result_is_encoded_off_the_event_loop(env, monkeypatch):
    _fill_bob(env)
    loop_thread = threading.get_ident()
    redacted: list[int] = []
    encoded: list[int] = []
    original_redact = memory_member._redact_memory_field
    original_dumps = memory_member.json.dumps

    def recording_redact(value):
        if isinstance(value, dict) and "created" in value:
            redacted.append(threading.get_ident())
        return original_redact(value)

    def recording_dumps(value, *args, **kwargs):
        if isinstance(value, dict) and "created" in value:
            encoded.append(threading.get_ident())
        return original_dumps(value, *args, **kwargs)

    monkeypatch.setattr(memory_member, "_redact_memory_field", recording_redact)
    monkeypatch.setattr(memory_member.json, "dumps", recording_dumps)
    status, data = await _seed(env, _push({"kind": "fact", "id": "project.database"}))
    assert (status, data["imported"]) == (200, 1)
    assert redacted and loop_thread not in redacted
    assert encoded and loop_thread not in encoded


@pytest.mark.asyncio
async def test_a_copy_whose_receipt_cannot_be_read_is_rolled_back(env, monkeypatch):
    _fill_bob(env)
    alice = env.tiers["member-alice"]
    original = memory_edit.refresh_records

    def broken_for_alice(store, *args, **kwargs):
        if store is alice:
            raise sqlite3.OperationalError("disk I/O error")
        return original(store, *args, **kwargs)

    monkeypatch.setattr(memory_edit, "refresh_records", broken_for_alice)
    status, data = await _seed(env, _push({"kind": "fact", "id": "project.database"}))
    assert status == 200, data
    assert (data["imported"], data["created"]) == (0, [])
    assert data["failed"] == [
        {"kind": "fact", "id": "project.database", "reason": "receipt_unreadable"}
    ]
    assert alice.get_semantic("project.database") is None


@pytest.mark.asyncio
async def test_one_unreadable_metadata_row_fails_alone_in_a_query_selection(env, monkeypatch):
    from kiro_crew import memory_record_metadata

    bob = env.tiers["member-bob"]
    bob.set_semantic("project.database", "PostgreSQL", 1.0, "user_explicit")
    bob.set_semantic("project.region", "us-east", 1.0, "user_explicit")
    original = memory_record_metadata.get_record_metadata

    def broken_row(db, record_id):
        if db is bob.db and record_id == "key:project.region":
            raise ValueError("Expecting value: line 1 column 1 (char 0)")
        return original(db, record_id)

    monkeypatch.setattr(memory_record_metadata, "get_record_metadata", broken_row)
    status, data = await _seed(env, _push(selection={"query": {"q": "project", "kind": "fact"}}))
    assert status == 200, data
    assert data["imported"] == 1
    assert data["failed"] == [
        {"kind": "fact", "id": "project.region", "reason": "metadata_unreadable"}
    ]


@pytest.mark.asyncio
async def test_the_value_and_its_window_come_from_one_source_snapshot(env, monkeypatch):
    from kiro_crew import memory_record_metadata
    from kiro_crew.vector_memory import open_member_database

    bob = env.tiers["member-bob"]
    old = {"valid_from": "2026-01-01T00:00:00+00:00", "valid_until": "2026-02-01T00:00:00+00:00"}
    new = {"valid_from": "2026-03-01T00:00:00+00:00", "valid_until": "2026-04-01T00:00:00+00:00"}
    bob.set_semantic("project.database", "PostgreSQL", 1.0, "user_explicit", metadata=old)
    other = open_member_database(
        env.home / "memory_stores" / "member-bob" / "memory.db",
        member_id="bob",
        store_id="member-bob",
    )
    original = memory_record_metadata.get_record_metadata
    corrected: list[bool] = []

    def correct_between_reads(db, record_id):
        if db is bob.db and not corrected:
            corrected.append(True)
            # A second writer corrects the fact after its value was read.
            other.set_semantic("project.database", "MySQL", 1.0, "user_explicit", metadata=new)
        return original(db, record_id)

    monkeypatch.setattr(memory_record_metadata, "get_record_metadata", correct_between_reads)
    try:
        status, data = await _seed(env, _push({"kind": "fact", "id": "project.database"}))
    finally:
        other.close()
    assert (status, data["imported"], corrected) == (200, 1, [True]), data
    alice = env.tiers["member-alice"]
    value = json.loads(alice.get_semantic("project.database")["value_json"])
    window = get_record_metadata(alice.db, "key:project.database")
    pair = (value, window["valid_from"][:10])
    assert pair in {("PostgreSQL", "2026-01-01"), ("MySQL", "2026-03-01")}


@pytest.mark.asyncio
async def test_a_copy_undone_and_copied_again_is_imported_with_new_provenance(env):
    _fill_bob(env)
    alice = env.tiers["member-alice"]
    item = {"kind": "fact", "id": "project.database"}
    status, first = await _seed(env, _push(item))
    assert (status, first["imported"]) == (200, 1)
    first_copy = json.loads(alice.list_by_facets(kind="fact")[0]["derived_from"])["copied_at"]
    assert _undo(alice, first["created"]) == (1, 0)
    assert alice.get_semantic("project.database") is None
    status, again = await _seed(env, _push(item))
    assert status == 200, again
    assert (again["imported"], again["existing"]) == (1, 0)
    assert alice.get_semantic("project.database") is not None
    assert get_record_metadata(alice.db, "key:project.database")["status"] == "active"
    copied = json.loads(alice.list_by_facets(kind="fact")[0]["derived_from"])
    assert copied["store"] == "member-bob" and copied["copied_at"] >= first_copy
    assert [row["id"] for row in again["created"]] == ["project.database"]


@pytest.mark.asyncio
async def test_a_query_selection_over_the_byte_cap_is_refused_without_writes(env, monkeypatch):
    bob = env.tiers["member-bob"]
    bob.set_semantic("project.database", "PostgreSQL " * 20, 1.0, "user_explicit")
    bob.set_semantic("project.region", "us-east " * 20, 1.0, "user_explicit")
    # Two rows, far under the row cap, over a small byte cap.
    monkeypatch.setattr(memory_edit, "MAX_BATCH_BYTES", 300)
    status, data = await _seed(env, _push(selection={"query": {"q": "project", "kind": "fact"}}))
    assert (status, data["code"]) == (413, "memory_selection_too_large")
    assert env.tiers["member-alice"].get_all_semantic() == []


@pytest.mark.asyncio
async def test_a_revived_copy_drops_the_old_window_of_the_forgotten_row(env):
    from kiro_crew.memory_record_metadata import eligible

    bob, alice = env.tiers["member-bob"], env.tiers["member-alice"]
    expired = {
        "valid_from": "2020-01-01T00:00:00+00:00",
        "valid_until": "2020-02-01T00:00:00+00:00",
    }
    alice.set_semantic("project.database", "Old", 1.0, "user_explicit", metadata=expired)
    alice.delete_semantic("project.database", "user_explicit")
    bob.set_semantic("project.database", "PostgreSQL", 1.0, "user_explicit")
    status, data = await _seed(env, _push({"kind": "fact", "id": "project.database"}))
    assert (status, data["imported"], data["existing"]) == (200, 1, 0), data
    meta = get_record_metadata(alice.db, "key:project.database")
    assert (meta["valid_from"], meta["valid_until"]) == ("", "")
    assert eligible(meta)
    assert json.loads(alice.get_semantic("project.database")["value_json"]) == "PostgreSQL"


@pytest.mark.asyncio
async def test_a_key_restored_by_another_writer_during_revival_is_kept(env, monkeypatch):
    from kiro_crew.vector_memory import open_member_database
    from kiro_crew.vector_memory_runtime import semantic

    bob, alice = env.tiers["member-bob"], env.tiers["member-alice"]
    alice.set_semantic("project.database", "Old", 1.0, "user_explicit")
    alice.delete_semantic("project.database", "user_explicit")
    bob.set_semantic("project.database", "PostgreSQL", 1.0, "user_explicit")
    other = open_member_database(
        env.home / "memory_stores" / "member-alice" / "memory.db",
        member_id="alice",
        store_id="member-alice",
    )
    original = semantic._find_tombstone

    def restore_after_check(store, key):
        found = original(store, key)
        # Another writer restores the key between the check and the write.
        other.set_semantic(key, "Restored", 1.0, "user_explicit")
        return found

    monkeypatch.setattr(semantic, "_find_tombstone", restore_after_check)
    try:
        status, data = await _seed(env, _push({"kind": "fact", "id": "project.database"}))
    finally:
        other.close()
    assert status == 200, data
    assert (data["imported"], data["existing"], data["created"]) == (0, 1, [])
    assert json.loads(alice.get_semantic("project.database")["value_json"]) == "Restored"


@pytest.mark.asyncio
async def test_a_graph_box_copies_the_rows_inside_it_and_a_stale_box_is_refused(env):
    import asyncio
    from pathlib import Path

    from kiro_crew import memory_graph_service
    from kiro_crew.dashboard.handlers import memory_graph_layout_api as graph_api

    bob = env.tiers["member-bob"]
    for i in range(40):
        assert bob.set_semantic(f"user.n{i}", f"note {i} about zebra", 0.9, "user_explicit") is None

    async def graph(handler, **query):
        response = await handler(request(env, query={"store": "member-bob", **query}, owner=True))
        assert response.status == 200, response.text
        return json.loads(response.text)

    for _ in range(2):
        if (await graph(graph_api.api_memory_graph_overview))["status"] == "ready":
            break
        built = memory_graph_service.graph_for(Path(bob._db_path))
        await asyncio.to_thread(built.wait_for_build, 50)
    page = await graph(graph_api.api_memory_graph_nodes, bbox="-1e9,-1e9,1e9,1e9")
    one = page["nodes"][0]
    box = f"{one['x'] - 1e-6},{one['y'] - 1e-6},{one['x'] + 1e-6},{one['y'] + 1e-6}"

    def box_query(layout):
        return {"query": {"q": "", "kind": "all", "filters": {"box": box, "box_layout": layout}}}

    status, data = await _seed(env, _push(selection=box_query(page["layout"])))
    assert status == 200, data
    assert [row["id"] for row in data["created"]] == [one["id"]]
    assert data["imported"] == 1

    status, data = await _seed(env, _push(selection=box_query("an-old-layout")))
    assert (status, data["code"]) == (409, "stale_memory_box")
