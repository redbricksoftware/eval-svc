import { returningRows } from './returning-rows.js';

describe('returningRows', () => {
  it('unwraps the TypeORM [rows, affectedCount] UPDATE…RETURNING tuple', () => {
    // The real shape TypeORM returns for an UPDATE … RETURNING (verified against
    // a real Postgres). Reading it as a bare array is the bug this guards.
    expect(
      returningRows<{ id: string }>([[{ id: 'a' }, { id: 'b' }], 2]),
    ).toEqual([{ id: 'a' }, { id: 'b' }]);
  });

  it('returns [] for a zero-match tuple [[], 0]', () => {
    expect(returningRows([[], 0])).toEqual([]);
  });

  it('passes a bare rows array through unchanged (SELECT shape / bare mock)', () => {
    expect(returningRows<{ id: string }>([{ id: 'x' }])).toEqual([{ id: 'x' }]);
  });

  it('returns [] for an empty bare array', () => {
    expect(returningRows([])).toEqual([]);
  });

  it('returns [] for a non-array (defensive)', () => {
    expect(returningRows(undefined)).toEqual([]);
    expect(returningRows(null)).toEqual([]);
  });
});
