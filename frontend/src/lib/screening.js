// Turns raw API responses into display models and derives the overall summary.
//
// The validate and check-outlier response contracts were not available when this
// was written, so field lookup accepts several likely key names and everything
// unrecognised is surfaced (never guessed). An unrecognised status is treated as
// "inconclusive", never as a pass.

import { humanize, toNumber } from "./format.js";

export const CHECK_ORDER = ["policy", "duplicate", "outlier", "forensics", "evidence", "consistency"];

// ---------- helpers ----------

export function pick(obj, keys) {
  if (!obj || typeof obj !== "object") return undefined;

  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null && obj[key] !== "") {
      return obj[key];
    }
  }

  return undefined;
}

function normalizeStatus(value) {
  if (value === undefined || value === null) return null;

  return String(value).trim().toUpperCase().replace(/[\s-]+/g, "_");
}

// Merge one level of commonly-used nesting so metrics are found either way.
function flatten(response) {
  const nested = [
    "statistics",
    "stats",
    "metrics",
    "details",
    "result",
    "baseline",
  ];

  let merged = { ...response };

  for (const key of nested) {
    const inner = response?.[key];

    if (inner && typeof inner === "object" && !Array.isArray(inner)) {
      merged = { ...inner, ...merged };
    }
  }

  return merged;
}

export function normalizeFlags(raw) {
  if (raw === undefined || raw === null) return [];

  const list = Array.isArray(raw) ? raw : [raw];

  return list
    .map((item) => {
      if (item === null || item === undefined || item === "") return null;

      if (typeof item === "string") {
        return { text: item };
      }

      if (typeof item === "object") {
        const text = pick(item, [
          "message",
          "reason",
          "description",
          "detail",
          "text",
          "flag",
          "code",
        ]);

        const code = pick(item, ["code", "flag", "type"]);
        const severity = pick(item, ["severity", "level"]);

        if (text === undefined && code === undefined) {
          return { text: JSON.stringify(item) };
        }

        return {
          text: String(text ?? code),
          code:
            code !== undefined && String(code) !== String(text)
              ? String(code)
              : undefined,
          severity: severity !== undefined ? String(severity) : undefined,
        };
      }

      return { text: String(item) };
    })
    .filter(Boolean);
}

function extraFields(response, knownKeys) {
  const known = new Set(knownKeys);

  return Object.entries(response || {})
    .filter(
      ([key, value]) =>
        !known.has(key) &&
        ["string", "number", "boolean"].includes(typeof value)
    )
    .map(([key, value]) => ({
      label: humanize(key),
      value: String(value),
    }));
}

// ---------- policy validation ----------

const POLICY_STATUS_KEYS = [
  "validationStatus",
  "policyStatus",
  "status",
  "result",
];

const POLICY_FLAG_KEYS = [
  "flags",
  "reasons",
  "reasonCodes",
  "issues",
  "violations",
  "failures",
  "warnings",
];

const MESSAGE_KEYS = ["message", "explanation", "reason", "summary"];

const POLICY_PASS = new Set([
  "PASS",
  "PASSED",
  "VALID",
  "VALIDATED",
  "OK",
  "APPROVED",
  "CLEAR",
  "SUCCESS",
  "NO_FLAGS",
  "NO_ISSUES",
]);

const POLICY_REVIEW = new Set([
  "REVIEW",
  "REVIEW_REQUIRED",
  "FLAGGED",
  "INVALID",
  "FAIL",
  "FAILED",
  "REJECTED",
  "FAILED_VALIDATION",
  "MISMATCH",
  "WARNING",
  "SUSPICIOUS",
  "NEEDS_REVIEW",
]);

