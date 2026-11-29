import json
import os
import re
import time
from datetime import datetime, timezone
from decimal import Decimal

import boto3

table = boto3.resource("dynamodb").Table(os.environ["OPERATIONAL_CLAIMS_TABLE"])
bedrock = boto3.client("bedrock-runtime")
MODEL_ID = os.environ.get("BEDROCK_MODEL_ID", "amazon.nova-lite-v1:0")

CHECK_ORDER = ["policy", "outlier", "forensics", "evidence"]
MAX_RESULT_BYTES = 100_000

# AWS Pricing rates (ap-southeast-2 / Standard On-Demand)
BEDROCK_RATES_PER_TOKEN = {
    "amazon.nova-lite-v1:0": {
        "input": 0.06 / 1_000_000,
        "output": 0.24 / 1_000_000,
        "cacheRead": 0.015 / 1_000_000,
        "cacheWrite": 0.0,
    },
}
DEFAULT_BEDROCK_RATE = {
    "input": 0.06 / 1_000_000,
    "output": 0.24 / 1_000_000,
    "cacheRead": 0.015 / 1_000_000,
    "cacheWrite": 0.0,
}

SFN_TRANSITION_RATE_USD = 0.000025
LAMBDA_REQUEST_RATE_USD = 0.20 / 1_000_000
LAMBDA_GB_SEC_RATE_USD = 0.0000166667
DYNAMODB_WRU_RATE_USD = 0.71 / 1_000_000
DYNAMODB_RRU_RATE_USD = 0.1425 / 1_000_000
S3_PUT_RATE_USD = 0.005 / 1_000
S3_GET_RATE_USD = 0.0004 / 1_000

FUNCTION_MEMORY_MB = {
    "duplicate": 512,
    "policy": 128,
    "outlier": 128,
    "forensics": 3008,
    "evidence": 512,
    "aggregate": 128,
}

SKIPPED = {
    "forensics": {
        "skipped": True, "reason": "NO_IMAGES", "analysisStatus": "SKIPPED",
        "imagesSubmitted": 0, "analysesCompleted": 0, "analysesWithErrors": 0,
        "images": [],
        "message": "No JPG, JPEG or PNG images were uploaded for this claim.",
    },
    "evidence": {
        "skipped": True, "reason": "NO_EVIDENCE", "overallStatus": "SKIPPED",
        "overallVerdict": "UNCERTAIN", "requiresReview": False,
        "evidenceResults": [],
        "message": "No uploaded evidence was available for relevance validation.",
    },
}
UNAVAILABLE = {
    "duplicate": "Duplicate check unavailable. Manual review needed.",
    "policy": "Policy validation unavailable. Manual review needed.",
    "outlier": "Outlier check unavailable. Manual review needed.",
    "forensics": "Image forensics unavailable. Manual review needed.",
    "evidence": "Evidence validation unavailable. Manual review needed.",
}

ACTION_BY_CHECK = {
    "policy": "Verify policy coverage status, effective dates, and policyholder identity against underwriting records.",
    "duplicate": "Cross-check prior claim submissions and matching image hashes on the same policy or incident date.",
    "outlier": "Request itemized repair estimates or medical bills to substantiate the claimed amount against peer benchmarks.",
    "forensics": "Inspect original unedited camera files and EXIF metadata for images flagged during forensic screening.",
    "evidence": "Review uploaded supporting documents manually to confirm alignment with the reported incident narrative.",
}

FORBIDDEN_TERMS_RE = re.compile(r"\b(fraud|fraudulent|fraudster|scam|fake|forged|guilty)\b", re.IGNORECASE)


def parse(payload):
    try:
        return json.loads(payload.get("body") or "{}", parse_float=Decimal)
    except (TypeError, ValueError):
        return {}


