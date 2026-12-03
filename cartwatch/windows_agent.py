"""Keep an external Windows report command and its descendants in one job."""
from contextlib import contextmanager
from pathlib import Path
import subprocess
import sys
import uuid


@contextmanager
def start_agent(argv, **options):
    import win32job

    name = "Local\\CartWatch-" + uuid.uuid4().hex
    job = win32job.CreateJobObject(None, name)
    process = None
    try:
        limits = win32job.QueryInformationJobObject(job, win32job.JobObjectExtendedLimitInformation)
        limits["BasicLimitInformation"]["LimitFlags"] |= win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        win32job.SetInformationJobObject(job, win32job.JobObjectExtendedLimitInformation, limits)
        process = subprocess.Popen([sys.executable, "-I", str(Path(__file__).resolve()), name, *argv], **options)
        yield process
    finally:
        job.Close()
        if process is not None:
            if process.poll() is None:
                process.kill()
            process.wait(timeout=5)


if __name__ == "__main__":
    import win32api
    import win32job

    # Join before spawning the command. Only the supervisor retains a handle.
    job = win32job.OpenJobObject(win32job.JOB_OBJECT_ASSIGN_PROCESS, False, sys.argv[1])
    win32job.AssignProcessToJobObject(job, win32api.GetCurrentProcess())
    job.Close()
    sys.exit(subprocess.call(sys.argv[2:], stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr))
