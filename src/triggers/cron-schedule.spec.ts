import { computeNextCronRun, validateCronExpression } from './cron-schedule.js';

describe('cron-schedule', () => {
  describe('validateCronExpression', () => {
    it.each([
      '0 * * * *',
      '0 */6 * * *',
      '0 6 * * *',
      '0 6 * * 1',
      '15,45 9-17 * * 1-5',
      '0 0 1 1 *',
      '0 12 * * 7',
    ])('accepts valid cron %s', (expr) => {
      expect(validateCronExpression(expr)).toEqual({ valid: true });
    });

    it.each([
      '',
      '0 * * *',
      '0 * * * * *',
      '60 * * * *',
      '0 24 * * *',
      '0 0 32 * *',
      '0 0 * 13 *',
      '0 0 * * 8',
      '*/0 * * * *',
      '10-5 * * * *',
      'abc * * * *',
    ])('rejects invalid cron %s', (expr) => {
      expect(validateCronExpression(expr).valid).toBe(false);
    });
  });

  describe('computeNextCronRun', () => {
    it('computes the next hourly UTC run strictly after now', () => {
      const after = new Date('2026-12-25T13:15:30.000Z');
      expect(computeNextCronRun('0 * * * *', after).toISOString()).toBe(
        '2026-12-25T14:00:00.000Z',
      );
    });

    it('advances past an exact matching minute', () => {
      const after = new Date('2026-12-25T14:00:00.000Z');
      expect(computeNextCronRun('0 * * * *', after).toISOString()).toBe(
        '2026-12-25T15:00:00.000Z',
      );
    });

    it('computes step intervals (every 6h)', () => {
      const after = new Date('2026-12-25T13:00:00.000Z');
      expect(computeNextCronRun('0 */6 * * *', after).toISOString()).toBe(
        '2026-12-25T18:00:00.000Z',
      );
    });

    it('computes weekly Monday 06:00 UTC', () => {
      // 2026-12-25 is a Friday; next Monday is 2026-12-28.
      const after = new Date('2026-12-25T12:00:00.000Z');
      expect(computeNextCronRun('0 6 * * 1', after).toISOString()).toBe(
        '2026-12-28T06:00:00.000Z',
      );
    });

    it('throws for impossible dates (Feb 31)', () => {
      expect(() =>
        computeNextCronRun('0 0 31 2 *', new Date('2026-01-01T00:00:00.000Z')),
      ).toThrow();
    });
  });
});
