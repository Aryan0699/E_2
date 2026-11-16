"""Cross-platform file locks and safe-open flags.

Unix (Linux/macOS) behaviour is unchanged from the original code: whole-file
``fcntl.flock`` locks, ``O_NOFOLLOW`` and ``fchmod``.

Windows has none of these, so:
- locks use ``msvcrt.locking`` on the first byte of the lock file. Every user
  of a lock file locks the same byte, so it works as a whole-file lock between
  processes. The lock is mandatory on Windows, but lock files hold no data, so
  nothing else ever reads them.
- ``O_NOFOLLOW`` is 0. Callers keep their own ``resolve()`` symlink check.
- ``fchmod`` is skipped where the OS lacks it (Windows before Python 3.13);
  Windows has no Unix owner-only modes anyway, access is governed by ACLs.
"""
import os
import sys

IS_WINDOWS = sys.platform == 'win32'

# Refuse to open a symlink as the final path component (Unix only).
O_NOFOLLOW = getattr(os, 'O_NOFOLLOW', 0)

if IS_WINDOWS:
    import msvcrt

    # One byte at offset 0; the same region in every process.
    _REGION = 1

    def lock_exclusive(fd: int, blocking: bool = True) -> None:
        """Take an exclusive lock on ``fd``. Non-blocking raises OSError if it is held."""
        os.lseek(fd, 0, os.SEEK_SET)
        if not blocking:
            msvcrt.locking(fd, msvcrt.LK_NBLCK, _REGION)
            return
        # LK_LOCK retries for about 10 seconds and then raises; keep waiting, like flock does.
        while True:
            try:
                msvcrt.locking(fd, msvcrt.LK_LOCK, _REGION)
                return
            except OSError:
                continue

    def unlock(fd: int) -> None:
        """Release a lock taken with ``lock_exclusive`` on ``fd``."""
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, _REGION)

else:
    import fcntl

    def lock_exclusive(fd: int, blocking: bool = True) -> None:
        """Take an exclusive lock on ``fd``. Non-blocking raises OSError if it is held."""
        fcntl.flock(fd, fcntl.LOCK_EX if blocking else fcntl.LOCK_EX | fcntl.LOCK_NB)

    def unlock(fd: int) -> None:
        """Release a lock taken with ``lock_exclusive`` on ``fd``."""
        fcntl.flock(fd, fcntl.LOCK_UN)


def fchmod_if_supported(fd: int, mode: int) -> None:
    """``os.fchmod`` where the OS provides it; a no-op on Windows before Python 3.13."""
    fchmod = getattr(os, 'fchmod', None)
    if fchmod is not None:
        fchmod(fd, mode)
