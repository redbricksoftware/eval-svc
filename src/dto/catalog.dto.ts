import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  EvalProviderENUM,
  type CatalogModelDTO as SdkCatalogModelDTO,
  type CatalogProviderDTO as SdkCatalogProviderDTO,
  type CatalogResponseDTO as SdkCatalogResponseDTO,
} from '@redbricksoftware/eval-svc-sdk/types';

export class CatalogModelDTO implements SdkCatalogModelDTO {
  @ApiProperty()
  modelId!: string;

  @ApiProperty()
  label!: string;

  @ApiPropertyOptional()
  family?: string;
}

export class CatalogProviderDTO implements SdkCatalogProviderDTO {
  @ApiProperty({ enum: EvalProviderENUM })
  provider!: EvalProviderENUM;

  @ApiProperty()
  configured!: boolean;

  @ApiProperty({ type: [CatalogModelDTO] })
  models!: CatalogModelDTO[];
}

export class CatalogResponseDTO implements SdkCatalogResponseDTO {
  @ApiProperty({ type: [CatalogProviderDTO] })
  providers!: CatalogProviderDTO[];
}