export function interpretPolicy(response) {
  const rawStatus = pick(response, POLICY_STATUS_KEYS);
  const status = normalizeStatus(rawStatus);
  const flags = normalizeFlags(pick(response, POLICY_FLAG_KEYS));
  const message = pick(response, MESSAGE_KEYS);

  let state = "inconclusive";
  let label =
    rawStatus !== undefined
      ? `Unrecognised status: ${rawStatus}`
      : "No status returned";

  if (status && POLICY_PASS.has(status)) {
    state = "pass";
    label = "Policy checks passed";
  } else if (status && POLICY_REVIEW.has(status)) {
    state = "review";
    label = "Review required";
  } else if (status === null) {
    const bool = pick(response, ["valid", "isValid", "passed"]);

    if (bool === true) {
      state = "pass";
      label = "Policy checks passed";
    } else if (bool === false) {
      state = "review";
      label = "Review required";
    }
  }

  // Conservative: a "pass" that still returns flags is surfaced for review.
  if (state === "pass" && flags.length > 0) {
    state = "review";
    label = "Passed with flags: review required";
  }

  const known = [
    ...POLICY_STATUS_KEYS,
    ...POLICY_FLAG_KEYS,
    ...MESSAGE_KEYS,
    "valid",
    "isValid",
    "passed",
  ];

  return {
    state,
    label,
    rawStatus: rawStatus !== undefined ? String(rawStatus) : null,
    message: message !== undefined ? String(message) : null,
    flags,
    details: extraFields(response, known),
  };
}

// ---------- duplicate detection ----------

function normalizeMatch(match) {
  if (!match || typeof match !== "object") return null;

  return {
    claimId: pick(match, ["claimId", "matchedClaimId"]),
    policyNumber: pick(match, ["policyNumber"]),
    incidentDate: pick(match, ["incidentDate"]),
    claimAmountINR: toNumber(pick(match, ["claimAmountINR"])),
    source: pick(match, ["source"]),
    matchType: pick(match, ["matchType"]),
  };
}

// Normalize image matches returned by the image-hashing backend.
function normalizeImageMatch(match) {
  if (!match || typeof match !== "object") return null;

  return {
    claimId: pick(match, ["claimId", "matchedClaimId"]),
    matchedImageId: pick(match, ["matchedImageId"]),
    uploadedImageKey: pick(match, ["uploadedImageKey"]),
    hammingDistance: toNumber(pick(match, ["hammingDistance"])),
    similarityPercent: toNumber(pick(match, ["similarityPercent"])),
    source: pick(match, ["source"]) || "IMAGE_HASH",
  };
}

export function interpretDuplicate(response) {
  const rawStatus = response?.duplicateStatus;
  const status = normalizeStatus(rawStatus);

  const matches = (
    Array.isArray(response?.matches) ? response.matches : []
  )
    .map(normalizeMatch)
    .filter(Boolean);

  const imageMatches = (
    Array.isArray(response?.imageMatches) ? response.imageMatches : []
  )
    .map(normalizeImageMatch)
    .filter(Boolean);

  const matchedClaimId = response?.matchedClaimId ?? null;
  const message = response?.message ?? null;
  const matchType = response?.matchType ?? null;
  const matchCount = Number.isInteger(response?.matchCount)
    ? Math.max(0, response.matchCount)
    : matches.length;
  const imageMatchCount = Number.isInteger(response?.imageMatchCount)
    ? Math.max(0, response.imageMatchCount)
    : imageMatches.length;

  let state = "inconclusive";
  let label = rawStatus
    ? `Unrecognised status: ${rawStatus}`
    : "No status returned";

  let kind = "unknown";

  if (status === "NO_MATCH") {
    state = "pass";
    kind = "no_match";
    label = "No configured duplicate match found";
  } else if (status === "REVIEW") {
    state = "review";
    kind = "review";
    label = "Potential duplicate: review required";
  } else if (status === "ALREADY_REGISTERED") {
    kind = "already_registered";

    if (
      matches.length > 0 ||
      imageMatches.length > 0 ||
      matchCount > 0 ||
      imageMatchCount > 0 ||
      matchedClaimId
    ) {
      state = "review";
      label = "Already registered, with a matching claim on record";
    } else {
      state = "inconclusive";
      label = "Submission already registered";
    }
  }

  // Image matches are an independent reason for analyst review.
  if (imageMatches.length > 0 || imageMatchCount > 0) {
    state = "review";
    kind = "review";
    label = "Potential image duplicate: review required";
  }

  return {
    state,
    kind,
    label,
    rawStatus: rawStatus ?? null,
    message: message !== null ? String(message) : null,
    matchType: matchType !== null ? String(matchType) : null,
    matchedClaimId:
      matchedClaimId !== null ? String(matchedClaimId) : null,
    matches,
    imageMatches,
    matchCount,
    imageMatchCount,
    imageMatchStatus: response?.imageMatchStatus ?? null,
  };
}

