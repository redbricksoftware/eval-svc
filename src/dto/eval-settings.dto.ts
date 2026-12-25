import { ApiProperty } from '@nestjs/swagger';
import {
  IsEnum,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
} from 'class-validator';
import {
  EVAL_SETTINGS_SINGLETON_ID,
  EvalProviderENUM,
  apiKeyForProvider,
  type EvalSettingsDTO as SdkEvalSettingsDTO,
  type EvalSettingsResolved,
  type TestProviderKeyDTO as SdkTestProviderKeyDTO,
  type TestProviderKeyResultDTO as SdkTestProviderKeyResultDTO,
  type UpdateEvalSettingsDTO as SdkUpdateEvalSettingsDTO,
} from '@redbricksoftware/eval-svc-sdk/types';

export {
  EVAL_SETTINGS_SINGLETON_ID,
  apiKeyForProvider,
  type EvalSettingsResolved,
};

export class EvalSettingsDTO implements SdkEvalSettingsDTO {
  @ApiProperty({ enum: EvalProviderENUM })
  judgeModelProvider!: EvalProviderENUM;

  @ApiProperty()
  judgeModelId!: string;

  @ApiProperty({
    nullable: true,
    description: 'Ollama base URL when provider=OLLAMA',
  })
  ollamaBaseUrl!: string | null;

  @ApiProperty({
    description:
      'true if an Anthropic API key is stored (value never returned)',
  })
  hasAnthropicKey!: boolean;

  @ApiProperty()
  hasOpenaiKey!: boolean;

  @ApiProperty()
  hasGeminiKey!: boolean;

  @ApiProperty()
  updatedAt!: string;
}

export class UpdateEvalSettingsDTO implements SdkUpdateEvalSettingsDTO {
  @ApiProperty({ enum: EvalProviderENUM, required: false })
  @IsOptional()
  @IsEnum(EvalProviderENUM)
  judgeModelProvider?: EvalProviderENUM;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  judgeModelId?: string;

  @ApiProperty({ required: false, nullable: true })
  @IsOptional()
  @IsString()
  @IsUrl({ protocols: ['http', 'https'], require_tld: false })
  @MaxLength(500)
  ollamaBaseUrl?: string | null;

  @ApiProperty({
    required: false,
    nullable: true,
    description: 'null clears the key; a string sets it',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  anthropicApiKey?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  openaiApiKey?: string | null;

  @ApiProperty({ required: false, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  geminiApiKey?: string | null;
}

export class TestProviderKeyDTO implements SdkTestProviderKeyDTO {
  @ApiProperty({ enum: EvalProviderENUM })
  @IsEnum(EvalProviderENUM)
  provider!: EvalProviderENUM;

  @ApiProperty({
    required: false,
    description:
      'Optional unsaved API key to test before saving; when omitted, tests the stored key',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  apiKey?: string;

  @ApiProperty({
    required: false,
    description:
      'Optional unsaved Ollama base URL to test before saving; when omitted, tests the stored URL',
  })
  @IsOptional()
  @IsString()
  @IsUrl({
    protocols: ['http', 'https'],
    require_tld: false,
    require_protocol: true,
  })
  @MaxLength(500)
  ollamaBaseUrl?: string;
}

export class TestProviderKeyResultDTO implements SdkTestProviderKeyResultDTO {
  @ApiProperty({ enum: EvalProviderENUM })
  provider!: EvalProviderENUM;

  @ApiProperty()
  ok!: boolean;

  @ApiProperty()
  latencyMs!: number;

  @ApiProperty()
  message!: string;
}
