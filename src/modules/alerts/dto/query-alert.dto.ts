import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsInt,
  IsOptional,
  Matches,
  Min,
} from 'class-validator';

const CANONICAL_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class QueryAlertDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number = 20;

  @IsOptional()
  @Matches(CANONICAL_UUID_REGEX, { message: 'pondId must be a UUID' })
  pondId?: string;

  @IsOptional()
  @Matches(CANONICAL_UUID_REGEX, { message: 'deviceId must be a UUID' })
  deviceId?: string;

  @IsOptional()
  @Transform(({ obj, key }) => {
    // Read raw input before enableImplicitConversion coerces "false" to true.
    const raw = (obj as Record<string, unknown> | undefined)?.[key];
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (raw === true || raw === 'true' || raw === '1') return true;
    if (raw === false || raw === 'false' || raw === '0') return false;
    return raw;
  })
  @IsBoolean()
  isResolved?: boolean;

  @IsOptional()
  @IsDateString()
  startDate?: string;

  @IsOptional()
  @IsDateString()
  endDate?: string;
}
