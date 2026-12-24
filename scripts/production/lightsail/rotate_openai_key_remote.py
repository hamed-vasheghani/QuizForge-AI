"""Root-only, standalone rotation transaction run over pinned SSH stdin.

Incoming key and previous env contents stay in memory (apart from same-filesystem
atomic replacement files). No provider response, container output, or secret is
reported to the runner. This never calls the generation endpoint or database.
"""
from __future__ import annotations

import fcntl
import hmac
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys
import tempfile
import time

CURRENT = Path("/opt/quizforge/current")
RELEASES = Path("/opt/quizforge/releases")
TARGET = Path("/etc/quizforge/generation.env")
LOCK = TARGET.parent / ".openai-key-rotation.lock"
COMPOSE = CURRENT / "compose.json"
SERVICES = ("api", "identity", "db", "redis", "web", "guard")
KEY_PREFIX = b"OPENAI_API_KEY="
KEY_RE = re.compile(rb"sk-[A-Za-z0-9_-]{17,509}")
ID_RE = re.compile(rb"[0-9a-f]{64}")
IMAGE_RE = re.compile(r"[0-9]{12}\.dkr\.ecr\.ca-central-1\.amazonaws\.com/quizforge-api@sha256:[0-9a-f]{64}")

# Fixed exit codes are the whole remote reporting protocol.
PREFLIGHT, AUTH_REFUSED, AUTH_UNAVAILABLE, ROLLED_BACK, UNCERTAIN = 30, 31, 32, 40, 41

# Run from the actual guard's network context using its deployed model name.
# Do not follow redirects, log exceptions or read error response bodies.
AUTH_CHECK = r"""
from http.client import HTTPSConnection
import json,re,sys
from generation_costs import MODEL
key=sys.stdin.buffer.read(513)
if not re.fullmatch(rb"sk-[A-Za-z0-9_-]{17,509}",key):
    sys.exit(32)
if not isinstance(MODEL,str) or not re.fullmatch(r"[A-Za-z0-9._-]{1,100}",MODEL):
    sys.exit(32)
connection=None
try:
    connection=HTTPSConnection("api.openai.com",timeout=15)
    connection.request("GET","/v1/models/"+MODEL,headers={"Authorization":"Bearer "+key.decode("ascii")})
    response=connection.getresponse()
    if response.status in (401,403,404):
        sys.exit(31)
    if response.status != 200:
        sys.exit(32)
    raw=response.read(65537)
    if len(raw)>65536:
        sys.exit(32)
    value=json.loads(raw)
    if value.get("id")!=MODEL or value.get("object")!="model":
        sys.exit(32)
except Exception:
    sys.exit(32)
finally:
    if connection is not None:
        connection.close()
"""

MATCH_ENV = r"""
import hmac,os,sys
raw=sys.stdin.buffer.read(65537)
if not 0 < len(raw) <= 65536:
    sys.exit(1)
for line in raw.split(b"\n"):
    if not line or line.startswith(b"#"):
        continue
    name,separator,value=line.partition(b"=")
    if separator!=b"=" or name not in os.environb or not hmac.compare_digest(os.environb[name],value):
        sys.exit(1)
sys.exit(0)
"""
API_SENTINEL = r"""
import os,sys
sys.exit(0 if os.environ.get("OPENAI_API_KEY")=="production-budget-guard" and
         os.environ.get("OPENAI_BASE_URL")=="http://127.0.0.1:8002/v1" else 1)
"""
GATEWAY = "import socket; socket.create_connection(('127.0.0.1',8002),2).close()"


class Refused(Exception):
    def __init__(self, code: int = PREFLIGHT):
        self.code = code


def require(value: bool) -> None:
    if not value:
        raise Refused()


def private_dir() -> None:
    info = TARGET.parent.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and info.st_gid == 0
            and stat.S_IMODE(info.st_mode) == 0o700)


def private_file() -> tuple[tuple[int, int], bytes]:
    # A symlink/hardlink or changed ownership is an unexpected secret boundary.
    fd = os.open(TARGET, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_gid == 0
                and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == 0o600)
        data = stream.read(65537)
        require(0 < len(data) <= 65536)
    return (info.st_dev, info.st_ino), data


