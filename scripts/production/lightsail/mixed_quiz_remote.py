"""Bounded root-only transaction for the reviewed trailing-period correction.

The controller supplies three reviewed source files via SSH stdin. The transaction
never requests provider generation, changes billing/credentials, or pulls an
image. Preserve the pricing bind and the #725, #727 and #729 backups. A separate
private backup allows rollback to the exact running #729 configuration.
"""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import stat
import tempfile
import time

try:
    import rotate_openai_key_remote as host
except ModuleNotFoundError:
    from . import rotate_openai_key_remote as host

RELEASE = "84460039f45557c48cec0baf79e9e961ab96af23"
API_DIGEST = "sha256:6c909a57b3669f7c0c366f24bfb7c0898e045b386b9180e4bdfec9e47ec9da80"
GUARD_DIGEST = "sha256:268f4bcbe7f25107dfcff2f6b03ca7bf74bacbc88968325eefffb6f0fa679417"
MIXED_SHA = "ea4c1121adbafe73cfacea68cde6476717a8d9251ba98117715821d75daa6444"
PRACTICE_SHA = "1aa62e18bcdf8f2e8cf43e3aa1e534b4dcac00c3a83b38d95f4d16a2264ce071"
ORIGINAL_SHAS = {
    "quiz_service.py": "99584ff60f85efc6e4a47460f1c3d4e0e6dec5d74308cd0d5c0a341c4f50d9e4",
    "cache_identity.py": "86ad636251a6b5392306d00a0f4a936df7aa574c678871dbc0dcc0cd32b7ebbc",
    "answer_review.py": "7700cb46c6a16771625709221fd518a5f0df91c5c9725ee85c16f4d800407cfb",
}
MODULES = tuple(ORIGINAL_SHAS)
PATCH_SHAS = {
    **ORIGINAL_SHAS,
    "quiz_service.py": "9f52fa0afeceef338e65bf2401fd7426564c1f5829d5f29983ac94dd9171c8ad",
}
MAX_PAYLOAD = 131072
PRICING_SHA = "3e6ce7074372d9f47de04edbe6efbf67d5668cee5eb252b44e0c2b6fa3073c32"
MIXED_DIR = Path("/opt/quizforge/mixed-quiz-hotfix-725")
PREVIOUS_DIR = Path("/opt/quizforge/practice-weak-areas-hotfix")
TARGETED_DIR = Path("/opt/quizforge/targeted-practice-hotfix")
PATCH_DIR = Path("/opt/quizforge/concept-periods-hotfix")
PRICE_FILE = Path("/opt/quizforge/pricing-hotfix-2026-12-18/generation_costs.py")
API_FILES = (Path("/etc/quizforge/api.env"), Path("/etc/quizforge/web-push-public.env"))
API_VOLUMES = [
    "/etc/quizforge/db-ca.pem:/run/quizforge/db-ca.pem:ro",
    "/var/lib/quizforge/pdf-jobs:/var/lib/quizforge/pdf-jobs",
]
GUARD_VOLUMES = [
    "/etc/quizforge/db-ca.pem:/run/quizforge/db-ca.pem:ro",
    f"{PRICE_FILE}:/app/generation_costs.py:ro",
]
API_COMMAND = ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000",
               "--workers", "1", "--no-access-log", "--no-proxy-headers"]
PEERS = ("identity", "db", "redis", "web")
ROOT_OWNER = (0, 0)
MAX_PRIVATE_FILE = 262144
RELEASE_REFUSED, STORAGE_REFUSED, PROTECTED_REFUSED, API_REFUSED, GUARD_REFUSED, HEALTH_REFUSED = range(51, 57)

