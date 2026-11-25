// Client chỉ gửi bytes đã tải từ Media tới AI Service; endpoint trả vector local với model contract được kiểm tra chặt.

import {
    Injectable,
    ServiceUnavailableException,
    UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
    IMAGE_SEARCH_PREPROCESS_VERSION,
    type ImageEmbeddingResponse,
} from '@/modules/catalog/image-index/application/types/image-index.type';

const IMAGE_VECTOR_DIMENSIONS = 512;
const REQUEST_TIMEOUT_MS = 12_000;

@Injectable()
export class AiImageEmbeddingClient {
    private readonly baseUrl: string;
    private readonly token: string;
    private readonly modelVersion: string;

    // Cấu hình service URL và model contract; AI model/dimension luôn phải khớp trước khi ghi vector.
    constructor(config: ConfigService) {
        this.baseUrl = config
            .get<string>('AI_SERVICE_URL', 'http://localhost:3009')
            .replace(/\/$/, '');
        this.token = config.get<string>('INTERNAL_SERVICE_TOKEN', '');
        this.modelVersion = config.get<string>(
            'IMAGE_SEARCH_MODEL_VERSION',
            'pe-core-s16-384-r255fa76e',
        );
    }

    // Readiness khớp model, preprocess và 512 dimension trước khi worker nhận offset hoặc operator backfill.
    async isReady(): Promise<boolean> {
        if (!this.token) return false;
        try {
            const response = await fetch(
                `${this.baseUrl}/api/v1/search-ranking/image-embedding/status`,
                {
                    headers: { 'x-internal-service-token': this.token },
                    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                },
            );
            if (!response.ok) return false;
            const body = (await response.json()) as Record<string, unknown>;
            return (
                body.ready === true &&
                body.modelVersion === this.modelVersion &&
                body.dimensions === IMAGE_VECTOR_DIMENSIONS &&
                body.preprocessVersion === IMAGE_SEARCH_PREPROCESS_VERSION
            );
        } catch {
            return false;
        }
    }

    // Raw image đi thẳng qua memory; response phải khớp PE-Core 512 space trước khi vào Qdrant.
    async embedImage(
        body: Buffer,
        contentType: string,
    ): Promise<ImageEmbeddingResponse> {
        if (!this.token) {
            throw new ServiceUnavailableException(
                'INTERNAL_SERVICE_TOKEN_MISSING',
            );
        }
        const response = await fetch(
            `${this.baseUrl}/api/v1/search-ranking/image-embedding`,
            {
                method: 'POST',
                headers: {
                    'content-type': contentType,
                    'x-internal-service-token': this.token,
                },
                body,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            },
        );
        if (!response.ok) {
            // 422 là bytes ảnh sai định dạng/nội dung; lỗi model và hạ tầng vẫn phải giữ trạng thái 503 để retry.
            if (response.status === 422) {
                throw new UnprocessableEntityException(
                    'AI_IMAGE_INPUT_INVALID',
                );
            }
            throw new ServiceUnavailableException(
                `AI_IMAGE_EMBEDDING_FAILED_${response.status}`,
            );
        }
        const value = (await response.json()) as Record<string, unknown>;
        const vector = value.vector;
        if (
            value.modelVersion !== this.modelVersion ||
            value.dimensions !== IMAGE_VECTOR_DIMENSIONS ||
            value.preprocessVersion !== IMAGE_SEARCH_PREPROCESS_VERSION ||
            !Array.isArray(vector) ||
            vector.length !== IMAGE_VECTOR_DIMENSIONS ||
            vector.some(
                (item) => typeof item !== 'number' || !Number.isFinite(item),
            )
        ) {
            throw new ServiceUnavailableException(
                'AI_IMAGE_EMBEDDING_CONTRACT_MISMATCH',
            );
        }
        const norm = Math.sqrt(
            (vector as number[]).reduce(
                (sum, component) => sum + component * component,
                0,
            ),
        );
        if (!Number.isFinite(norm) || Math.abs(norm - 1) > 0.01) {
            throw new ServiceUnavailableException(
                'AI_IMAGE_EMBEDDING_NORMALIZATION_MISMATCH',
            );
        }
        return {
            modelVersion: this.modelVersion,
            dimensions: IMAGE_VECTOR_DIMENSIONS,
            preprocessVersion: IMAGE_SEARCH_PREPROCESS_VERSION,
            vector: vector as number[],
        };
    }
}
