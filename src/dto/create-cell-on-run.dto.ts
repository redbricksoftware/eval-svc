import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, IsString, Length } from 'class-validator';
import {
  EvalProviderENUM,
  type CreateCellOnRunDTO as SdkCreateCellOnRunDTO,
} from '@redbricksoftware/eval-svc-sdk/types';

export class CreateCellOnRunDTO implements SdkCreateCellOnRunDTO {
  @ApiProperty({ enum: EvalProviderENUM })
  @IsEnum(EvalProviderENUM)
  provider!: EvalProviderENUM;

  @ApiProperty({ minLength: 1, maxLength: 200 })
  @IsString()
  @Length(1, 200)
  modelId!: string;
}
