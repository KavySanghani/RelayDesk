import json
from collections.abc import Iterator
from logging import INFO
from pathlib import Path
from typing import NotRequired, TypedDict, cast

import pytest
from fastapi.testclient import TestClient
from pytest import LogCaptureFixture, MonkeyPatch

from computation import RecoveryDigestResponse, ScenarioEvaluateResponse
from main import MAX_BODY_BYTES, app

FIXTURES = Path(__file__).resolve().parents[2] / "packages" / "contracts" / "fixtures"
SCENARIO_PATH = "/internal/v1/scenario/evaluate"
DIGEST_PATH = "/internal/v1/recovery/digest"
SECRET = "test-secret-for-private-computation-only"
REQUEST_ID = "synthetic-request-1"
HEADERS = {"authorization": f"Bearer {SECRET}", "x-request-id": REQUEST_ID}


class FormulaVector(TypedDict):
    name: str
    expected: dict[str, object]
    invalidWireInputs: NotRequired[dict[str, object]]


class FormulaFixture(TypedDict):
    formulaVersion: int
    vectors: list[FormulaVector]


class DigestFixture(TypedDict):
    schemaVersion: int
    sourceIds: list[str]
    vectors: list[dict[str, object]]


FORMULA = cast(FormulaFixture, json.loads((FIXTURES / "scenario-formula-v1.json").read_text()))
DIGEST = cast(DigestFixture, json.loads((FIXTURES / "recovery-digest-v1.json").read_text()))
OPTIONS = ["rollback", "targetedMitigation"]
DIGEST_REQUEST = {
    "schemaVersion": DIGEST["schemaVersion"],
    "stage": "analyze",
    "unmetPrerequisites": ["observation"],
    "reviewRequired": False,
    "lastActionKind": "workspace_created",
    "counts": {"charts": 1},
    "sourceIds": DIGEST["sourceIds"],
}
SCENARIO_REQUEST = {
    "formulaVersion": FORMULA["formulaVersion"],
    "optionIds": OPTIONS,
    "inputs": FORMULA["vectors"][0]["expected"]["inputs"],
}


@pytest.fixture
def client(monkeypatch: MonkeyPatch) -> Iterator[TestClient]:
    monkeypatch.setenv("INTELLIGENCE_SHARED_SECRET", SECRET)
    with TestClient(app) as test_client:
        yield test_client


@pytest.mark.parametrize("vector", FORMULA["vectors"], ids=[row["name"] for row in FORMULA["vectors"]])
def test_shared_scenario_vectors(client: TestClient, vector: FormulaVector) -> None:
    expected = vector["expected"]
    inputs = expected["inputs"] if expected["valid"] else vector["invalidWireInputs"]
    response = client.post(SCENARIO_PATH, headers=HEADERS, json={**SCENARIO_REQUEST, "inputs": inputs})
    assert response.headers["x-request-id"] == REQUEST_ID

    if expected["valid"]:
        assert response.status_code == 200
        assert ScenarioEvaluateResponse.model_validate_json(response.content).model_dump() == {
            "formulaVersion": FORMULA["formulaVersion"], "results": expected["results"],
        }
    else:
        assert response.status_code == 422
        assert response.json() == {"detail": "Invalid computation request"}


@pytest.mark.parametrize("vector", DIGEST["vectors"], ids=[str(row["expected"]) for row in DIGEST["vectors"]])
def test_shared_digest_vectors(client: TestClient, vector: dict[str, object]) -> None:
    fields = {key: value for key, value in vector.items() if key != "expected"}
    response = client.post(DIGEST_PATH, headers=HEADERS, json={**DIGEST_REQUEST, **fields})
    assert response.status_code == 200
    assert response.headers["x-request-id"] == REQUEST_ID
    digest = RecoveryDigestResponse.model_validate_json(response.content)
    assert digest.schemaVersion == DIGEST["schemaVersion"]
    assert digest.method == "rules"
    assert digest.nextActionCode == vector["expected"]
    assert digest.sourceIds == DIGEST["sourceIds"]
    assert response.json()["generatedAt"].endswith("Z")


