import { validateSync } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { EvalTypeENUM } from '@redbricksoftware/eval-svc-sdk/types';
import { CloneTestCaseDTO, CreateTestCaseDTO } from './test-case.dto.js';

describe('test-case name trim (Create + Clone parity)', () => {
  const baseCreate = {
    name: 'ok-name',
    systemPrompt: 'sys',
    userPrompt: 'user',
    inputData: 'in',
    evalType: EvalTypeENUM.JSON_EXACT,
    models: [{ provider: 'ANTHROPIC', modelId: 'claude-sonnet-4-6' }],
  };

  function nameErrors(errors: ReturnType<typeof validateSync>): boolean {
    return errors.some((e) => e.property === 'name');
  }

  it('CreateTestCaseDTO trims a whitespace-only name -> @IsNotEmpty rejects', () => {
    const dto = plainToInstance(CreateTestCaseDTO, {
      ...baseCreate,
      name: '   ',
    });
    expect(dto.name).toBe('');
    expect(nameErrors(validateSync(dto))).toBe(true);
  });

  it('CreateTestCaseDTO trims surrounding whitespace on a valid name', () => {
    const dto = plainToInstance(CreateTestCaseDTO, {
      ...baseCreate,
      name: '  My Case  ',
    });
    expect(dto.name).toBe('My Case');
    expect(nameErrors(validateSync(dto))).toBe(false);
  });

  it('CloneTestCaseDTO trims a whitespace-only name -> @IsNotEmpty rejects', () => {
    const dto = plainToInstance(CloneTestCaseDTO, { name: '   ' });
    expect(dto.name).toBe('');
    expect(nameErrors(validateSync(dto))).toBe(true);
  });

  it('both pass a non-string name through to @IsString (no transform throw)', () => {
    const create = plainToInstance(CreateTestCaseDTO, {
      ...baseCreate,
      name: 123 as unknown as string,
    });
    const clone = plainToInstance(CloneTestCaseDTO, {
      name: 123 as unknown as string,
    });
    expect(nameErrors(validateSync(create))).toBe(true);
    expect(nameErrors(validateSync(clone))).toBe(true);
  });
});
