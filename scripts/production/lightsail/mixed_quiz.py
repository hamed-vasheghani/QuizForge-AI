"""Manual controller for the reviewed targeted practice modules on Lightsail.

The only bytes sent to the remote transaction on stdin are the pinned Python
modules. Existing provider credentials stay on the host throughout.
"""
from __future__ import annotations

import json
import ipaddress
import os
from pathlib import Path
import shlex
import signal
import subprocess
import tempfile

try:
    import boto3
except ModuleNotFoundError:  # Offline validation uses a synthetic Lightsail client.
    boto3 = None

from scripts.production.lightsail.host_control import (
    INSTANCE_NAME, STATIC_IP_NAME, baseline_ports, load_pins, normalized_ports,
    runner_ipv4, scan_host, ssh_command,
)
from scripts.production.lightsail.manual_dispatch import require_manual_dispatch
from scripts.production.lightsail import mixed_quiz_remote as remote
from scripts.production.lightsail.rotate_openai_key_remote import PREFLIGHT, ROLLED_BACK, UNCERTAIN

HERE = Path(__file__).resolve().parent
SOURCE_DIR = HERE.parents[2] / "reviewed-app/backend"
MODES = ("inspect", "apply", "rollback")
FAILURES = {
    PREFLIGHT: "Preflight refused the targeted practice operation. Inspect the host before retrying.",
    remote.RELEASE_REFUSED: "Preflight refused the release, Compose configuration or service identities.",
    remote.STORAGE_REFUSED: "Preflight refused the backup or file mount configuration.",
    remote.PROTECTED_REFUSED: "Preflight refused the protected files, pricing or environment configuration.",
    remote.API_REFUSED: "Preflight refused the API container or quiz generator source.",
    remote.GUARD_REFUSED: "Preflight refused the guard container, network namespace or pricing mount.",
    remote.HEALTH_REFUSED: "Preflight failed the local service health probe.",
    ROLLED_BACK: "The operation failed. The previously active configuration was restored and verified.",
    UNCERTAIN: "Remote outcome unverified. Check the host before retrying.",
}


def confirmed_mode() -> str:
    require_manual_dispatch()
    # Only the repository owner's first manual dispatch may reach AWS. The
    # typed phrase confirms the operation, it does not confer permissions.
    if (os.environ.get("GITHUB_ACTOR_ID") != "148009407"
            or os.environ.get("GITHUB_ACTOR") != "hamed-vasheghani"
            or os.environ.get("GITHUB_TRIGGERING_ACTOR") != "hamed-vasheghani"):
        raise ValueError("Owner dispatch required")
    mode = os.environ.get("TARGETED_PRACTICE_MODE")
    if mode not in MODES or os.environ.get("TARGETED_PRACTICE_CONFIRMATION") != f"{mode}-targeted-practice":
        raise ValueError("Explicit mode-specific confirmation required")
    return mode


