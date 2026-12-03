"""The dashboard SPA's own HTTP call sites, read from ``website/src``.

The pane relay's ALLOW set is derived from what the SPA calls, so the reader
has to see every transport spelling the SPA uses: the ``get``/``post``/``put``/
``patch``/``del`` helpers (bare or on ``apiTransport``/``api``), a plain
``fetch('/api/...')`` (the client module wraps ``fetch`` in ``jfetch``),
``apiTransport.request`` and ``sendScoped`` (each a GET unless its init names a
method), and the GET-only URL builders ``withResolve`` and ``EventSource``. A
reader that saw only the helpers left every plain GET read (sessions, search,
status, config) out of ALLOW.

Each call site becomes ``(METHOD, sample_path)``: the path expression's string
literals kept, each non-literal piece (a ``+ x +`` operand or a ``${...}``
interpolation) replaced by one sample segment, the query string dropped. The
caller resolves the sample against the live router to get the canonical route.
"""

from __future__ import annotations

import re
from pathlib import Path

#: One sample value for a dynamic path piece. Lowercase alphanumerics match any
#: ``{token}`` the router declares without a regex, and most that declare one.
_SAMPLE = "x1"

_HELPER_METHOD = {
    "get": "GET",
    "post": "POST",
    "put": "PUT",
    "patch": "PATCH",
    "del": "DELETE",
    # URL builders for a DOM load (an <img>/<iframe>/download href) and a
    # server-sent event stream: always a GET.
    "withResolve": "GET",
    "EventSource": "GET",
}

#: Transports whose method is the init's ``method:``, GET when it names none.
_INIT_METHOD_CALLEES = frozenset({"fetch", "jfetch", "request", "sendScoped"})

_CALL_RE = re.compile(
    r"(?<![\w.$])(?:apiTransport\.|api\.)?"
    r"(get|post|put|patch|del|fetch|jfetch|request|sendScoped|withResolve|EventSource)"
    r"\(\s*(?=['\"`]/(?:api|v1)/)"
)
_METHOD_RE = re.compile(r"method:\s*['\"]([A-Z]+)['\"]")
_SPA_ROOT = Path(__file__).resolve().parents[1] / "website" / "src"


def _read_string(text: str, i: int) -> tuple[str, int]:
    """The string literal starting at ``text[i]`` (a quote) with each template
    interpolation replaced by the sample, and the index just past it."""
    quote = text[i]
    out: list[str] = []
    i += 1
    while i < len(text) and text[i] != quote:
        if text[i] == "\\":
            out.append(text[i + 1 : i + 2])
            i += 2
            continue
        if quote == "`" and text.startswith("${", i):
            depth, i = 1, i + 2
            while i < len(text) and depth:
                depth += {"{": 1, "}": -1}.get(text[i], 0)
                i += 1
            out.append(_SAMPLE)
            continue
        out.append(text[i])
        i += 1
    return "".join(out), i + 1


def _skip_operand(text: str, i: int) -> int:
    """Index just past a non-literal operand: up to the next top-level ``+``,
    ``,`` or closing bracket."""
    depth = 0
    while i < len(text):
        ch = text[i]
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            if depth == 0:
                return i
            depth -= 1
        elif ch in "'\"`":
            _, i = _read_string(text, i)
            continue
        elif depth == 0 and ch in "+,":
            return i
        i += 1
    return i


#: A module constant holding an API path (``const COMPOSER_UPLOAD_PATH =
#: '/api/upload/file'``), so a call passing the constant is read as that path.
_CONST_RE = re.compile(r"\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*(['\"`])(/(?:api|v1)/[^'\"`]*)\2")
_CONST_CALL_RE = re.compile(
    r"(?<![\w.$])(?:apiTransport\.|api\.)?"
    r"(get|post|put|patch|del|fetch|jfetch|request|sendScoped|withResolve|EventSource)"
    r"\(\s*([A-Z][A-Z0-9_]*)\b"
)
#: Any other API path literal: a URL built for the DOM (an ``<img src>``, a
#: download link, a constant), which the browser loads with a GET.
_LITERAL_RE = re.compile(r"(?<![\w$])['\"`](?=/(?:api|v1)/)")
_QUERY_START = ("?", "&", "#")


