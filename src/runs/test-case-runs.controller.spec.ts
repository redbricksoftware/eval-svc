import { Test } from '@nestjs/testing';
import { TestCaseRunsController } from './test-case-runs.controller.js';
import { RunsService } from './runs.service.js';

// Minimal mock — only createForTestCase is exercised here.
type MockedRunsService = Record<'createForTestCase', jest.Mock>;

/**
 * ASMISC-18-evalsvc: svc no longer forwards the browser Cookie to eval-svc;
 * it now sends the caller identity in `X-Kf-User-Id`. NestJS lowercases every
 * header key, so controllers bind to `x-kf-user-id`.
 *
 * These tests verify that `POST /:id/run` reads the user id from
 * `x-kf-user-id` (matching svc's `X-Kf-User-Id`) and forwards the validated
 * UUID to the service layer.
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
});
