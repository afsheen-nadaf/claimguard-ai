import { useCallback, useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import {
  extractDocument,
  fetchClaimHistory,
  persistScreeningResult,
  submitClaim,
  waitForPipeline,
} from "../api/claims";
import { CHECKS } from "../lib/checks";
import { CHECK_ORDER } from "../lib/screening";
import { getOriginalFileName, getStoredFileName } from "../lib/claimDisplay";

const STORAGE_KEY = "claimguard_screenings";
const PAGE_SIZE = 50;
// Default to backend Step Functions pipeline unless explicitly disabled.
const USE_PIPELINE = import.meta.env.VITE_USE_PIPELINE !== "false";
// Everything except browser-only document & image consistency runs in the pipeline.
const PIPELINE_KEYS = CHECK_ORDER.filter((key) => key !== "consistency");

function storageKey(userId) {
  return `${STORAGE_KEY}:${userId}`;
}

function loadFromStorage(userId) {
  try {
    const stored = localStorage.getItem(storageKey(userId));
    if (!stored) return [];
    const records = JSON.parse(stored);
    if (Array.isArray(records)) return records;
    console.error("[useScreenings] Stored claim history is not an array.");
  } catch (error) {
    console.error("[useScreenings] Could not load claim history from storage:", error);
  }
  return [];
}

function saveToStorage(userId, records) {
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(records));
  } catch (error) {
    console.error("[useScreenings] Could not save claim history to storage:", error);
  }
}

function normalizeDocumentRecord(doc, fallbackDoc = null) {
  const merged = { ...(fallbackDoc || {}), ...(doc || {}) };
  const s3Key = merged.s3Key || merged.key || "";
  const storedName = getStoredFileName({ ...merged, s3Key });
  const originalName = getOriginalFileName({ ...merged, s3Key });
  const extractedData =
    merged.extractedData && typeof merged.extractedData === "object"
      ? merged.extractedData
      : fallbackDoc?.extractedData && typeof fallbackDoc.extractedData === "object"
        ? fallbackDoc.extractedData
        : merged.extractedData ?? fallbackDoc?.extractedData ?? null;

  return {
    ...merged,
    s3Key,
    type: merged.type || merged.contentType || "",
    originalName: originalName || null,
    name: originalName || merged.name || storedName,
    extractedData,
  };
}

function mapCloudClaim(claim, role) {
  const savedResults = claim.screeningResults || {};
  const pipelineComplete = claim.screeningStatus === "COMPLETE";
  const isActivelyRunning = claim.screeningStatus === "RUNNING";
  const checks = Object.fromEntries(
    CHECK_ORDER.map((key) => {
      const saved = savedResults[key];
      let check = saved?.check
        ? { ...saved.check, persistenceSource: saved.source }
        : key === "consistency" && pipelineComplete
          ? {
              status: "done",
              raw: { skipped: true, reason: "BROWSER_ONLY" },
              result: {
                state: "skipped",
                kind: "skipped",
                skipped: true,
                skipReason: "Not run in background pipeline",
                label: "Not run in background pipeline",
                message: "Document & image consistency runs during interactive claim submission.",
              },
              error: null,
            }
          : {
              status: isActivelyRunning ? "running" : "unavailable",
              raw: null,
              result: null,
              error: null,
            };

      if (check.status === "done" && check.raw && !check.result) {
        try {
          check = { ...check, result: CHECKS[key].interpret(check.raw) };
        } catch (error) {
          console.error(`[useScreenings] Could not interpret saved ${key} result:`, error);
          check = { ...check, status: "error", error: "Saved result could not be displayed." };
        }
      }
      if (key === "duplicate" && role === "adjuster" && saved?.check) {
        const raw = {
          ...(saved.check.raw || {}),
          matches: claim.duplicateMatches || [],
          matchCount: claim.duplicateMatchCount || 0,
          imageMatches: claim.duplicateImageMatches || [],
          imageMatchCount: claim.duplicateImageMatchCount || 0,
        };
        check = {
          ...check,
          raw,
          result: CHECKS.duplicate.interpret(raw),
        };
      }
      return [key, check];
    })
  );
  const claimIdTime = claim.claimId?.match(/-(\d{13})(?:-|$)/)?.[1];
  const submittedAt =
    Date.parse(claim.createdAt || "") ||
    (claimIdTime ? Number(claimIdTime) : Date.parse(claim.incidentDate || "")) ||
    Date.now();
  return {
    id: claim.claimId,
    submittedAt,
    screeningStatus: claim.screeningStatus || "UNAVAILABLE",
    aiAssessment: claim.aiAssessment || null,
    runMetrics: claim.runMetrics || null,
    claim: {
      claimantName: claim.claimantName || "",
      policyNumber: claim.policyNumber || "",
      claimType: claim.claimType || "General",
      incidentDate: claim.incidentDate || "",
      location: claim.location || "",
      claimAmountINR: claim.claimAmountINR,
    },
    documents: Array.isArray(claim.documents)
      ? claim.documents.map((doc) => normalizeDocumentRecord(doc))
      : [],
    checks,
    cloudRecord: true,
  };
}

