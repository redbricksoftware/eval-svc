/**
 * Wall-clock timeout for a single cell's driver invocation. Default 60s.
 * Raise for slow Ollama boxes or large-context models via EVAL_CELL_TIMEOUT_MS.
 *
 * Used by both the production cell worker (eval-cell.worker.ts) and the
 * dry-run CellLoop (cellLoop.ts) so the two paths stay in sync.
 */
export const EVAL_CELL_TIMEOUT_MS: number = (() => {
  const raw = process.env.EVAL_CELL_TIMEOUT_MS;
  if (!raw) return 60_000;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 60_000;
})();
