// DTO session chỉ nhận metadata candidate từ Product Service, không nhận ảnh hay embedding.
import { Type } from 'class-transformer';
import {
    ArrayMaxSize,
    ArrayMinSize,
    IsArray,
    IsInt,
    IsNumber,
    IsString,
    IsUUID,
    Matches,
    Max,
    Min,
    ValidateIf,
    ValidateNested,
} from 'class-validator';

export class CatalogImageSearchSessionCandidateDto {
    @IsUUID()
    productId: string;

    @IsString()
    @Matches(/^\d{1,19}$/)
    catalogRevision: string;

    @IsString()
    @Matches(/^[0-9a-f]{64}$/i)
    imageFingerprint: string;

    @IsInt()
    @Min(1)
    @Max(500)
    rank: number;

    // Cho phép session cũ thiếu điểm; nếu field được gửi thì phải là cosine hữu hạn trong [0, 1].
    @ValidateIf((_candidate, value) => value !== undefined)
    @IsNumber()
    @Min(0)
    @Max(1)
    similarityScore?: number;

    // Phiên chỉ giữ hai cosine đã tính; không giữ vector từng vùng hay ảnh người dùng.
    @ValidateIf((_candidate, value) => value !== undefined)
    @IsArray()
    @ArrayMinSize(2)
    @ArrayMaxSize(2)
    @IsNumber({}, { each: true })
    @Min(-1, { each: true })
    @Max(1, { each: true })
    detailScores?: [number, number];
}

export class CreateCatalogImageSearchSessionDto {
    @IsArray()
    @ArrayMaxSize(500)
    @ValidateNested({ each: true })
    @Type(() => CatalogImageSearchSessionCandidateDto)
    candidates: CatalogImageSearchSessionCandidateDto[];
}
