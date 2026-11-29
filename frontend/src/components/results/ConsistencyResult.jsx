import Icon from "../Icon";
import { Callout, KeyValueList } from "../ui";

const FLAG_TONE = {
  DATE_MISMATCH: "warning",
  AMOUNT_MISMATCH: "warning",
  POLICY_NUMBER_MISMATCH: "warning",
  CLAIM_TYPE_MISMATCH: "warning",
  CLAIMANT_MISMATCH: "warning",
  CLAIM_NUMBER_MISMATCH: "warning",
  DUPLICATE_INVOICE: "danger",
  CROSS_EVIDENCE_PHOTO_MISMATCH: "warning",
};

const COMPARISON_ROWS = [
  { key: "claimantName", claimKey: "claimantName", label: "Claimant Name" },
  { key: "policyNumber", claimKey: "policyNumber", label: "Policy Number" },
  { key: "claimType", claimKey: "claimType", label: "Claim Type" },
  { key: "incidentDate", claimKey: "incidentDate", label: "Incident Date" },
  { key: "claimAmountINR", claimKey: "claimAmountINR", label: "Claim Amount (INR)" },
];

function formatFieldVal(key, val) {
  if (val === null || val === undefined || val === "") return "—";
  if (key === "claimAmountINR") {
    const cleaned = typeof val === "string" ? val.replace(/[₹,\s]/g, "") : val;
    const n = Number(cleaned);
    return Number.isFinite(n) ? `₹${n.toLocaleString("en-IN")}` : String(val);
  }
  return String(val);
}

function isDifferent(key, a, b) {
  if (a === null || a === undefined || a === "" || b === null || b === undefined || b === "") {
    return false;
  }
  if (key === "claimAmountINR") {
    const na = Number(typeof a === "string" ? a.replace(/[₹,\s]/g, "") : a);
    const nb = Number(typeof b === "string" ? b.replace(/[₹,\s]/g, "") : b);
    if (!Number.isFinite(na) || !Number.isFinite(nb)) return false;
    return Math.abs(na - nb) > 1;
  }
  if (key === "incidentDate") {
    return String(a).trim().slice(0, 10) !== String(b).trim().slice(0, 10);
  }
  return String(a).trim().toLowerCase().replace(/\s+/g, " ") !==
    String(b).trim().toLowerCase().replace(/\s+/g, " ");
}

function formatTelemetryLine(result) {
  const durationMs = result?.durationMs ?? result?._telemetry?.durationMs;
  const bedrock = result?.bedrockTelemetry || result?._telemetry?.aws?.bedrock;
  const parts = [];

  if (typeof durationMs === "number" && Number.isFinite(durationMs)) {
    parts.push(`Check time: ${Math.round(durationMs)} ms`);
  }
  if (bedrock && typeof bedrock === "object") {
    if (bedrock.modelId) parts.push(`Model: ${bedrock.modelId}`);
    const inTok = Number(bedrock.inputTokens || 0);
    const outTok = Number(bedrock.outputTokens || 0);
    if (inTok || outTok) parts.push(`Tokens: ${inTok} in / ${outTok} out`);
  }

  return parts.length > 0 ? parts.join(" · ") : null;
}