@pytest.mark.parametrize("fields", [
    {"formulaVersion": True},
    {"formulaVersion": 2},
    {"optionIds": ["rollback", "rollback"]},
    {"optionIds": ["arbitrary", "targetedMitigation"]},
    {"inputs": {**cast(dict[str, object], SCENARIO_REQUEST["inputs"]), "requests": True}},
    {"inputs": {**cast(dict[str, object], SCENARIO_REQUEST["inputs"]), "requests": 42.0}},
    {"inputs": {**cast(dict[str, object], SCENARIO_REQUEST["inputs"]), "notes": "synthetic private draft"}},
])
def test_scenario_rejects_non_contract_inputs(client: TestClient, fields: dict[str, object]) -> None:
    response = client.post(SCENARIO_PATH, headers=HEADERS, json={**SCENARIO_REQUEST, **fields})
    assert response.status_code == 422
    assert response.json() == {"detail": "Invalid computation request"}


@pytest.mark.parametrize("fields", [
    {"schemaVersion": "1"},
    {"stage": "arbitrary"},
    {"sourceIds": ["synthetic draft"]},
    {"sourceIds": [DIGEST["sourceIds"][0], DIGEST["sourceIds"][0].upper()]},
    {"unmetPrerequisites": ["objective", "objective"]},
    {"unmetPrerequisites": ["anything"]},
    {"lastActionKind": "arbitrary"},
    {"reviewRequired": 1},
    {"counts": {"charts": 4}},
    {"counts": {"charts": 1, "rationale": "synthetic private draft"}},
])
def test_digest_rejects_non_contract_inputs(client: TestClient, fields: dict[str, object]) -> None:
    response = client.post(DIGEST_PATH, headers=HEADERS, json={**DIGEST_REQUEST, **fields})
    assert response.status_code == 422
    assert response.json() == {"detail": "Invalid computation request"}


def test_private_auth_and_correlation(client: TestClient, monkeypatch: MonkeyPatch) -> None:
    assert client.post(DIGEST_PATH, json=DIGEST_REQUEST).status_code == 401
    invalid_secret = {**HEADERS, "authorization": "Bearer wrong"}
    invalid_id = {**HEADERS, "x-request-id": "bad id"}
    assert client.post(DIGEST_PATH, headers=invalid_secret, json=DIGEST_REQUEST).status_code == 401
    assert client.post(DIGEST_PATH, headers=invalid_id, json=DIGEST_REQUEST).status_code == 400
    duplicate_headers = [*HEADERS.items(), ("x-request-id", REQUEST_ID)]
    assert client.post(DIGEST_PATH, headers=duplicate_headers, json=DIGEST_REQUEST).status_code == 400
    monkeypatch.setenv("INTELLIGENCE_SHARED_SECRET", "too-short")
    assert client.post(DIGEST_PATH, headers=HEADERS, json=DIGEST_REQUEST).status_code == 503


def test_request_body_limit_and_privacy_safe_logs(client: TestClient, caplog: LogCaptureFixture) -> None:
    safe_headers = {**HEADERS, "content-type": "application/json"}
    caplog.set_level(INFO, logger="uvicorn.error")
    response = client.post(DIGEST_PATH, headers=safe_headers, content=b" " * (MAX_BODY_BYTES + 1))
    assert response.status_code == 413
    response = client.post(DIGEST_PATH, headers=HEADERS, json={**DIGEST_REQUEST, "body": "draft-secret-marker"})
    assert response.status_code == 422
    assert "draft-secret-marker" not in response.text
    response = client.get("/private-route-secret-marker")
    assert response.status_code == 404

    assert "draft-secret-marker" not in caplog.text
    assert "private-route-secret-marker" not in caplog.text
    assert SECRET not in caplog.text
    records = [
        json.loads(record.getMessage()) for record in caplog.records if record.name == "uvicorn.error"
    ]
    assert [record["route"] for record in records] == [DIGEST_PATH, DIGEST_PATH, "unmatched"]
    assert records[1]["requestId"] == REQUEST_ID
    assert records[1]["status"] == 422
