#!/usr/bin/env python3
"""Extract only regular files and directories into a fresh private root.
Input is an authenticated archive streamed from the Node recovery driver.
Never restore links, devices, absolute paths, traversal or special modes."""
import os
import sys
import tarfile
from pathlib import Path

root = Path(sys.argv[1]).resolve(strict=True)
max_bytes = int(sys.argv[2])
max_entries = int(sys.argv[3])
seen = set()
dirs = []
total = 0
with tarfile.open(fileobj=sys.stdin.buffer, mode="r|*") as archive:
    for item in archive:
        if len(seen) >= max_entries:
            raise ValueError("entry limit")
        name = item.name
        if name in (".", "./") and item.isdir():
            continue
        if name.startswith("./"):
            name = name[2:]
        parts = name.rstrip("/").split("/")
        if not name or any(p in ("", ".", "..") for p in parts) or name.startswith("/"):
            raise ValueError("unsafe path")
        if name.rstrip("/") in seen or len(parts) > 128:
            raise ValueError("duplicate or deep path")
        seen.add(name.rstrip("/"))
        dest = root.joinpath(*parts)
        if not dest.parent.is_dir() or dest.parent.resolve() != dest.parent:
            raise ValueError("missing or unsafe parent")
        if item.mode & 0o7000 or not (item.isdir() or item.isreg()):
            raise ValueError("unsafe archive entry")
        if item.isdir():
            dest.mkdir(mode=0o700)
            dirs.append((dest, item.mode & 0o777))
            continue
        total += item.size
        if item.size < 0 or total > max_bytes:
            raise ValueError("byte limit")
        stream = archive.extractfile(item)
        if stream is None:
            raise ValueError("missing archive data")
        fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "wb") as out:
            remaining = item.size
            while remaining:
                block = stream.read(min(remaining, 1024 * 1024))
                if not block:
                    raise ValueError("truncated archive member")
                out.write(block)
                remaining -= len(block)
            out.flush()
            os.fchmod(out.fileno(), item.mode & 0o777)
            os.fsync(out.fileno())
    # Drain authenticated stream, including tar padding. The sender must
    # finish GCM authentication before the directory may be published.
    while sys.stdin.buffer.read(1024 * 1024):
        pass
for dest, mode in reversed(dirs):
    fd = os.open(dest, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fchmod(fd, mode)
        os.fsync(fd)
    finally:
        os.close(fd)
fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    os.fsync(fd)
finally:
    os.close(fd)