def _first_literal(text: str) -> str:
    """The first string literal's text inside *text*, or ``""``."""
    for k, ch in enumerate(text):
        if ch in "'\"`":
            return _read_string(text, k)[0]
    return ""


def _read_call(text: str, i: int, first: str | None = None) -> tuple[str, str]:
    """The sample path of the call whose first argument starts at ``text[i]``,
    and the rest of the call's argument text (for a ``method:`` in its init).
    With *first* set (a constant's value), ``text[i]`` is just past the constant's
    name rather than at a literal."""
    pieces: list[str] = []
    if first is None:
        literal, i = _read_string(text, i)
        pieces.append(literal)
    else:
        pieces.append(first)
    while True:
        j = i
        while j < len(text) and text[j].isspace():
            j += 1
        if j >= len(text) or text[j] != "+":
            break
        j += 1
        while j < len(text) and text[j].isspace():
            j += 1
        if j < len(text) and text[j] in "'\"`":
            literal, i = _read_string(text, j)
            pieces.append(literal)
        else:
            i = _skip_operand(text, j)
            # A parenthesized optional query, `(slot ? '?slot=' + x : '')`, adds
            # no path segment; any other operand is one dynamic segment.
            if not (text[j] == "(" and _first_literal(text[j:i]).startswith(_QUERY_START)):
                pieces.append(_SAMPLE)
    rest_end = _skip_operand(text, i + 1) if i < len(text) and text[i] == "," else i
    path = "".join(pieces).split("?", 1)[0].split("#", 1)[0]
    return path, text[i:rest_end]


def _method_of(callee: str, init: str) -> str:
    method = _HELPER_METHOD.get(callee, "GET")
    if callee in _INIT_METHOD_CALLEES:
        named = _METHOD_RE.search(init)
        if named:
            method = named.group(1)
    return method


def _in_comment(text: str, pos: int) -> bool:
    """Whether *pos* sits on a comment line (``//`` before it, or a JSDoc ``*``)."""
    line = text[text.rfind("\n", 0, pos) + 1 : pos]
    return "//" in line or line.lstrip().startswith(("*", "/*"))


def _sources(root: Path) -> list[str]:
    texts = []
    for path in sorted(root.rglob("*.ts*")):
        name = path.name
        if (
            ".test." in name
            or name.endswith(".d.ts")
            or "test" in path.relative_to(root).parts[:-1]
        ):
            continue
        texts.append(path.read_text(encoding="utf-8"))
    return texts


def spa_call_sites(root: Path = _SPA_ROOT) -> set[tuple[str, str]]:
    """Every ``(METHOD, sample_path)`` the SPA's non-test sources call."""
    texts = _sources(root)
    constants = {m.group(1): m.group(3) for text in texts for m in _CONST_RE.finditer(text)}
    calls: set[tuple[str, str]] = set()
    for text in texts:
        consumed: set[int] = set()
        for match in _CALL_RE.finditer(text):
            consumed.add(match.end())
            sample, init = _read_call(text, match.end())
            calls.add((_method_of(match.group(1), init), sample))
        for match in _CONST_CALL_RE.finditer(text):
            value = constants.get(match.group(2))
            if value is not None:
                sample, init = _read_call(text, match.end(), first=value)
                calls.add((_method_of(match.group(1), init), sample))
        for match in _LITERAL_RE.finditer(text):
            if match.start() in consumed or _in_comment(text, match.start()):
                continue
            sample, _ = _read_call(text, match.start())
            calls.add(("GET", sample))
    return calls
