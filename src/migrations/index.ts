// Explicit, ordered migration list. Under ESM (`type: module`) the previous
// `__dirname + '/migrations/*.{ts,js}'` glob in data-source.ts breaks (`__dirname`
// is undefined and directory globbing is unreliable across the ts/js build split).
// Listing the classes explicitly — ascending by timestamp — mirrors the runner's
// explicit-entity-array pattern and removes the last filesystem-introspection point.
import { EvalTablesV21779460088014 } from './1779460088014-eval-tables-v2.js';
import { EvalSettings1779484800000 } from './1779484800000-eval-settings.js';
import { RunCellsUnique1779500000000 } from './1779500000000-run-cells-unique.js';
import { EncryptApiKeys1779600000000 } from './1779600000000-encrypt-api-keys.js';
import { TextEvalTypes1779700000000 } from './1779700000000-text-eval-types.js';
import { RunsCreatedAtIndex1779800000000 } from './1779800000000-runs-createdAt-index.js';
import { EvalEnumGaps1779900000000 } from './1779900000000-eval-enum-gaps.js';
import { CurrentModels1779910000000 } from './1779910000000-current-models.js';
import { ReconcilerPartialIndexes1779920000000 } from './1779920000000-reconciler-partial-indexes.js';
import { OutputContractFields1779930000000 } from './1779930000000-output-contract-fields.js';
import { TestCaseJudgeOverride1779940000000 } from './1779940000000-test-case-judge-override.js';
import { TestCaseTriggers1779950000000 } from './1779950000000-test-case-triggers.js';
import { EvalAttachments1779960000000 } from './1779960000000-eval-attachments.js';
import { EvalApiKeys1779970000000 } from './1779970000000-eval-api-keys.js';

export const MIGRATIONS = [
  EvalTablesV21779460088014,
  EvalSettings1779484800000,
  RunCellsUnique1779500000000,
  EncryptApiKeys1779600000000,
  TextEvalTypes1779700000000,
  RunsCreatedAtIndex1779800000000,
  EvalEnumGaps1779900000000,
  CurrentModels1779910000000,
  ReconcilerPartialIndexes1779920000000,
  OutputContractFields1779930000000,
  TestCaseJudgeOverride1779940000000,
  TestCaseTriggers1779950000000,
  EvalAttachments1779960000000,
  EvalApiKeys1779970000000,
];
