"""Per-document capabilities for a relayed pane (RFC rfc-remote-crew-pane-relay).

A relayed pane loads model-written documents (a widget's or an artifact's
``/sandbox-doc/<id>/<token>`` frame, an artifact download). Script in such a
document can read its own URL, so it must never be served under the pane's
``/instance-pane/<capability>/`` prefix: that capability reaches the whole pane
surface. The relay instead answers the pane's request for one of those paths
with a redirect to ``/instance-doc/<doc-capability>/<the same path>``. The doc
capability is minted here, bound to that ONE path and query, the GET method,
the pane capability it came from, and a short lifetime. A document that leaks
its own URL hands out only the document it already is.
"""

from __future__ import annotations

import hashlib
import re
import secrets
import time
from dataclasses import dataclass
from urllib.parse import unquote

#: A doc capability lives 5 minutes: long enough for the frame or download to
#: load (one GET), short enough that a leaked URL is soon worthless.
DOC_CAPABILITY_TTL_SECS = 5 * 60

#: The forward paths (decoded, no leading slash) served through a doc
#: capability instead of the pane prefix: the stashed sandbox document and the
#: stashed artifact download, each one resource with its own view token.
_DOC_PATH_RE = re.compile(r"\A(?:sandbox-doc/[^/]+/[^/]+|api/artifact-downloads/[^/]+)\Z")


def is_doc_path(forward_path: str) -> bool:
    """Whether *forward_path* (the relay tail, still percent-encoded) names a
    model-written document that must not load under the pane capability."""
    return bool(_DOC_PATH_RE.match(unquote(forward_path)))


def _digest(secret: str) -> str:
    return hashlib.sha256(secret.encode("utf-8")).hexdigest()


@dataclass
class DocCapability:
    """One doc capability's binding: the exact path and query it may fetch, the
    pane capability (by hash) it was minted under, and when it lapses."""

    instance_id: str
    forward_generation: float
    forward_port: int
    peer: str
    pane_digest: str
    path: str
    query: str
    expires_at: float


class DocCapabilityStore:
    """In-memory doc capabilities, keyed by a hash of the secret. Held by the
    pane-capability store, so it lives and dies with it; event-loop only."""

    def __init__(self) -> None:
        self._by_hash: dict[str, DocCapability] = {}

    def mint(
        self,
        *,
        instance_id: str,
        forward_generation: float,
        forward_port: int,
        peer: str,
        pane_capability: str,
        path: str,
        query: str,
        now: float | None = None,
    ) -> str:
        now = time.monotonic() if now is None else now
        self._by_hash = {h: e for h, e in self._by_hash.items() if now < e.expires_at}
        secret = secrets.token_urlsafe(32)
        self._by_hash[_digest(secret)] = DocCapability(
            instance_id=instance_id,
            forward_generation=forward_generation,
            forward_port=forward_port,
            peer=peer,
            pane_digest=_digest(pane_capability),
            path=path,
            query=query,
            expires_at=now + DOC_CAPABILITY_TTL_SECS,
        )
        return secret

    def lookup(self, secret: str, *, now: float | None = None) -> DocCapability | None:
        """The live entry for *secret*, or ``None`` (unknown or lapsed alike)."""
        now = time.monotonic() if now is None else now
        digest = _digest(secret)
        entry = self._by_hash.get(digest)
        if entry is None:
            return None
        if now >= entry.expires_at:
            self._by_hash.pop(digest, None)
            return None
        return entry

    def __len__(self) -> int:
        return len(self._by_hash)
