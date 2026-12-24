import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, IsString, Length } from 'class-validator';
import {
  EvalProviderENUM,
  type ModelSelectionDTO as SdkModelSelectionDTO,
} from '@redbricksoftware/eval-svc-sdk/types';

export class ModelSelectionDTO implements SdkModelSelectionDTO {
  @ApiProperty({ enum: EvalProviderENUM })
  @IsEnum(EvalProviderENUM)
  provider!: EvalProviderENUM;

  @ApiProperty()
  @IsString()
  @Length(1, 200)
  modelId!: string;
}
