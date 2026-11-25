// DTO chỉ cho operator nội bộ điều khiển batch nhỏ; filter do client không được đưa vào index worker.

import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

export class CatalogImageBackfillDto {
    @IsOptional()
    @IsUUID()
    afterProductId?: string;

    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @Min(1)
    @Max(25)
    limit = 25;
}
