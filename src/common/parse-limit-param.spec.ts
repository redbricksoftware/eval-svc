import { BadRequestException } from '@nestjs/common';
import { parseLimitParam } from './parse-limit-param.js';

describe('parseLimitParam (EVALSVC-BUG-015 / SEC-013)', () => {
  it('returns undefined for an absent or empty param', () => {
    expect(parseLimitParam(undefined)).toBeUndefined();
    expect(parseLimitParam('')).toBeUndefined();
  });

  it('parses a valid integer', () => {
    expect(parseLimitParam('50')).toBe(50);
    expect(parseLimitParam('1')).toBe(1);
  });

  it('400s a non-numeric limit rather than yielding NaN', () => {
    expect(() => parseLimitParam('abc')).toThrow(BadRequestException);
    expect(() => parseLimitParam('abc')).toThrow(/invalid limit/);
  });

  it('400s a non-integer limit', () => {
    expect(() => parseLimitParam('1.5')).toThrow(BadRequestException);
  });
});
