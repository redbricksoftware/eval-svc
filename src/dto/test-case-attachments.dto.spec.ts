import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  EvalProviderENUM,
  EvalTypeENUM,
} from '@redbricksoftware/eval-svc-sdk/types';
import { CreateTestCaseDTO, UpdateTestCaseDTO } from './test-case.dto.js';

const validAttachment = (index = 1) => ({
  id: `01900000-0000-7000-8000-00000000000${index}`,
  sha256: String(index).repeat(64).slice(0, 64),
  mimeType: 'image/png',
  filename: `slide-${index}.png`,
});

const validCreateBase = {
  name: 'vision-case',
  systemPrompt: 'sys',
  userPrompt: 'identify specimen',
  inputData: '',
  evalType: EvalTypeENUM.JSON_EXACT,
  expectedJson: { species: 'amoeba' },
  models: [{ provider: EvalProviderENUM.OPENAI, modelId: 'gpt-4.1' }],
};

describe('test-case attachments DTO validation', () => {
  it('accepts valid attachments on create and update', async () => {
    const createDto = plainToInstance(CreateTestCaseDTO, {
      ...validCreateBase,
      attachments: [validAttachment(1), validAttachment(2)],
    });
    expect(await validate(createDto)).toHaveLength(0);

    const updateDto = plainToInstance(UpdateTestCaseDTO, {
      attachments: [validAttachment(1)],
    });
    expect(await validate(updateDto)).toHaveLength(0);
  });

  it('rejects more than 5 attachments', async () => {
    const dto = plainToInstance(CreateTestCaseDTO, {
      ...validCreateBase,
      attachments: [1, 2, 3, 4, 5, 6].map((n) => validAttachment(n)),
    });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'attachments')).toBe(true);
  });

  it('rejects invalid UUID, invalid sha256, and disallowed MIME type', async () => {
    const badUuid = plainToInstance(UpdateTestCaseDTO, {
      attachments: [{ ...validAttachment(1), id: 'not-a-uuid' }],
    });
    expect((await validate(badUuid)).length).toBeGreaterThan(0);

    const badSha = plainToInstance(UpdateTestCaseDTO, {
      attachments: [{ ...validAttachment(1), sha256: 'abc' }],
    });
    expect((await validate(badSha)).length).toBeGreaterThan(0);

    const badMime = plainToInstance(UpdateTestCaseDTO, {
      attachments: [{ ...validAttachment(1), mimeType: 'image/gif' }],
    });
    expect((await validate(badMime)).length).toBeGreaterThan(0);
  });
});