def reviewed_request() -> tuple[str, bytes]:
    """Run before assuming a role and repeat immediately before AWS access."""
    mode = confirmed_mode()
    if SOURCE_DIR.is_symlink() or SOURCE_DIR.parent.is_symlink():
        raise ValueError("Invalid reviewed source directory")
    sources = {}
    for name in remote.MODULES:
        source = SOURCE_DIR / name
        if source.is_symlink() or not source.is_file() or source.stat().st_size > remote.MAX_PAYLOAD:
            raise ValueError("Expected regular files for all reviewed modules")
        sources[name] = source.read_bytes().decode("utf-8")
    payload = json.dumps(sources, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    remote.unpack_payload(payload)  # Same strict filename and digest checks as on the host.
    return mode, payload


def bootstrap(mode: str) -> str:
    """Load trusted controller modules as imports, never as rotation entry points."""
    if mode not in MODES:
        raise ValueError("Invalid operation")
    lines = ["import sys, types"]
    for name in ("rotate_openai_key_remote", "mixed_quiz_remote"):
        source = (HERE / f"{name}.py").read_text(encoding="utf-8")
        lines.extend((
            f"mod = sys.modules[{name!r}] = types.ModuleType({name!r})",
            f"exec(compile({source!r}, {name!r}, 'exec'), mod.__dict__)",
        ))
    lines.append(f"raise SystemExit(mod.main({mode!r}, sys.stdin.buffer.read({remote.MAX_PAYLOAD + 1})))")
    return "\n".join(lines)


def run_remote(client, ip: str, known: str, script: str, payload: bytes) -> int:
    access = client.get_instance_access_details(instanceName=INSTANCE_NAME, protocol="ssh")["accessDetails"]
    private, cert, username = (access.get(k) for k in ("privateKey", "certKey", "username"))
    if username != "ubuntu" or not all(isinstance(v, str) and v for v in (private, cert)):
        raise ValueError("Temporary SSH access incomplete")
    with tempfile.TemporaryDirectory(prefix="quizforge-mixed-") as folder:
        directory = Path(folder)
        directory.chmod(0o700)
        key, certificate, hosts = (directory / n for n in ("key", "key-cert.pub", "known_hosts"))
        for path, text in ((key, private), (certificate, cert.rstrip("\n") + "\n"), (hosts, known)):
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                stream.write(text)
        command = ssh_command(key, certificate, hosts, username, ip,
                              "sudo", "-n", "python3", "-I", "-c", shlex.quote(script))
        result = subprocess.run(command, input=payload, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, env={"PATH": os.defpath},
                                timeout=480, check=False)
        return result.returncode


def operate(mode: str, payload: bytes) -> bool:
    if boto3 is None:
        raise RuntimeError("AWS SDK unavailable")
    script = bootstrap(mode)
    pins = load_pins(HERE / "ssh-host-pins.json")
    admin = os.environ["LIGHTSAIL_ADMIN_IPV4_CIDR"]
    if ipaddress.IPv4Network(admin).prefixlen != 32:
        raise ValueError("Expected a single administrator address")
    client = boto3.client("lightsail", region_name="ca-central-1")
    instance = client.get_instance(instanceName=INSTANCE_NAME)["instance"]
    static = client.get_static_ip(staticIpName=STATIC_IP_NAME)["staticIp"]
    ip = str(ipaddress.IPv4Address(static["ipAddress"]))
    if (instance.get("blueprintId") != "ubuntu_24_04" or instance.get("bundleId") != "small_3_0"
            or instance.get("isStaticIp") is not True or static.get("attachedTo") != INSTANCE_NAME
            or instance.get("publicIpAddress") != ip or instance.get("state", {}).get("name") != "running"):
        raise ValueError("Instance contract mismatch")

    def ports():
        return normalized_ports(client.get_instance_port_states(instanceName=INSTANCE_NAME)["portStates"])

    baseline = baseline_ports(admin)
    if ports() != baseline:
        print("Refused. Restore the admin-only SSH baseline before retrying.")
        return False
    runner = runner_ipv4() + "/32"
    if runner == admin:
        raise ValueError("Runner matches existing administrator rule")
    rule = {"fromPort": 22, "toPort": 22, "protocol": "tcp",
            "cidrs": [runner], "ipv6Cidrs": [], "cidrListAliases": []}
    separate = baseline | {(22, 22, "tcp", (runner,), (), ())}
    combined = baseline - {(22, 22, "tcp", (admin,), (), ())}
    combined.add((22, 22, "tcp", tuple(sorted((admin, runner))), (), ()))
    outcome = UNCERTAIN
    restored = False
    try:
        client.open_instance_public_ports(instanceName=INSTANCE_NAME, portInfo=rule)
        if ports() not in (separate, combined):
            raise ValueError("Unexpected temporary firewall rules")
        known = scan_host(ip, pins)
        outcome = run_remote(client, ip, known, script, payload)
    except BaseException:
        # Suppress SSH, AWS and host errors, including interruption details.
        outcome = UNCERTAIN
    finally:
        # Even a failed open response may have applied the scoped rule.
        try:
            client.close_instance_public_ports(instanceName=INSTANCE_NAME, portInfo=rule)
            restored = ports() == baseline
        except BaseException:
            pass
        print("Production firewall baseline verified." if restored else
              "Firewall restoration unverified. Inspect the production firewall immediately.")
    if outcome:
        print(FAILURES.get(outcome, FAILURES[UNCERTAIN]))
    else:
        print(f"Remote targeted practice {mode} verified.")
    return outcome == 0 and restored


def main() -> int:
    try:
        return 0 if operate(*reviewed_request()) else 1
    except BaseException:
        print("Operation refused. Verify trusted dispatch, pinned source and host configuration.")
        return 1


def stop(_signum, _frame):
    raise InterruptedError()


if __name__ == "__main__":
    for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(signum, stop)
    raise SystemExit(main())
