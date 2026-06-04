import { BadRequestException } from '@nestjs/common';
import { UserIdHeaderPipe } from './user-id-header.pipe.js';

describe('UserIdHeaderPipe — reads X-Kf-User-Id (ASMISC-18-evalsvc)', () => {
  const pipe = new UserIdHeaderPipe();

  it('returns null for an undefined header (anonymous / no user context)', () => {
    expect(pipe.transform(undefined)).toBeNull();
  });

  it('returns null for an empty-string header', () => {
    expect(pipe.transform('')).toBeNull();
  });

  it('returns a valid UUID v4 as-is', () => {
    const id = '550e8400-e29b-41d4-a716-446655440000';
    expect(pipe.transform(id)).toBe(id);
  });

  it('returns a valid UUID v7 (time-ordered) as-is', () => {
    // UUID v7 format: time-ordered, version nibble = 7
    const id = '018f6e9a-6d72-7000-9b6f-4e8f3b5c1234';
    expect(pipe.transform(id)).toBe(id);
  });

  it('throws 400 BadRequestException for a non-UUID non-empty value', () => {
    expect(() => pipe.transform('not-a-uuid')).toThrow(BadRequestException);
    expect(() => pipe.transform('not-a-uuid')).toThrow(
      'X-Kf-User-Id must be a valid UUID',
    );
  });

  it('throws 400 BadRequestException for a truncated UUID', () => {
    expect(() => pipe.transform('550e8400-e29b-41d4')).toThrow(
      BadRequestException,
    );
  });

  it('throws 400 BadRequestException for arbitrary SQL injection attempt', () => {
    expect(() => pipe.transform("'; DROP TABLE users;--")).toThrow(
      BadRequestException,
    );
  });
});