# The API smoke check is entirely local and does not use the SDK or the DB.
# Verify all three imported modules, then exercise synthetic mixed and practice
# quizzes. Each probe runs inside a short-lived isolated docker exec.
SOURCE_CHECK = r"""
from pathlib import Path
import hashlib,json,sys
if not __debug__: sys.exit(1)
expected = json.loads(sys.stdin.buffer.read(512))
assert set(expected) == {"quiz_service.py", "cache_identity.py", "answer_review.py"}
for name, checksum in expected.items():
    path = Path("/app") / name
    assert path.resolve() == path and hashlib.sha256(path.read_bytes()).hexdigest() == checksum
import quiz_service as q, cache_identity as cache, answer_review as review
for module in (q, cache, review):
    assert Path(module.__file__).resolve() == Path("/app") / (module.__name__ + ".py")
assert callable(q.generate_quiz_from_pages)
assert "SHORT ANSWER GRADING RUBRIC" in q.question_mode_instructions("mixed")
assert "accepted_answers must be [correct_answer]" in q.question_mode_instructions("mixed")
questions=[]
for i in range(5):
    questions.extend([
        q.GeneratedChoiceQuestion(question_type="multiple_choice",question=f"Which term {i}?",
            choices=["Cell","Tissue","Organ","System"],correct_index=0,explanation="Synthetic.",source_pages=[1]),
        q.GeneratedChoiceQuestion(question_type="true_false",question=f"Statement {i}?",
            choices=["True","False"],correct_index=0,explanation="Synthetic.",source_pages=[1]),
        q.GeneratedShortAnswerQuestion(question_type="short_answer",question=f"Which immunity {i}?",
            choices=[],correct_index=-1,correct_answer="Cell-mediated immunity",
            accepted_answers=["cell mediated immunity","Cell-mediated immunity","CMI"],
            grading=q.ShortAnswerGradingSpec(grading_version=2,grading_mode="concepts",
                answer_groups=[["cell-mediated immunity","CMI"]],required_group_count=1,
                numeric_value=0,numeric_tolerance=0,numeric_unit=""),
            explanation="Synthetic check.",source_pages=[1]),
    ])
quiz=q.expand_generated_quiz(q.GeneratedQuiz(title="Synthetic hard mixed check",questions=questions))
q._remove_redundant_concept_variants(quiz)
assert len(quiz.questions)==15
assert all(question.accepted_answers==["Cell-mediated immunity","CMI"]
           for question in quiz.questions if question.question_type=="short_answer")
assert not q.get_quiz_validation_errors(quiz,question_count=15,
                requested_question_type="mixed",page_count=1)
"""
PERIOD_CHECK = r"""
item = questions[2]
item.grading.answer_groups = [["heart"], ["lungs"]]
item.grading.required_group_count = 2
for answer, complete in (("Heart and lungs.", True), ("Heart.", False)):
    item.correct_answer = answer
    item.accepted_answers = [answer]
    mixed = q.expand_generated_quiz(q.GeneratedQuiz(title="Mixed period check", questions=questions))
    q._remove_redundant_concept_variants(mixed)
    if complete:
        assert mixed.questions[2].correct_answer == "Heart and lungs"
        assert mixed.questions[2].accepted_answers == ["Heart and lungs"]
    errors = q.get_quiz_validation_errors(mixed, question_count=15,
                                          requested_question_type="mixed", page_count=1)
    assert bool(errors) == (not complete)
"""
# Synthetic responses exercise the generator without calling the model gateway.
PRACTICE_CHECK = r"""
import asyncio
from types import SimpleNamespace
missed = ["What does the rib cage protect?", "What does the skeletal system provide?"]
examples = [
    ("Which two organs are protected by the rib cage?", ["Heart", "lungs"], 2),
    ("What are two roles of the skeletal system?", ["Support", "protection"], 3),
    ("Which organ inside the rib cage pumps blood?", ["Heart"], 2),
    ("Which organs within the rib cage exchange gases?", ["Lungs"], 2),
    ("Which structures make up the skeletal system?", ["Bones"], 3),
]
pages = [{"page_number":i, "text":text} for i,text in enumerate([
    "The human body has organs that each perform a specific task.",
    "The rib cage protects the heart, which pumps blood, and the lungs, which exchange gases.",
    "Bones make up the skeletal system and provide support and protection."],1)]
def practice_item(question, terms, page, linked):
    fields = dict(question_type="short_answer", question=question,
        exact_alternate_answers=[], explanation="Synthetic.", source_pages=[page],
        grading=dict(grading_version=2, grading_mode="concepts",
            answer_groups=[[term] for term in terms], required_group_count=len(terms),
            numeric_value=0, numeric_tolerance=0, numeric_unit=""))
    if linked:
        if periods:
            terms = [*terms[:-1], terms[-1] + "."]
        return q.GeneratedTargetedPracticeShortAnswerQuestion(**fields, focus_question_id=page-1, answer_terms=terms)
    answer = " and ".join(terms) + ("." if periods or len(terms)>1 else "")
    return q.GeneratedPracticeShortAnswerQuestion(**fields, correct_answer=answer)
def check_practice(linked, earlier):
    model = q.GeneratedTargetedPracticeShortAnswerQuiz if linked else q.GeneratedPracticeShortAnswerQuiz
    synthetic = model(title="Synthetic practice", questions=[practice_item(*row, linked) for row in examples])
    async def parse(**kwargs):
        assert kwargs["text_format"] is model
        assert all(any(miss in message["content"] for message in kwargs["input"]) for miss in earlier)
        return SimpleNamespace(status="completed", output_parsed=synthetic)
    async def client(key):
        assert key == "synthetic"
        return SimpleNamespace(responses=SimpleNamespace(parse=parse))
    q.os = SimpleNamespace(getenv=lambda _: "synthetic")
    q.get_openai_client = client
    practice = asyncio.run(q.generate_quiz_from_pages(
        pages=pages, question_count=5, difficulty="hard", question_type="short_answer",
        focus_pages="2,3", focus_question_types="short_answer", avoid_questions=json.dumps(earlier)))
    assert len(practice.questions)==5
    for item, (_, terms, page) in zip(practice.questions, examples):
        assert item.correct_answer==" and ".join(terms) and item.accepted_answers==[item.correct_answer]
        assert item.source_pages==[page] and item.choices==[] and item.correct_index==-1
        assert not {"focus_question_id","answer_terms"}.intersection(item.model_dump())
    assert not q.get_quiz_validation_errors(practice, question_count=5, requested_question_type="short_answer",
                                           page_count=3, allowed_page_numbers={1,2,3})
    if linked:
        material = "\n".join(page["text"] for page in pages)
        assert not q.get_practice_focus_errors(synthetic, practice, earlier, material)
        synthetic.questions[0].focus_question_id = 99
        assert q.get_practice_focus_errors(synthetic, practice, earlier, material)
    practice.questions[0].accepted_answers=["Heart"]
    assert q.get_quiz_validation_errors(practice, question_count=5, requested_question_type="short_answer",
                                        page_count=3, allowed_page_numbers={1,2,3})
check_practice(False, [])
"""
# Verify explicit missed-question linkage, cache keys and ordered pairs without Redis or HTTP.
TARGETED_CHECK = r"""
check_practice(True, missed)
for avoided in ("", "[]", "[ ]", '["  "]', json.dumps(missed)):
    arguments = dict(cache_version="v1",user_id="synthetic",pdf_sha256="1"*64,
        question_count=5,difficulty="hard",question_type="short_answer",
        focus_pages="2,3",focus_question_types="short_answer",avoid_questions=avoided,content_type="application/pdf")
    expected_key = dict(arguments)
    if avoided == json.dumps(missed):
        expected_key["practice_revision"] = 2
    encoded = json.dumps(expected_key,sort_keys=True,separators=(",",":")).encode()
    assert cache.build_quiz_cache_key_from_sha(**arguments) == "quizforge:quiz-cache:" + hashlib.sha256(encoded).hexdigest()
for reply, result in (("Heart and stomach", "correct"), ("Stomach and heart", "incorrect"), ("Heart", None)):
    case = review.AnswerReviewCase(question_index=0, question="Which organ pumps blood, and which organ stores food?",
        correct_answer="Heart pumps blood and stomach stores food", student_answer=reply,
        answer_groups=[["heart pumps blood"], ["stomach stores food"]], required_group_count=2)
    assert review._ordered_identification_verdict(case) == result
"""
PRICE_CHECK = r"""
from pathlib import Path
import hashlib,sys
if not __debug__: sys.exit(1)
path=Path("/app/generation_costs.py")
assert hashlib.sha256(path.read_bytes()).hexdigest()==sys.stdin.buffer.read(64).decode("ascii")
"""


