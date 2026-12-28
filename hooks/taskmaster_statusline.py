#!/usr/bin/env python3
"""Claude Code's statusLine command, wrapped: taskmaster_statusline.py --data <dir> [--then <command>], the status JSON on stdin.

It writes the JSON, as it came, to <dir>/<session_id>.json, where the taskmaster server reads the exact context window of the session;
then the process becomes `/bin/bash -c <command>` on the same stdin, so the status line, the stderr and the exit code are the
command's own. With no --then it prints nothing and exits 0. The writing is silent and never stops the command: nothing is written
for a session_id that is not [A-Za-z0-9_-]+, for stdin that is not a JSON object, or into a directory that cannot take the file.
"""
import os
import sys


def options(args):
    """--data and --then from the command line: each takes the argument after it."""
    found = {}
    index = 0
    while index < len(args) - 1:
        if args[index] in ("--data", "--then"):
            found[args[index]] = args[index + 1]
            index += 2
        else:
            index += 1
    return found


def record(raw, directory):
    """Puts the JSON in <directory>/<session_id>.json in one step: it goes into a file of its own, which is renamed over the last one."""
    import json
    import re

    payload = json.loads(raw)
    session = payload.get("session_id") if isinstance(payload, dict) else None
    if not isinstance(session, str) or re.fullmatch(r"[A-Za-z0-9_-]+", session) is None:
        return
    temporary = os.path.join(directory, ".%s.%d.tmp" % (session, os.getpid()))
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    try:
        fd = os.open(temporary, flags, 0o666)
    except FileNotFoundError:  # the server makes the directory when it starts; until then the first refresh does (and no parent of it)
        try:
            os.mkdir(directory)
        except FileExistsError:
            pass
        fd = os.open(temporary, flags, 0o666)
    try:
        try:
            view = memoryview(raw)
            while view:
                view = view[os.write(fd, view):]
        finally:
            os.close(fd)
        os.replace(temporary, os.path.join(directory, session + ".json"))
    except BaseException:
        os.unlink(temporary)
        raise


def feed(reader, writer, rest):
    """Writes `rest` into the pipe from a process of its own as the command reads it, and returns at once: a pipe holds only so much."""
    child = os.fork()
    if child == 0:
        try:
            if os.fork() == 0:  # the grandchild writes, and its parent goes at once: nothing is left for the command to wait for
                os.closerange(0, 3)  # nor does it hold the command's stdin, stdout or stderr open
                os.close(reader)
                os.set_blocking(writer, True)
                view = memoryview(rest)
                while view:
                    view = view[os.write(writer, view):]
        except BaseException:  # the command went without reading it all
            pass
        os._exit(0)
    os.waitpid(child, 0)


def chain(command, raw):
    """Becomes `/bin/bash -c <command>`, with `raw` for its stdin."""
    import signal

    reader, writer = os.pipe()
    os.set_blocking(writer, False)
    try:
        written = os.write(writer, raw) if raw else 0
    except BlockingIOError:
        written = 0
    if written < len(raw):
        feed(reader, writer, raw[written:])
    os.close(writer)
    os.dup2(reader, 0)
    os.close(reader)
    # Python ignores these two signals, and a program it starts would inherit that: they go back to what bash alone starts with.
    for name in ("SIGPIPE", "SIGXFSZ"):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), signal.SIG_DFL)
    os.execv("/bin/bash", ["/bin/bash", "-c", command])


def main():
    found = options(sys.argv[1:])
    try:
        raw = sys.stdin.buffer.read()
    except BaseException:  # no stdin at all
        raw = b""
    directory = found.get("--data")
    if directory and os.path.isabs(directory):
        try:
            record(raw, directory)
        except BaseException:
            pass
    if "--then" not in found:
        sys.exit(0)
    chain(found["--then"], raw)


main()