// ---------- amount outlier ----------

const OUTLIER_STATUS_KEYS = [
  "outlierStatus",
  "screeningStatus",
  "status",
];

const OUTLIER_PASS = new Set([
  "NORMAL",
  "WITHIN_RANGE",
  "WITHIN_EXPECTED_RANGE",
  "NO_OUTLIER",
  "NOT_OUTLIER",
  "NOT_AN_OUTLIER",
  "PASS",
  "PASSED",
  "OK",
  "CLEAR",
]);

const OUTLIER_REVIEW = new Set([
  "OUTLIER",
  "REVIEW",
  "REVIEW_REQUIRED",
  "ANOMALY",
  "FLAGGED",
  "POTENTIAL_OUTLIER",
  "HIGH_OUTLIER",
  "LOW_OUTLIER",
  "ABOVE_RANGE",
  "BELOW_RANGE",
  "SUSPICIOUS",
  "NEEDS_REVIEW",
]);

const OUTLIER_INCONCLUSIVE = new Set([
  "INSUFFICIENT_DATA",
  "INSUFFICIENT_SAMPLE",
  "NOT_ENOUGH_DATA",
  "NO_BASELINE",
  "NO_REFERENCE_DATA",
  "UNKNOWN",
  "SKIPPED",
  "NOT_EVALUATED",
]);

const METRIC_KEYS = {
  sampleSize: [
    "sampleSize",
    "historicalSampleSize",
    "sample_size",
    "n",
    "count",
    "historicalCount",
  ],
  method: [
    "method",
    "statisticalMethod",
    "statistical_method",
    "algorithm",
  ],
  median: [
    "median",
    "medianAmount",
    "medianINR",
    "medianClaimAmountINR",
    "historicalMedian",
  ],
  mad: [
    "mad",
    "medianAbsoluteDeviation",
    "madINR",
    "medianAbsoluteDeviationINR",
  ],
  lowerBound: [
    "lowerBound",
    "lowerBoundINR",
    "lower",
    "lowerLimit",
    "lower_bound",
  ],
  upperBound: [
    "upperBound",
    "upperBoundINR",
    "upper",
    "upperLimit",
    "upper_bound",
  ],
  robustZ: [
    "robustZScore",
    "robustZ",
    "robust_z_score",
    "zScore",
    "modifiedZScore",
  ],
  submittedAmount: [
    "claimAmountINR",
    "submittedAmount",
    "amount",
  ],
};

export function interpretOutlier(response) {
  const flat = flatten(response || {});
  const rawStatus = pick(flat, OUTLIER_STATUS_KEYS);
  const status = normalizeStatus(rawStatus);
  const message = pick(flat, MESSAGE_KEYS);

  let state = "inconclusive";
  let label =
    rawStatus !== undefined
      ? `Unrecognised status: ${rawStatus}`
      : "No status returned";

  if (status && OUTLIER_PASS.has(status)) {
    state = "pass";
    label = "Within the historical range";
  } else if (status && OUTLIER_REVIEW.has(status)) {
    state = "review";
    label = "Amount outlier: review required";
  } else if (status && OUTLIER_INCONCLUSIVE.has(status)) {
    state = "inconclusive";
    label = "Not enough reference data to assess";
  }

  const metrics = {
    sampleSize: toNumber(pick(flat, METRIC_KEYS.sampleSize)),
    method:
      pick(flat, METRIC_KEYS.method) !== undefined
        ? String(pick(flat, METRIC_KEYS.method))
        : null,
    median: toNumber(pick(flat, METRIC_KEYS.median)),
    mad: toNumber(pick(flat, METRIC_KEYS.mad)),
    lowerBound: toNumber(pick(flat, METRIC_KEYS.lowerBound)),
    upperBound: toNumber(pick(flat, METRIC_KEYS.upperBound)),
    robustZ: toNumber(pick(flat, METRIC_KEYS.robustZ)),
    submittedAmount: toNumber(pick(flat, METRIC_KEYS.submittedAmount)),
  };

  const known = [
    ...OUTLIER_STATUS_KEYS,
    ...MESSAGE_KEYS,
    ...Object.values(METRIC_KEYS).flat(),
    "claimType",
    "statistics",
    "stats",
    "metrics",
    "details",
    "result",
    "baseline",
  ];

  return {
    state,
    label,
    rawStatus: rawStatus !== undefined ? String(rawStatus) : null,
    message: message !== undefined ? String(message) : null,
    metrics,
    details: extraFields(flat, known),
  };
}