function mergeChecks(existingChecks = {}, incomingChecks = {}) {
  const merged = { ...existingChecks };
  for (const key of CHECK_ORDER) {
    const existing = existingChecks[key];
    const incoming = incomingChecks[key];
    if (!incoming) continue;

    if (
      incoming.status === "unavailable" &&
      existing &&
      ["running", "pending", "done", "error"].includes(existing.status)
    ) {
      continue;
    }

    if (
      key === "consistency" &&
      existing &&
      ["running", "done", "error"].includes(existing.status) &&
      !existing?.raw?.skipped
    ) {
      continue;
    }

    merged[key] = incoming;
  }
  return merged;
}

function mergeDocuments(existingDocs = [], incomingDocs = []) {
  if (!incomingDocs.length) return existingDocs;
  const existingByKey = new Map(
    existingDocs
      .map((d) => [d.s3Key || d.key || d.name, d])
      .filter(([k]) => Boolean(k))
  );
  return incomingDocs.map((doc) => {
    const key = doc.s3Key || doc.key || doc.name;
    const prev = key ? existingByKey.get(key) : null;
    return normalizeDocumentRecord(doc, prev);
  });
}

function mergeRecords(current, incoming) {
  const byId = new Map(current.map((record) => [record.id, record]));
  for (const record of incoming) {
    const existing = byId.get(record.id);
    if (!existing) {
      byId.set(record.id, record);
    } else {
      byId.set(record.id, {
        ...existing,
        ...record,
        screeningStatus:
          record.screeningStatus && record.screeningStatus !== "UNAVAILABLE"
            ? record.screeningStatus
            : existing.screeningStatus,
        aiAssessment: record.aiAssessment || existing.aiAssessment || null,
        runMetrics: record.runMetrics || existing.runMetrics || null,
        claim: {
          ...existing.claim,
          ...record.claim,
          claimantName: record.claim?.claimantName || existing.claim?.claimantName || "",
          location: record.claim?.location || existing.claim?.location || "",
        },
        documents: mergeDocuments(existing.documents, record.documents),
        checks: mergeChecks(existing.checks, record.checks),
      });
    }
  }
  return [...byId.values()].sort((a, b) => b.submittedAt - a.submittedAt);
}

