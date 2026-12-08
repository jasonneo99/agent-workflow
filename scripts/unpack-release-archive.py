"""Bounded, link-free npm archive extraction. Never executes archive contents."""
import json
import pathlib
import sys
import tarfile

archive, output = map(pathlib.Path, sys.argv[1:])
if archive.stat().st_size > 64 * 1024 * 1024:
    raise ValueError("Release archive exceeds compressed size bound")
with tarfile.open(archive, "r:gz", ignore_zeros=True) as bundle:
    members, names, files, total = [], set(), [], 0
    for entry in bundle:
        name = entry.name.rstrip("/")
        parts = name.split("/")
        if (len(members) >= 10002 or not name or parts[0] != "package"
                or any(p in ("", ".", "..") for p in parts)
                or "\\" in name or any(ord(c) < 32 or ord(c) == 127 for c in name)
                or name.casefold() in names or not (entry.isfile() or entry.isdir())
                or entry.mode & ~0o777 or entry.size < 0 or entry.size > 16 * 1024 * 1024):
            raise ValueError("Unsafe, duplicate or oversized release archive entry")
        names.add(name.casefold())
        total += entry.size
        if total > 128 * 1024 * 1024:
            raise ValueError("Release payload exceeds expanded size bound")
        members.append(entry)
        if entry.isfile():
            if len(parts) < 2:
                raise ValueError("Package root must be a directory")
            files.append("/".join(parts[1:]))
    output.mkdir(mode=0o700)
    bundle.extractall(output, members=members, filter="data")
print(json.dumps({"files": files, "expandedBytes": total}))
