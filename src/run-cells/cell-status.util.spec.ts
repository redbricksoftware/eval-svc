import { EvalRunCellStatusENUM } from '@redbricksoftware/eval-svc-shared-dto/enums/eval-run-cell-status.enum';
import {
  TERMINAL_CELL_STATUSES,
  NON_TERMINAL_CELL_STATUSES,
  isTerminalCellStatus,
} from './cell-status.util.js';

describe('cell status sets', () => {
  it('treats SKIPPED as terminal (CostGuard-drained cells must not hang a run)', () => {
    expect(TERMINAL_CELL_STATUSES).toContain(EvalRunCellStatusENUM.SKIPPED);
    expect(isTerminalCellStatus(EvalRunCellStatusENUM.SKIPPED)).toBe(true);
  });

  it('treats PENDING/RUNNING as the only non-terminal statuses', () => {
    expect([...NON_TERMINAL_CELL_STATUSES].sort()).toEqual(
      [EvalRunCellStatusENUM.PENDING, EvalRunCellStatusENUM.RUNNING].sort(),
    );
  });

  // The whole point of deriving one set from the other: a status added to the
  // enum without being classified here still lands in exactly one set, so no
  // gate can silently ignore it.
  it('partitions every enum member exactly once', () => {
    const all = Object.values(EvalRunCellStatusENUM);
    const union = [...TERMINAL_CELL_STATUSES, ...NON_TERMINAL_CELL_STATUSES];
    expect(union.sort()).toEqual([...all].sort());
    expect(new Set(union).size).toBe(all.length);
  });
});
