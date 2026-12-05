import json
import logging
import os
import re
from collections.abc import Awaitable, Callable
from hmac import compare_digest
from time import perf_counter
from typing import Literal, TypeVar

from fastapi import FastAPI, HTTPException, Request, Response
from pydantic import ValidationError
from starlette.requests import ClientDisconnect

from computation import (
    RecoveryDigestRequest,
    RecoveryDigestResponse,
    ScenarioEvaluateRequest,
    ScenarioEvaluateResponse,
    WireModel,
    evaluate_scenario,
    recovery_digest,
)

MAX_BODY_BYTES = 4_096
REQUEST_ID = re.compile(r"[A-Za-z0-9._-]{1,100}")
SECRET = re.compile(r"[!-~]{32,256}")
Model = TypeVar("Model", bound=WireModel)
logger = logging.getLogger("uvicorn.error")


class Health(WireModel):
    status: Literal["ok", "unavailable"] = "ok"
    service: Literal["intelligence"] = "intelligence"


app = FastAPI(
    title="RelayDesk Intelligence",
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
    redirect_slashes=False,
)


def configured_secret() -> str | None:
    secret = os.environ.get("INTELLIGENCE_SHARED_SECRET", "")
    return secret if SECRET.fullmatch(secret) else None


@app.middleware("http")
async def log_request(
    request: Request, call_next: Callable[[Request], Awaitable[Response]],
) -> Response:
    started = perf_counter()
    response = await call_next(request)
    route = request.scope.get("route")
    request_id = getattr(request.state, "validated_request_id", None)
    if request_id is not None:
        response.headers["x-request-id"] = request_id
    response.headers["cache-control"] = "no-store"
    logger.info(json.dumps({
        "route": getattr(route, "path", "unmatched"),
        "requestId": request_id,
        "status": response.status_code,
        "durationMs": round((perf_counter() - started) * 1_000, 2),
    }))
    return response


@app.get("/health/live", response_model=Health)
def live() -> Health:
    return Health()


@app.get("/health/ready", response_model=Health)
def ready(response: Response) -> Health:
    if configured_secret() is None:
        response.status_code = 503
        return Health(status="unavailable")
    return Health()


async def read_computation_input(request: Request, schema: type[Model]) -> Model:
    secret = configured_secret()
    if secret is None:
        raise HTTPException(status_code=503, detail="Computation unavailable")

    authorization = request.headers.getlist("authorization")
    if len(authorization) != 1 or not compare_digest(
        authorization[0].encode("latin-1"), f"Bearer {secret}".encode("ascii"),
    ):
        raise HTTPException(status_code=401, detail="Unauthorized")

    request_ids = request.headers.getlist("x-request-id")
    if len(request_ids) != 1 or not REQUEST_ID.fullmatch(request_ids[0]):
        raise HTTPException(status_code=400, detail="Invalid request ID")
    request.state.validated_request_id = request_ids[0]

    if request.headers.get("content-type", "").partition(";")[0].strip().lower() != "application/json":
        raise HTTPException(status_code=415, detail="JSON content required")

    body = bytearray()
    try:
        async for chunk in request.stream():
            if len(body) + len(chunk) > MAX_BODY_BYTES:
                raise HTTPException(status_code=413, detail="Computation request too large")
            body.extend(chunk)
        return schema.model_validate_json(body)
    except (ValidationError, ClientDisconnect):
        raise HTTPException(status_code=422, detail="Invalid computation request") from None


@app.post("/internal/v1/recovery/digest", response_model=RecoveryDigestResponse)
async def digest(request: Request) -> RecoveryDigestResponse:
    return recovery_digest(await read_computation_input(request, RecoveryDigestRequest))


@app.post("/internal/v1/scenario/evaluate", response_model=ScenarioEvaluateResponse)
async def scenario(request: Request) -> ScenarioEvaluateResponse:
    return evaluate_scenario(await read_computation_input(request, ScenarioEvaluateRequest))
