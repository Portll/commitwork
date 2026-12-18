# Annotated fixture for manifests/opengrep-classes/response-overexposure.yaml (Python rules).
# A `mutation:` line marks the fixed twin of a flagged case: the same code with the fix applied.
import logging
import traceback

from django.forms.models import model_to_dict
from django.http import JsonResponse
from django.shortcuts import get_object_or_404
from fastapi import HTTPException
from flask import jsonify
from rest_framework.response import Response

log = logging.getLogger(__name__)

# --- cw-response-sensitive-field-py ---


def me(request, pk):
    user = get_object_or_404(User, pk=pk)
    # ruleid: cw-response-sensitive-field-py
    return JsonResponse(model_to_dict(user))


def me_fixed(request, pk):
    user = get_object_or_404(User, pk=pk)
    # mutation: cw-response-sensitive-field-py
    # ok: cw-response-sensitive-field-py
    return JsonResponse(model_to_dict(user, exclude=["password"]))


def me_fields(request, pk):
    user = User.objects.get(pk=pk)
    # ok: cw-response-sensitive-field-py
    return JsonResponse({"id": user.id, "email": user.email})


def me_serialized(request, pk):
    user = User.objects.get(pk=pk)
    # ok: cw-response-sensitive-field-py
    return Response(UserSerializer(user).data)


def reset(request):
    account = Account.query.get(request.args["id"])
    # ruleid: cw-response-sensitive-field-py
    return jsonify({"email": account.email, "token": account.reset_token})


def staff_profile(request, pk):
    profile = models.StaffProfile.objects.get(pk=pk)
    # ruleid: cw-response-sensitive-field-py
    return JsonResponse(model_to_dict(profile))


# --- cw-response-stack-trace-py ---


def report(request):
    try:
        run()
    except Exception:
        # ruleid: cw-response-stack-trace-py
        return jsonify({"error": traceback.format_exc()}), 500


def report_fixed(request):
    try:
        run()
    except Exception:
        log.exception("report failed")
        # mutation: cw-response-stack-trace-py
        # ok: cw-response-stack-trace-py
        return jsonify({"error": "The report could not be built."}), 500


async def build():
    try:
        await run_build()
    except Exception:
        tb = traceback.format_exc()
        # ruleid: cw-response-stack-trace-py
        raise HTTPException(status_code=500, detail=tb)
