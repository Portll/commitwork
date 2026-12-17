# Annotated fixture for manifests/opengrep-classes/mock-in-prod.yaml (Python rules).
# A `mutation:` line marks the fixed twin of a flagged case: the same code with the fix applied.
from fastapi import FastAPI
from flask import Flask, jsonify, request, session

# --- cw-mock-import-in-source-py ---

# ruleid: cw-mock-import-in-source-py
from faker import Faker
# ruleid: cw-mock-import-in-source-py
from unittest.mock import MagicMock
# ruleid: cw-mock-import-in-source-py
from .mocks.payments import FakeGateway
# mutation: cw-mock-import-in-source-py
# ok: cw-mock-import-in-source-py
from .payments import Gateway
# ruleid: cw-mock-import-in-source-py
from unittest import mock
# A module whose name only starts with "mock".
# ok: cw-mock-import-in-source-py
from mockito_helpers import nothing

app = Flask(__name__)
api = FastAPI()

# --- cw-mock-route-constant-success-py ---


@app.route("/api/transfer", methods=["POST"])
def transfer():
    # ruleid: cw-mock-route-constant-success-py
    return jsonify({"ok": True})


@app.route("/api/transfer-fixed", methods=["POST"])
def transfer_fixed():
    data = request.get_json()
    ledger.transfer(data["from"], data["to"], data["amount"])
    # mutation: cw-mock-route-constant-success-py
    # ok: cw-mock-route-constant-success-py
    return jsonify({"ok": True})


@api.post("/api/orders")
async def create_order():
    # ruleid: cw-mock-route-constant-success-py
    return {"success": True}


@api.post("/api/orders-fixed")
async def create_order_fixed(order: Order):
    await orders.save(order)
    # mutation: cw-mock-route-constant-success-py
    # ok: cw-mock-route-constant-success-py
    return {"success": True}


@api.delete("/api/session")
def end_session():
    # ruleid: cw-mock-route-constant-success-py
    return True


# A liveness probe answers without reading anything.
@app.route("/healthz", methods=["POST"])
def health():
    # ok: cw-mock-route-constant-success-py
    return {"status": "ok"}


# A read-only route.
@api.get("/api/flags")
def flags():
    # ok: cw-mock-route-constant-success-py
    return {"ok": True}


# --- cw-hardcoded-request-user-py ---


def dev_login(request):
    # ruleid: cw-hardcoded-request-user-py
    request.user = {"id": 1, "role": "admin"}


def real_login(request, claims):
    # mutation: cw-hardcoded-request-user-py
    # ok: cw-hardcoded-request-user-py
    request.user = {"id": claims["sub"], "role": claims["role"]}


def superuser_backdoor(request):
    # ruleid: cw-hardcoded-request-user-py
    request.user = User(username="root", is_superuser=True)


def pin_session():
    # ruleid: cw-hardcoded-request-user-py
    session["user_id"] = 1


def pin_session_fixed(user):
    # mutation: cw-hardcoded-request-user-py
    # ok: cw-hardcoded-request-user-py
    session["user_id"] = user.id
