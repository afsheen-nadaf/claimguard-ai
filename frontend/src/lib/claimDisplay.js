export function getOriginalFileName(doc) {
  if (!doc || typeof doc !== "object") return null;

  const explicit =
    doc.originalName ||
    doc.fileName ||
    doc.uploadName ||
    doc.clientName ||
    null;
  if (typeof explicit === "string" && explicit.trim()) {
    return explicit.trim();
  }

  const s3Key = doc.s3Key || doc.key || "";
  const s3Basename = s3Key ? s3Key.split("/").pop() : "";
  if (typeof doc.name === "string" && doc.name.trim() && doc.name.trim() !== s3Basename) {
    return doc.name.trim();
  }

  return null;
}

export function getStoredFileName(doc) {
  const s3Key = doc?.s3Key || doc?.key || "";
  if (s3Key) return s3Key.split("/").pop();
  return doc?.name || "File";
}

export function resolveClaimLocation(claim, recordOrEvidence) {
  if (claim?.location && String(claim.location).trim()) {
    return String(claim.location).trim();
  }

  const docs = Array.isArray(recordOrEvidence?.documents) ? recordOrEvidence.documents : [];
  for (const doc of docs) {
    const loc = doc?.extractedData?.incidentLocation;
    if (typeof loc === "string" && loc.trim()) {
      return loc.trim();
    }
  }

  const evidenceRaw =
    recordOrEvidence?.evidenceResults
      ? recordOrEvidence
      : recordOrEvidence?.checks?.evidence?.raw || null;
  const items = Array.isArray(evidenceRaw?.evidenceResults)
    ? evidenceRaw.evidenceResults
    : [];
  for (const item of items) {
    const text = `${item?.detectedContent || ""} ${item?.relevanceExplanation || ""}`;
    const match = text.match(/\b([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+)*,\s*Karnataka)\b/);
    if (match) return match[1];
  }

  return "—";
}