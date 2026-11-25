// Client chỉ gọi internal Product snapshot có token; URL ảnh/media không do payload Kafka điều khiển.

import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
    IMAGE_SEARCH_MAX_PRODUCT_IMAGES,
    type RecommendationPrimaryImageMedia,
} from '@common/kafka/events/recommendation.events';
import type {
    CatalogImageProductSnapshot,
    CatalogImageSnapshotPage,
} from '@/modules/catalog/image-index/application/types/image-index.type';

const UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_REQUEST_TIMEOUT_MS = 10_000;

@Injectable()
export class ProductImageSnapshotClient {
    private readonly baseUrl: string;
    private readonly token: string;

    // Chốt endpoint/token một lần; token không được đưa vào query string hoặc log.
    constructor(private readonly config: ConfigService) {
        this.baseUrl = config
            .get<string>('PRODUCT_SERVICE_URL', 'http://localhost:3008')
            .replace(/\/$/, '');
        this.token = config.get<string>('INTERNAL_SERVICE_TOKEN', '');
    }

    // Lấy revision hiện hành; 404 được xem là đã xóa cứng và chỉ có thể gỡ vector.
    async getSnapshot(
        productId: string,
    ): Promise<CatalogImageProductSnapshot | null> {
        const response = await this.request(
            `/api/v1/internal/products/catalog-image-snapshot/${encodeURIComponent(productId)}`,
        );
        if (response.status === 404) return null;
        if (!response.ok) {
            throw new ServiceUnavailableException(
                `PRODUCT_IMAGE_SNAPSHOT_FAILED_${response.status}`,
            );
        }
        return this.parseSnapshot(await response.json());
    }

    // Đọc một trang keyset đã giới hạn ở Product Service để backfill không quét catalog bằng offset.
    async getPage(
        afterProductId: string | undefined,
        limit: number,
    ): Promise<CatalogImageSnapshotPage> {
        const query = new URLSearchParams({ limit: String(limit) });
        if (afterProductId) query.set('afterProductId', afterProductId);
        const response = await this.request(
            `/api/v1/internal/products/catalog-image-snapshot?${query.toString()}`,
        );
        if (!response.ok) {
            throw new ServiceUnavailableException(
                `PRODUCT_IMAGE_BACKFILL_FAILED_${response.status}`,
            );
        }
        const body = (await response.json()) as Record<string, unknown>;
        if (!Array.isArray(body.items)) {
            throw new ServiceUnavailableException('PRODUCT_IMAGE_PAGE_INVALID');
        }
        const nextCursor = body.nextCursor;
        if (nextCursor !== null && typeof nextCursor !== 'string') {
            throw new ServiceUnavailableException(
                'PRODUCT_IMAGE_CURSOR_INVALID',
            );
        }
        return {
            items: body.items.map((item) => this.parseSnapshot(item)),
            nextCursor,
        };
    }

    // Bounded timeout và service token bảo vệ API nội bộ; exception không chứa URL hay owner data.
    private request(path: string): Promise<Response> {
        if (!this.token) {
            throw new ServiceUnavailableException(
                'INTERNAL_SERVICE_TOKEN_MISSING',
            );
        }
        return fetch(`${this.baseUrl}${path}`, {
            headers: { 'x-internal-service-token': this.token },
            signal: AbortSignal.timeout(MAX_REQUEST_TIMEOUT_MS),
        });
    }

    // Kiểm tra snapshot từ HTTP trước khi revision hoặc Media reference chạm adapter khác.
    private parseSnapshot(input: unknown): CatalogImageProductSnapshot {
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
            throw new ServiceUnavailableException(
                'PRODUCT_IMAGE_SNAPSHOT_INVALID',
            );
        }
        const value = input as Record<string, unknown>;
        const revision = value.catalogRevision;
        if (
            typeof value.productId !== 'string' ||
            !UUID_PATTERN.test(value.productId) ||
            !['ACTIVE', 'INACTIVE', 'DELETED'].includes(String(value.status)) ||
            typeof revision !== 'string' ||
            !/^\d{1,19}$/.test(revision) ||
            BigInt(revision) < 1n ||
            BigInt(revision) > 9223372036854775807n
        ) {
            throw new ServiceUnavailableException(
                'PRODUCT_IMAGE_SNAPSHOT_INVALID',
            );
        }
        const legacyPrimaryImage = this.parseMediaReference(
            value.primaryImageMedia,
        );
        const rawImages = value.images;
        let images: RecommendationPrimaryImageMedia[];
        if (rawImages === undefined) {
            // Tương thích rolling deploy: snapshot Product bản cũ chỉ có ảnh đại diện.
            images = legacyPrimaryImage ? [legacyPrimaryImage] : [];
        } else {
            if (
                !Array.isArray(rawImages) ||
                rawImages.length > IMAGE_SEARCH_MAX_PRODUCT_IMAGES
            ) {
                throw new ServiceUnavailableException(
                    'PRODUCT_IMAGE_SNAPSHOT_IMAGES_INVALID',
                );
            }
            const seenAssetIds = new Set<string>();
            images = rawImages
                .map((input) => {
                    // Snapshot nội bộ vẫn được kiểm tra chặt; null hoặc URL thay asset UUID không đi vào Media client.
                    const reference = this.parseMediaReference(input);
                    if (!reference) {
                        throw new ServiceUnavailableException(
                            'PRODUCT_IMAGE_SNAPSHOT_IMAGES_INVALID',
                        );
                    }
                    return reference;
                })
                .filter((reference) => {
                    // Trùng asset không tạo vector lặp; giữ thứ tự catalog làm thứ tự xác định trong fingerprint.
                    if (seenAssetIds.has(reference.assetId)) return false;
                    seenAssetIds.add(reference.assetId);
                    return true;
                });
        }
        return {
            productId: value.productId,
            status: value.status as CatalogImageProductSnapshot['status'],
            catalogRevision: revision,
            images,
            primaryImageMedia: images[0] ?? legacyPrimaryImage,
        };
    }

    // Chỉ chấp nhận owner/asset UUID và purpose cố định từ Product; reference sai làm hỏng snapshot để retry/điều tra.
    private parseMediaReference(
        input: unknown,
    ): RecommendationPrimaryImageMedia | null {
        if (input === null || input === undefined) return null;
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
            throw new ServiceUnavailableException(
                'PRODUCT_IMAGE_SNAPSHOT_MEDIA_INVALID',
            );
        }
        const reference = input as Record<string, unknown>;
        if (
            typeof reference.ownerId !== 'string' ||
            !UUID_PATTERN.test(reference.ownerId) ||
            typeof reference.assetId !== 'string' ||
            !UUID_PATTERN.test(reference.assetId) ||
            reference.purpose !== 'product_image'
        ) {
            throw new ServiceUnavailableException(
                'PRODUCT_IMAGE_SNAPSHOT_MEDIA_INVALID',
            );
        }
        return {
            ownerId: reference.ownerId,
            assetId: reference.assetId,
            purpose: 'product_image',
        };
    }
}