def build(check, claim_id, payload):
    finished = int(time.time() * 1000)
    if payload.get("skipped"):
        return {"status": "done", "raw": {**SKIPPED[check], "claimId": claim_id},
                "error": None, "finishedAt": finished}
    body = parse(payload)
    if payload.get("statusCode") == 200:
        if len(json.dumps(body, default=str).encode()) > MAX_RESULT_BYTES:
            return {"status": "error", "raw": None,
                    "error": "Result too large to store.", "finishedAt": finished}
        return {"status": "done", "raw": body, "error": None, "finishedAt": finished}
    message = body.get("error") if isinstance(body, dict) else None
    return {"status": "error", "raw": body or None,
            "error": message or UNAVAILABLE[check], "finishedAt": finished}


def _to_plain(obj):
    if isinstance(obj, Decimal):
        return int(obj) if obj % 1 == 0 else float(obj)
    if isinstance(obj, dict):
        return {k: _to_plain(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_to_plain(v) for v in obj]
    return obj


def _to_decimal_tree(obj):
    if isinstance(obj, float):
        return Decimal(str(round(obj, 8)))
    if isinstance(obj, dict):
        return {k: _to_decimal_tree(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_to_decimal_tree(v) for v in obj]
    return obj


def extract_ground_truth_facts(claim_id, built):
    checks_summary = {}
    triggered = []

    p_entry = built["policy"]
    p_raw = _to_plain(p_entry.get("raw") or {})
    if p_entry["status"] != "done":
        checks_summary["policy"] = {"state": "ERROR", "reason": p_entry.get("error")}
        triggered.append("policy")
    else:
        issues = p_raw.get("issues") or p_raw.get("flags") or []
        valid = p_raw.get("valid", len(issues) == 0)
        state = "PASS" if (valid and not issues) else "REVIEW"
        checks_summary["policy"] = {
            "state": state,
            "policyStatus": p_raw.get("status", "UNKNOWN"),
            "issues": issues,
        }
        if state != "PASS":
            triggered.append("policy")

    d_entry = built["duplicate"]
    d_raw = _to_plain(d_entry.get("raw") or {})
    if d_entry["status"] != "done":
        checks_summary["duplicate"] = {"state": "ERROR", "reason": d_entry.get("error")}
        triggered.append("duplicate")
    else:
        claim_matches = int(d_raw.get("matchCount") or len(d_raw.get("matches") or []))
        image_matches = int(d_raw.get("imageMatchCount") or len(d_raw.get("imageMatches") or []))
        is_dup = bool(d_raw.get("isDuplicate")) or claim_matches > 0 or image_matches > 0
        state = "REVIEW" if is_dup else "PASS"
        checks_summary["duplicate"] = {
            "state": state,
            "claimMatchCount": claim_matches,
            "imageMatchCount": image_matches,
        }
        if state != "PASS":
            triggered.append("duplicate")

    o_entry = built["outlier"]
    o_raw = _to_plain(o_entry.get("raw") or {})
    if o_entry["status"] != "done":
        checks_summary["outlier"] = {"state": "ERROR", "reason": o_entry.get("error")}
        triggered.append("outlier")
    else:
        is_outlier = bool(o_raw.get("isOutlier") or o_raw.get("flagged"))
        state = "REVIEW" if is_outlier else "PASS"
        checks_summary["outlier"] = {
            "state": state,
            "zScore": o_raw.get("robustZScore", o_raw.get("zScore")),
            "severity": o_raw.get("severity", "NORMAL"),
        }
        if state != "PASS":
            triggered.append("outlier")

    f_entry = built["forensics"]
    f_raw = _to_plain(f_entry.get("raw") or {})
    if f_entry["status"] != "done":
        checks_summary["forensics"] = {"state": "ERROR", "reason": f_entry.get("error")}
        triggered.append("forensics")
    elif f_raw.get("skipped"):
        checks_summary["forensics"] = {"state": "SKIPPED", "reason": "NO_IMAGES"}
    else:
        images = f_raw.get("images") or []
        flagged_imgs = []
        max_ai_score = 0.0
        for img in images:
            ai_det = img.get("aiDetection") or img.get("smaug") or {}
            score = float(ai_det.get("score") or img.get("aiScore") or 0.0)
            if score > max_ai_score:
                max_ai_score = score
            is_flagged = (
                bool(img.get("reviewRecommended"))
                or bool(img.get("flaggedReasons"))
                or str(img.get("status") or img.get("verdict") or "").upper() in ("REVIEW", "FLAGGED", "HIGH")
                or score >= 0.5
            )
            if is_flagged:
                flagged_imgs.append(img)

        overall_flagged = (
            bool(flagged_imgs)
            or bool(f_raw.get("reviewRecommended"))
            or int(f_raw.get("analysesWithErrors") or 0) > 0
            or str(f_raw.get("analysisStatus") or "").upper() in ("REVIEW", "FLAGGED")
        )
        state = "REVIEW" if overall_flagged else "PASS"
        checks_summary["forensics"] = {
            "state": state,
            "imagesSubmitted": int(f_raw.get("imagesSubmitted") or len(images)),
            "flaggedImageCount": len(flagged_imgs),
            "maxAiGenerationScore": round(max_ai_score, 4),
        }
        if state != "PASS":
            triggered.append("forensics")

    e_entry = built["evidence"]
    e_raw = _to_plain(e_entry.get("raw") or {})
    if e_entry["status"] != "done":
        checks_summary["evidence"] = {"state": "ERROR", "reason": e_entry.get("error")}
        triggered.append("evidence")
    elif e_raw.get("skipped"):
        checks_summary["evidence"] = {"state": "SKIPPED", "reason": "NO_EVIDENCE"}
    else:
        verdict = str(e_raw.get("overallVerdict") or "UNCERTAIN").upper()
        requires_review = bool(e_raw.get("requiresReview")) or verdict not in ("RELEVANT", "PASS", "SUPPORTED")
        state = "REVIEW" if requires_review else "PASS"
        checks_summary["evidence"] = {
            "state": state,
            "overallVerdict": verdict,
        }
        if state != "PASS":
            triggered.append("evidence")

    if len(triggered) == 0:
        posture = "CLEAR_SIGNALS"
    elif len(triggered) == 1:
        posture = "SINGLE_INDICATOR"
    else:
        posture = "MULTI_SIGNAL_REVIEW"

    return {
        "claimId": claim_id,
        "posture": posture,
        "triggeredChecks": triggered,
        "checks": checks_summary,
    }


def deterministic_fallback_brief(facts, generated_at, mode="deterministic-fallback"):
    triggered = facts["triggeredChecks"]
    if not triggered:
        summary = (
            f"All executed automated screening checks for claim {facts['claimId']} completed "
            "without policy, duplicate, statistical outlier, image forensic, or evidence anomalies."
        )
        observations = []
        actions = ["Proceed with standard adjuster verification and settlement workflow."]
    else:
        summary = (
            f"Automated screening for claim {facts['claimId']} identified {len(triggered)} "
            f"area(s) requiring adjuster attention ({', '.join(triggered)}). "
            "Human verification of the underlying records is recommended before disposition."
        )
        observations = [
            {
                "check": chk,
                "finding": f"{chk.capitalize()} check returned state {facts['checks'][chk]['state']} ({json.dumps(facts['checks'][chk])}).",
            }
            for chk in triggered
        ]
        actions = [ACTION_BY_CHECK[chk] for chk in triggered if chk in ACTION_BY_CHECK][:3]

    return {
        "posture": facts["posture"],
        "triggeredChecks": triggered,
        "executiveSummary": summary,
        "groundedObservations": observations,
        "recommendedAdjusterActions": actions,
        "disclaimer": "Decision-support summary grounded strictly in automated screening outputs. Final claim determinations require human adjuster review.",
        "modelId": MODEL_ID,
        "generationMode": mode,
        "generatedAt": generated_at,
    }


def _sanitize_text(text):
    return FORBIDDEN_TERMS_RE.sub("anomaly", str(text or "")).strip()


def generate_grounded_brief(facts, generated_at):
    system_prompt = (
        "You are an insurance claim screening assistant producing an objective adjuster decision brief. "
        "STRICT RULES:\n"
        "1. Rely ONLY on the exact keys, values, counts, and states inside the provided GROUND_TRUTH_FACTS JSON.\n"
        "2. Do NOT invent numbers, dates, names, policies, or findings not explicitly present in GROUND_TRUTH_FACTS.\n"
        "3. Never use accusatory words such as fraud, fraudulent, scam, fake, or guilty; describe findings neutrally as screening indicators.\n"
        "4. Return ONLY valid JSON with exact keys: executiveSummary (string, 2-3 neutral sentences), "
        "groundedObservations (array of objects with keys 'check' and 'finding', containing ONLY checks listed in triggeredChecks; use [] if triggeredChecks is empty), "
        "recommendedAdjusterActions (array of 1 to 3 concise verification steps mapped directly to triggeredChecks)."
    )

    user_message = f"GROUND_TRUTH_FACTS:\n{json.dumps(facts, sort_keys=True)}"
    usage_summary = {
        "modelId": MODEL_ID,
        "inputTokens": 0,
        "outputTokens": 0,
        "cacheReadInputTokens": 0,
        "cacheWriteInputTokens": 0,
        "invocations": 0,
    }

    try:
        response = bedrock.converse(
            modelId=MODEL_ID,
            system=[{"text": system_prompt}],
            messages=[{"role": "user", "content": [{"text": user_message}]}],
            inferenceConfig={
                "temperature": 0.0,
                "topP": 1.0,
                "maxTokens": 450,
            },
        )
        u = response.get("usage") or {}
        usage_summary["inputTokens"] = int(u.get("inputTokens") or 0)
        usage_summary["outputTokens"] = int(u.get("outputTokens") or 0)
        usage_summary["cacheReadInputTokens"] = int(u.get("cacheReadInputTokens") or 0)
        usage_summary["cacheWriteInputTokens"] = int(u.get("cacheWriteInputTokens") or 0)
        usage_summary["invocations"] = 1

        raw_text = response["output"]["message"]["content"][0]["text"].strip()
        if raw_text.startswith("```"):
            raw_text = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw_text, flags=re.DOTALL).strip()

        parsed = json.loads(raw_text)
        if not isinstance(parsed, dict):
            raise ValueError("Model output is not a JSON object")

        exec_summary = _sanitize_text(parsed.get("executiveSummary"))
        if not exec_summary:
            raise ValueError("Missing executiveSummary")

        allowed_checks = set(facts["triggeredChecks"])
        raw_obs = parsed.get("groundedObservations")
        if not isinstance(raw_obs, list):
            raise ValueError("groundedObservations must be a list")

        verified_obs = []
        for item in raw_obs:
            if not isinstance(item, dict):
                continue
            chk = str(item.get("check") or "").strip().lower()
            finding = _sanitize_text(item.get("finding"))
            if chk in allowed_checks and finding:
                verified_obs.append({"check": chk, "finding": finding})

        raw_actions = parsed.get("recommendedAdjusterActions")
        if not isinstance(raw_actions, list) or not raw_actions:
            actions = [ACTION_BY_CHECK[c] for c in facts["triggeredChecks"] if c in ACTION_BY_CHECK][:3] or [
                "Proceed with standard adjuster verification."
            ]
        else:
            actions = [_sanitize_text(a) for a in raw_actions if _sanitize_text(a)][:3]

        brief = {
            "posture": facts["posture"],
            "triggeredChecks": facts["triggeredChecks"],
            "executiveSummary": exec_summary,
            "groundedObservations": verified_obs,
            "recommendedAdjusterActions": actions,
            "disclaimer": "Decision-support summary grounded strictly in automated screening outputs. Final claim determinations require human adjuster review.",
            "modelId": MODEL_ID,
            "generationMode": "bedrock-nova-lite-grounded",
            "generatedAt": generated_at,
        }
        return brief, usage_summary
    except Exception as exc:
        print(f"[AggregateResults] Falling back to deterministic brief for {facts['claimId']}: {exc}")
        return deterministic_fallback_brief(facts, generated_at), usage_summary


def compute_run_metrics(event, built, agg_duration_ms, agg_memory_mb, agg_usage, finished_ms):
    started_ms = event.get("pipelineStartedAtMs")
    try:
        started_ms = int(started_ms) if started_ms is not None else None
    except (TypeError, ValueError):
        started_ms = None

    tokens = {
        "inputTokens": agg_usage["inputTokens"],
        "outputTokens": agg_usage["outputTokens"],
        "cacheReadInputTokens": agg_usage["cacheReadInputTokens"],
        "cacheWriteInputTokens": agg_usage["cacheWriteInputTokens"],
        "invocations": agg_usage["invocations"],
    }

    step_latencies_ms = {"aggregate": agg_duration_ms}
    lambda_invocations = 1  # AggregateResultsFunction
    lambda_gb_seconds = (agg_memory_mb / 1024.0) * (agg_duration_ms / 1000.0)
    sum_check_duration_ms = 0.0

    for check_key, entry in built.items():
        raw = _to_plain(entry.get("raw") or {})
        telemetry = raw.get("_telemetry") or raw.get("telemetry") if isinstance(raw, dict) else None
        mem_mb = FUNCTION_MEMORY_MB.get(check_key, 128)
        dur_ms = 250.0
        if isinstance(telemetry, dict):
            if telemetry.get("durationMs") is not None:
                dur_ms = float(telemetry.get("durationMs") or 0)
            if telemetry.get("memoryMb") is not None:
                mem_mb = int(telemetry.get("memoryMb") or mem_mb)
            b = telemetry.get("bedrock") or telemetry.get("bedrockUsage")
            if isinstance(b, dict):
                tokens["inputTokens"] += int(b.get("inputTokens") or 0)
                tokens["outputTokens"] += int(b.get("outputTokens") or 0)
                tokens["cacheReadInputTokens"] += int(b.get("cacheReadInputTokens") or 0)
                tokens["cacheWriteInputTokens"] += int(b.get("cacheWriteInputTokens") or 0)
                tokens["invocations"] += int(b.get("invocations") or 0)

        if not raw.get("skipped"):
            lambda_invocations += 1
            lambda_gb_seconds += (mem_mb / 1024.0) * (dur_ms / 1000.0)
            sum_check_duration_ms += dur_ms
        step_latencies_ms[check_key] = round(dur_ms, 2)

    if started_ms and finished_ms >= started_ms:
        total_pipeline_ms = max(agg_duration_ms, finished_ms - started_ms)
    else:
        total_pipeline_ms = round(sum_check_duration_ms + agg_duration_ms, 2)

    tokens["totalTokens"] = (
        tokens["inputTokens"]
        + tokens["outputTokens"]
        + tokens["cacheReadInputTokens"]
        + tokens["cacheWriteInputTokens"]
    )

    rates = BEDROCK_RATES_PER_TOKEN.get(MODEL_ID, DEFAULT_BEDROCK_RATE)
    bedrock_cost = (
        tokens["inputTokens"] * rates["input"]
        + tokens["outputTokens"] * rates["output"]
        + tokens["cacheReadInputTokens"] * rates["cacheRead"]
        + tokens["cacheWriteInputTokens"] * rates["cacheWrite"]
    )

    sfn_transitions = 15
    sfn_cost = sfn_transitions * SFN_TRANSITION_RATE_USD

    lambda_cost = (lambda_invocations * LAMBDA_REQUEST_RATE_USD) + (
        lambda_gb_seconds * LAMBDA_GB_SEC_RATE_USD
    )

    docs = event.get("documents") or []
    doc_count = len(docs) if isinstance(docs, list) else 0
    wru_est = 6 + doc_count
    rru_est = 8 + doc_count
    dynamodb_cost = (wru_est * DYNAMODB_WRU_RATE_USD) + (rru_est * DYNAMODB_RRU_RATE_USD)

    s3_cost = (max(1, doc_count) * S3_PUT_RATE_USD) + (max(1, doc_count) * 2 * S3_GET_RATE_USD)

    total_cost_usd = bedrock_cost + sfn_cost + lambda_cost + dynamodb_cost + s3_cost

    service_breakdown = [
        {
            "service": "Amazon Bedrock",
            "modelOrDetail": MODEL_ID,
            "usageSummary": f"{tokens['totalTokens']:,} tokens ({tokens['cacheReadInputTokens']:,} cached read)",
            "costUsd": round(bedrock_cost, 8),
        },
        {
            "service": "AWS Step Functions",
            "modelOrDetail": "Standard Workflow",
            "usageSummary": f"~{sfn_transitions} transitions",
            "costUsd": round(sfn_cost, 8),
        },
        {
            "service": "AWS Lambda",
            "modelOrDetail": f"{os.environ.get('AWS_REGION', 'ap-southeast-2')} functions",
            "usageSummary": f"{lambda_invocations} invocations · {round(lambda_gb_seconds, 5)} GB-s",
            "costUsd": round(lambda_cost, 8),
        },
        {
            "service": "Amazon DynamoDB",
            "modelOrDetail": "On-Demand",
            "usageSummary": f"~{wru_est} WRU, ~{rru_est} RRU",
            "costUsd": round(dynamodb_cost, 8),
        },
        {
            "service": "Amazon S3",
            "modelOrDetail": "Standard",
            "usageSummary": f"~{max(1, doc_count)} PUT, ~{max(1, doc_count) * 2} GET",
            "costUsd": round(s3_cost, 8),
        },
    ]

    return {
        "region": os.environ.get("AWS_REGION", "ap-southeast-2"),
        "modelId": MODEL_ID,
        "totalDurationMs": total_pipeline_ms,
        "stepLatenciesMs": step_latencies_ms,
        "tokens": tokens,
        "serviceBreakdown": service_breakdown,
        "services": service_breakdown,
        "totalCostUsd": round(total_cost_usd, 8),
        "pricingBasis": "AWS On-Demand pricing (ap-southeast-2)",
        "measuredAt": datetime.now(timezone.utc).isoformat(),
    }


def lambda_handler(event, context):
    started_ms = int(time.time() * 1000)
    memory_mb = int(getattr(context, "memory_limit_in_mb", 128) or 128)
    claim_id, user_id = event["claimId"], event["userId"]
    now = datetime.now(timezone.utc).isoformat()

    built = {"duplicate": build("duplicate", claim_id, event["duplicate"])}
    for check, payload in zip(CHECK_ORDER, event["checks"]):
        built[check] = build(check, claim_id, payload)
    results = {k: {"source": "system-pipeline", "submittedAt": now, "check": v}
               for k, v in built.items()}

    ground_truth = extract_ground_truth_facts(claim_id, built)
    ai_assessment, agg_usage = generate_grounded_brief(ground_truth, now)

    finished_ms = int(time.time() * 1000)
    agg_duration_ms = max(1, finished_ms - started_ms)
    run_metrics = compute_run_metrics(
        event, built, agg_duration_ms, memory_mb, agg_usage, finished_ms
    )

    key = {"claimId": claim_id}
    condition = "attribute_exists(claimId) AND userId = :userId"
    table.update_item(
        Key=key,
        UpdateExpression="SET screeningResults = if_not_exists(screeningResults, :empty)",
        ConditionExpression=condition,
        ExpressionAttributeValues={":empty": {}, ":userId": user_id},
    )
    sets = [f"screeningResults.#{k} = :{k}" for k in results]
    sets += [
        "screeningStatus = :status",
        "screeningUpdatedAt = :now",
        "aiAssessment = :aiAssessment",
        "runMetrics = :runMetrics",
    ]
    values = {f":{k}": v for k, v in results.items()}
    values.update({
        ":status": "COMPLETE",
        ":now": now,
        ":userId": user_id,
        ":aiAssessment": ai_assessment,
        ":runMetrics": _to_decimal_tree(run_metrics),
    })
    if isinstance(event.get("documents"), list):
        sets.append("documents = :documents")
        values[":documents"] = event["documents"]

    table.update_item(
        Key=key,
        UpdateExpression="SET " + ", ".join(sets),
        ConditionExpression=condition,
        ExpressionAttributeNames={f"#{k}": k for k in results},
        ExpressionAttributeValues=values,
    )
    return {"claimId": claim_id, "stored": sorted(results), "posture": ai_assessment["posture"]}