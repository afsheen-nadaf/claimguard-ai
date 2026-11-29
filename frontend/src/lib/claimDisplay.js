const GENERIC_PLACEHOLDER_BASENAMES = new Set([
  "document.pdf",
  "file.pdf",
  "upload.pdf",
  "image.jpg",
  "image.jpeg",
  "image.png",
  "photo.jpg",
  "photo.jpeg",
  "photo.png",
]);

const LOCATION_OBJECT_KEYS = [
  "label",
  "name",
  "formattedAddress",
  "formatted_address",
  "address",
  "description",
  "location",
  "incidentLocation",
  "city",
];

function extractLocationString(value, seen = new Set()) {
  if (value == null) return "";

  if (typeof value === "string") {
    return value.trim();
  }

  if (typeof value === "object") {
    if (seen.has(value)) return "";
    seen.add(value);

    for (const key of LOCATION_OBJECT_KEYS) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        const found = extractLocationString(value[key], seen);
        if (found) return found;
      }
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        const found = extractLocationString(item, seen);
        if (found) return found;
      }
    }
  }

  return "";
}

export function getStoredFileName(doc) {
  if (!doc || typeof doc !== "object") return "Uploaded file";
  const key = doc.s3Key || doc.key || "";
  if (key) {
    const parts = key.split("/");
    const last = parts[parts.length - 1];
    if (last) return last;
  }
  return doc.name || doc.fileName || "Uploaded file";
}

export function getOriginalFileName(doc) {
  if (!doc || typeof doc !== "object") return null;
  const storedName = getStoredFileName(doc);
  const candidates = [
    doc.originalName,
    doc.fileName,
    doc.uploadName,
    doc.clientName,
    doc.name,
  ];
  for (const cand of candidates) {
    if (typeof cand !== "string") continue;
    const trimmed = cand.trim();
    if (!trimmed) continue;
    if (trimmed === storedName) continue;
    if (GENERIC_PLACEHOLDER_BASENAMES.has(trimmed.toLowerCase())) continue;
    return trimmed;
  }
  return null;
}

function cleanLocationMatch(rawMatch) {
  if (typeof rawMatch !== "string") return "";
  return rawMatch
    .replace(
      /\b(?:for\s+(?:a|an|the)|during|in\s+which|where|with|that|it\s+includes|the\s+total|and\s+(?:a|an|the)\s+(?:rear|front|side|vehicle|car|bike|auto|collision|accident))\b.*$/i,
      ""
    )
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.,;]+$/, "");
}

function extractLocationFromText(text) {
  if (typeof text !== "string" || !text.trim()) return "";

  const patterns = [
    // Full location including landmark/street/junction/signal + any comma-separated city/state/country segments
    /\b(?:at|near|on|along|in)\s+([A-Z][A-Za-z0-9\s.'-]*(?:Junction|Signal|Road|Street|Marg|Circle|Layout|Nagar|Cross|Highway|Flyover|Bridge|Square|Area|Sector|Phase\s*\d+)(?:\s*,\s*[A-Za-z0-9\s.'-]+)*)(?=\s*(?:\.\s+[A-Z]|\.$|$))/,
    // Fallback without requiring sentence boundary after commas
    /\b(?:at|near|on|along|in)\s+([A-Z][A-Za-z0-9\s.'-]*(?:Junction|Signal|Road|Street|Marg|Circle|Layout|Nagar|Cross|Highway|Flyover|Bridge|Square|Area|Sector|Phase\s*\d+)(?:\s*,\s*[A-Za-z0-9\s.'-]+){0,5})/,
    // City + optional state/country tail
    /\b([A-Z][A-Za-z0-9\s.'-]{1,40}?(?:\s*,\s*(?:Bengaluru|Bangalore|Mumbai|Delhi|New Delhi|Chennai|Hyderabad|Pune|Kolkata|Ahmedabad|Jaipur|Surat|Gurugram|Gurgaon|Noida|Kochi|Chandigarh|Indore|Bhopal|Nagpur|Coimbatore|Lucknow|Visakhapatnam|Vadodara))(?:\s*,\s*[A-Za-z\s'-]{2,30}){0,2})/,
    // Standalone city fallback
    /\b(Bengaluru|Bangalore|Mumbai|Delhi|New Delhi|Chennai|Hyderabad|Pune|Kolkata|Ahmedabad|Jaipur|Surat|Gurugram|Gurgaon|Noida|Kochi|Chandigarh|Indore|Bhopal|Nagpur|Coimbatore|Lucknow|Visakhapatnam|Vadodara)\b/,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) {
      const cleaned = cleanLocationMatch(match[1]);
      if (cleaned) return cleaned;
    }
  }
  return "";
}

export function resolveClaimLocation(claim = {}, record = {}) {
  const directCandidates = [
    claim?.location,
    claim?.incidentLocation,
    claim?.accidentLocation,
    claim?.city,
    claim?.locationName,
    record?.location,
    record?.incidentLocation,
  ];

  for (const cand of directCandidates) {
    const extracted = extractLocationString(cand);
    if (extracted) {
      return extracted;
    }
  }

  const docs = Array.isArray(record?.documents) ? record.documents : [];
  for (const doc of docs) {
    const ext = doc?.extractedData;
    if (!ext || typeof ext !== "object") continue;
    for (const key of ["incidentLocation", "location", "accidentLocation", "city"]) {
      const extracted = extractLocationString(ext[key]);
      if (extracted) {
        return extracted;
      }
    }
  }

  const evRaw =
    record?.checks?.evidence?.raw ||
    record?.screeningResults?.evidence?.check?.raw ||
    {};
  const evList = Array.isArray(evRaw?.evidenceResults) ? evRaw.evidenceResults : [];
  for (const ev of evList) {
    for (const field of ["detectedContent", "relevanceExplanation"]) {
      const found = extractLocationFromText(ev?.[field]);
      if (found) return found;
    }
  }

  return "—";
}