export default function ConsistencyResult({ result, status, claim = null, documents = [] }) {
  if (!result) {
    const message = status === "error"
      ? "The consistency check failed before it could return a result."
      : "Document & image consistency is still running.";
    return (
      <Callout tone={status === "error" ? "danger" : "info"}>
        <strong className="font-semibold text-purple-100">{message}</strong>
      </Callout>
    );
  }

  const evidenceComparison = result.evidenceComparison || null;
  const hasPhotoComparison = Boolean(
    evidenceComparison && ["CONSISTENT", "REVIEW"].includes(evidenceComparison.status)
  );
  const docsAnalyzed = result.documentsAnalyzed || 0;
  const totalFiles = result.totalFiles ?? result.totalDocuments;
  const photosDetected = result.photosDetected;
  const isPipelinePlaceholder = result.skipReason === "Not run in background pipeline";
  const documentPhotoCount = Array.isArray(documents)
    ? documents.filter((document) => {
        const type = String(document?.type || document?.contentType || "").toLowerCase();
        const name = String(document?.originalName || document?.name || "");
        return type.startsWith("image/") || /\.(jpe?g|png|gif|webp|bmp|heic)$/i.test(name);
      }).length
    : 0;
  const uploadedPhotoCount = Math.max(Number(photosDetected) || 0, documentPhotoCount);

  const isSkipped =
    result.kind === "skipped" ||
    result.status === "SKIPPED" ||
    result.state === "skipped";

  const docsWithExtracted = (Array.isArray(documents) ? documents : []).filter(
    (d) => d?.extractedData && typeof d.extractedData === "object"
  );

  if (isSkipped) {
    return (
      <Callout tone="info">
        <strong className="font-semibold text-purple-100">
          Document &amp; image consistency skipped.
        </strong>
        <p className="text-purple-200">
          {uploadedPhotoCount === 1
            ? "Only one image was uploaded, so there was no second image to compare against. Photo-to-photo consistency was skipped."
            : result.skipReason || result.message || "There was not enough eligible evidence to compare."}
        </p>
        {(totalFiles !== undefined || photosDetected !== undefined) && (
          <p className="text-sm text-purple-300">
            {totalFiles !== undefined && `${totalFiles} file${totalFiles === 1 ? "" : "s"} uploaded`}
            {totalFiles !== undefined && photosDetected !== undefined && "; "}
            {photosDetected !== undefined && `${photosDetected} photo${photosDetected === 1 ? "" : "s"} detected`}
            {`; ${docsAnalyzed} document${docsAnalyzed === 1 ? "" : "s"} with extracted data`}
          </p>
        )}
        {!isPipelinePlaceholder && (
          <p className="text-sm text-purple-300">
            Upload a document with extractable data to compare against your claim, or upload multiple documents/photos to compare across evidence.
          </p>
        )}
      </Callout>
    );
  }

  const flags = result.flags || [];
  const summary = result.summary;
  const isIncomplete =
    result.state === "inconclusive" ||
    result.status === "INCONCLUSIVE" ||
    result.status === "ERROR" ||
    evidenceComparison?.status === "ERROR";
  const telemetryLine = formatTelemetryLine(result);

  return (
    <div className="space-y-6">
      <KeyValueList
        items={[
          { label: "Files uploaded", value: totalFiles ?? "—" },
          { label: "Documents with extracted data", value: docsAnalyzed },
          { label: "Photos detected", value: photosDetected ?? "—" },
          { label: "Comparable fields checked", value: summary?.comparableFieldsChecked || 0 },
          ...(hasPhotoComparison
            ? [{ label: "Photos compared", value: evidenceComparison.photosCompared || 0 }]
            : []),
          { label: "Inconsistencies found", value: flags.length },
        ]}
      />

      {isIncomplete && (
        <Callout tone="warning">
          <strong className="font-semibold text-amber-100">Document &amp; image consistency check incomplete.</strong>
          <p className="text-sm text-amber-200">
            {result.message ||
              evidenceComparison?.summary ||
              "Some consistency comparisons could not be completed."}
          </p>
        </Callout>
      )}

      {flags.length === 0 ? (
        <Callout tone={isIncomplete ? "warning" : "success"}>
          <strong className={isIncomplete ? "font-semibold text-amber-100" : "font-semibold text-emerald-100"}>
            {isIncomplete ? "No mismatch was found in the completed comparisons." : "No consistency issues detected."}
          </strong>
          <p className={isIncomplete ? "text-sm text-amber-200" : "text-sm text-emerald-200"}>
            {isIncomplete
              ? "A full comparison was not completed, so this result is not a consistency pass."
              : result.message ||
                "Submitted claim fields, extracted document fields, and uploaded evidence photos appear consistent within this submission."}
          </p>
        </Callout>
      ) : (
        <Callout tone="warning">
          <strong className="font-semibold text-amber-100">
            {flags.length} inconsistency{flags.length === 1 ? "" : "ies"} detected.
          </strong>
          <p className="text-sm text-amber-200">
            Discrepancies were observed between submitted claim fields, documents, or uploaded
            photos. An analyst should inspect the items below before making any decision;
            differences can stem from extraction errors, camera angles, or lighting.
          </p>
        </Callout>
      )}

      {/* Side-by-Side Submitted Claim vs Extracted Document Fields */}
      {claim && docsWithExtracted.length > 0 && (
        <div className="border border-purple-700/40 rounded-xl p-4 bg-purple-950/30 space-y-3">
          <div className="flex items-center gap-2 flex-wrap">
            <Icon name="file" size={18} className="text-purple-300" />
            <strong className="text-sm font-semibold text-purple-100">
              Submitted Claim vs. Extracted Document Fields
            </strong>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="border-b border-purple-800/50 text-left uppercase tracking-wider text-purple-300">
                  <th className="py-2 pr-3">Field</th>
                  <th className="py-2 px-3">Submitted Claim</th>
                  {docsWithExtracted.map((doc, i) => (
                    <th key={`${doc.s3Key || doc.name}-${i}`} className="py-2 px-3">
                      {doc.originalName || doc.name || `Doc ${i + 1}`}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-purple-800/30">
                {COMPARISON_ROWS.map((row) => {
                  const submittedVal = claim[row.claimKey];
                  const extractedVals = docsWithExtracted.map(
                    (d) => d.extractedData?.[row.key]
                  );
                  const rowHasMismatch = extractedVals.some(
                    (ev) => isDifferent(row.key, submittedVal, ev)
                  );
                  return (
                    <tr
                      key={row.key}
                      className={rowHasMismatch ? "bg-amber-950/35" : ""}
                    >
                      <td className="py-2.5 pr-3 font-semibold text-purple-200">
                        {row.label}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-white">
                        {formatFieldVal(row.key, submittedVal)}
                      </td>
                      {extractedVals.map((ev, idx) => {
                        const diff = isDifferent(row.key, submittedVal, ev);
                        return (
                          <td
                            key={idx}
                            className={`py-2.5 px-3 font-mono ${
                              diff ? "text-amber-300 font-bold" : "text-purple-100"
                            }`}
                          >
                            {formatFieldVal(row.key, ev)}
                            {diff && (
                              <span className="ml-1.5 px-1.5 py-0.5 rounded bg-amber-500/20 text-[10px] uppercase">
                                Diff
                              </span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {hasPhotoComparison && (
        <div className="border border-purple-700/40 rounded-xl p-4 bg-purple-950/30 space-y-3">
          <div className="flex items-center gap-2 flex-wrap">
            <Icon name="image" size={18} className="text-purple-300" />
            <strong className="text-sm font-semibold text-purple-100">
              Cross-Evidence Photo Comparison
            </strong>
            <span className="ml-auto text-xs font-mono bg-black/25 px-2 py-0.5 rounded border border-white/10 text-purple-200">
              {evidenceComparison.verdict || evidenceComparison.status}
            </span>
          </div>
          <p className="text-sm text-purple-200">{evidenceComparison.summary}</p>
          {Array.isArray(evidenceComparison.observations) &&
            evidenceComparison.observations.length > 0 && (
              <ul className="space-y-2 pt-1">
                {evidenceComparison.observations.map((obs, i) => (
                  <li key={`${obs.fileName}-${i}`} className="text-xs text-purple-200">
                    <strong className="text-white">{obs.fileName}</strong>
                    {obs.verdict ? ` (${obs.verdict})` : ""}: {obs.detail}
                  </li>
                ))}
              </ul>
            )}
        </div>
      )}

      {flags.length > 0 && (
        <div className="space-y-4">
          {flags.map((flag, idx) => {
            const tone = FLAG_TONE[flag.code] || "warning";
            const entries = Object.entries(flag.values || {});
            const bgColor = tone === "danger" ? "bg-red-950/30" : "bg-amber-950/30";
            const borderColor = tone === "danger" ? "border-red-700/40" : "border-amber-700/40";
            const textColor = tone === "danger" ? "text-red-200" : "text-amber-200";

            return (
              <div
                key={`${flag.code}-${idx}`}
                className={`border ${borderColor} rounded-xl p-4 ${bgColor} space-y-3`}
              >
                <div className="flex items-center gap-2 flex-wrap">
                  <Icon
                    name="alert"
                    size={18}
                    className={tone === "danger" ? "text-red-400" : "text-amber-400"}
                  />
                  <strong className={`text-sm font-semibold ${textColor}`}>{flag.label}</strong>
                  <code className="ml-auto text-xs font-mono bg-black/20 px-2 py-0.5 rounded border border-white/10">
                    {flag.code}
                  </code>
                </div>
                <p className={`text-sm ${textColor}`}>{flag.message}</p>
                {entries.length > 0 && (
                  <dl className="space-y-2 mt-3">
                    {entries.map(([fileName, value]) => (
                      <div
                        key={fileName}
                        className="grid grid-cols-[minmax(120px,40%),minmax(0,1fr)] gap-3 py-2 border-b border-white/5 last:border-0"
                      >
                        <dt
                          className="text-xs text-purple-400 overflow-hidden text-ellipsis whitespace-nowrap"
                          title={fileName}
                        >
                          {fileName}
                        </dt>
                        <dd className="text-sm font-semibold text-white">{value}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
            );
          })}
        </div>
      )}

      {telemetryLine && (
        <p className="text-xs font-mono text-purple-400">
          {telemetryLine}
        </p>
      )}

      <p className="text-xs text-purple-400 leading-relaxed">
        Document and image comparisons are screening signals for adjuster review, not
        proof of fraud.
      </p>
    </div>
  );
}