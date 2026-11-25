"""Copy rollback-format bytes under SQLite-compatible read locks."""
from contextlib import ExitStack, contextmanager
import os
import shutil
import sqlite3
import sys
import time
from pathlib import Path


PENDING = 0x40000000


@contextmanager
def shared_lock(db, offset, length):
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        import msvcrt

        class Overlapped(ctypes.Structure):
            _fields_ = [("internal", ctypes.c_size_t), ("internal_high", ctypes.c_size_t),
                        ("offset", wintypes.DWORD), ("offset_high", wintypes.DWORD),
                        ("event", wintypes.HANDLE)]

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        handle = wintypes.HANDLE(msvcrt.get_osfhandle(db.fileno()))
        position = ctypes.byref(Overlapped(offset=offset))
        if not kernel.LockFileEx(handle, 1, 0, length, 0, position):
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            yield
        finally:
            if not kernel.UnlockFileEx(handle, 0, length, 0, position):
                raise ctypes.WinError(ctypes.get_last_error())
    else:
        import fcntl
        fcntl.lockf(db, fcntl.LOCK_SH | fcntl.LOCK_NB, length, offset)
        try:
            yield
        finally:
            fcntl.lockf(db, fcntl.LOCK_UN, length, offset)


def journal_images(journal, header, page, sector, pages, counter):
    offsets = {}
    old_pages = 0
    seed = None
    while True:
        at = journal.tell()
        record = journal.read(page+8)
        number = int.from_bytes(record[:4], "big")
        if len(record) != page+8 or not 0 < number <= pages:
            boundary = ((at+sector-1)//sector)*sector
            journal.seek(boundary)
            segment = journal.read(28)
            if (segment[:8] != bytes.fromhex("d9d505f920a163d7") or
                    int.from_bytes(segment[20:24],"big") != sector or int.from_bytes(segment[24:28],"big") != page):
                break
            seed = int.from_bytes(segment[12:16],"big")
            journal.seek(boundary+sector)
            continue
        image = record[4:-4]
        # SQLite pager_cksum samples every 200th byte. A new seed outside
        # a segment header marks the retained tail of an older transaction.
        record_seed = (int.from_bytes(record[-4:], "big") - sum(image[page-200:0:-200])) & 0xffffffff
        if number in offsets or (seed is not None and record_seed != seed):
            journal.seek(at)
            break
        seed = record_seed
        offsets[number] = at+4
        if number == 1 and image[:20] == header[:20] and (int.from_bytes(image[24:28],"big")+1) % 2**32 == counter:
            old_pages = int.from_bytes(image[28:32],"big")
    return offsets, old_pages


def journal_evidence(db, journal, destination):
    header = db.read(100)
    magic = b"SQLite format 3\0"
    page = int.from_bytes(header[16:18], "big")
    page = 65536 if page == 1 else page
    if header[:16] != magic or header[18:20] != b"\x01\x01" or page not in (512,1024,2048,4096,8192,16384,32768,65536):
        raise ValueError("invalid rollback database header")
    if journal.read(28) != bytes(28):
        raise ValueError("active rollback journal")
    pages = os.fstat(db.fileno()).st_size // page
    counter = int.from_bytes(header[24:28], "big")
    # PERSIST clears the header, including its sector size. Records start at the
    # first sector boundary, with a big-endian page number, page and checksum.
    for sector in (512,1024,2048,4096,8192,16384,32768,65536):
        journal.seek(sector)
        if 0 < int.from_bytes(journal.read(4), "big") <= pages:
            break
    else:
        raise ValueError("missing journal records")
    journal.seek(sector)
    images, old_pages = journal_images(journal, header, page, sector, pages, counter)
    if not old_pages:
        raise ValueError("no matching journal page one")
    if len(images) == 1:
        # A header-only commit may leave an earlier set of page images intact.
        previous, length = journal_images(journal, header, page, sector, pages, (counter-1) % 2**32)
        if length:
            images, old_pages = previous, length
    with open(destination, "xb") as old:
        for number, offset in images.items():
            journal.seek(offset)
            old.seek((number-1)*page)
            old.write(journal.read(page))
        # Only journal images supply evidence. A missing leaf must never be
        # filled from the possibly spilled main database.
        if 0 < old_pages <= pages:
            old.truncate(old_pages * page)


def copy_committed(source, destination):
    with open(source, "rb") as db, ExitStack() as locks:
        # SQLite readers briefly take PENDING, then keep the shared range.
        # Include RESERVED to reject BEGIN IMMEDIATE even before its first spill.
        with shared_lock(db, PENDING, 1):
            locks.enter_context(shared_lock(db, PENDING + 1, 511))
        with open(source + "-journal", "rb") as journal:
            journal_evidence(db, journal, destination + ".before")
        db.seek(0)
        with open(destination, "xb") as copy:
            shutil.copyfileobj(db, copy)


def retire_legacy(directory):
    root = Path(directory)
    if not root.exists():
        return
    files = list(root.iterdir())
    main = root / "index.sqlite"
    if root.is_symlink() or main not in files or any(
        p.is_symlink() or not p.is_file() or p.name not in
        {"index.sqlite", "index.sqlite-shm", "index.sqlite-wal", "index.sqlite-journal"} for p in files
    ):
        return
    if max(p.stat().st_mtime for p in [root, *files]) > time.time() - 60:
        raise OSError("recent snapshot")
    with main.open("rb") as header:
        if header.read(16) != b"SQLite format 3\x00":
            return
    catalog = sqlite3.connect(main.as_uri() + "?mode=ro&immutable=1", uri=True)
    try:
        columns = {col[1] for col in catalog.execute("pragma table_info(threads)")}
        if not {"id", "source", "rollout_path"}.issubset(columns):
            return
    finally:
        catalog.close()
    with ExitStack() as locks:
        for p in files:
            if os.name == "nt":
                import ctypes
                from ctypes import wintypes
                kernel = ctypes.WinDLL("kernel32", use_last_error=True)
                kernel.CreateFileW.restype = wintypes.HANDLE
                handle = kernel.CreateFileW(str(p), 0x80000000, 0, None, 3, 0, None)
                if handle == wintypes.HANDLE(-1).value:
                    raise ctypes.WinError(ctypes.get_last_error())
                locks.callback(kernel.CloseHandle, wintypes.HANDLE(handle))
            else:
                import fcntl
                f = locks.enter_context(p.open("r+b"))
                fcntl.lockf(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    for p in files:
        p.unlink()
    root.rmdir()


if __name__ == "__main__":
    try:
        if sys.argv[1] == "--retire-legacy":
            retire_legacy(sys.argv[2])
        else:
            copy_committed(*sys.argv[1:])
    except (OSError, ValueError) as error:
        sys.exit(str(error))
