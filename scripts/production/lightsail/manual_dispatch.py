"""Fail closed before a manual Lightsail promotion or backup recovery drill."""

import os


def require_manual_dispatch() -> None:
    if (
        os.environ.get("GITHUB_EVENT_NAME") != "workflow_dispatch"
        or os.environ.get("GITHUB_REF") != "refs/heads/main"
        or os.environ.get("GITHUB_REPOSITORY") != "hamed-vasheghani/QuizForge-AI"
        or os.environ.get("GITHUB_REPOSITORY_ID") != "1307099196"
        or os.environ.get("GITHUB_RUN_ATTEMPT") != "1"
    ):
        raise ValueError("Expected first manual dispatch on the trusted repository's main branch")