def replacement(data: bytes, key: bytes) -> tuple[bytes, bytes]:
    # Raw env_file format. Preserve all unrelated bytes and final newline.
    require(KEY_RE.fullmatch(key) is not None and b"\r" not in data and b"\0" not in data)
    lines = data.split(b"\n")
    assignments = [line for line in lines if line and not line.startswith(b"#")]
    require(all(re.fullmatch(rb"[A-Za-z_][A-Za-z0-9_]*=.*", line) for line in assignments))
    names = [line.split(b"=", 1)[0] for line in assignments]
    require(len(names) == len(set(names)) and names.count(b"OPENAI_API_KEY") == 1
            and names.count(b"PGPASSWORD") == 1)
    index = next(i for i, line in enumerate(lines) if line.startswith(KEY_PREFIX))
    old = lines[index][len(KEY_PREFIX):]
    # Repair a malformed or empty *active* credential too, but never activate
    # the deliberate disabled placeholder provisioned on first installation.
    require(re.fullmatch(rb"[ -~]{0,512}", old) is not None
            and not old.startswith(b"disabled-until-explicit-activation-"))
    lines[index] = KEY_PREFIX + key
    candidate = b"\n".join(lines)
    require(len(candidate) <= 65536)
    return candidate, old


def run(*args: str, data: bytes | None = None, capture: bool = False,
        timeout: int = 20, check: bool = True) -> subprocess.CompletedProcess:
    # Never let docker (including Compose config/errors) or other commands
    # emit a secret-bearing diagnostic. Captured values stay inside this process.
    result = subprocess.run(args, input=data,
                            stdin=subprocess.DEVNULL if data is None else None,
                            stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, timeout=timeout, check=False)
    if check and result.returncode != 0:
        raise Refused()
    return result


def compose(*args: str, **kwargs) -> subprocess.CompletedProcess:
    return run("docker", "compose", "-f", str(COMPOSE), *args, **kwargs)


def release_snapshot() -> tuple[Path, bytes]:
    require(CURRENT.is_symlink())
    release = CURRENT.resolve(strict=True)
    require(release.parent == RELEASES and re.fullmatch(r"[0-9a-f]{40}", release.name)
            and os.readlink(CURRENT) == str(release) and not COMPOSE.is_symlink())
    raw = COMPOSE.read_bytes()
    stack = json.loads(raw)
    services = stack["services"]
    guard, api = services["guard"], services["api"]
    require(stack["name"] == "quizforge-production"
            and guard["env_file"] == [{"path": str(TARGET), "format": "raw"}]
            and "OPENAI_API_KEY" not in guard["environment"]
            and guard["network_mode"] == "service:api"
            and guard["command"] == ["python", "generation_guard.py"]
            and "entrypoint" not in guard and "working_dir" not in guard
            and guard["environment"]["PGUSER"] == "quizforge_generation"
            and IMAGE_RE.fullmatch(guard["image"]) is not None
            and api["environment"]["OPENAI_API_KEY"] == "production-budget-guard"
            and api["environment"]["OPENAI_BASE_URL"] == "http://127.0.0.1:8002/v1")
    # Prevent the actual provider secret from being injected into another service.
    require(all(str(TARGET) not in json.dumps(value) for name, value in services.items() if name != "guard"))
    return release, raw


def check_active() -> None:
    require(all((TARGET.parent / name).is_file() for name in ("launch-approved", "database-initialized")))
    run("systemctl", "is-active", "--quiet", "quizforge.service")
    run("systemctl", "is-enabled", "--quiet", "quizforge.service")


def container_ids(*, allow_missing_guard: bool = False) -> dict[str, str]:
    ids = {}
    for name in SERVICES:
        raw = compose("ps", "-q", name, capture=True).stdout.strip()
        require(ID_RE.fullmatch(raw) is not None or (name == "guard" and allow_missing_guard and not raw))
        ids[name] = raw.decode("ascii")
    return ids