@dataclass(frozen=True)
class FileState:
    inode: tuple[int, int]
    owner: tuple[int, int]
    mode: int
    data: bytes


@dataclass(frozen=True)
class Store:
    before: bytes
    after: bytes
    owner: tuple[int, int]
    mode: int
    files: tuple[FileState, ...]
    directory_inode: tuple[int, int]


@dataclass(frozen=True)
class Predecessors:
    mixed: Store
    practice: Store
    targeted: Store


@dataclass(frozen=True)
class Live:
    compose: FileState
    ids: dict[str, str]
    api_image: bytes
    guard_image: bytes
    protected: tuple
    store: Store | None
    patched: bool
    previous: Predecessors


def digest(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def read_file(path: Path, *, limit: int = MAX_PRIVATE_FILE) -> FileState:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as file:
        info = os.fstat(file.fileno())
        host.require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
        raw = file.read(limit + 1)
        host.require(0 < len(raw) <= limit)
        return FileState((info.st_dev, info.st_ino), (info.st_uid, info.st_gid),
                         stat.S_IMODE(info.st_mode), raw)


def private(path: Path, mode: int) -> FileState:
    value = read_file(path)
    host.require(value.owner == ROOT_OWNER and value.mode == mode)
    return value


def parse_json_object(raw: bytes | str) -> dict:
    def unique(pairs):
        value = dict(pairs)
        host.require(len(value) == len(pairs))
        return value
    stack = json.loads(raw, object_pairs_hook=unique)
    host.require(isinstance(stack, dict))
    return stack


def unpack_payload(payload: bytes) -> dict[str, bytes]:
    """Accept only the three named, byte-identical sources. Reject duplicate JSON keys."""
    host.require(isinstance(payload, bytes) and 0 < len(payload) <= MAX_PAYLOAD)
    raw = parse_json_object(payload.decode("utf-8"))
    host.require(tuple(PATCH_SHAS) == MODULES and raw.keys() == PATCH_SHAS.keys()
                 and all(isinstance(value, str) for value in raw.values()))
    files = {name: raw[name].encode("utf-8") for name in MODULES}
    host.require(all(digest(data) == PATCH_SHAS[name] for name, data in files.items()))
    return files


def mixed_bind() -> str:
    return f"{MIXED_DIR / 'quiz_service.py'}:/app/quiz_service.py:ro"


def previous_bind() -> str:
    return f"{PREVIOUS_DIR / 'quiz_service.py'}:/app/quiz_service.py:ro"


def module_binds(directory: Path) -> list[str]:
    return [f"{directory / name}:/app/{name}:ro" for name in MODULES]


def canonical_service(image: str, memory: int) -> dict:
    # Exact common service settings from the pinned release's render.py.
    # Recreating a service against any stale, unapplied setting is unsafe.
    return {
        "image": image, "user": "10001:10001", "read_only": True,
        "restart": "unless-stopped", "init": True, "cap_drop": ["ALL"],
        "security_opt": ["no-new-privileges:true"], "pids_limit": 96,
        "mem_limit": f"{memory}m", "memswap_limit": f"{memory}m",
        "cgroup_parent": "quizforge.slice",
        "tmpfs": ["/tmp:size=32m,mode=1777,noexec,nosuid,nodev"],
        "logging": {"driver": "local", "options": {"max-size": "5m", "max-file": "2"}},
    }


def canonical_api_env(observed: dict) -> dict:
    # The production Cognito IDs are deployment-specific public settings.
    # Accept only the renderer's known dynamic fields in their expected form;
    # api_check also proves the chosen values already match the running API.
    pool = observed["COGNITO_USER_POOL_ID"]
    client = observed["COGNITO_CLIENT_ID"]
    host.require(isinstance(pool, str) and re.fullmatch(r"ca-central-1_[A-Za-z0-9]{1,64}", pool) is not None
                 and isinstance(client, str) and re.fullmatch(r"[a-z0-9]{1,128}", client) is not None)
    value = {
        "AUTH_PROVIDER": "cognito", "COGNITO_USER_POOL_ID": pool, "COGNITO_CLIENT_ID": client,
        "AWS_EC2_METADATA_DISABLED": "true",
        "HISTORY_DB_HOST": "db.quizforge.internal", "HISTORY_DB_NAME": "quizforge",
        "HISTORY_DB_USER": "quizforge_app", "HISTORY_DB_POOL_SIZE": "1",
        "HISTORY_DB_SSLROOTCERT": "/run/quizforge/db-ca.pem",
        "HISTORY_BACKEND": "postgres", "ALLOWED_ORIGINS": "https://quizfromnotes.com",
        "REDIS_URL": "redis://redis:6379/0", "OPENAI_API_KEY": "production-budget-guard",
        "OPENAI_BASE_URL": "http://127.0.0.1:8002/v1", "PDF_PROCESS_ISOLATION": "true",
        "PDF_BACKGROUND_JOBS": "true", "PDF_JOB_DIR": "/var/lib/quizforge/pdf-jobs",
        "OMP_THREAD_LIMIT": "1",
    }
    if "COGNITO_DESKTOP_CLIENT_ID" in observed:
        desktop = observed["COGNITO_DESKTOP_CLIENT_ID"]
        host.require(isinstance(desktop, str) and re.fullmatch(r"[a-z0-9]{1,128}", desktop) is not None
                     and desktop != client)
        value["COGNITO_DESKTOP_CLIENT_ID"] = desktop
    return value


def canonical_api(api: dict, binds: list[str]) -> dict:
    return canonical_service(api["image"], 704) | {
        "command": API_COMMAND,
        "environment": canonical_api_env(api["environment"]),
        "env_file": [{"path": str(path), "format": "raw"} for path in API_FILES],
        "ports": ["127.0.0.1:8000:8000"],
        "volumes": API_VOLUMES + binds,
        "depends_on": {"db": {"condition": "service_healthy"},
                       "redis": {"condition": "service_healthy"}},
        "healthcheck": {"test": ["CMD", "python", "-c", "import socket; socket.create_connection(('127.0.0.1',8000),2).close()"],
                        "interval": "30s", "timeout": "5s", "retries": 3},
    }


def canonical_guard(guard: dict) -> dict:
    return canonical_service(guard["image"], 96) | {
        "network_mode": "service:api", "command": ["python", "generation_guard.py"],
        "env_file": [{"path": str(host.TARGET), "format": "raw"}],
        "environment": {"PGHOST": "db.quizforge.internal", "PGDATABASE": "quizforge",
                        "PGUSER": "quizforge_generation", "PGSSLROOTCERT": "/run/quizforge/db-ca.pem",
                        "PRODUCTION_DATABASE_TARGET": "lightsail", "AWS_EC2_METADATA_DISABLED": "true"},
        "volumes": GUARD_VOLUMES,
        "depends_on": {"api": {"condition": "service_healthy", "restart": True}},
    }


def same_config(observed: dict, expected: dict) -> bool:
    # Dict equality alone treats True == 1. Compare canonical JSON so no extra
    # keys, value types, or nested changes can masquerade as the renderer.
    return json.dumps(observed, sort_keys=True, separators=(",", ":")) == json.dumps(
        expected, sort_keys=True, separators=(",", ":"))


def compose_contract(raw: bytes, patched: bool) -> dict:
    return _validate_compose(raw, module_binds(PATCH_DIR if patched else TARGETED_DIR))


def _validate_compose(raw: bytes, binds: list[str]) -> dict:
    stack = parse_json_object(raw)
    host.require(set(stack) == {"name", "services"} and stack["name"] == "quizforge-production")
    services = stack["services"]
    host.require(isinstance(services, dict) and set(services) == set(host.SERVICES) | {"notifier"})
    api, guard = services["api"], services["guard"]
    host.require(host.IMAGE_RE.fullmatch(api["image"]) is not None
                 and api["image"].endswith("@" + API_DIGEST)
                 and host.IMAGE_RE.fullmatch(guard["image"]) is not None
                 and guard["image"].endswith("@" + GUARD_DIGEST)
                 and api["image"].split("@")[0] == guard["image"].split("@")[0]
                 and same_config(api, canonical_api(api, binds))
                 and same_config(guard, canonical_guard(guard)))
    # The known administrative pricing correction only added its pinned bind.
    # Frontend correction, notification timer and key rotation do not modify
    # these services' Compose settings. Never add a mount to another consumer.
    host.require(all(str(path) not in json.dumps(value) for path in (MIXED_DIR, PREVIOUS_DIR, TARGETED_DIR, PATCH_DIR)
                     for name, value in services.items() if name != "api"))
    return stack


def mixed_compose(before: bytes) -> bytes:
    # Replay the exact #725 transformation over its private original backup.
    # read_previous also requires this output to match the #727 input byte for byte.
    stack = parse_json_object(before)
    volumes = stack["services"]["api"]["volumes"]
    host.require(volumes == API_VOLUMES)
    volumes.append(mixed_bind())
    return (json.dumps(stack, indent=2) + "\n").encode("utf-8")


def previous_compose(before: bytes) -> bytes:
    # #727 changed only the original module bind, keeping the #725 store intact.
    stack = parse_json_object(before)
    volumes = stack["services"]["api"]["volumes"]
    host.require(volumes == API_VOLUMES + [mixed_bind()])
    volumes[-1] = previous_bind()
    after = (json.dumps(stack, indent=2) + "\n").encode("utf-8")
    _validate_compose(after, [previous_bind()])
    return after


def targeted_compose(before: bytes) -> bytes:
    # Replay #729's replacement of the single #727 bind with three modules.
    stack = _validate_compose(before, [previous_bind()])
    stack["services"]["api"]["volumes"] = API_VOLUMES + module_binds(TARGETED_DIR)
    after = (json.dumps(stack, indent=2) + "\n").encode("utf-8")
    compose_contract(after, False)
    return after


def patched_compose(before: bytes) -> bytes:
    stack = compose_contract(before, False)
    stack["services"]["api"]["volumes"] = API_VOLUMES + module_binds(PATCH_DIR)
    return (json.dumps(stack, indent=2) + "\n").encode("utf-8")


def compose_state() -> FileState:
    release, raw = host.release_snapshot()
    host.require(release == host.RELEASES / RELEASE)
    current = read_file(host.COMPOSE)
    # The previous promotion/administrative pricing patch may leave the
    # original compose file with deploy-user (1001) ownership. Preserve it.
    host.require(current.data == raw and current.mode == 0o600
                 and current.owner in (ROOT_OWNER, (1001, 1001)))
    return current


def protected_files() -> tuple:
    # In-memory snapshots only; never store credential contents in the patch
    # directory. Keep existing price file exactly as deployed.
    host.private_dir()
    guard_env = host.private_file()
    api_env = tuple(private(path, 0o600) for path in API_FILES)
    pricing = private(PRICE_FILE, 0o444)
    host.require(digest(pricing.data) == PRICING_SHA)
    return guard_env, api_env, pricing


def manifest(before: bytes, after: bytes, owner: tuple[int, int], mode: int, shas: dict[str, str]) -> bytes:
    # Reproduce the original manifest bytes for the two single-file stores.
    legacy = set(shas) == {"quiz_service.py"}
    record = {"schema": 1 if legacy else 2, "release": RELEASE,
              "patch_sha256": shas["quiz_service.py"] if legacy else shas,
              "before_sha256": digest(before), "after_sha256": digest(after),
              "owner": list(owner), "mode": mode}
    return (json.dumps(record) + "\n").encode()


def load_store(directory: Path, shas: dict[str, str], transform) -> Store:
    info = directory.lstat()
    host.require(stat.S_ISDIR(info.st_mode) and (info.st_uid, info.st_gid) == ROOT_OWNER
                 and stat.S_IMODE(info.st_mode) == 0o700)
    host.require({path.name for path in directory.iterdir()} ==
                 {*shas, "compose.before.json", "manifest.json"})
    sources = tuple(private(directory / name, 0o444) for name in shas)
    host.require(all(digest(file.data) == sha for file, sha in zip(sources, shas.values())))
    before = private(directory / "compose.before.json", 0o600)
    metadata = private(directory / "manifest.json", 0o600)
    value = parse_json_object(metadata.data)
    owner, mode = tuple(value["owner"]), value["mode"]
    host.require(all(type(item) is int for item in owner) and owner in (ROOT_OWNER, (1001, 1001))
                 and type(mode) is int and mode == 0o600)
    after = transform(before.data)
    host.require(metadata.data == manifest(before.data, after, owner, mode, shas))
    return Store(before.data, after, owner, mode, (*sources, before, metadata), (info.st_dev, info.st_ino))


def read_previous() -> Predecessors:
    host.require(all(os.path.lexists(path) for path in (MIXED_DIR, PREVIOUS_DIR, TARGETED_DIR)))
    mixed = load_store(MIXED_DIR, {"quiz_service.py": MIXED_SHA}, mixed_compose)
    practice = load_store(PREVIOUS_DIR, {"quiz_service.py": PRACTICE_SHA}, previous_compose)
    targeted = load_store(TARGETED_DIR, ORIGINAL_SHAS, targeted_compose)
    host.require((mixed.owner, mixed.mode, mixed.after) == (practice.owner, practice.mode, practice.before))
    host.require((practice.owner, practice.mode, practice.after) == (targeted.owner, targeted.mode, targeted.before))
    return Predecessors(mixed, practice, targeted)


def read_store() -> Store | None:
    if not os.path.lexists(PATCH_DIR):
        return None
    return load_store(PATCH_DIR, PATCH_SHAS, patched_compose)


def fsync_dir(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_new(path: Path, data: bytes, mode: int) -> None:
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, mode)
    with os.fdopen(fd, "wb") as file:
        os.fchmod(file.fileno(), mode)
        file.write(data)
        file.flush()
        os.fsync(file.fileno())


def create_store(original: FileState, payload: bytes, previous: Predecessors) -> Store:
    targeted = previous.targeted
    host.require((original.owner, original.mode, original.data) == (targeted.owner, targeted.mode, targeted.after)
                 and read_previous() == previous and not os.path.lexists(PATCH_DIR))
    sources = unpack_payload(payload)
    # Prepare privately; publish one complete directory rather than expose a
    # partially written bind/backup. The shared host lock covers this rename.
    with tempfile.TemporaryDirectory(prefix=".concept-periods-hotfix-", dir=PATCH_DIR.parent) as tmp:
        stage = Path(tmp) / "complete"
        stage.mkdir(mode=0o700)
        after = patched_compose(original.data)
        for name, data in sources.items():
            write_new(stage / name, data, 0o444)
        write_new(stage / "compose.before.json", original.data, 0o600)
        write_new(stage / "manifest.json", manifest(
            original.data, after, original.owner, original.mode, PATCH_SHAS), 0o600)
        fsync_dir(stage)
        host.require(not os.path.lexists(PATCH_DIR) and compose_state() == original and read_previous() == previous)
        os.rename(stage, PATCH_DIR)
        fsync_dir(PATCH_DIR.parent)
    store = read_store()
    host.require(store is not None)
    return store


def replace_compose(expected: FileState, data: bytes, installed: list[FileState]) -> None:
    # Replace the real release's compose file, not the current directory link.
    release_file = host.RELEASES / RELEASE / "compose.json"
    fd, name = tempfile.mkstemp(prefix=".concept-periods-compose-", dir=release_file.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            os.fchown(stream.fileno(), *expected.owner)
            os.fchmod(stream.fileno(), expected.mode)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
            info = os.fstat(stream.fileno())
        installed.append(FileState((info.st_dev, info.st_ino), expected.owner, expected.mode, data))
        host.require(compose_state() == expected)
        os.replace(name, release_file)
        fsync_dir(release_file.parent)
    finally:
        Path(name).unlink(missing_ok=True)


def state_mode(compose: FileState, store: Store | None) -> bool:
    if store is None:
        compose_contract(compose.data, False)
        return False
    host.require(compose.owner == store.owner and compose.mode == store.mode)
    if compose.data == store.before:
        return False
    host.require(compose.data == store.after)
    compose_contract(compose.data, True)
    return True


def all_ids(*, allow_missing_changed: bool = False) -> dict[str, str]:
    ids = {}
    for name in host.SERVICES:
        raw = host.compose("ps", "-q", name, capture=True).stdout.strip()
        host.require(host.ID_RE.fullmatch(raw) is not None or
                     (allow_missing_changed and name in ("api", "guard") and not raw))
        ids[name] = raw.decode("ascii")
    return ids


def check_local_image(reference: str, cid: str | None = None) -> bytes:
    result = host.run("docker", "image", "inspect", "--format", "{{.Id}}",
                      reference, capture=True).stdout.strip()
    host.require(re.fullmatch(rb"sha256:[0-9a-f]{64}", result) is not None)
    if cid is not None:
        found = host.run("docker", "inspect", "--format", "{{.Config.Image}}",
                         cid, capture=True).stdout.strip()
        host.require(found == reference.encode("ascii") and host.image_id(cid) == result)
    return result


def env_assignments(raw: bytes) -> dict[bytes, bytes]:
    result = {}
    for line in raw.split(b"\n"):
        if not line or line.startswith(b"#"):
            continue
        key, separator, value = line.partition(b"=")
        host.require(separator == b"=" and re.fullmatch(rb"[A-Za-z_][A-Za-z0-9_]*", key)
                     is not None and key not in result and b"\0" not in value and b"\r" not in value)
        result[key] = value
    return result


def api_check(stack: dict, cid: str, api_env: tuple[FileState, ...], patched: bool) -> bytes:
    api = stack["services"]["api"]
    image = check_local_image(api["image"], cid)
    command = host.run("docker", "inspect", "--format", "{{json .Config.Cmd}}",
                       cid, capture=True).stdout
    host.require(json.loads(command) == API_COMMAND)
    env = {}
    for file in api_env:
        env.update(env_assignments(file.data))
    for key, value in api["environment"].items():
        host.require(isinstance(key, str) and isinstance(value, str)
                     and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key) is not None
                     and not any(c in value for c in ("\n", "\r", "\0")))
        env[key.encode()] = value.encode()
    raw = b"\n".join(key + b"=" + value for key, value in env.items())
    host.require(0 < len(raw) <= 65536)
    host.matches(cid, raw)
    expected = {(spec.split(":")[0], spec.split(":")[1], not spec.endswith(":ro"))
                for spec in api["volumes"]}
    mounts = json.loads(host.run("docker", "inspect", "--format", "{{json .Mounts}}",
                                cid, capture=True).stdout)
    actual = [(mount["Source"], mount["Destination"], mount["RW"])
              for mount in mounts if mount["Type"] != "tmpfs" and mount["Type"] == "bind"]
    host.require(all(mount["Type"] in ("bind", "tmpfs") for mount in mounts)
                 and len(actual) == len(expected) and set(actual) == expected)
    probe = f"periods = {patched!r}\n" + SOURCE_CHECK + (PERIOD_CHECK if patched else "") + PRACTICE_CHECK + TARGETED_CHECK
    host.exec_python(cid, probe, data=json.dumps(PATCH_SHAS if patched else ORIGINAL_SHAS).encode(), timeout=30)
    return image


@contextmanager
def phase(code: int):
    # A small fixed diagnostic protocol; never pass exceptions/command output
    # across the SSH boundary. Used before mutation and for local verification.
    try:
        yield
    except InterruptedError:
        # A stop signal must reach the transaction's recovery path, even
        # during a retriable readiness probe.
        raise
    except Exception:
        raise host.Refused(code) from None


def readiness(api: str, *, probe_http: bool) -> None:
    with phase(HEALTH_REFUSED):
        host.gateway_ready(api)
        if probe_http:
            # Local HTTPS only. Inspect skips this HTTP probe so instrumentation
            # cannot increment request metrics.
            health = host.run("curl", "--noproxy", "*", "--fail", "--silent", "--max-time", "4",
                              "--resolve", "api.quizfromnotes.com:443:127.0.0.1",
                              "--output", "/dev/null", "--write-out", "%{http_code}",
                              "https://api.quizfromnotes.com/api/health", capture=True).stdout
            host.require(health == b"200")


def verify_runtime(compose: FileState, ids: dict[str, str], protected: tuple,
                   patched: bool, *, check_ready: bool = True) -> tuple[bytes, bytes]:
    with phase(RELEASE_REFUSED):
        stack = compose_contract(compose.data, patched)
        host.check_active()
        for name in PEERS:
            host.require(bool(ids[name]))
            host.check_container(ids[name])
    guard_env, api_env, _pricing = protected
    with phase(API_REFUSED):
        host.require(bool(ids["api"]))
        host.check_container(ids["api"])
        api_image = api_check(stack, ids["api"], api_env, patched)
    with phase(GUARD_REFUSED):
        host.require(bool(ids["guard"]))
        host.check_container(ids["guard"])
        guard_image = host.image_id(ids["guard"])
        host.verify_guard_config((host.RELEASES / RELEASE, compose.data), ids["guard"], guard_image)
        host.matches(ids["guard"], guard_env[1])
        network = host.run("docker", "inspect", "--format", "{{.HostConfig.NetworkMode}}",
                           ids["guard"], capture=True).stdout.strip()
        host.require(network == ("container:" + ids["api"]).encode())
        host.exec_python(ids["guard"], PRICE_CHECK, data=PRICING_SHA.encode())
    if check_ready:
        readiness(ids["api"], probe_http=False)
    return api_image, guard_image


def preflight() -> Live:
    with phase(RELEASE_REFUSED):
        compose = compose_state()
        ids = all_ids()
    with phase(STORAGE_REFUSED):
        previous = read_previous()
        store = read_store()
        patched = state_mode(compose, store)
        host.require((compose.owner, compose.mode, store.before if store else compose.data) ==
                     (previous.targeted.owner, previous.targeted.mode, previous.targeted.after))
    with phase(PROTECTED_REFUSED):
        protected = protected_files()
    images = verify_runtime(compose, ids, protected, patched)
    with phase(RELEASE_REFUSED):
        host.require(compose_state() == compose and all_ids() == ids)
    with phase(STORAGE_REFUSED):
        host.require(read_store() == store and read_previous() == previous)
    with phase(PROTECTED_REFUSED):
        host.require(protected_files() == protected)
    return Live(compose, ids, *images, protected, store, patched, previous)


def same_peers(before: Live, now: dict[str, str]) -> None:
    host.require(all(now[name] == before.ids[name] for name in PEERS))


def unchanged(before: Live, compose: FileState, store: Store, *, changed: bool) -> None:
    host.require(compose_state() == compose and read_store() == store
                 and read_previous() == before.previous and protected_files() == before.protected)
    stack = compose_contract(compose.data, state_mode(compose, store))
    host.require(check_local_image(stack["services"]["api"]["image"]) == before.api_image
                 and check_local_image(stack["services"]["guard"]["image"]) == before.guard_image)
    now = all_ids(allow_missing_changed=changed)
    same_peers(before, now)
    if not changed:
        host.require(now == before.ids)


def recreate(before: Live, compose: FileState, store: Store) -> None:
    # Remove only the old guard container before replacing its namespace owner;
    # otherwise Docker may refuse to remove an API referenced by the guard.
    # Guard's env/price files are not removed; no named volumes are removed.
    unchanged(before, compose, store, changed=True)
    host.compose("stop", "-t", "12", "guard", timeout=25)
    host.compose("rm", "--force", "guard", timeout=20)
    unchanged(before, compose, store, changed=True)
    args = ("up", "-d", "--no-deps", "--force-recreate", "--pull", "never", "--no-build", "--wait")
    host.compose(*args, "--wait-timeout", "65", "api", timeout=85)
    unchanged(before, compose, store, changed=True)
    host.compose(*args, "--wait-timeout", "25", "guard", timeout=45)


def verify_change(before: Live, compose: FileState, store: Store) -> None:
    unchanged(before, compose, store, changed=True)
    ids = all_ids()
    same_peers(before, ids)
    host.require(all(ids[name] != before.ids[name] for name in ("api", "guard")))
    images = verify_runtime(compose, ids, before.protected, state_mode(compose, store),
                            check_ready=False)
    host.require(images == (before.api_image, before.guard_image))
    # Guard has no Compose healthcheck: running does not imply its socket has
    # bound. Retry only those local probes, never an observed configuration,
    # credential, image, or container change.
    for attempt in range(6):
        unchanged(before, compose, store, changed=True)
        host.require(all_ids() == ids)
        try:
            readiness(ids["api"], probe_http=True)
            break
        except host.Refused:
            if attempt == 5:
                raise
            time.sleep(2)
    unchanged(before, compose, store, changed=True)
    host.require(all_ids() == ids)


def transaction(mode: str, payload: bytes) -> int:
    before = preflight()
    if mode == "inspect":
        return 0
    if (mode == "apply" and before.patched) or (mode == "rollback" and not before.patched):
        # An idempotent change is successful only if the service actually
        # responds over local HTTPS. Unlike inspect, it may update HTTP
        # instrumentation; no Compose/file changes occur.
        readiness(before.ids["api"], probe_http=True)
        with phase(RELEASE_REFUSED):
            host.require(compose_state() == before.compose and all_ids() == before.ids)
        with phase(STORAGE_REFUSED):
            host.require(read_store() == before.store and read_previous() == before.previous)
        with phase(PROTECTED_REFUSED):
            host.require(protected_files() == before.protected)
        return 0
    store = before.store
    if store is None:
        host.require(mode == "apply")
        store = create_store(before.compose, payload, before.previous)
    target = store.after if mode == "apply" else store.before
    installed: list[FileState] = []
    try:
        unchanged(before, before.compose, store, changed=False)
        replace_compose(before.compose, target, installed)
        host.require(compose_state() == installed[0])
        recreate(before, installed[0], store)
        verify_change(before, installed[0], store)
        return 0
    except BaseException:
        try:
            current = compose_state()
            if current == before.compose:
                unchanged(before, current, store, changed=False)
                return host.PREFLIGHT
            # Never restore over an unrelated file/release/credential change.
            host.require(bool(installed) and current == installed[0])
            unchanged(before, current, store, changed=True)
            restored: list[FileState] = []
            replace_compose(current, before.compose.data, restored)
            recreate(before, restored[0], store)
            verify_change(before, restored[0], store)
            return host.ROLLED_BACK
        except BaseException:
            return host.UNCERTAIN


@contextmanager
def lock(mode: str):
    host.private_dir()
    # Inspect creates no file. The GitHub concurrency group also serializes
    # promotion and rotation; an administrator ignoring this lock can race.
    flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
    if mode != "inspect":
        flags |= os.O_CREAT
    try:
        fd = os.open(host.LOCK, flags, 0o600)
    except FileNotFoundError:
        host.require(mode == "inspect")
        yield
        return
    try:
        info = os.fstat(fd)
        host.require(stat.S_ISREG(info.st_mode) and (info.st_uid, info.st_gid) == ROOT_OWNER
                     and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def main(mode: str, payload: bytes) -> int:
    try:
        host.require(os.geteuid() == 0 and mode in ("inspect", "apply", "rollback"))
        unpack_payload(payload)
        for signum in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
            signal.signal(signum, host.stop)
        with lock(mode):
            return transaction(mode, payload)
    except host.Refused as error:
        return error.code
    except BaseException:
        return host.PREFLIGHT
