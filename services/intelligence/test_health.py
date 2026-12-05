from fastapi.testclient import TestClient
from pytest import MonkeyPatch

from main import app


def test_health_probes(monkeypatch: MonkeyPatch) -> None:
    monkeypatch.setenv("INTELLIGENCE_SHARED_SECRET", "test-secret-for-private-computation-only")
    with TestClient(app) as client:
        for path in ("/health/live", "/health/ready"):
            response = client.get(path)
            assert response.status_code == 200
            assert response.json() == {"status": "ok", "service": "intelligence"}


def test_liveness_survives_missing_service_configuration(monkeypatch: MonkeyPatch) -> None:
    monkeypatch.delenv("INTELLIGENCE_SHARED_SECRET", raising=False)
    with TestClient(app) as client:
        assert client.get("/health/live").status_code == 200
        response = client.get("/health/ready")
        assert response.status_code == 503
        assert response.json() == {"status": "unavailable", "service": "intelligence"}
