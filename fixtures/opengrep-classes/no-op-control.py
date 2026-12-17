# Annotated fixture for manifests/opengrep-classes/no-op-control.yaml (Python rules).
# A `mutation:` line marks the fixed twin of a flagged case: the same code with the fix applied.
import html
import logging
from abc import ABC, abstractmethod
from typing import Protocol

import jwt

log = logging.getLogger(__name__)


# ruleid: cw-no-op-control-py
def sanitize_html(value):
    return value


# mutation: cw-no-op-control-py
# ok: cw-no-op-control-py
def sanitize_html_fixed(value):
    return html.escape(value)


# ruleid: cw-no-op-control-py
def is_authorized(user, action):
    return True


# ruleid: cw-no-op-control-py
def verify_csrf(request):
    """Check the CSRF token."""
    pass


# The name is not a control.
# ok: cw-no-op-control-py
def passthrough(value):
    return value


class SignupSerializer:
    # ruleid: cw-no-op-control-py
    def validate_email(self, value):
        return value

    # mutation: cw-no-op-control-py
    # ok: cw-no-op-control-py
    def validate_password(self, value):
        if len(value) < 12:
            raise ValueError("too short")
        return value


class Authorizer(ABC):
    @abstractmethod
    # ok: cw-no-op-control-py
    def authorize(self, user, action):
        pass


class TokenChecker(Protocol):
    # ok: cw-no-op-control-py
    def verify(self, token):
        pass


# --- cw-swallowed-verify-py ---


def read_claims(token, key):
    try:
        # ruleid: cw-swallowed-verify-py
        verify_signature(token, key)
    except Exception:
        pass
    return jwt.decode(token, options={"verify_signature": False})


def read_claims_fixed(token, key):
    try:
        # mutation: cw-swallowed-verify-py
        # ok: cw-swallowed-verify-py
        verify_signature(token, key)
    except Exception:
        return None
    return jwt.decode(token, key, algorithms=["HS256"])


def may_publish(policy, user, post):
    try:
        # ruleid: cw-swallowed-verify-py
        policy.authorize(user, "publish", post)
    except PermissionError as e:
        log.info("denied %s", e)
        return True
    return True


def best_effort_cleanup(tmp):
    try:
        # ok: cw-swallowed-verify-py
        tmp.unlink()
    except OSError:
        pass
