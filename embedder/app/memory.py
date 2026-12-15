"""Host RAM inside the container: hand the freed heap back to the OS and drop the page cache on demand.

`gc.collect()` frees the Python objects, but glibc keeps the arenas it got from the kernel, and the weights read from
the `embedder-models` volume stay in the page cache. Both count against the WSL2 VM (the host sees them as `vmmem`),
so the host guard asks for a release when the PC becomes active or enters a game: `malloc_trim(0)` for the heap and
`memory.reclaim` for the cache of the weight files. Anonymous memory (the loaded models) only goes away with an actual
unload.
"""

from __future__ import annotations

import ctypes
import logging
from pathlib import Path

log = logging.getLogger("embedder.memory")

CGROUP = Path("/sys/fs/cgroup")
RECLAIM = CGROUP / "memory.reclaim"


def trim_heap() -> bool:
    """Return the free heap pages to the OS (`malloc_trim(0)`); False without glibc (`AttributeError`) or on failure."""
    try:
        ctypes.CDLL("libc.so.6").malloc_trim(0)
        return True
    except (OSError, AttributeError) as e:
        log.debug("malloc_trim unavailable: %r", e)
        return False


def _cgroup_int(name: str) -> int | None:
    try:
        return int((CGROUP / name).read_text(encoding="ascii").strip())
    except (OSError, ValueError):
        return None


def _cgroup_pairs(name: str) -> dict[str, int]:
    try:
        text = (CGROUP / name).read_text(encoding="ascii")
    except OSError:
        return {}
    out: dict[str, int] = {}
    for line in text.splitlines():
        key, _, value = line.partition(" ")
        try:
            out[key] = int(value.strip())
        except ValueError:
            continue
    return out


def cgroup_stats() -> dict[str, int | None]:
    """What this container holds now: total, anonymous (models and heap) and file (the weights' page cache)."""
    stat = _cgroup_pairs("memory.stat")
    return {
        "current": _cgroup_int("memory.current"),
        "max": _cgroup_int("memory.max"),
        "anon": stat.get("anon"),
        "file": stat.get("file"),
        "inactive_file": stat.get("inactive_file"),
    }


def reclaim_memory(amount: str = "1G") -> int | None:
    """Ask the kernel to drop up to `amount` of this cgroup's memory, file pages first: bytes freed, None on error.

    `memory.reclaim` takes a number of bytes or a `1G`/`512M` suffix plus the nested key `swappiness`.
    `swappiness=0` keeps the anonymous memory (this process' loaded weights) and lets only the page cache of the
    weight files go — exactly the part the host pays for in `vmmem`. `EAGAIN` (less was reclaimed than asked) is
    normal: nothing is left to drop, and the kernel reports it as an `OSError` here.
    """
    before = _cgroup_int("memory.current")
    try:
        RECLAIM.write_text(f"{amount} swappiness=0", encoding="ascii")
    except OSError as e:
        log.debug("memory.reclaim %s: %r", amount, e)
        return None
    after = _cgroup_int("memory.current")
    if before is None or after is None:
        return None
    freed = max(0, before - after)
    if freed >= 8 << 20:
        log.info("reclaimed %.1f MB of page cache (%s asked)", freed / (1 << 20), amount)
    return freed
