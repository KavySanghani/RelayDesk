FROM python:3.13.5-slim-bookworm AS dependencies
WORKDIR /build
COPY services/intelligence/requirements.in services/intelligence/constraints.txt ./
RUN python -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir --only-binary=:all: --constraint constraints.txt --requirement requirements.in

FROM python:3.13.5-slim-bookworm
WORKDIR /opt/relaydesk/intelligence
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY --from=dependencies /opt/venv /opt/venv
COPY services/intelligence/main.py services/intelligence/computation.py ./
USER 10001:10001
CMD ["/opt/venv/bin/python", "-m", "uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]
