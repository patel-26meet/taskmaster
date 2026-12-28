#!/usr/bin/env python3
"""Prints Meet's glossary block for Claude Code: taskmaster_context.py --glossary <dir> --kb <dir> --workspace <root> <Mode>.

Mode is SessionStart (block on stdout), SubagentStart (additionalContext JSON) or UserPromptSubmit (the terms and kb note titles for the
prompt); the hook's JSON is on stdin. It reads the files itself, so it works with the server down, and mirrors server/src/glossary/
{validate,scope,render,select}.ts and server/src/kb/{search,validate}.ts byte for byte. The prompt and subagent picks come from the
server's POST /api/glossary/select (1 s at most); without an answer the prompt gets the literal whole-word matches.
It never gets in Claude's way: any error prints nothing, stderr stays empty, the exit code is 0. TASKMASTER_DISABLE=1 turns it off.
"""
import hashlib
import json
import os
import signal
import sys
import time
import unicodedata

CAP = 9_500
CLI = "node /Users/meet/workspace/meet-taskmaster/server/bin/taskmaster.js"
OUTSIDE_LABEL = "sessions outside the workspace"
ROOT_LABEL = "the workspace root"
SLUG_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789-"
# What JavaScript's String.prototype.trim removes (Python's str.strip differs).
JS_SPACE = "\t\n\v\f\r                  　﻿"
MISSING = object()
KB_KINDS = ("gotcha", "fact", "decision", "temp")
KB_FILE_LIMIT = 2_000
STALE_MS = 60 * 86_400_000
SELECT_SECONDS = 1.0
BUDGET_SECONDS = 1.25
MIN_POST_SECONDS = 0.04
BEGAN = time.monotonic()
SELECT_HEADING = "## Terms for this prompt"
SEARCH_COMMAND = CLI + " kb search <words>"
# Copied from server/src/sources/transcript.ts; a test compares the two.
NOT_A_PROMPT = [
    "<command-name>", "<command-message>", "<local-command-", "<bash-", "[Request interrupted", "<task-notification>",
    "[SYSTEM NOTIFICATION", "<agent-message", "Another Claude session sent a message", "The coordinator sent a message", "<system-reminder>",
]
STOPWORDS = frozenset(['the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'any', 'can', 'had', 'her', 'was', 'one', 'our', 'out', 'has', 'him', 'his', 'how', 'its', 'may', 'new', 'now', 'old', 'see', 'two', 'who', 'did', 'get', 'let', 'put', 'say', 'she', 'too', 'use', 'with', 'this', 'that', 'from', 'have', 'they', 'will', 'what', 'when', 'your', 'about', 'which', 'their', 'there', 'would', 'could', 'should', 'these', 'those', 'then', 'than', 'them', 'into', 'been', 'were', 'also', 'just', 'like', 'some', 'such', 'only', 'over', 'does', 'doing', 'done', 'here', 'where', 'while', 'being', 'make', 'need', 'want', 'please', 'thanks', 'fix', 'fixes', 'test', 'tests', 'run', 'runs', 'file', 'files', 'code', 'add', 'update', 'change', 'check', 'look', 'show', 'help', 'try', 'work', 'works', 'working', 'thing', 'things', 'implement', 'create', 'remove', 'read', 'write', 'build', 'issue', 'error', 'bug', 'function', 'class', 'method', 'variable', 'return', 'import', 'export', 'const', 'var', 'true', 'false', 'null', 'undefined', 'is', 'it', 'at', 'to', 'in', 'of', 'on', 'be', 'do', 'if', 'or', 'as', 'by', 'we', 'my', 'me', 'no', 'so', 'up', 'an', 'us', 'am', 'he', 'go', 'ok', 'im', 'ive', 'ill', 'ca', 'don', 'doesn', 'didn', 'isn', 'wasn', 'aren', 'won', 'cant', 'couldn', 'shouldn', 'wouldn', 'hasn', 'haven', 'must', 'after', 'before', 'more', 'most', 'each', 'other', 'very', 'same', 'still', 'again', 'why', 'because', 'both', 'few', 'many', 'much', 'every', 'another', 'first', 'last', 'next', 'under', 'between', 'through', 'during', 'above', 'below', 'off', 'down', 'once', 'whether', 'either', 'got', 'going', 'ever', 'never', 'yes', 'yeah', 'hey', 'hi', 'hello'])


class Invalid(Exception):
    pass


def units(text):
    """Length in UTF-16 code units, as JavaScript counts."""
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def trim(text):
    return text.strip(JS_SPACE)


def text_or_none(value):
    if not isinstance(value, str):
        return None
    return trim(value) or None


def number_or_zero(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0.0
    try:
        number = float(value)
    except OverflowError:
        return 0.0
    return number if number - number == 0 else 0.0


def line(value, name):
    if not isinstance(value, str) or trim(value) == "":
        raise Invalid(name)
    if "\r" in value or "\n" in value:
        raise Invalid(name)
    return trim(value)


def path_item(value, name):
    if not isinstance(value, str) or value == "" or value != trim(value):
        raise Invalid(name)
    if value.startswith("/") or value.startswith("./") or value.endswith("/"):
        raise Invalid(name)
    return value


def lines(value, name):
    if value is MISSING:
        return []
    if not isinstance(value, list):
        raise Invalid(name)
    return [line(item, name) for item in value]


def items(value, name):
    if value is MISSING:
        return []
    if not isinstance(value, list):
        raise Invalid(name)
    return value


def parse_entry(raw, slug_of_file):
    """The entry for a parsed file, as validate.ts parseEntry reads it; raises Invalid for a file it refuses."""
    if not isinstance(raw, dict):
        raise Invalid("not an object")
    get = lambda key: raw.get(key, MISSING)
    slug = text_or_none(raw.get("slug"))
    if slug is None or slug[0] == "-" or any(ch not in SLUG_CHARS for ch in slug) or slug != slug_of_file:
        raise Invalid("slug")
    if text_or_none(raw.get("term")) is None or text_or_none(raw.get("meaning")) is None:
        raise Invalid("term or meaning")
    kind = "term" if get("kind") is MISSING else raw["kind"]
    if kind not in ("term", "rule"):
        raise Invalid("kind")
    term = line(raw.get("term"), "term")
    meaning = line(raw.get("meaning"), "meaning")
    aliases = lines(get("aliases"), "aliases")
    not_ = raw.get("not")
    not_ = None if not_ is None else line(not_, "not")
    names = []
    for item in items(get("names"), "names"):
        if not isinstance(item, dict):
            raise Invalid("names item")
        names.append({"repo": path_item(item.get("repo"), "names repo"), "name": line(item.get("name"), "names name")})
    examples = []
    for item in items(get("examples"), "examples"):
        if not isinstance(item, dict):
            raise Invalid("example")
        examples.append({"say": line(item.get("say"), "say"), "infer": line(item.get("infer"), "infer")})
    scope = [path_item(item, "scope item") for item in items(get("scope"), "scope")]
    if not scope:
        scope = ["*" if kind == "rule" else "workspace"]
    lines(get("related"), "related")
    lines(get("sources"), "sources")
    status = get("status")
    if status is not MISSING and status not in ("active", "retired"):
        raise Invalid("status")
    return {
        "slug": slug, "kind": kind, "term": term, "aliases": aliases, "names": names, "meaning": meaning, "not": not_,
        "examples": examples, "detail": text_or_none(raw.get("detail")), "scope": scope,
        "priority": number_or_zero(raw.get("priority")), "status": "retired" if status == "retired" else "active",
    }


def _no_constant(name):
    raise ValueError(name)


def read_entries(directory):
    """(entries, invalid file names) from the .json files in a directory; a missing or unreadable one gives none."""
    entries, invalid = {}, []
    try:
        found = sorted(item.name for item in os.scandir(directory) if item.name.endswith(".json") and item.is_file(follow_symlinks=False))
    except OSError:
        return [], []
    for name in found:
        try:
            with open(os.path.join(directory, name), "rb") as handle:
                raw = json.loads(handle.read().decode("utf-8", "replace"), parse_constant=_no_constant)
            entry = parse_entry(raw, name[: -len(".json")])
            entries[entry["slug"]] = entry
        except Exception:
            invalid.append(name)
    return list(entries.values()), invalid


def is_outside(repo):
    return repo is None or repo.startswith("/")


def path_covers(path, repo):
    return repo == path or repo.startswith(path + "/")


def specificity(entry, repo):
    """0 = not in scope, 1 = '*', 2 = 'workspace', 3 = a repo path (or a name's repo)."""
    if is_outside(repo):
        return 1 if "*" in entry["scope"] else 0
    paths = [item for item in entry["scope"] if item not in ("*", "workspace")] + [name["repo"] for name in entry["names"]]
    if any(path_covers(path, repo) for path in paths):
        return 3
    if "workspace" in entry["scope"]:
        return 2
    return 1 if "*" in entry["scope"] else 0


def in_scope(entry, repo):
    return specificity(entry, repo) > 0


MIN_START_PRIORITY = 2


def at_start(entry):
    return entry["kind"] == "rule" or "*" in entry["scope"] or entry["priority"] >= MIN_START_PRIORITY


def sort_key(entry, repo):
    return (entry["kind"] != "rule", -entry["priority"], -specificity(entry, repo), entry["slug"])


def entry_line(entry, repo):
    if entry["kind"] == "rule":
        return "- " + entry["meaning"]
    own = None if repo is None else next((name for name in entry["names"] if path_covers(name["repo"], repo)), None)
    head = "**%s**" % (entry["term"] if own is None else own["name"])
    others = [name for name in entry["names"] if name is not own]
    if others:
        head += " " + ", ".join("= %s in %s" % (name["name"], name["repo"]) for name in others)
    if entry["aliases"]:
        head += " (%s)" % ", ".join(entry["aliases"])
    text = "- %s: %s" % (head, entry["meaning"])
    if entry["not"] is not None:
        text += " Not: " + entry["not"]
    if entry["examples"]:
        text += ' e.g. "%s" → %s' % (entry["examples"][0]["say"], entry["examples"][0]["infer"])
    if entry["detail"] is not None:
        text += " (more: taskmaster vocab get %s)" % entry["slug"]
    return text


def tokenize(text):
    """Lowercase runs of [a-z0-9_-] of two or more characters that are not stopwords (search.ts tokenize)."""
    words, start, text = [], -1, text.lower()
    for position, char in enumerate(text + " "):
        if ("a" <= char <= "z") or ("0" <= char <= "9") or char in "_-":
            if start < 0:
                start = position
        elif start >= 0:
            words.append(text[start:position])
            start = -1
    return [word for word in words if len(word) >= 2 and word not in STOPWORDS]


def terms(text):
    out = []
    for word in tokenize(text):
        out.append(word)
        if "-" in word or "_" in word:
            out.extend(tokenize(word.replace("-", " ").replace("_", " ")))
    return list(dict.fromkeys(out))


def repo_matches(repos, repo):
    for item in repos:
        if item == "*":
            return True
        if repo is not None and ((item == "workspace" and not is_outside(repo)) or repo == item or repo.startswith(item + "/")):
            return True
    return False


def score(entry, words):
    title = set(terms(entry["title"]))
    tags = set(word for tag in entry["tags"] for word in terms(tag))
    total, anchored = 0, False
    for word in set(words):
        if word in title:
            total, anchored = total + 3, True
        if word in tags:
            total, anchored = total + 2, True
    return total if anchored else 0


def id_key(entry):
    """JavaScript compares strings by UTF-16 code unit."""
    return entry["id"].encode("utf-16-be", "surrogatepass")


def surface(index, prompt, repo, limit=3):
    words = terms(prompt)
    hits = [(score(entry, words), entry) for entry in index["notes"] if entry["status"] == "active" and repo_matches(entry["repos"], repo)]
    hits = [hit for hit in hits if hit[0] > 0]
    hits.sort(key=lambda hit: id_key(hit[1]), reverse=True)
    hits.sort(key=lambda hit: (hit[0], hit[1]["lastConfirmedAt"]), reverse=True)
    return [hit[1] for hit in hits[:limit]]


def kb_hint(index, repo, now=None):
    now = index["builtAt"] if now is None else now
    in_scope = [entry for entry in index["notes"] if entry["status"] == "active" and repo_matches(entry["repos"], repo)]
    cut = now - STALE_MS
    stale = len([entry for entry in in_scope if entry["lastConfirmedAt"] < cut])
    latest = [entry["title"] for entry in sorted(in_scope, key=id_key, reverse=True)[:3]]
    return "%d notes apply to %s (%d flagged stale). Search: %s\n%s" % (
        len(in_scope), label(repo), stale, SEARCH_COMMAND, "No notes yet for this repo." if not latest else "Latest: " + "; ".join(latest))


def strings(value, name):
    if value is MISSING:
        return []
    if not isinstance(value, list) or any(not isinstance(item, str) or trim(item) == "" for item in value):
        raise Invalid(name)
    return [trim(item) for item in value]


def finite_or_none(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        return value if float(value) - float(value) == 0 else None
    except OverflowError:
        return None


def parse_note_entry(raw, file_id):
    """The index entry for a note file, as validate.ts parseNote and indexEntry give it; raises Invalid for a file it refuses."""
    if not isinstance(raw, dict):
        raise Invalid("not an object")
    note_id = text_or_none(raw.get("id"))
    title = text_or_none(raw.get("title"))
    if note_id is None or note_id != file_id or title is None or text_or_none(raw.get("body")) is None:
        raise Invalid("id, title or body")
    kind = raw.get("kind")
    if not isinstance(kind, str) or kind not in KB_KINDS or (kind == "gotcha" and text_or_none(raw.get("why")) is None):
        raise Invalid("kind or why")
    when = raw.get("when")
    repos = strings((when if isinstance(when, dict) else {}).get("repos", MISSING), "repos")
    tags = strings(raw.get("tags", MISSING), "tags")
    status = "active" if raw.get("status", MISSING) is MISSING else raw["status"]
    if status not in ("active", "retired", "promoted"):
        raise Invalid("status")
    created = finite_or_none(raw.get("createdAt"))
    confirmed = finite_or_none(raw.get("lastConfirmedAt"))
    if repos == []:
        raise Invalid("repos")
    return {"id": note_id, "title": title, "tags": tags, "repos": repos, "kind": kind, "status": status,
            "lastConfirmedAt": (0 if created is None else created) if confirmed is None else confirmed}


def read_index(directory):
    """The kb index: data/kb/index.json when it reads, else built from the note files; None when the directory has neither."""
    try:
        with open(os.path.join(directory, "index.json"), "rb") as handle:
            index = json.loads(handle.read().decode("utf-8", "replace"), parse_constant=_no_constant)
        if isinstance(index, dict) and isinstance(index.get("notes"), list) and finite_or_none(index.get("builtAt")) is not None:
            return index
    except Exception:
        pass
    try:
        found = sorted(item.name for item in os.scandir(directory) if item.name.endswith(".json") and item.name != "index.json" and not item.name.startswith(".") and item.is_file(follow_symlinks=False))
    except OSError:
        return None
    notes = []
    for name in found[:KB_FILE_LIMIT]:
        try:
            with open(os.path.join(directory, name), "rb") as handle:
                raw = json.loads(handle.read().decode("utf-8", "replace"), parse_constant=_no_constant)
            notes.append(parse_note_entry(raw, name[: -len(".json")]))
        except Exception:
            pass
    if not found:
        return None
    return {"v": 1, "builtAt": 0, "notes": sorted(notes, key=id_key)}


def label(repo):
    if is_outside(repo):
        return OUTSIDE_LABEL
    return ROOT_LABEL if repo == "." else repo


def build(rules, terms, omitted, kb_hint, repo_label):
    marker = ["[taskmaster: %d entries omitted; the board shows which]" % omitted] if omitted > 0 else []
    sections = []
    if rules:
        sections.append(["## Standing rules"] + rules)
    if terms or marker:
        sections.append(["## Terms"] + terms + marker)
    if kb_hint is not None:
        sections.append(["## Knowledge base"] + kb_hint.rstrip("\n").split("\n"))
    if not sections:
        return ""
    head = [
        "# Meet's vocabulary (taskmaster glossary, %d entries for %s)" % (len(rules) + len(terms), repo_label),
        "Meet owns these. Use the words as defined; propose a new one with `%s vocab propose`." % CLI,
    ]
    return "\n\n".join("\n".join(section) for section in [head] + sections) + "\n"


def render(entries, repo, kb_hint):
    """(block, included slugs, omitted slugs); repo is None or a path, kb_hint None or the text of the section."""
    if kb_hint is not None and trim(kb_hint) == "":
        kb_hint = None
    shown = sorted((e for e in entries if e["status"] == "active" and in_scope(e, repo) and at_start(e)), key=lambda e: sort_key(e, repo))
    rules = [e for e in shown if e["kind"] == "rule"]
    terms = [e for e in shown if e["kind"] != "rule"]
    rule_lines = [entry_line(e, repo) for e in rules]
    term_lines = [entry_line(e, repo) for e in terms]
    repo_label = label(repo)
    fit = 0
    while fit < len(terms):
        if units(build(rule_lines, term_lines[: fit + 1], len(terms) - fit - 1, kb_hint, repo_label)) > CAP:
            break
        fit += 1
    block = build(rule_lines, term_lines[:fit], len(terms) - fit, kb_hint, repo_label)
    return block, [e["slug"] for e in rules + terms[:fit]], [e["slug"] for e in terms[fit:]]


def repo_from_cwd(cwd, workspace):
    """config.ts repoFromCwd: the cwd relative to the workspace, '.' for the root, the cwd itself when outside."""
    if not os.path.isabs(cwd):
        return cwd
    path = os.path.relpath(cwd, os.path.abspath(workspace))
    if path == ".":
        return "."
    if path == ".." or path.startswith("../"):
        return cwd
    return path


def post_event(event, payload, timeout=0.25):
    import urllib.request

    request = urllib.request.Request(
        "http://127.0.0.1:%s/api/hook" % (os.environ.get("TASKMASTER_PORT") or os.environ.get("WORKBUS_PORT") or "4242"),
        data=json.dumps({"event": event, "payload": payload}).encode("ascii"),
        headers={"Content-Type": "application/json"},
    )
    urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=timeout).close()


def post_within_budget(event, payload):
    """Fire and forget: the post gets what is left of the 1.25 s budget (at most 0.25 s) and is skipped when under 40 ms is left."""
    left = BEGAN + BUDGET_SECONDS - time.monotonic()
    if left < MIN_POST_SECONDS:
        return
    try:
        post_event(event, payload, min(0.25, left))
    except Exception:
        pass


def post_select(body):
    """The server's answer ({text, picked, ...}) for a prompt or a subagent, or None when it did not answer well within a second."""
    import urllib.request

    def too_slow(_signal, _frame):
        raise TimeoutError()

    request = urllib.request.Request(
        "http://127.0.0.1:%s/api/glossary/select" % (os.environ.get("TASKMASTER_PORT") or os.environ.get("WORKBUS_PORT") or "4242"),
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    previous = signal.signal(signal.SIGALRM, too_slow)
    signal.setitimer(signal.ITIMER_REAL, SELECT_SECONDS)
    try:
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=SELECT_SECONDS) as response:
            answer = json.loads(response.read().decode("utf-8", "replace"))
        return answer if isinstance(answer, dict) and isinstance(answer.get("text"), str) else None
    except BaseException:
        return None
    finally:
        try:
            signal.setitimer(signal.ITIMER_REAL, 0)
            signal.signal(signal.SIGALRM, previous)
        except BaseException:
            pass


def fold(text):
    """One code point per code point, as JavaScript's simple case folding for /iu."""
    out = []
    for char in text:
        folded = char.casefold()
        if len(folded) != 1:
            folded = char.lower()
        out.append(folded if len(folded) == 1 else char)
    return "".join(out)


def is_word_char(char):
    return char == "_" or unicodedata.category(char)[0] in ("L", "N")


def word_in(word, text):
    """select.ts wordIn: the word as a whole word of the text, case-insensitive, letters and digits of any script count as word characters."""
    if word == "":
        return False
    needle, hay = fold(word), fold(text)
    at = hay.find(needle)
    while at >= 0:
        end = at + len(needle)
        if (at == 0 or not is_word_char(text[at - 1])) and (end == len(text) or not is_word_char(text[end])):
            return True
        at = hay.find(needle, at + 1)
    return False


def literal_picks(entries, repo, text):
    """The terms in scope, not already in the start block, that the text names by their term, an alias or a name (select.ts appearsIn), in slug order."""
    picked = []
    for entry in sorted(entries, key=lambda e: e["slug"]):
        if entry["status"] != "active" or entry["kind"] != "term" or at_start(entry) or not in_scope(entry, repo):
            continue
        if any(word_in(word, text) for word in [entry["term"]] + entry["aliases"] + [name["name"] for name in entry["names"]]):
            picked.append(entry)
    return picked


def terms_text(entries, repo):
    return "\n".join([SELECT_HEADING] + [entry_line(entry, repo) for entry in entries])


def starts_like_harness_text(text):
    start = text.lstrip(JS_SPACE)
    return any(start.startswith(prefix) for prefix in NOT_A_PROMPT)


def prompt_context(data, repo, options):
    prompt = data.get("prompt")
    if not isinstance(prompt, str) or starts_like_harness_text(prompt):
        return
    session_id = data.get("session_id")
    sha = hashlib.sha256(prompt.encode("utf-8", "replace")).hexdigest()
    started = time.monotonic()
    text = None
    if isinstance(session_id, str) and session_id != "":
        text = post_select({
            "session_id": session_id, "agent_id": data.get("agent_id"), "agent_type": data.get("agent_type"), "cwd": data.get("cwd"),
            "prompt": prompt, "mode": "prompt",
        })
        text = None if text is None else text["text"]
    picked = []
    fell_back = text is None
    if text is None:
        if "--glossary" in options:
            picked = literal_picks(read_entries(options["--glossary"])[0], repo, prompt)
        text = terms_text(picked, repo) if picked else ""
    out = text + "\n" if text != "" else ""
    found = []
    if "--kb" in options:
        index = read_index(options["--kb"])
        found = [] if index is None else surface(index, prompt, repo)
    if found:
        shown = "; ".join("%s (%s kb get %s)" % (entry["title"], CLI, entry["id"]) for entry in found)
        out += "taskmaster notes that may apply: %s\n" % shown
    if out != "":
        sys.stdout.buffer.write(out.encode("utf-8", "replace"))
        sys.stdout.buffer.flush()
    # The fallback row first: a late answer leaves little budget, and kb.surfaced must not use it up (I3).
    if fell_back and isinstance(session_id, str) and session_id != "":
        post_within_budget("glossary.selected", {
            "session_id": session_id, "cwd": data.get("cwd"), "repo": repo, "agent_id": data.get("agent_id"), "agent_type": data.get("agent_type"),
            "promptSha256": sha, "source": "fallback", "picked": [entry["slug"] for entry in picked], "scores": {},
            "ms": int((time.monotonic() - started) * 1000), "inputTokens": None, "mode": "prompt",
        })
    if found:
        post_within_budget("kb.surfaced", {
            "session_id": session_id, "repo": repo, "agent_id": data.get("agent_id"), "prompt_sha256": sha, "note_ids": [entry["id"] for entry in found],
        })


def main(argv):
    options, positional = {}, []
    index = 0
    while index < len(argv):
        if argv[index] in ("--glossary", "--kb", "--workspace") and index + 1 < len(argv):
            options[argv[index]] = argv[index + 1]
            index += 2
        else:
            positional.append(argv[index])
            index += 1
    mode = positional[0] if positional else ""
    prompt_mode = mode == "UserPromptSubmit"
    needs = ("--kb" in options or "--glossary" in options) if prompt_mode else "--glossary" in options
    if mode not in ("SessionStart", "SubagentStart", "UserPromptSubmit") or not needs or "--workspace" not in options:
        return
    data = json.loads(sys.stdin.buffer.read().decode("utf-8", "replace"))
    if not isinstance(data, dict):
        return
    if (mode == "SessionStart" and data.get("source") == "fork") or (mode == "SubagentStart" and data.get("agent_type") == "fork"):
        return
    cwd = data.get("cwd")
    repo = repo_from_cwd(cwd, options["--workspace"]) if isinstance(cwd, str) and cwd != "" else None
    if mode == "UserPromptSubmit":
        return prompt_context(data, repo, options)
    hint = None
    if "--kb" in options:
        try:
            index = read_index(options["--kb"])
            hint = None if index is None or not index["notes"] else kb_hint(index, repo, int(time.time() * 1000))
        except Exception:
            hint = None
    entries, _invalid = read_entries(options["--glossary"])
    block, included, _omitted = render(entries, repo, hint)
    if mode == "SubagentStart":
        session_id = data.get("session_id")
        answer = None if not isinstance(session_id, str) or session_id == "" else post_select({
            "session_id": session_id, "agent_id": data.get("agent_id"), "agent_type": data.get("agent_type"), "cwd": cwd,
            "prompt": None, "mode": "subagent",
        })
        if answer is not None and answer["text"] != "":
            block += ("\n" if block != "" else "") + answer["text"] + "\n"
            picked = answer.get("picked")
            included = included + [slug for slug in picked if isinstance(slug, str)] if isinstance(picked, list) else included
    if block == "":
        return
    if mode == "SessionStart":
        out = block
    else:
        out = json.dumps({"hookSpecificOutput": {"hookEventName": "SubagentStart", "additionalContext": block}})
    sys.stdout.buffer.write(out.encode("utf-8", "replace"))
    sys.stdout.buffer.flush()
    post_within_budget("glossary.injected", {
        "session_id": data.get("session_id"), "cwd": cwd, "repo": repo, "agent_id": data.get("agent_id"),
        "agent_type": data.get("agent_type"), "slugs": included, "bytes": units(block), "mode": mode,
        "source": data.get("source") if mode == "SessionStart" else "subagent",
    })


if __name__ == "__main__":
    try:
        if (os.environ.get("TASKMASTER_DISABLE") or os.environ.get("WORKBUS_DISABLE")) != "1":
            main(sys.argv[1:])
    except BaseException:
        pass
    sys.exit(0)