def check_container(cid: str) -> None:
    raw = run("docker", "inspect", "--format",
              "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}",
              cid, capture=True).stdout.strip()
    require(raw in (b"running", b"healthy"))


def image_id(cid: str) -> bytes:
    raw = run("docker", "inspect", "--format", "{{.Image}}", cid, capture=True).stdout.strip()
    require(re.fullmatch(rb"sha256:[0-9a-f]{64}", raw) is not None)
    return raw


def configured_image_id(snapshot) -> bytes:
    # Confirm the immutable digest resolves locally before asking Compose to
    # recreate anything; never pull, build, or switch a stale image reference.
    image = json.loads(snapshot[1])["services"]["guard"]["image"]
    require(IMAGE_RE.fullmatch(image) is not None)
    raw = run("docker", "image", "inspect", "--format", "{{.Id}}", image,
              capture=True).stdout.strip()
    require(re.fullmatch(rb"sha256:[0-9a-f]{64}", raw) is not None)
    return raw


def verify_guard_config(snapshot, cid: str, expected_image: bytes) -> None:
    guard = json.loads(snapshot[1])["services"]["guard"]
    image = guard["image"]
    raw = run("docker", "inspect", "--format", "{{.Config.Image}}", cid,
              capture=True).stdout.strip()
    require(raw == image.encode("ascii"))
    require(image_id(cid) == expected_image and configured_image_id(snapshot) == expected_image)

    # Do not activate any stale command or explicit environment assignments
    # when Compose recreates the container. Compare env values in the guard
    # process via stdin, not by printing or capturing its full Config.Env.
    raw = run("docker", "inspect", "--format", "{{json .Config.Cmd}}", cid,
              capture=True).stdout
    require(json.loads(raw) == guard["command"])
    environment = guard["environment"]
    require(isinstance(environment, dict) and bool(environment))
    require(all(isinstance(name, str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name)
                and isinstance(value, str) and not any(c in value for c in ("\n", "\r", "\0"))
                for name, value in environment.items()))
    raw_env = "\n".join(name + "=" + value for name, value in environment.items()).encode("utf-8")
    require(len(raw_env) <= 65536)
    matches(cid, raw_env)

    # The production guard uses absolute read-only bind mounts. This includes
    # the live pricing hotfix, when present. Refuse a stale compose bind spec
    # rather than inadvertently activating an unapplied mount during rotation.
    expected = set()
    for spec in guard["volumes"]:
        require(isinstance(spec, str))
        parts = spec.split(":")
        require(len(parts) == 3 and parts[0].startswith("/") and parts[1].startswith("/")
                and parts[2] == "ro")
        expected.add((parts[0], parts[1], False))
    require(len(expected) == len(guard["volumes"]))
    raw = run("docker", "inspect", "--format", "{{json .Mounts}}", cid,
              capture=True).stdout
    mounts = json.loads(raw)
    require(isinstance(mounts, list))
    actual = []
    for mount in mounts:
        if mount["Type"] == "tmpfs":
            continue
        require(mount["Type"] == "bind")
        actual.append((mount["Source"], mount["Destination"], mount["RW"]))
    require(len(actual) == len(expected) and set(actual) == expected)


def exec_python(cid: str, script: str, **kwargs) -> subprocess.CompletedProcess:
    return run("docker", "exec", "-i", cid, "python", "-c", script, **kwargs)


def matches(cid: str, raw_env: bytes) -> None:
    exec_python(cid, MATCH_ENV, data=raw_env)


def gateway_ready(api: str) -> None:
    exec_python(api, API_SENTINEL)
    exec_python(api, GATEWAY)