// ---------- image forensics ----------

export function interpretForensics(response) {
  if (!response) {
    return {
      state: "inconclusive",
      kind: "unknown",
      label: "No forensics response returned",
      rawStatus: null,
      images: [],
      imagesSubmitted: 0,
      analysesCompleted: 0,
      analysesWithErrors: 0,
      disclaimer: null,
    };
  }

  const rawStatus = response.analysisStatus || "UNKNOWN";
  const images = Array.isArray(response.images) ? response.images : [];
  const imagesSubmitted = response.imagesSubmitted ?? images.length;

  if (
    response.skipped ||
    rawStatus === "SKIPPED" ||
    (response.imagesSubmitted !== undefined && imagesSubmitted === 0)
  ) {
    return {
      state: "skipped",
      kind: "skipped",
      label: "Skipped (no images uploaded)",
      rawStatus: "SKIPPED",
      images: [],
      imagesSubmitted: 0,
      analysesCompleted: 0,
      analysesWithErrors: 0,
      disclaimer: null,
      skipped: true,
    };
  }

  const analysesCompleted = response.analysesCompleted ?? 0;
  const analysesWithErrors = response.analysesWithErrors ?? 0;
  const disclaimer = response.disclaimer ?? null;

  const flaggedImages = images.filter((img) => img.review?.required === true);
  const hasReviewRequired = flaggedImages.length > 0;

  let state;
  let label;
  let kind;

  if (rawStatus === "COMPLETED") {
    if (hasReviewRequired) {
      state = "review";
      kind = "review";
      label = `Human review recommended (${flaggedImages.length} image${flaggedImages.length === 1 ? "" : "s"} flagged)`;
    } else {
      state = "pass";
      kind = "completed";
      label = `Analyzed ${imagesSubmitted} image${imagesSubmitted === 1 ? "" : "s"} (${analysesCompleted} check${analysesCompleted === 1 ? "" : "s"} completed, no review flags)`;
    }
  } else if (rawStatus === "PARTIAL") {
    if (hasReviewRequired) {
      state = "review";
      kind = "review";
      label = `Partially completed with review recommended (${flaggedImages.length} image${flaggedImages.length === 1 ? "" : "s"} flagged, ${analysesWithErrors} check error${analysesWithErrors === 1 ? "" : "s"})`;
    } else {
      state = "inconclusive";
      kind = "partial";
      label = `Partially completed (${analysesCompleted} completed, ${analysesWithErrors} error${analysesWithErrors === 1 ? "" : "s"})`;
    }
  } else if (rawStatus === "FAILED") {
    state = "inconclusive";
    kind = "failed";
    label = `Analysis failed (${analysesWithErrors} error${analysesWithErrors === 1 ? "" : "s"})`;
  } else {
    state = "inconclusive";
    kind = "unknown";
    label = `Status: ${rawStatus}`;
  }

  return {
    state,
    kind,
    label,
    rawStatus,
    imagesSubmitted,
    analysesCompleted,
    analysesWithErrors,
    images,
    disclaimer,
    hasReviewRequired,
    flaggedCount: flaggedImages.length,
  };
}

// ---------- document & image consistency ----------

