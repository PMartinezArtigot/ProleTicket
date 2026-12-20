import { useEffect, useState } from "react";

export function useResaleCatalogue<T>(path: string) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{
    path: string;
    revision: number;
    data: T | null;
    error: string;
  } | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    let alive = true;
    const timer = window.setTimeout(() => abort.abort(), 60_000);
    void (async () => {
      try {
        const r = await fetch(path, {
          credentials: "omit",
          cache: "no-store",
          signal: abort.signal,
          headers: { Accept: "application/json" },
        });
        const body = await r.json();
        if (!r.ok)
          throw new Error(
            typeof body?.error === "string"
              ? body.error
              : "Resale catalogue unavailable",
          );
        if (alive) setResult({ path, revision, data: body as T, error: "" });
      } catch (e) {
        if (alive)
          setResult({
            path,
            revision,
            data: null,
            error: abort.signal.aborted
              ? "Request timed out. Please retry."
              : e instanceof Error
                ? e.message
                : "Resale catalogue unavailable",
          });
      } finally {
        window.clearTimeout(timer);
      }
    })();
    return () => {
      alive = false;
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [path, revision]);
  const current =
    result?.path === path && result.revision === revision ? result : null;
  return {
    data: current?.data ?? null,
    error: current?.error ?? "",
    loading: !current,
    refresh: () => setRevision((r) => r + 1),
  };
}