def atomic_replace(expected: tuple[tuple[int, int], bytes], value: bytes,
                   installed: list | None = None) -> None:
    # Never overwrite a changed file detected since preflight.
    private_dir()
    fd, name = tempfile.mkstemp(prefix=".generation-rotation-", dir=TARGET.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(value)
            stream.flush()
            os.fsync(stream.fileno())
            info = os.fstat(stream.fileno())
        if installed is not None:
            installed.append(((info.st_dev, info.st_ino), value))
        require(private_file() == expected)
        os.replace(name, TARGET)
        directory = os.open(TARGET.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        Path(name).unlink(missing_ok=True)


def recreate() -> None:
    compose("up", "-d", "--no-deps", "--force-recreate", "--pull", "never",
            "--no-build", "guard", timeout=60)


def verify(snapshot, original_ids, expected_env, expected_image, *, new_guard: bool) -> None:
    for attempt in range(12):
        require(release_snapshot() == snapshot)
        ids = container_ids(allow_missing_guard=True)
        require(all(ids[name] == original_ids[name] for name in SERVICES if name != "guard"))
        try:
            require(bool(ids["guard"]))
            require((ids["guard"] != original_ids["guard"]) == new_guard)
            verify_guard_config(snapshot, ids["guard"], expected_image)
            for cid in ids.values():
                check_container(cid)
            matches(ids["guard"], expected_env)
            gateway_ready(ids["api"])
            check_active()
            return
        except Refused:
            if attempt == 11:
                raise
            time.sleep(1)


def rotate(key: bytes) -> int:
    require(os.geteuid() == 0 and KEY_RE.fullmatch(key) is not None)
    private_dir()
    # Serializes rotations. The GitHub concurrency group also serializes
    # existing promotion/frontend correction. No arbitrary host lock can
    # exclude an administrator who ignores the maintenance runbook.
    fd = os.open(LOCK, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_uid == info.st_gid == 0
                and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return transaction(key)
    finally:
        os.close(fd)


def transaction(key: bytes) -> int:
    check_active()
    snapshot = release_snapshot()
    original = private_file()
    candidate, old_key = replacement(original[1], key)
    ids = container_ids()
    for cid in ids.values():
        check_container(cid)
    old_image = image_id(ids["guard"])
    verify_guard_config(snapshot, ids["guard"], old_image)
    matches(ids["guard"], original[1])
    gateway_ready(ids["api"])
    try:
        result = exec_python(ids["guard"], AUTH_CHECK, data=key, timeout=45, check=False)
    except (subprocess.TimeoutExpired, OSError):
        return AUTH_UNAVAILABLE
    if result.returncode != 0:
        return AUTH_REFUSED if result.returncode == AUTH_REFUSED else AUTH_UNAVAILABLE

    # Recheck the exact live release, peer identities, and secret file just
    # before replacing. No compose/config or policy changes.
    require(release_snapshot() == snapshot and container_ids() == ids
            and private_file() == original and configured_image_id(snapshot) == old_image)
    if hmac.compare_digest(old_key, key):
        verify(snapshot, ids, original[1], old_image, new_guard=False)
        require(private_file() == original)
        return 0

    installed = []
    try:
        atomic_replace(original, candidate, installed)
        require(release_snapshot() == snapshot and container_ids() == ids)
        require(configured_image_id(snapshot) == old_image)
        recreate()
        verify(snapshot, ids, candidate, old_image, new_guard=True)
        require(private_file() == installed[0])
        return 0
    except BaseException:
        # Restore the previous bytes only if the expected transaction state
        # remains observable. Do not restart against a concurrently changed release.
        try:
            current = private_file()
            require(release_snapshot() == snapshot)
            now = container_ids(allow_missing_guard=True)
            require(all(now[name] == ids[name] for name in SERVICES if name != "guard"))
            if current == original:
                require(now == ids)
                return PREFLIGHT
            require(bool(installed) and current == installed[0])
            atomic_replace(current, original[1])
            require(configured_image_id(snapshot) == old_image)
            recreate()
            verify(snapshot, ids, original[1], old_image, new_guard=True)
            require(private_file()[1] == original[1])
            return ROLLED_BACK
        except BaseException:
            return UNCERTAIN


def stop(_signum, _frame):
    raise InterruptedError()


def main() -> int:
    for signum in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(signum, stop)
    try:
        return rotate(sys.stdin.buffer.read(513))
    except Refused as error:
        return error.code
    except BaseException:
        return PREFLIGHT


if __name__ == "__main__":
    raise SystemExit(main())
