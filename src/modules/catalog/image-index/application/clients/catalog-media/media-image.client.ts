// Client tải asset qua Media theo owner/asset ID và dừng stream ở giới hạn để RAM không phụ thuộc file do người dùng chọn.

import {
    Injectable,
    PayloadTooLargeException,
    ServiceUnavailableException,
    UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { RecommendationPrimaryImageMedia } from '@common/kafka/events/recommendation.events';

const DEFAULT_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 12_000;
const SUPPORTED_IMAGE_TYPES = new Set([
    'image/jpeg',
    'image/png',
    'image/webp',
]);

@Injectable()
export class MediaImageClient {
    private readonly baseUrl: string;
    private readonly token: string;
    private readonly maxBytes: number;

    // Cấu hình media internal và cap được kẹp cứng ở 8 MiB để env không nới giới hạn an toàn.
    constructor(config: ConfigService) {
        this.baseUrl = config
            .get<string>('MEDIA_SERVICE_URL', 'http://localhost:3004')
            .replace(/\/$/, '');
        this.token = config.get<string>('INTERNAL_SERVICE_TOKEN', '');
        const configuredLimit = Number(
            config.get<string>(
                'IMAGE_INDEX_MAX_BYTES',
                String(DEFAULT_MAX_IMAGE_BYTES),
            ),
        );
        this.maxBytes = Number.isInteger(configuredLimit)
            ? Math.min(Math.max(configuredLimit, 1), DEFAULT_MAX_IMAGE_BYTES)
            : DEFAULT_MAX_IMAGE_BYTES;
    }

    // Tải object qua service-owned endpoint; Content-Length là preflight và stream counter vẫn chặn chunked body.
    async download(
        media: RecommendationPrimaryImageMedia,
    ): Promise<{ body: Buffer; contentType: string } | null> {
        if (!this.token) {
            throw new ServiceUnavailableException(
                'INTERNAL_SERVICE_TOKEN_MISSING',
            );
        }
        const query = new URLSearchParams({ purpose: media.purpose });
        const response = await fetch(
            `${this.baseUrl}/api/v1/media/assets/internal/assets/${encodeURIComponent(media.assetId)}/download?${query.toString()}`,
            {
                headers: {
                    'x-internal-service-token': this.token,
                    'x-user-id': media.ownerId,
                },
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            },
        );
        // Media ẩn asset thiếu hoặc không thuộc owner bằng 404; đây là item không index được, không phải lỗi retry.
        if (response.status === 404) return null;
        // Media đã xác định lỗi riêng của asset thì bỏ qua ảnh đó; lỗi truy cập hoặc hạ tầng vẫn phải retry.
        if (response.status === 413) {
            throw new PayloadTooLargeException('MEDIA_IMAGE_TOO_LARGE');
        }
        if (response.status === 415) {
            throw new UnsupportedMediaTypeException(
                'MEDIA_IMAGE_TYPE_UNSUPPORTED',
            );
        }
        if (!response.ok) {
            throw new ServiceUnavailableException(
                `MEDIA_IMAGE_DOWNLOAD_FAILED_${response.status}`,
            );
        }
        const contentTypeParts = (
            response.headers.get('content-type') ?? ''
        ).split(';', 1);
        const contentType = (contentTypeParts[0] ?? '').trim().toLowerCase();
        // Thiếu metadata/body là phản hồi hỏng; chỉ MIME xác định ngoài allowlist mới là lỗi riêng của asset.
        if (!contentType || !response.body) {
            throw new ServiceUnavailableException(
                'MEDIA_IMAGE_RESPONSE_INVALID',
            );
        }
        if (!SUPPORTED_IMAGE_TYPES.has(contentType)) {
            await response.body.cancel();
            throw new UnsupportedMediaTypeException(
                'MEDIA_IMAGE_TYPE_UNSUPPORTED',
            );
        }
        const declaredBytes = Number(response.headers.get('content-length'));
        if (Number.isFinite(declaredBytes) && declaredBytes > this.maxBytes) {
            await response.body.cancel();
            throw new PayloadTooLargeException(
                'Catalog image exceeds the indexing byte limit',
            );
        }
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                // Stream không có chunk dù chưa kết thúc là phản hồi sai, không được coi như ảnh rỗng hợp lệ.
                if (!value) {
                    throw new ServiceUnavailableException(
                        'MEDIA_IMAGE_STREAM_INVALID',
                    );
                }
                totalBytes += value.byteLength;
                if (totalBytes > this.maxBytes) {
                    await reader.cancel();
                    throw new PayloadTooLargeException(
                        'Catalog image exceeds the indexing byte limit',
                    );
                }
                chunks.push(value);
            }
        } finally {
            reader.releaseLock();
        }
        return { body: Buffer.concat(chunks), contentType };
    }
}
