// DTO nội bộ khóa vector vào model ảnh PE-Core và giới hạn Qdrant query theo hợp đồng.
import { Transform } from 'class-transformer';
import {
    ArrayMaxSize,
    ArrayMinSize,
    Equals,
    IsArray,
    IsBoolean,
    IsInt,
    IsNumber,
    IsOptional,
    IsString,
    Matches,
    Max,
    Min,
    ValidateIf,
} from 'class-validator';

export class SearchImageCandidatesDto {
    @IsString()
    @Matches(/^[a-zA-Z0-9._-]{1,100}$/)
    modelVersion: string;

    @IsString()
    @Matches(/^[a-zA-Z0-9._-]{1,100}$/)
    preprocessVersion: string;

    @IsArray()
    @ArrayMinSize(512)
    @ArrayMaxSize(512)
    @IsNumber({}, { each: true })
    vector: number[];

    // Adapter xác minh từng vector chi tiết cùng dimension và phép chuẩn hóa như vector toàn ảnh.
    @ValidateIf((_query, value) => value !== undefined)
    @IsArray()
    @ArrayMinSize(2)
    @ArrayMaxSize(2)
    detailVectors?: [number[], number[]];

    // Cặp xoay thay cho cặp vùng chi tiết, dùng cùng embedding space với toàn ảnh.
    @ValidateIf((_query, value) => value !== undefined)
    @IsArray()
    @ArrayMinSize(2)
    @ArrayMaxSize(2)
    rotationVectors?: [number[], number[]];

    // Cờ nội bộ từ ảnh quá nhỏ hoặc có dấu hiệu thiếu biên; chỉ cho phép tăng ngưỡng.
    @ValidateIf((_query, value) => value !== undefined)
    @IsBoolean()
    strongMatchRequired?: boolean;

    // Giữ literal true từ Product, tránh implicit conversion nhận nhầm chuỗi "false".
    @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key])
    @ValidateIf((_query, value) => value !== undefined)
    @Equals(true)
    focusedRegion?: true;

    @IsOptional()
    @Transform(({ value }) => Number(value))
    @IsInt()
    @Min(1)
    @Max(500)
    limit = 500;
}
