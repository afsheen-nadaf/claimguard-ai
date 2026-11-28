import html2pdf from "html2pdf.js";
import { CHECKS } from "./checks";
import { CHECK_ORDER } from "./screening";
import { formatBytes, formatDate, formatDateTime, formatINR } from "./format";

function toReadableText(val, fallback = "—") {
  if (val == null) return fallback;
  if (typeof val === "string") return val.trim() || fallback;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (Array.isArray(val)) {
    const parts = val.map((item) => toReadableText(item, "")).filter(Boolean);
    return parts.length > 0 ? parts.join("; ") : fallback;
  }
  if (typeof val === "object") {
    for (const key of [
      "reason",
      "skipReason",
      "summary",
      "message",
      "headline",
      "explanation",
      "detail",
      "description",
      "text",
      "finding",
    ]) {
      if (typeof val[key] === "string" && val[key].trim()) {
        return val[key].trim();
      }
    }
    const entries = Object.entries(val)
      .filter(([, v]) => v != null && typeof v !== "object")
      .map(([k, v]) => `${k}: ${v}`);
    if (entries.length > 0) return entries.join(" · ");
    try {
      return JSON.stringify(val);
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function escapeHtml(val, fallback = "—") {
  return toReadableText(val, fallback)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getOriginalFileName(doc) {
  return (
    doc?.originalName ||
    doc?.fileName ||
    doc?.uploadName ||
    doc?.clientName ||
    null
  );
}

function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function badgeStyle(state) {
  const s = String(state || "").toUpperCase();
  if (["PASS", "RELEVANT", "NOT_OUTLIER", "NO_MATCH", "COMPLETED", "CONSISTENT"].includes(s)) {
    return "background:#dcfce7;color:#166534;border:1px solid #86efac;";
  }
  if (["REVIEW", "POTENTIAL_MISMATCH", "FLAG"].includes(s)) {
    return "background:#fef3c7;color:#92400e;border:1px solid #fcd34d;";
  }
  if (["ERROR", "FAILED"].includes(s)) {
    return "background:#fee2e2;color:#991b1b;border:1px solid #fca5a5;";
  }
  return "background:#f3f4f6;color:#374151;border:1px solid #d1d5db;";
}

function badge(label) {
  return `<span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:10.5px;font-weight:700;${badgeStyle(label)}">${escapeHtml(label)}</span>`;
}

export async function downloadClaimReportPdf({ record, screeningChecks, summary, riskScore }) {
  const { claim } = record;
  const ai = record.aiAssessment || null;
  const runMetrics = record.runMetrics || null;

  const policyRaw = screeningChecks.policy?.raw || {};
  const duplicateRaw = screeningChecks.duplicate?.raw || {};
  const outlierRaw = screeningChecks.outlier?.raw || {};
  const forensicsRaw = screeningChecks.forensics?.raw || {};
  const evidenceRaw = screeningChecks.evidence?.raw || {};
  const consistencyRaw = screeningChecks.consistency?.raw || {};

  const policyHolderName = toReadableText(policyRaw.policyHolderName, "—");

  // Risk contributors
  const contributors = [];
  if (screeningChecks.policy?.result?.state === "review") contributors.push("Policy Issues (+40)");
  if (screeningChecks.duplicate?.result?.state === "review") contributors.push("Duplicate Found (+30)");
  if (screeningChecks.outlier?.result?.state === "review") contributors.push("Amount Outlier (+25)");
  if (screeningChecks.forensics?.result?.state === "review") contributors.push("Image Forensics (+35)");
  if (screeningChecks.evidence?.result?.state === "review") contributors.push("Evidence Mismatch (+30)");
  if (screeningChecks.consistency?.result?.state === "review") contributors.push("Inconsistencies (+20)");

  // Section 3: Overview table across all 6 checks
  const overviewRows = CHECK_ORDER.map((key) => {
    const chk = screeningChecks[key] || {};
    const state = toReadableText(chk.result?.state || chk.status, "UNKNOWN").toUpperCase();
    const raw = chk.raw || {};
    const telemetry = raw._telemetry || raw.telemetry || {};
    const ms = telemetry.durationMs ?? raw.durationMs;

    const headline =
      toReadableText(chk.result?.headline, "") ||
      toReadableText(chk.result?.summary, "") ||
      toReadableText(chk.result?.message, "") ||
      toReadableText(raw.skipReason, "") ||
      toReadableText(raw.reason, "") ||
      toReadableText(raw.message, "") ||
      (state === "SKIPPED"
        ? "Skipped (required input not provided for this check)"
        : "Completed");

    return `
      <tr>
        <td style="padding:8px 10px;border:1px solid #e5e7eb;font-weight:600;color:#111827;">${escapeHtml(CHECKS[key]?.title || key)}</td>
        <td style="padding:8px 10px;border:1px solid #e5e7eb;">${badge(state)}</td>
        <td style="padding:8px 10px;border:1px solid #e5e7eb;font-family:monospace;color:#374151;">${escapeHtml(fmtDuration(ms))}</td>
        <td style="padding:8px 10px;border:1px solid #e5e7eb;color:#1f2937;">${escapeHtml(headline)}</td>
      </tr>
    `;
  }).join("");

  // 4.1 Policy Validation
  const policyFlags = Array.isArray(policyRaw.flags) ? policyRaw.flags : [];
  const policyChecks = policyRaw.checks || {};
  const policyState = toReadableText(
    screeningChecks.policy?.result?.state || policyRaw.validationStatus,
    "—"
  ).toUpperCase();

  const policySection = `
    <div style="border:1px solid #e5e7eb;border-radius:8px;padding:12px 14px;margin-bottom:14px;page-break-inside:avoid;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <strong style="font-size:13px;color:#111827;">4.1 Policy Validation</strong>
        ${badge(policyState)}
      </div>
      <div style="font-size:11.5px;color:#374151;margin-bottom:8px;">
        <strong>Policy:</strong> ${escapeHtml(claim.policyNumber)} ·
        <strong>Recorded Holder:</strong> ${escapeHtml(policyHolderName)} ·
        <strong>Submitted Claimant:</strong> ${escapeHtml(claim.claimantName || "—")}
      </div>
      ${
        policyFlags.length > 0
          ? `<div style="background:#fef3c7;border:1px solid #fcd34d;border-radius:6px;padding:8px 10px;margin-bottom:8px;color:#92400e;">
              ${policyFlags
                .map(
                  (f) =>
                    `<div style="margin-bottom:3px;"><strong>[${escapeHtml(f?.code || "FLAG")}]</strong> ${escapeHtml(f?.message ?? f)}</div>`
                )
                .join("")}
            </div>`
          : `<div style="color:#166534;margin-bottom:8px;">${escapeHtml(
              toReadableText(
                screeningChecks.policy?.result?.summary || policyRaw.message,
                "All deterministic policy rules passed."
              )
            )}</div>`
      }
      <div style="font-size:11px;color:#4b5563;">
        Checks — Exists: <strong>${escapeHtml(policyChecks.policyExists)}</strong> |
        Status: <strong>${escapeHtml(policyChecks.policyStatus)}</strong> |
        Holder Name: <strong>${escapeHtml(policyChecks.policyHolderName)}</strong> |
        Coverage Dates: <strong>${escapeHtml(policyChecks.coverageDates)}</strong> |
        Claim Type: <strong>${escapeHtml(policyChecks.claimType)}</strong> |
        Coverage Limit: <strong>${escapeHtml(policyChecks.coverageLimit)}</strong>
      </div>
    </div>
  `;

  // 4.2 Duplicate-Claim Detection
  const dupMatches = Array.isArray(duplicateRaw.matches)
    ? duplicateRaw.matches
    : Array.isArray(screeningChecks.duplicate?.result?.matches)
    ? screeningChecks.duplicate.result.matches
    : [];
  const dupState = toReadableText(
    screeningChecks.duplicate?.result?.state || duplicateRaw.duplicateStatus,
    "—"
  ).toUpperCase();
  const dupFallbackReason =
    toReadableText(duplicateRaw.message, "") ||
    toReadableText(screeningChecks.duplicate?.result?.summary, "") ||
    "No duplicate records listed in payload.";

  const dupSection = `
    <div style="border:1px solid #e5e7eb;border-radius:8px;padding:12px 14px;margin-bottom:14px;page-break-inside:avoid;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <strong style="font-size:13px;color:#111827;">4.2 Duplicate-Claim Detection</strong>
        ${badge(dupState)}
      </div>
      <div style="font-size:11.5px;color:#374151;margin-bottom:8px;">
        <strong>Match Type:</strong> ${escapeHtml(duplicateRaw.matchType || "NONE")} ·
        <strong>Metadata Matches:</strong> ${escapeHtml(duplicateRaw.matchCount ?? dupMatches.length)} ·
        <strong>Image Hash Matches:</strong> ${escapeHtml(duplicateRaw.imageMatchCount ?? 0)} (${escapeHtml(duplicateRaw.imageMatchStatus || "NO_MATCH")})
      </div>
      ${
        dupMatches.length > 0
          ? `<table style="width:100%;border-collapse:collapse;font-size:11px;margin-top:6px;">
              <thead>
                <tr style="background:#f9fafb;text-align:left;">
                  <th style="padding:6px 8px;border:1px solid #e5e7eb;">Matched Claim ID</th>
                  <th style="padding:6px 8px;border:1px solid #e5e7eb;">Policy</th>
                  <th style="padding:6px 8px;border:1px solid #e5e7eb;">Incident Date</th>
                  <th style="padding:6px 8px;border:1px solid #e5e7eb;">Amount</th>
                  <th style="padding:6px 8px;border:1px solid #e5e7eb;">Source</th>
                </tr>
              </thead>
              <tbody>
                ${dupMatches
                  .slice(0, 6)
                  .map(
                    (m) => `
                  <tr>
                    <td style="padding:6px 8px;border:1px solid #e5e7eb;font-family:monospace;">${escapeHtml(m?.claimId)}</td>
                    <td style="padding:6px 8px;border:1px solid #e5e7eb;">${escapeHtml(m?.policyNumber)}</td>
                    <td style="padding:6px 8px;border:1px solid #e5e7eb;">${escapeHtml(formatDate(m?.incidentDate))}</td>
                    <td style="padding:6px 8px;border:1px solid #e5e7eb;">${m?.claimAmountINR != null ? escapeHtml(formatINR(m.claimAmountINR)) : "—"}</td>
                    <td style="padding:6px 8px;border:1px solid #e5e7eb;">${escapeHtml(m?.source)}</td>
                  </tr>
                `
                  )
                  .join("")}
              </tbody>
            </table>`
          : `<div style="font-size:11.5px;color:#374151;">${escapeHtml(dupFallbackReason)}</div>`
      }
    </div>
  `;

  // 4.3 Claim-Amount Outlier Detection
  const outlierState = toReadableText(
    outlierRaw.status || screeningChecks.outlier?.result?.state,
    "—"
  ).toUpperCase();
  const outlierReason =
    toReadableText(outlierRaw.message, "") ||
    toReadableText(screeningChecks.outlier?.result?.summary, "") ||
    "Statistical claim amount evaluation completed.";

  const outlierSection = `
    <div style="border:1px solid #e5e7eb;border-radius:8px;padding:12px 14px;margin-bottom:14px;page-break-inside:avoid;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <strong style="font-size:13px;color:#111827;">4.3 Claim-Amount Outlier Detection</strong>
        ${badge(outlierState)}
      </div>
      <div style="font-size:11.5px;color:#1f2937;margin-bottom:8px;">${escapeHtml(outlierReason)}</div>
      <table style="width:100%;border-collapse:collapse;font-size:11px;">
        <tr>
          <td style="padding:6px 8px;border:1px solid #e5e7eb;background:#f9fafb;font-weight:600;">Method</td>
          <td style="padding:6px 8px;border:1px solid #e5e7eb;">${escapeHtml(outlierRaw.method)} (Sample: ${escapeHtml(outlierRaw.sampleSize)})</td>
          <td style="padding:6px 8px;border:1px solid #e5e7eb;background:#f9fafb;font-weight:600;">Robust Z-Score / Threshold</td>
          <td style="padding:6px 8px;border:1px solid #e5e7eb;">${escapeHtml(outlierRaw.robustZScore)} / ${escapeHtml(outlierRaw.threshold)}</td>
        </tr>
        <tr>
          <td style="padding:6px 8px;border:1px solid #e5e7eb;background:#f9fafb;font-weight:600;">Median / MAD</td>
          <td style="padding:6px 8px;border:1px solid #e5e7eb;">${outlierRaw.medianINR != null ? escapeHtml(formatINR(outlierRaw.medianINR)) : "—"} / ${outlierRaw.madINR != null ? escapeHtml(formatINR(outlierRaw.madINR)) : "—"}</td>
          <td style="padding:6px 8px;border:1px solid #e5e7eb;background:#f9fafb;font-weight:600;">Statistical Bounds</td>
          <td style="padding:6px 8px;border:1px solid #e5e7eb;">${outlierRaw.lowerBoundINR != null ? escapeHtml(formatINR(outlierRaw.lowerBoundINR)) : "—"} to ${outlierRaw.upperBoundINR != null ? escapeHtml(formatINR(outlierRaw.upperBoundINR)) : "—"}</td>
        </tr>
      </table>
    </div>
  `;

  // 4.4 Image Forensics Analysis
  const forensicImages = Array.isArray(forensicsRaw.images) ? forensicsRaw.images : [];
  const forensicsState = toReadableText(
    screeningChecks.forensics?.result?.state || forensicsRaw.analysisStatus,
    "—"
  ).toUpperCase();
  const forensicsFallbackReason =
    toReadableText(forensicsRaw.skipReason, "") ||
    toReadableText(forensicsRaw.message, "") ||
    toReadableText(screeningChecks.forensics?.result?.summary, "") ||
    (forensicsState === "SKIPPED"
      ? "Skipped because no image files were attached to this claim for forensic inspection."
      : "Image forensic screening completed.");

  const forensicsSection = `
    <div style="border:1px solid #e5e7eb;border-radius:8px;padding:12px 14px;margin-bottom:14px;page-break-inside:avoid;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <strong style="font-size:13px;color:#111827;">4.4 Image Forensics Analysis</strong>
        ${badge(forensicsState)}
      </div>
      ${
        forensicImages.length > 0
          ? forensicImages
              .map((img) => {
                const analyses = img?.analyses || {};
                const aiRes = analyses.aiGeneration?.result || {};
                const metaRes = analyses.metadata?.result || {};
                const compRes = analyses.compression?.result || {};
                const qualRes = analyses.imageQuality?.result || {};
                const scorePct =
                  aiRes.aiProbability != null
                    ? `${(Number(aiRes.aiProbability) * 100).toFixed(2)}%`
                    : aiRes.score != null
                    ? `${(Number(aiRes.score) * 100).toFixed(2)}%`
                    : "—";
                const aiInterpretation =
                  toReadableText(aiRes.interpretation, "") ||
                  toReadableText(img?.review?.summary, "") ||
                  "Low synthetic signal";
                const cameraLabel =
                  [metaRes.cameraMake, metaRes.cameraModel]
                    .map((v) => toReadableText(v, ""))
                    .filter(Boolean)
                    .join(" ") || "Not available";
                const resolutionLabel =
                  toReadableText(qualRes.resolution, "") ||
                  (metaRes.width && metaRes.height ? `${metaRes.width}x${metaRes.height}` : "—");

                return `
                  <div style="border:1px solid #e5e7eb;border-radius:6px;padding:8px 10px;margin-top:6px;background:#f9fafb;">
                    <div style="font-weight:700;color:#111827;margin-bottom:4px;">Image: ${escapeHtml(img?.fileName || "Uploaded image")} (${typeof img?.fileSizeBytes === "number" ? escapeHtml(formatBytes(img.fileSizeBytes)) : "—"})</div>
                    <div style="font-size:11px;color:#374151;line-height:1.5;">
                      <div><strong>Smaug AI-Generation Signal:</strong> ${escapeHtml(scorePct)} — ${escapeHtml(aiInterpretation)}</div>
                      <div><strong>EXIF &amp; Device:</strong> ${escapeHtml(cameraLabel)} · Timestamp: ${escapeHtml(metaRes.captureTimestamp || metaRes.dateTimeOriginal)} · Editor Tag: ${escapeHtml(metaRes.editingSoftware || "Not detected")}</div>
                      <div><strong>Compression &amp; Quality:</strong> ${escapeHtml(compRes.subsampling || compRes.chromaSubsampling || "Standard JPEG")} · Resolution: ${escapeHtml(resolutionLabel)} · Sharpness (Laplacian): ${escapeHtml(qualRes.blurScore ?? qualRes.laplacianVariance)}</div>
                    </div>
                  </div>
                `;
              })
              .join("")
          : `<div style="font-size:11.5px;color:#374151;">${escapeHtml(forensicsFallbackReason)}</div>`
      }
    </div>
  `;

  // 4.5 Evidence Relevance Validation
  const evidenceItems = Array.isArray(evidenceRaw.evidenceResults) ? evidenceRaw.evidenceResults : [];
  const evidenceState = toReadableText(
    evidenceRaw.overallVerdict || screeningChecks.evidence?.result?.state,
    "—"
  ).toUpperCase();
  const evidenceFallbackReason =
    toReadableText(evidenceRaw.skipReason, "") ||
    toReadableText(evidenceRaw.message, "") ||
    toReadableText(screeningChecks.evidence?.result?.summary, "") ||
    "Evidence relevance validation completed.";

  const evidenceSection = `
    <div style="border:1px solid #e5e7eb;border-radius:8px;padding:12px 14px;margin-bottom:14px;page-break-inside:avoid;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <strong style="font-size:13px;color:#111827;">4.5 Evidence Relevance Validation</strong>
        ${badge(evidenceState)}
      </div>
      ${
        evidenceItems.length > 0
          ? evidenceItems
              .map(
                (ev) => `
              <div style="border-top:1px solid #e5e7eb;padding-top:7px;margin-top:7px;font-size:11.5px;">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:3px;">
                  <strong style="color:#111827;">${escapeHtml(ev?.fileName)} (${escapeHtml(ev?.evidenceType || "file")})</strong>
                  <span>${badge(toReadableText(ev?.verdict, "—").toUpperCase())} <span style="color:#4b5563;font-size:10.5px;">Confidence: ${ev?.confidenceScore != null ? `${Math.round(Number(ev.confidenceScore) * 100)}%` : "—"}</span></span>
                </div>
                <div style="color:#1f2937;"><strong>Detected:</strong> ${escapeHtml(ev?.detectedContent)}</div>
                <div style="color:#374151;margin-top:2px;"><strong>Assessment:</strong> ${escapeHtml(ev?.relevanceExplanation)}</div>
              </div>
            `
              )
              .join("")
          : `<div style="font-size:11.5px;color:#374151;">${escapeHtml(evidenceFallbackReason)}</div>`
      }
    </div>
  `;

  // 4.6 Document & Image Consistency
  const consistencyState = toReadableText(
    screeningChecks.consistency?.result?.state || consistencyRaw.status,
    "—"
  ).toUpperCase();

  const consistencyReason =
    toReadableText(consistencyRaw.skipReason, "") ||
    toReadableText(consistencyRaw.reason, "") ||
    toReadableText(consistencyRaw.message, "") ||
    toReadableText(screeningChecks.consistency?.result?.summary, "") ||
    toReadableText(screeningChecks.consistency?.result?.headline, "") ||
    (consistencyState === "SKIPPED"
      ? "Skipped because fewer than two documents with extractable data or multiple photos were provided for cross-checking."
      : "Cross-document and image consistency evaluation completed.");

  const consistencySection = `
    <div style="border:1px solid #e5e7eb;border-radius:8px;padding:12px 14px;margin-bottom:14px;page-break-inside:avoid;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
        <strong style="font-size:13px;color:#111827;">4.6 Document &amp; Image Consistency</strong>
        ${badge(consistencyState)}
      </div>
      <div style="font-size:11.5px;color:#374151;">${escapeHtml(consistencyReason)}</div>
    </div>
  `;

  // Documents table
  const docRows = (record.documents || [])
    .map((d) => {
      const docKey = d?.s3Key || d?.key || "";
      const originalName = getOriginalFileName(d);
      const storedFile = docKey ? docKey.split("/").pop() : d?.name || "—";
      return `
        <tr>
          <td style="padding:7px 9px;border:1px solid #e5e7eb;color:#111827;font-weight:600;">${escapeHtml(originalName || "Not recorded (legacy record)")}</td>
          <td style="padding:7px 9px;border:1px solid #e5e7eb;color:#374151;font-family:monospace;word-break:break-all;">${escapeHtml(storedFile)}</td>
          <td style="padding:7px 9px;border:1px solid #e5e7eb;color:#374151;">${escapeHtml(d?.type || d?.contentType)}</td>
          <td style="padding:7px 9px;border:1px solid #e5e7eb;color:#374151;">${typeof d?.size === "number" ? escapeHtml(formatBytes(d.size)) : "—"}</td>
        </tr>
      `;
    })
    .join("");

  const tokens = runMetrics?.tokens || {};

  const container = document.createElement("div");
  container.innerHTML = `
    <div style="font-family:Arial,Helvetica,sans-serif;color:#111827;background:#ffffff;padding:20px 24px;line-height:1.45;font-size:12px;">
      <!-- Header -->
      <div style="border-bottom:2px solid #5b21b6;padding-bottom:12px;margin-bottom:16px;display:flex;justify-content:space-between;align-items:flex-start;">
        <div>
          <div style="font-size:10px;font-weight:700;letter-spacing:1.4px;color:#6d28d9;text-transform:uppercase;">ClaimGuard AI · Adjuster Screening Audit Report</div>
          <h1 style="margin:3px 0 0;font-size:19px;color:#111827;">Claim #${escapeHtml(record.id)}</h1>
        </div>
        <div style="text-align:right;font-size:10.5px;color:#4b5563;">
          <div><strong>Generated:</strong> ${escapeHtml(new Date().toLocaleString("en-IN"))}</div>
          <div><strong>Submitted:</strong> ${escapeHtml(formatDateTime(record.submittedAt))}</div>
          <div><strong>Status:</strong> ${escapeHtml(record.screeningStatus || "COMPLETE")}</div>
        </div>
      </div>

      <!-- Executive Risk Banner -->
      <div style="background:#f5f3ff;border:1px solid #ddd6fe;border-radius:8px;padding:12px 14px;margin-bottom:16px;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px;">
          <strong style="font-size:13.5px;color:#111827;">Overall Outcome: ${escapeHtml(summary?.title)}</strong>
          <span style="font-size:13px;font-weight:700;color:#5b21b6;">Risk Score: ${escapeHtml(riskScore)} / 100</span>
        </div>
        <div style="color:#1f2937;">${escapeHtml(summary?.text)}</div>
        ${contributors.length ? `<div style="margin-top:5px;font-size:11px;color:#92400e;"><strong>Risk Contributors:</strong> ${escapeHtml(contributors.join(" · "))}</div>` : ""}
        <div style="margin-top:5px;color:#374151;"><strong>Recommended Next Action:</strong> ${escapeHtml(summary?.next)}</div>
      </div>

      <!-- 1. Claim & Policy Metadata -->
      <h2 style="font-size:12px;text-transform:uppercase;letter-spacing:0.8px;color:#4c1d95;margin:14px 0 6px;">1. Claim &amp; Policy Details</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;font-size:11.5px;">
        <tr>
          <td style="padding:7px 9px;border:1px solid #e5e7eb;background:#f9fafb;font-weight:600;width:22%;">Claimant Name</td>
          <td style="padding:7px 9px;border:1px solid #e5e7eb;width:28%;">${escapeHtml(claim.claimantName)}</td>
          <td style="padding:7px 9px;border:1px solid #e5e7eb;background:#f9fafb;font-weight:600;width:22%;">Policyholder on Record</td>
          <td style="padding:7px 9px;border:1px solid #e5e7eb;width:28%;">${escapeHtml(policyHolderName)}</td>
        </tr>
        <tr>
          <td style="padding:7px 9px;border:1px solid #e5e7eb;background:#f9fafb;font-weight:600;">Policy Number</td>
          <td style="padding:7px 9px;border:1px solid #e5e7eb;">${escapeHtml(claim.policyNumber)}</td>
          <td style="padding:7px 9px;border:1px solid #e5e7eb;background:#f9fafb;font-weight:600;">Claim Type</td>
          <td style="padding:7px 9px;border:1px solid #e5e7eb;">${escapeHtml(claim.claimType)}</td>
        </tr>
        <tr>
          <td style="padding:7px 9px;border:1px solid #e5e7eb;background:#f9fafb;font-weight:600;">Claim Amount</td>
          <td style="padding:7px 9px;border:1px solid #e5e7eb;font-weight:700;">${escapeHtml(formatINR(claim.claimAmountINR))}</td>
          <td style="padding:7px 9px;border:1px solid #e5e7eb;background:#f9fafb;font-weight:600;">Incident Date</td>
          <td style="padding:7px 9px;border:1px solid #e5e7eb;">${escapeHtml(formatDate(claim.incidentDate))}</td>
        </tr>
        <tr>
          <td style="padding:7px 9px;border:1px solid #e5e7eb;background:#f9fafb;font-weight:600;">Location</td>
          <td colspan="3" style="padding:7px 9px;border:1px solid #e5e7eb;">${escapeHtml(claim.location)}</td>
        </tr>
        ${
          claim.incidentDescription
            ? `<tr>
                <td style="padding:7px 9px;border:1px solid #e5e7eb;background:#f9fafb;font-weight:600;">Incident Narrative</td>
                <td colspan="3" style="padding:7px 9px;border:1px solid #e5e7eb;">${escapeHtml(claim.incidentDescription)}</td>
              </tr>`
            : ""
        }
      </table>

      <!-- 2. AI Narrative Synthesis -->
      ${
        ai
          ? `
        <h2 style="font-size:12px;text-transform:uppercase;letter-spacing:0.8px;color:#4c1d95;margin:14px 0 6px;">2. AI Narrative Synthesis (${escapeHtml(ai.posture || "SYNTHESIS")})</h2>
        <div style="border:1px solid #e5e7eb;border-radius:8px;padding:11px 14px;margin-bottom:16px;background:#ffffff;page-break-inside:avoid;">
          <p style="margin:0 0 8px;color:#111827;">${escapeHtml(ai.executiveSummary)}</p>
          ${
            Array.isArray(ai.groundedObservations) && ai.groundedObservations.length > 0
              ? `<div style="font-weight:700;margin-top:6px;color:#111827;">Grounded Cross-Check Findings</div>
                 <ul style="margin:4px 0 0;padding-left:18px;color:#1f2937;">
                   ${ai.groundedObservations
                     .map(
                       (o) =>
                         `<li style="margin-bottom:3px;"><strong>[${escapeHtml(toReadableText(o?.check, "CHECK").toUpperCase())}]</strong> ${escapeHtml(o?.finding ?? o)}</li>`
                     )
                     .join("")}
                 </ul>`
              : ""
          }
          ${
            Array.isArray(ai.recommendedAdjusterActions) && ai.recommendedAdjusterActions.length > 0
              ? `<div style="font-weight:700;margin-top:8px;color:#111827;">Suggested Verification Steps</div>
                 <ul style="margin:4px 0 0;padding-left:18px;color:#1f2937;">
                   ${ai.recommendedAdjusterActions.map((a) => `<li style="margin-bottom:3px;">${escapeHtml(a)}</li>`).join("")}
                 </ul>`
              : ""
          }
        </div>
      `
          : ""
      }

      <!-- 3. Screening Summary Table -->
      <h2 style="font-size:12px;text-transform:uppercase;letter-spacing:0.8px;color:#4c1d95;margin:14px 0 6px;">3. Screening Checks Summary</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;font-size:11.5px;">
        <thead>
          <tr style="background:#f3f4f6;text-align:left;">
            <th style="padding:8px 10px;border:1px solid #e5e7eb;">Check</th>
            <th style="padding:8px 10px;border:1px solid #e5e7eb;">Status</th>
            <th style="padding:8px 10px;border:1px solid #e5e7eb;">Runtime</th>
            <th style="padding:8px 10px;border:1px solid #e5e7eb;">Outcome Summary</th>
          </tr>
        </thead>
        <tbody>${overviewRows}</tbody>
      </table>

      <!-- 4. Detailed Check Breakdowns -->
      <h2 style="font-size:12px;text-transform:uppercase;letter-spacing:0.8px;color:#4c1d95;margin:14px 0 8px;">4. Detailed Check Findings</h2>
      ${policySection}
      ${dupSection}
      ${outlierSection}
      ${forensicsSection}
      ${evidenceSection}
      ${consistencySection}

      <!-- 5. Evidence Files & Telemetry -->
      <h2 style="font-size:12px;text-transform:uppercase;letter-spacing:0.8px;color:#4c1d95;margin:14px 0 6px;">5. Submitted Documents &amp; Pipeline Telemetry</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:12px;font-size:11px;">
        <thead>
          <tr style="background:#f3f4f6;text-align:left;">
            <th style="padding:7px 9px;border:1px solid #e5e7eb;">Original File Name</th>
            <th style="padding:7px 9px;border:1px solid #e5e7eb;">Stored S3 File</th>
            <th style="padding:7px 9px;border:1px solid #e5e7eb;">Content Type</th>
            <th style="padding:7px 9px;border:1px solid #e5e7eb;">Size</th>
          </tr>
        </thead>
        <tbody>${docRows || `<tr><td colspan="4" style="padding:7px 9px;border:1px solid #e5e7eb;">No documents attached.</td></tr>`}</tbody>
      </table>

      <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:6px;padding:8px 10px;margin-bottom:14px;font-size:11px;color:#374151;">
        <strong>Pipeline Telemetry:</strong>
        Total Runtime: ${escapeHtml(fmtDuration(runMetrics?.totalDurationMs))} ·
        Region: ${escapeHtml(runMetrics?.region || "ap-southeast-2")} ·
        Bedrock Tokens: ${Number(tokens.totalTokens || 0).toLocaleString()} (In: ${Number(tokens.inputTokens || 0).toLocaleString()}, Out: ${Number(tokens.outputTokens || 0).toLocaleString()}) ·
        Est. Run Cost: $${Number(runMetrics?.totalCostUsd || 0).toFixed(6)} (₹${(Number(runMetrics?.totalCostUsd || 0) * 93.0).toFixed(4)} @ ₹93.00/USD)
      </div>

      <!-- Footer -->
      <div style="border-top:1px solid #d1d5db;padding-top:8px;font-size:10.5px;color:#4b5563;">
        <strong>Human Review Notice:</strong> ClaimGuard AI screening outputs are decision-support indicators for human adjuster review and do not establish fraud or constitute an automated claim decision.
      </div>
    </div>
  `;

  await html2pdf()
    .set({
      margin: [10, 10, 10, 10],
      filename: `claimguard_report_${record.id}.pdf`,
      image: { type: "jpeg", quality: 0.98 },
      html2canvas: { scale: 2, useCORS: true, backgroundColor: "#ffffff" },
      jsPDF: { unit: "mm", format: "a4", orientation: "portrait" },
      pagebreak: { mode: ["css", "legacy"] },
    })
    .from(container)
    .save();
}