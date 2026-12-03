"""Process locks released automatically when their file is closed."""
import errno
import os

if os.name == "nt":
    import msvcrt
else:
    import fcntl


def acquire(stream, *, wait=False):
    if os.name == "nt":
        stream.seek(0)
        try:
            msvcrt.locking(stream.fileno(), msvcrt.LK_LOCK if wait else msvcrt.LK_NBLCK, 1)
        except OSError as exc:
            if exc.errno in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                raise BlockingIOError("文件锁正被其他进程使用") from exc
            raise
    else:
        flags = fcntl.LOCK_EX if wait else fcntl.LOCK_EX | fcntl.LOCK_NB
        fcntl.flock(stream.fileno(), flags)