export function interpretConsistency(response) {
  if (!response) {
    return {
      state: "inconclusive",
      kind: "unknown",
      label: "No document & image consistency response returned",
      rawStatus: null,
      flags: [],
      summary: null,
    };
  }

  const rawStatus = response.status || "UNKNOWN";
  const flags = Array.isArray(response.flags) ? response.flags : [];
  const summary = response.summary || null;
  const documentsAnalyzed = response.documentsAnalyzed || 0;
  const totalFiles = response.totalFiles ?? response.totalDocuments ?? null;
  const photosDetected = response.photosDetected ?? null;
  const evidenceComparison = response.evidenceComparison || null;
  const telemetry = {
    durationMs: response.durationMs ?? response._telemetry?.durationMs ?? null,
    _telemetry: response._telemetry || null,
    bedrockTelemetry: response.bedrockTelemetry || response._telemetry?.aws || null,
  };

  if (rawStatus === "SKIPPED") {
    const skipReason =
      response.skipReason ||
      (totalFiles === 0
        ? "No files uploaded"
        : `${documentsAnalyzed} document${documentsAnalyzed === 1 ? "" : "s"} with extracted data`);

    return {
      state: "skipped",
      kind: "skipped",
      skipped: true,
      skipReason,
      label: response.message || `Skipped (${skipReason})`,
      rawStatus,
      flags,
      summary,
      documentsAnalyzed,
      totalFiles,
      photosDetected,
      evidenceComparison,
      ...telemetry,
    };
  }

  if (rawStatus === "INCONCLUSIVE" || rawStatus === "ERROR") {
    return {
      state: "inconclusive",
      kind: "inconclusive",
      label: response.message || "Document & image consistency comparison could not be completed",
      rawStatus,
      flags,
      summary,
      documentsAnalyzed,
      totalFiles,
      photosDetected,
      evidenceComparison,
      ...telemetry,
    };
  }

  if (rawStatus === "CONSISTENT") {
    return {
      state: "pass",
      kind: "consistent",
      label: response.message || "Documents and images appear consistent",
      rawStatus,
      flags,
      summary,
      documentsAnalyzed,
      totalFiles,
      photosDetected,
      evidenceComparison,
      ...telemetry,
    };
  }

  // status === "REVIEW"
  return {
    state: "review",
    kind: "mismatch",
    label: response.message || `${flags.length} inconsistencies found across documents or images`,
    rawStatus,
    flags,
    summary,
    documentsAnalyzed,
    totalFiles,
    photosDetected,
    evidenceComparison,
    ...telemetry,
  };
}

// ---------- evidence relevance ----------

const EVIDENCE_VERDICT_PASS = new Set(["RELEVANT"]);
const EVIDENCE_VERDICT_REVIEW = new Set(["POTENTIAL_MISMATCH"]);
const EVIDENCE_VERDICT_INCONCLUSIVE = new Set(["UNCERTAIN"]);

export function interpretEvidence(response) {
  if (!response) {
    return {
      state: "inconclusive",
      kind: "unknown",
      label: "No evidence-relevance response returned",
      rawStatus: null,
      overallVerdict: null,
      requiresReview: false,
      evidenceResults: [],
      disclaimer: null,
    };
  }

  // Skipped (no evidence uploaded) is treated as a neutral pass — it does
  // not raise a flag, but it also does not confirm anything.
  if (response.skipped) {
    return {
      state: "pass",
      kind: "skipped",
      label: response.message || "No evidence uploaded for relevance validation",
      rawStatus: "SKIPPED",
      overallVerdict: "UNCERTAIN",
      requiresReview: false,
      evidenceResults: [],
      disclaimer: null,
      skipped: true,
    };
  }

  const rawStatus = response.overallStatus || "UNKNOWN";
  const overallVerdict = response.overallVerdict || null;
  const requiresReview = response.requiresReview === true;
  const evidenceResults = Array.isArray(response.evidenceResults)
    ? response.evidenceResults
    : [];
  const disclaimer = response.disclaimer ?? null;

  const mismatches = evidenceResults.filter(
    (r) => r.verdict === "POTENTIAL_MISMATCH"
  );
  const uncertain = evidenceResults.filter(
    (r) => r.verdict === "UNCERTAIN" || r.status === "ERROR"
  );
  const relevant = evidenceResults.filter(
    (r) => r.verdict === "RELEVANT" && r.status === "COMPLETED"
  );

  let state;
  let label;
  let kind;

  if (overallVerdict && EVIDENCE_VERDICT_REVIEW.has(overallVerdict)) {
    state = "review";
    kind = "mismatch";
    label = `Evidence mismatch detected (${mismatches.length} of ${evidenceResults.length} item${evidenceResults.length === 1 ? "" : "s"} flagged)`;
  } else if (overallVerdict && EVIDENCE_VERDICT_PASS.has(overallVerdict) && rawStatus === "COMPLETED") {
    state = "pass";
    kind = "relevant";
    label = `All ${evidenceResults.length} evidence item${evidenceResults.length === 1 ? "" : "s"} assessed as relevant`;
  } else if (overallVerdict && EVIDENCE_VERDICT_INCONCLUSIVE.has(overallVerdict)) {
    state = requiresReview ? "review" : "inconclusive";
    kind = "uncertain";
    label = requiresReview
      ? `Evidence relevance uncertain (${uncertain.length} of ${evidenceResults.length} item${evidenceResults.length === 1 ? "" : "s"} inconclusive or failed)`
      : "Evidence relevance could not be fully determined";
  } else if (rawStatus === "FAILED") {
    state = "inconclusive";
    kind = "failed";
    label = "Evidence relevance analysis failed for all items";
  } else if (rawStatus === "PARTIAL") {
    state = "inconclusive";
    kind = "partial";
    label = `Partially completed (${relevant.length} relevant, ${uncertain.length} inconclusive)`;
  } else {
    state = "inconclusive";
    kind = "unknown";
    label = `Status: ${rawStatus}`;
  }

  return {
    state,
    kind,
    label,
    rawStatus,
    overallVerdict,
    requiresReview,
    evidenceResults,
    mismatches,
    uncertainCount: uncertain.length,
    relevantCount: relevant.length,
    disclaimer,
  };
}

