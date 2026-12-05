from datetime import UTC, datetime
from typing import Annotated, Literal, get_args

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, field_validator


class WireModel(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


Version = Annotated[int, Field(ge=1, le=1)]
RequestCount = Annotated[int, Field(ge=0, le=1_000_000_000)]
BasisPoints = Annotated[int, Field(ge=0, le=10_000)]
SourceId = Annotated[str, Field(
    pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$",
)]

EditableStage = Literal["collect", "analyze", "compare", "decide", "review"]
Stage = EditableStage | Literal["submitted"]
ActionKind = Literal[
    "workspace_created", "context_updated", "document_updated", "chart_updated",
    "scenario_updated", "workflow_advanced", "decision_updated", "report_submitted",
]
Requirement = Literal[
    "objective", "evidenceReviewed", "filter", "selectedChart", "observation",
    "scenarioOptions", "scenarioOption", "assumptions", "recommendation", "rationale",
    "risks", "decisionOption", "reviewAcknowledgement",
]
REQUIREMENTS: tuple[Requirement, ...] = get_args(Requirement)
NextActionCode = Requirement | Literal[
    "review_context", "view_submission", "recheck", "continue_analyze", "continue_compare",
    "continue_decide", "continue_review", "confirm_submission",
]
NEXT_STAGE: dict[EditableStage, NextActionCode] = {
    "collect": "continue_analyze",
    "analyze": "continue_compare",
    "compare": "continue_decide",
    "decide": "continue_review",
    "review": "confirm_submission",
}


class DigestCounts(WireModel):
    charts: Annotated[int, Field(ge=0, le=3)]


class DigestSources(WireModel):
    sourceIds: Annotated[list[SourceId], Field(max_length=8)]

    @field_validator("sourceIds")
    @classmethod
    def normalize_ids(cls, values: list[str]) -> list[str]:
        normalized = [value.lower() for value in values]
        if len(set(normalized)) != len(normalized):
            raise ValueError("Source IDs must be distinct")
        return normalized


class RecoveryDigestRequest(DigestSources):
    schemaVersion: Version
    stage: Stage | None
    unmetPrerequisites: Annotated[list[Requirement], Field(max_length=len(REQUIREMENTS))]
    reviewRequired: bool
    lastActionKind: ActionKind | None
    counts: DigestCounts

    @field_validator("unmetPrerequisites")
    @classmethod
    def distinct_prerequisites(cls, values: list[Requirement]) -> list[Requirement]:
        if len(set(values)) != len(values):
            raise ValueError("Unmet prerequisites must be distinct")
        return values


class RecoveryDigestResponse(DigestSources):
    schemaVersion: Version
    method: Literal["rules"]
    nextActionCode: NextActionCode
    generatedAt: AwareDatetime


class ScenarioInputs(WireModel):
    requests: RequestCount
    currentRateBps: BasisPoints
    rollbackRateBps: BasisPoints
    targetedMitigationRateBps: BasisPoints


class ScenarioEvaluateRequest(WireModel):
    formulaVersion: Version
    optionIds: tuple[Literal["rollback"], Literal["targetedMitigation"]]
    inputs: ScenarioInputs


class OptionEstimate(WireModel):
    estimatedFailures: RequestCount
    avoidedFailures: Annotated[int, Field(ge=-1_000_000_000, le=1_000_000_000)]


class ScenarioResults(WireModel):
    currentEstimatedFailures: RequestCount
    rollback: OptionEstimate
    targetedMitigation: OptionEstimate


class ScenarioEvaluateResponse(WireModel):
    formulaVersion: Version
    results: ScenarioResults


def next_action(payload: RecoveryDigestRequest) -> NextActionCode:
    if payload.stage is None:
        return "review_context"
    if payload.stage == "submitted":
        return "view_submission"
    for requirement in REQUIREMENTS:
        if requirement in payload.unmetPrerequisites:
            return requirement
    return "recheck" if payload.reviewRequired else NEXT_STAGE[payload.stage]


def recovery_digest(payload: RecoveryDigestRequest) -> RecoveryDigestResponse:
    return RecoveryDigestResponse(
        schemaVersion=payload.schemaVersion,
        method="rules",
        nextActionCode=next_action(payload),
        sourceIds=payload.sourceIds,
        generatedAt=datetime.now(UTC),
    )


def estimate_failures(requests: int, rate_bps: int) -> int:
    return (requests * rate_bps + 5_000) // 10_000


def evaluate_scenario(payload: ScenarioEvaluateRequest) -> ScenarioEvaluateResponse:
    inputs = payload.inputs
    current = estimate_failures(inputs.requests, inputs.currentRateBps)
    rollback = estimate_failures(inputs.requests, inputs.rollbackRateBps)
    mitigation = estimate_failures(inputs.requests, inputs.targetedMitigationRateBps)
    return ScenarioEvaluateResponse(
        formulaVersion=payload.formulaVersion,
        results=ScenarioResults(
            currentEstimatedFailures=current,
            rollback=OptionEstimate(estimatedFailures=rollback, avoidedFailures=current - rollback),
            targetedMitigation=OptionEstimate(estimatedFailures=mitigation, avoidedFailures=current - mitigation),
        ),
    )