export function useScreenings(userId, role) {
  const [recordsByUser, setRecordsByUser] = useState(() =>
    userId ? { [userId]: loadFromStorage(userId) } : {}
  );
  const records = userId
    ? Object.prototype.hasOwnProperty.call(recordsByUser, userId)
      ? recordsByUser[userId]
      : loadFromStorage(userId)
    : [];
  const recordsRef = useRef(records);
  recordsRef.current = records;

  const setRecords = useCallback(
    (update) => {
      if (!userId) return;
      setRecordsByUser((current) => {
        const previous = Object.prototype.hasOwnProperty.call(current, userId)
          ? current[userId]
          : loadFromStorage(userId);
        const next = typeof update === "function" ? update(previous) : update;
        return { ...current, [userId]: next };
      });
    },
    [userId]
  );
  const [fetchedUsers, setFetchedUsers] = useState(() => new Set());
  const awsFetched = Boolean(userId && fetchedUsers.has(userId));
  const setAwsFetched = useCallback(
    (fetched) => {
      if (!userId) return;
      setFetchedUsers((current) => {
        const next = new Set(current);
        if (fetched) next.add(userId);
        else next.delete(userId);
        return next;
      });
    },
    [userId]
  );
  const [cursorsByUser, setCursorsByUser] = useState({});
  const nextCursor = userId ? cursorsByUser[userId] || null : null;
  const setNextCursor = useCallback(
    (cursor) => {
      if (!userId) return;
      setCursorsByUser((current) => ({ ...current, [userId]: cursor }));
    },
    [userId]
  );
  const [loadingMoreByUser, setLoadingMoreByUser] = useState({});
  const isLoadingMore = Boolean(userId && loadingMoreByUser[userId]);
  const setIsLoadingMore = useCallback(
    (loading) => {
      if (!userId) return;
      setLoadingMoreByUser((current) => ({ ...current, [userId]: loading }));
    },
    [userId]
  );
  const inflight = useRef(new Set());

  useEffect(() => {
    if (!userId || !Object.prototype.hasOwnProperty.call(recordsByUser, userId)) return;
    saveToStorage(userId, recordsByUser[userId]);
  }, [recordsByUser, userId]);

  const applyPage = useCallback(
    (result) => {
      setRecords((current) =>
        mergeRecords(current, (result.claims || []).map((claim) => mapCloudClaim(claim, role)))
      );
      setNextCursor(result.nextCursor || null);
      return result;
    },
    [role, setNextCursor, setRecords]
  );

  const loadPage = useCallback(
    async (cursor = null) =>
      applyPage(await fetchClaimHistory(PAGE_SIZE, cursor)),
    [applyPage]
  );

  useEffect(() => {
    if (!userId || awsFetched) return;
    let active = true;
    fetchClaimHistory(PAGE_SIZE)
      .then((result) => {
        if (active) applyPage(result);
      })
      .catch((error) => {
        console.error("[useScreenings] Failed to fetch claim history:", error);
        toast.error(`Could not load claim history: ${error.message}`);
      })
      .finally(() => {
        if (active) setAwsFetched(true);
      });
    return () => {
      active = false;
    };
  }, [applyPage, awsFetched, setAwsFetched, userId]);

  const loadClaim = useCallback(
    async (claimId) => {
      const result = await fetchClaimHistory(1, null, claimId);
      const record = (result.claims || []).map((claim) => mapCloudClaim(claim, role))[0];
      if (record) setRecords((current) => mergeRecords(current, [record]));
      return record || null;
    },
    [role, setRecords]
  );

  const hasRunningClaims = records.some(
    (r) =>
      r.cloudRecord &&
      r.screeningStatus === "RUNNING" &&
      Date.now() - r.submittedAt < 15 * 60 * 1000
  );

  useEffect(() => {
    if (!userId || !hasRunningClaims) return;
    const interval = setInterval(() => {
      fetchClaimHistory(PAGE_SIZE)
        .then((result) => applyPage(result))
        .catch(() => {});
    }, 4000);
    return () => clearInterval(interval);
  }, [applyPage, hasRunningClaims, userId]);

  const loadMore = useCallback(async () => {
    if (!nextCursor || isLoadingMore) return;
    setIsLoadingMore(true);
    try {
      await loadPage(nextCursor);
    } catch (error) {
      console.error("[useScreenings] Could not load the next history page:", error);
      toast.error(`Could not load more claims: ${error.message}`);
    } finally {
      setIsLoadingMore(false);
    }
  }, [isLoadingMore, loadPage, nextCursor, setIsLoadingMore]);

  const refreshClaim = useCallback(
    async (claimId) => {
      const result = await fetchClaimHistory(1, null, claimId);
      const cloud = (result.claims || []).map((claim) => mapCloudClaim(claim, role))[0];
      if (!cloud) throw new Error("Screening finished, but its results could not be loaded.");
      setRecords((current) => mergeRecords(current, [cloud]));
    },
    [role, setRecords]
  );

  const patchCheck = useCallback((id, key, patch) => {
    setRecords((current) =>
      current.map((record) =>
        record.id === id
          ? {
              ...record,
              checks: {
                ...record.checks,
                [key]: {
                  ...record.checks[key],
                  ...patch,
                },
              },
            }
          : record
      )
    );
  }, [setRecords]);

  const runCheck = useCallback(
    async (id, key, claim, documents = []) => {
      const token = `${id}:${key}`;
      if (inflight.current.has(token)) return;
      inflight.current.add(token);
      patchCheck(id, key, { status: "running", raw: null, error: null });

      try {
        let effectiveDocs = documents;
        if (key === "consistency" && Array.isArray(documents)) {
          effectiveDocs = await Promise.all(
            documents.map(async (doc) => {
              const isPdf =
                doc?.type === "application/pdf" ||
                doc?.contentType === "application/pdf" ||
                String(doc?.name || doc?.s3Key || "").toLowerCase().endsWith(".pdf");
              const docKey = doc?.s3Key || doc?.key;
              if (isPdf && docKey && !doc.extractedData) {
                try {
                  const ext = await extractDocument(docKey, "application/pdf");
                  if (ext?.extractedData) {
                    return { ...doc, extractedData: ext.extractedData };
                  }
                } catch (e) {
                  console.warn("[useScreenings] Could not extract PDF for consistency:", e);
                }
              }
              return doc;
            })
          );
        }

        const raw = await CHECKS[key].run(id, claim, effectiveDocs);
        const checkResult = {
          status: "done",
          raw,
          result: CHECKS[key].interpret(raw),
          error: null,
          finishedAt: Date.now(),
        };
        patchCheck(id, key, checkResult);
        if (role === "adjuster") {
          try {
            await persistScreeningResult(id, key, checkResult);
            patchCheck(id, key, { persistenceSource: "authenticated-client" });
          } catch (error) {
            console.error(`[useScreenings] Could not persist ${key} result:`, error);
            patchCheck(id, key, { persistenceError: error.message });
            toast.error(`${CHECKS[key].title} completed, but its result was not saved to claim history.`);
          }
        }
      } catch (error) {
        const checkResult = {
          status: "error",
          result: null,
          raw: error.body ?? null,
          error: error.message || "The check could not be completed.",
          finishedAt: Date.now(),
        };
        patchCheck(id, key, checkResult);
        if (role === "adjuster") {
          try {
            await persistScreeningResult(id, key, checkResult);
          } catch (persistError) {
            console.error(`[useScreenings] Could not persist failed ${key} result:`, persistError);
            patchCheck(id, key, { persistenceError: persistError.message });
          }
        }
      } finally {
        inflight.current.delete(token);
      }
    },
    [patchCheck, role]
  );

  // Auto-run consistency for adjusters when a recently completed claim skipped, missed, or lacked PDF extraction
  useEffect(() => {
    if (role !== "adjuster" || !awsFetched) return;
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const record of records) {
      if (record.screeningStatus !== "COMPLETE") continue;
      if (record.submittedAt && record.submittedAt < cutoff) continue;
      const c = record.checks?.consistency;
      if (!c) continue;
      const wasSkipped = c.raw?.skipped === true || c.result?.kind === "skipped";
      const neverRan = c.status === "running" && !c.raw && !c.error;
      const hasPdf = (record.documents || []).some(
        (d) =>
          d?.type === "application/pdf" ||
          String(d?.name || "").toLowerCase().endsWith(".pdf")
      );
      const missedPdfExtraction =
        c.status === "done" &&
        hasPdf &&
        Number(c.raw?.documentsAnalyzed || 0) === 0 &&
        c.persistenceSource !== "authenticated-client";

      if (wasSkipped || neverRan || missedPdfExtraction) {
        runCheck(record.id, "consistency", record.claim, record.documents || []);
      }
    }
  }, [awsFetched, records, role, runCheck]);

  const runPipeline = useCallback(
    async (claimId, claim, documents) => {
      const token = `${claimId}:pipeline`;
      if (inflight.current.has(token)) return;
      inflight.current.add(token);
      PIPELINE_KEYS.forEach((key) =>
        patchCheck(claimId, key, { status: "running", error: null })
      );
      try {
        await submitClaim(claimId, claim, documents);
        const outcome = await waitForPipeline(claimId);
        if (outcome.status !== "COMPLETE") {
          throw new Error(outcome.cause || outcome.error || "Screening did not complete.");
        }
        await refreshClaim(claimId);
        if (CHECK_ORDER.includes("consistency")) {
          const found = recordsRef.current.find((r) => r.id === claimId);
          const mergedDocs = mergeDocuments(documents, found?.documents || []);
          await runCheck(claimId, "consistency", claim, mergedDocs);
        }
      } catch (error) {
        PIPELINE_KEYS.forEach((key) =>
          patchCheck(claimId, key, {
            status: "error",
            result: null,
            error: error.message || "Screening could not be completed.",
          })
        );
        toast.error(`Screening failed: ${error.message}`);
      } finally {
        inflight.current.delete(token);
      }
    },
    [patchCheck, refreshClaim, runCheck]
  );

  const start = useCallback(
    ({ claimId, claim, documents = [] }) => {
      const checks = Object.fromEntries(
        CHECK_ORDER.map((key) => [
          key,
          { status: "running", result: null, raw: null, error: null },
        ])
      );
      setRecords((current) =>
        mergeRecords(current, [{
          id: claimId,
          submittedAt: Date.now(),
          screeningStatus: "RUNNING",
          aiAssessment: null,
          runMetrics: null,
          claim,
          documents,
          checks,
        }])
      );

      const runAllChecks = async () => {
        if (CHECK_ORDER.includes("duplicate")) {
          await runCheck(claimId, "duplicate", claim, documents);
        }
        await Promise.all(
          CHECK_ORDER.filter((key) => key !== "duplicate").map((key) =>
            runCheck(claimId, key, claim, documents)
          )
        );
      };
      if (USE_PIPELINE) runPipeline(claimId, claim, documents);
      else runAllChecks();
    },
    [runCheck, runPipeline, setRecords]
  );

  const retry = useCallback(
    (record, key) => {
      if (USE_PIPELINE && key !== "consistency") {
        toast("Pipeline checks re-run automatically. Submit a new claim to re-screen.");
        return;
      }
      return runCheck(record.id, key, record.claim, record.documents || []);
    },
    [runCheck]
  );

  return {
    records,
    start,
    retry,
    loadMore,
    hasMore: Boolean(nextCursor),
    isLoadingMore,
    loadClaim,
    isHistoryLoading: !awsFetched,
  };
}