// ---------- overall summary ----------

export const SUMMARY_COPY = {
  unavailable: {
    tone: "neutral",
    title: "Results unavailable",
    text: "This history record does not include detailed screening check results.",
    next: "Open the claim in its original screening workspace to review the detailed results.",
  },

  progress: {
    tone: "info",
    title: "Screening in progress",
    text: "Checks are still running. Results will appear below as each one finishes.",
    next: "Wait for all checks to finish before drawing any conclusion.",
  },

  clear: {
    tone: "success",
    title: "No configured indicators found",
    text: "None of the configured checks raised an indicator for this claim.",
    next: "Continue standard claims handling. These checks cover policy rules, duplicate matching, claim-amount range, image forensics and evidence relevance. They do not confirm the claim is genuine.",
  },

  review: {
    tone: "warning",
    title: "Review required",
    text: "At least one check raised an indicator that a person should look at.",
    next: "Assign this claim to an analyst. Compare the flagged checks with the supporting documents before any decision is made.",
  },

  partial: {
    tone: "warning",
    title: "Partially screened",
    text: "Some checks could not be completed or interpreted, so this claim has not been fully screened.",
    next: "Retry the incomplete checks, or review the claim manually. Do not treat it as cleared.",
  },

  failed: {
    tone: "danger",
    title: "Screening failed",
    text: "No check completed successfully.",
    next: "Retry the checks. If failures persist, confirm the API is reachable. This claim has not been screened.",
  },
};

export function summarize(checks = {}) {
  const entries = CHECK_ORDER.map((key) => checks?.[key]).filter(Boolean);

  const total = entries.length;

  if (total === 0) {
    return {
      key: "unavailable",
      ...SUMMARY_COPY.unavailable,
      counts: {
        total: 0,
        passed: 0,
        review: 0,
        incomplete: 0,
        errored: 0,
        inconclusive: 0,
        pending: 0,
        skipped: 0,
      },
    };
  }

  const pending = entries.filter(
    (c) => c.status === "idle" || c.status === "running" || c.status === "pending"
  ).length;

  const skipped = entries.filter(
    (c) => c.status === "done" && c.result?.state === "skipped"
  ).length;

  const passed = entries.filter(
    (c) => c.status === "done" && c.result?.state === "pass"
  ).length;

  const review = entries.filter(
    (c) => c.status === "done" && c.result?.state === "review"
  ).length;

  const errored = entries.filter(
    (c) => c.status === "error"
  ).length;

  const inconclusive = entries.filter(
    (c) => c.status === "done" && c.result?.state === "inconclusive"
  ).length;

  const incomplete = errored + inconclusive;

  let key;

  if (pending > 0) {
    key = "progress";
  } else if (errored === total) {
    key = "failed";
  } else if (review > 0) {
    key = "review";
  } else if (incomplete > 0) {
    key = "partial";
  } else {
    key = "clear";
  }

  return {
    key,
    ...SUMMARY_COPY[key],
    ...(skipped > 0
      ? {
          title:
            key === "clear"
              ? `No flags · ${skipped} skipped`
              : SUMMARY_COPY[key].title,
          text: `${SUMMARY_COPY[key].text} ${skipped} check${skipped === 1 ? " was" : "s were"} skipped because required input was not provided; skipped checks are not counted as passes.`,
          next:
            key === "clear"
              ? "Continue standard claims handling. Image forensics can only assess a claim when photos are available."
              : SUMMARY_COPY[key].next,
        }
      : {}),
    counts: {
      total,
      passed,
      review,
      incomplete,
      errored,
      inconclusive,
      pending,
      skipped,
    },
  };
}

