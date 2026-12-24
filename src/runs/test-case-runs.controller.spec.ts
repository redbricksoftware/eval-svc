import { Test } from '@nestjs/testing';
import { TestCaseRunsController } from './test-case-runs.controller.js';
import { RunsService } from './runs.service.js';

// Minimal mock — only the methods the three GET/POST handlers delegate to.
type MockedRunsService = Record<
  'createForTestCase' | 'listForTestCase' | 'getLatestForTestCase',
  jest.Mock
>;

/**
 * ASMISC-18-evalsvc: svc no longer forwards the browser Cookie to eval-svc;
 * it now sends the caller identity in `X-Kf-User-Id`. NestJS lowercases every
 * header key, so controllers bind to `x-kf-user-id`.
 *
 * These tests verify that `POST /:id/run` reads the user id from
 * `x-kf-user-id` (matching svc's `X-Kf-User-Id`) and forwards the validated
 * UUID to the service layer.
 *
 * L-F2: `UserIdHeaderPipe` is now a private instance field on the controller
 * (`this.userIdPipe`) instead of a module-level singleton — NestJS's
 * `@Headers()` decorator has no pipe-application overload (unlike
 * `@Param`/`@Query`/`@Body`), so the transform still runs as an explicit
 * `this.userIdPipe.transform(rawUserId)` call in the handler body.
 */
describe('TestCaseRunsController — reads X-Kf-User-Id (ASMISC-18-evalsvc)', () => {
  let controller: TestCaseRunsController;
  let service: MockedRunsService;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      controllers: [TestCaseRunsController],
      providers: [
        {
          provide: RunsService,
          useValue: {
            createForTestCase: jest.fn(),
            listForTestCase: jest.fn(),
            getLatestForTestCase: jest.fn(),
          },
        },
      ],
    }).compile();

    controller = module.get(TestCaseRunsController);
    service = module.get<RunsService, MockedRunsService>(RunsService);
  });

  it('POST /:id/run passes the X-Kf-User-Id value to the service when a valid UUID is supplied', async () => {
    const runId = '018f1234-5678-7abc-8def-000000000099';
    const userId = '018f1234-5678-7abc-8def-000000000001';
    service.createForTestCase.mockResolvedValue({ runId });

    // NestJS normalises incoming header names to lowercase before binding them
    // to @Headers() params. The controller binds @Headers('x-kf-user-id'),
    // which matches what NestJS produces when svc sends X-Kf-User-Id.
    const result = await controller.run('test-1', userId);

    expect(service.createForTestCase).toHaveBeenCalledWith('test-1', userId);
    expect(result).toEqual({ runId });
  });

  it('POST /:id/run passes null to the service when X-Kf-User-Id is absent', async () => {
    const runId = '018f1234-5678-7abc-8def-000000000100';
    service.createForTestCase.mockResolvedValue({ runId });

    const result = await controller.run('test-2', undefined);

    expect(service.createForTestCase).toHaveBeenCalledWith('test-2', null);
    expect(result).toEqual({ runId });
  });

  describe('GET :id/runs (L-F1 coverage)', () => {
    it('parses a numeric limit and forwards it alongside the cursor', async () => {
      const page = { items: [], nextCursor: null };
      service.listForTestCase.mockResolvedValue(page);

      const result = await controller.listRuns('tc-1', '10', 'some-cursor');

      expect(service.listForTestCase).toHaveBeenCalledWith('tc-1', {
        limit: 10,
        cursor: 'some-cursor',
      });
      expect(result).toBe(page);
    });

    it('forwards undefined limit/cursor when both are absent', async () => {
      const page = { items: [], nextCursor: null };
      service.listForTestCase.mockResolvedValue(page);

      await controller.listRuns('tc-1', undefined, undefined);

      expect(service.listForTestCase).toHaveBeenCalledWith('tc-1', {
        limit: undefined,
        cursor: undefined,
      });
    });

    it('falls back cursor to undefined when the query param is an empty string', async () => {
      service.listForTestCase.mockResolvedValue({
        items: [],
        nextCursor: null,
      });

      await controller.listRuns('tc-1', undefined, '');

      expect(service.listForTestCase).toHaveBeenCalledWith(
        'tc-1',
        expect.objectContaining({ cursor: undefined }),
      );
    });

    // EVALSVC-BUG-015 / SEC-013 regression: a non-integer limit must 400
    // via parseLimitParam BEFORE reaching RunsService, not silently become
    // NaN. If listRuns ever reverted to `limit ? Number(limit) : undefined`,
    // this call would resolve instead of throwing.
    it('rejects a non-numeric limit instead of forwarding NaN', () => {
      expect(() =>
        controller.listRuns('tc-1', 'not-a-number', undefined),
      ).toThrow('invalid limit');
      expect(service.listForTestCase).not.toHaveBeenCalled();
    });
  });

  describe('GET :id/runs/latest (L-F1 coverage)', () => {
    it('returns the run DTO the service resolves', async () => {
      const run = { id: 'run-1', testCaseId: 'tc-1' };
      service.getLatestForTestCase.mockResolvedValue(run);

      const result = await controller.getLatestRun('tc-1');

      expect(service.getLatestForTestCase).toHaveBeenCalledWith('tc-1');
      expect(result).toBe(run);
    });

    // L-F3: no runs yet is a real, non-error state — the controller passes
    // the service's `null` straight through rather than throwing or
    // fabricating a placeholder.
    it('returns null when the test case has no runs yet', async () => {
      service.getLatestForTestCase.mockResolvedValue(null);

      const result = await controller.getLatestRun('tc-1');

      expect(result).toBeNull();
    });
  });
});
