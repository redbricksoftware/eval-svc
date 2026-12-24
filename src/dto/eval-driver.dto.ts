import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class EvalToolCallDTO {
  @ApiProperty({ description: 'Tool name the LLM called' })
  name!: string;

  @ApiProperty({
    description: 'Arguments object the LLM passed',
    type: 'object',
    additionalProperties: true,
  })
  args!: Record<string, unknown>;

  @ApiPropertyOptional({
    description:
      'True when the model emitted tool args that were unparseable JSON or a non-object (distinct from "no args" → empty object). Lets the harness flag a malformed call instead of scoring it as empty-args.',
  })
  malformed?: boolean;
}

export class EvalDriverTokensDTO {
  @ApiProperty({ description: 'Input / prompt tokens' })
  in!: number;

  @ApiProperty({ description: 'Output / completion tokens' })
  out!: number;

  @ApiPropertyOptional({
    description: 'Cached tokens (Anthropic / OpenAI prompt caching)',
  })
  cached?: number;
}

export class EvalDriverResultDTO {
  @ApiProperty({
    description: 'Provider raw response (for debug-without-rerun)',
    type: 'object',
    additionalProperties: true,
  })
  rawResponse!: unknown;

  @ApiProperty({ type: [EvalToolCallDTO] })
  toolCalls!: EvalToolCallDTO[];

  @ApiProperty({
    nullable: true,
    description:
      'Free-text the model emitted alongside (or instead of) a tool call',
  })
  textContent!: string | null;

  @ApiProperty({ type: EvalDriverTokensDTO })
  tokens!: EvalDriverTokensDTO;

  @ApiProperty({ description: 'Wall-clock duration of the provider call, ms' })
  latencyMs!: number;
}