export function normalizeSkippedForensics(record) {
  const checks = record?.checks || {};
  const forensics = checks.forensics;
  const result = forensics?.result || {};
  const documents = Array.isArray(record?.documents) ? record.documents : null;
  const hasImages = documents?.some((file) =>
    ["image/jpeg", "image/png"].includes(file.type) ||
    /\.(jpe?g|png)$/i.test(file.name || "")
  );
  const skippedReported =
    result.state === "skipped" ||
    result.kind === "skipped" ||
    result.skipped === true ||
    forensics?.raw?.skipped === true ||
    forensics?.raw?.analysisStatus === "SKIPPED";
  const legacyPassWithoutImages =
    result.state === "pass" &&
    documents !== null &&
    !hasImages;

  if (
    forensics?.status !== "done" ||
    (!skippedReported && !legacyPassWithoutImages) ||
    result.state === "skipped"
  ) {
    return checks;
  }

  return {
    ...checks,
    forensics: {
      ...forensics,
      result: {
        ...result,
        state: "skipped",
        kind: "skipped",
        skipped: true,
        label: "Skipped (no images uploaded)",
      },
    },
  };
}

export function summarizeRecord(record) {
  return summarize(normalizeSkippedForensics(record));
}

export function getChecksNeedingAttention(checks = {}) {
  const priority = { review: 0, error: 1, inconclusive: 2 };

  return CHECK_ORDER
    .map((key) => {
      const check = checks?.[key];
      const state = check?.status === "error"
        ? "error"
        : check?.status === "done"
          ? check.result?.state
          : null;
      return { key, state };
    })
    .filter(({ state }) => Object.prototype.hasOwnProperty.call(priority, state))
    .sort((a, b) => priority[a.state] - priority[b.state])
    .map(({ key }) => key);
}

export function filterHistoryRecords(records, { query = "", outcome = "all", sortOrder = "newest" } = {}) {
  const normalizedQuery = query.trim().toLowerCase();

  return records
    .filter((record) => {
      const matchesQuery = !normalizedQuery || [
        record.id,
        record.claim?.claimantName,
        record.claim?.policyNumber,
        record.claim?.claimType,
      ].some((value) => String(value || "").toLowerCase().includes(normalizedQuery));

      if (!matchesQuery || outcome === "all") return matchesQuery;

      const summary = summarizeRecord(record);
      if (outcome === "clear") return summary.key === "clear" && summary.counts.skipped === 0;
      if (outcome === "skipped") return summary.counts.skipped > 0;
      if (outcome === "review") return summary.key === "review";
      if (outcome === "incomplete") return summary.key === "partial" || summary.key === "failed";
      if (outcome === "progress") return summary.key === "progress";
      if (outcome === "unavailable") return summary.key === "unavailable";
      return true;
    })
    .sort((a, b) => {
      const difference = Number(a.submittedAt) - Number(b.submittedAt);
      return sortOrder === "oldest" ? difference : -difference;
    });
}

// ---------- risk score calculation ----------

export function calculateRiskScore(checks) {
  let score = 0;

  // Policy validation: +40 if failed
  if (checks.policy?.result?.state === "review") score += 40;

  // Duplicate detection: +30 if duplicate found
  if (checks.duplicate?.result?.state === "review") score += 30;

  // Outlier detection: +25 if outlier
  if (checks.outlier?.result?.state === "review") score += 25;

  // Image forensics: +35 if flagged (AI-generated, manipulated)
  if (checks.forensics?.result?.state === "review") score += 35;

  // Evidence relevance: +30 if mismatch
  if (checks.evidence?.result?.state === "review") score += 30;

  // Document & image consistency: +20 if inconsistent
  if (checks.consistency?.result?.state === "review") score += 20;

  return Math.min(score, 100);
}