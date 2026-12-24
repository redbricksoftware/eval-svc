import { EvalRunCellStatusENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-cell-status.enum';

/**
 * Cell statuses that are a FINAL outcome for a cell.
 *
 * Single source of truth for every terminal/non-terminal decision in the cell
 * pipeline — same pattern as TEXT_EVAL_TYPES in evaluator/eval-type.util.ts.
 * The sets used to be hand-listed at each site (the process() skip-guard, the
 * isRunTerminal count, the short-circuit UPDATE's SQL), which is how SKIPPED
 * came to be missing from all three: it is terminal by contract (migration
 * 1779900000000 added the PG enum value for CostGuard-drained cells and
 * eval-svc-ui renders a badge for it) but no gate counted it, so once CostGuard
 * ships a SKIPPED cell would leave its run RUNNING forever.
 */
export const TERMINAL_CELL_STATUSES: readonly EvalRunCellStatusENUM[] = [
  EvalRunCellStatusENUM.PASSED,
  EvalRunCellStatusENUM.FAILED,
  EvalRunCellStatusENUM.ERRORED,
  EvalRunCellStatusENUM.SKIPPED,
];

/**
 * The exact complement of TERMINAL_CELL_STATUSES, DERIVED rather than
 * hand-listed so the two can never drift: a newly added enum value counts as
 * non-terminal (still claimable by a worker) until it is explicitly listed
 * above as terminal.
 */
export const NON_TERMINAL_CELL_STATUSES: readonly EvalRunCellStatusENUM[] =
  Object.values(EvalRunCellStatusENUM).filter(
    (status) => !TERMINAL_CELL_STATUSES.includes(status),
  );

export const isTerminalCellStatus = (status: EvalRunCellStatusENUM): boolean =>
  TERMINAL_CELL_STATUSES.includes(status);
