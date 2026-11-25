// Application service điều phối index/backfill; Product là revision authority, Qdrant chỉ giữ candidate vector.

import {
    BadRequestException,
    Inject,
    Injectable,
    Logger,
    PayloadTooLargeException,
    ServiceUnavailableException,
    UnprocessableEntityException,
    UnsupportedMediaTypeException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { MetricsService } from '@/modules/health/metrics.service';
import { IMAGE_SEARCH_MAX_PRODUCT_IMAGES } from '@common/kafka/events/recommendation.events';
import type {
    CatalogImageProductSnapshot,
    CatalogImageSearchCandidate,
    CatalogImageSearchQuery,
    ImageEmbeddingResponse,
    ImageIndexOutcome,
} from '@/modules/catalog/image-index/application/types/image-index.type';
import {
    CATALOG_IMAGE_EMBEDDING_PORT,
    CATALOG_IMAGE_INDEX_CONFIGURATION,
    CATALOG_IMAGE_MEDIA_PORT,
    CATALOG_IMAGE_PRODUCT_SNAPSHOT_PORT,
    CATALOG_IMAGE_VECTOR_INDEX_PORT,
} from '@/modules/catalog/image-index/application/ports/image-index.ports';
import type {
    CatalogImageEmbeddingPort,
    CatalogImageIndexConfiguration,
    CatalogImageMediaPort,
    CatalogImageProductSnapshotPort,
    CatalogImageVectorIndexPort,
} from '@/modules/catalog/image-index/application/ports/image-index.ports';

const MAX_BACKFILL_PAGE_SIZE = 25;
const MAX_PENDING_INDEX_TASKS = 25;
const READY_CACHE_MS = 5_000;

@Injectable()
export class CatalogImageIndexService {
    private readonly logger = new Logger(CatalogImageIndexService.name);
    private aiReadyUntil = 0;
    private indexingQueue: Promise<void> = Promise.resolve();
    private pendingIndexTasks = 0;

    // Nhận application ports và metrics để orchestration không phụ thuộc trực tiếp HTTP client hay Qdrant adapter.
    constructor(
        @Inject(CATALOG_IMAGE_INDEX_CONFIGURATION)
        private readonly configuration: CatalogImageIndexConfiguration,
        @Inject(CATALOG_IMAGE_PRODUCT_SNAPSHOT_PORT)
        private readonly products: CatalogImageProductSnapshotPort,
        @Inject(CATALOG_IMAGE_MEDIA_PORT)
        private readonly media: CatalogImageMediaPort,
        @Inject(CATALOG_IMAGE_EMBEDDING_PORT)
        private readonly ai: CatalogImageEmbeddingPort,
        @Inject(CATALOG_IMAGE_VECTOR_INDEX_PORT)
        private readonly vectors: CatalogImageVectorIndexPort,
        private readonly metrics: MetricsService,
    ) {}

    // Không xử lý offset/backfill cho tới khi operator bật tính năng và AI/Qdrant xác nhận đúng contract.
    async assertReady(): Promise<void> {
        await this.assertModelReady();
        await this.vectors.ensureReady();
    }

    // Retrieval chỉ kiểm tra encoder; tạo collection/index thuộc riêng luồng indexing đã được bật.
    private async assertModelReady(): Promise<void> {
        if (!this.configuration.enabled) {
            throw new ServiceUnavailableException(
                'IMAGE_SEARCH_INDEXING_DISABLED',
            );
        }
        if (Date.now() >= this.aiReadyUntil) {
            if (!(await this.ai.isReady())) {
                throw new ServiceUnavailableException(
                    'IMAGE_EMBEDDING_MODEL_UNAVAILABLE',
                );
            }
            this.aiReadyUntil = Date.now() + READY_CACHE_MS;
        }
    }

    // Chỉ chạy retrieval khi model/preprocess/Qdrant đồng bộ với index đã được operator bật.
    async searchCandidates(
        query: CatalogImageSearchQuery,
    ): Promise<CatalogImageSearchCandidate[]> {
        const startedAt = Date.now();
        try {
            await this.assertModelReady();
            const candidates = await this.vectors.searchCandidates(query);
            this.metrics.increment(
                'recommendation_image_search_requests_total',
                { source: 'catalog_image', status: 'success' },
            );
            return candidates;
        } catch (error) {
            this.metrics.increment(
                'recommendation_image_search_requests_total',
                { source: 'catalog_image', status: 'error' },
            );
            this.logger.warn(
                `Catalog image search failed: ${error instanceof Error ? error.constructor.name : 'unknown'}`,
            );
            throw error;
        } finally {
            this.metrics.setGauge(
                'recommendation_image_search_last_duration_ms',
                Date.now() - startedAt,
            );
        }
    }

    // Kafka event chỉ là trigger; luôn đọc Product mới nhất để event cũ không khôi phục ảnh đã thay/xóa.
    async indexEvent(
        productId: string,
        eventRevision: string,
    ): Promise<ImageIndexOutcome> {
        return this.runWithSingleIndexer(async () => {
            const startedAt = Date.now();
            try {
                await this.assertReady();
                const snapshot = await this.products.getSnapshot(productId);
                if (!snapshot) {
                    await this.vectors.markNotIndexable(
                        productId,
                        eventRevision,
                    );
                    return this.recordOutcome('skipped');
                }
                if (BigInt(snapshot.catalogRevision) < BigInt(eventRevision)) {
                    throw new ServiceUnavailableException(
                        'PRODUCT_IMAGE_REVISION_NOT_VISIBLE_YET',
                    );
                }
                return await this.indexSnapshot(snapshot);
            } catch (error) {
                this.metrics.increment(
                    'recommendation_image_index_errors_total',
                    {
                        source: 'catalog_image',
                    },
                );
                this.logger.warn(
                    `Catalog image indexing deferred: ${error instanceof Error ? error.constructor.name : 'unknown'}`,
                );
                throw error;
            } finally {
                this.metrics.setGauge(
                    'recommendation_image_index_last_duration_ms',
                    Date.now() - startedAt,
                );
            }
        });
    }

    // Backfill xử lý tuần tự tối đa 25 sản phẩm; cursor chỉ tiến khi cả batch hoàn tất.
    async backfill(
        afterProductId: string | undefined,
        limit: number,
    ): Promise<{
        processed: number;
        skipped: number;
        nextCursor: string | null;
    }> {
        if (
            !Number.isInteger(limit) ||
            limit < 1 ||
            limit > MAX_BACKFILL_PAGE_SIZE
        ) {
            throw new BadRequestException('IMAGE_BACKFILL_LIMIT_INVALID');
        }
        await this.assertReady();
        const page = await this.products.getPage(afterProductId, limit);
        let processed = 0;
        let skipped = 0;
        for (const snapshot of page.items) {
            const outcome = await this.indexEvent(
                snapshot.productId,
                snapshot.catalogRevision,
            );
            if (outcome === 'indexed') processed += 1;
            else skipped += 1;
        }
        return { processed, skipped, nextCursor: page.nextCursor };
    }

    // Index tối đa năm ảnh gallery vào cùng một điểm; asset hỏng được bỏ qua nhưng lỗi hạ tầng vẫn dừng batch để retry.
    private async indexSnapshot(
        snapshot: CatalogImageProductSnapshot,
    ): Promise<ImageIndexOutcome> {
        const imageReferences = snapshot.images.slice(
            0,
            IMAGE_SEARCH_MAX_PRODUCT_IMAGES,
        );
        if (snapshot.status !== 'ACTIVE' || imageReferences.length === 0) {
            await this.vectors.markNotIndexable(
                snapshot.productId,
                snapshot.catalogRevision,
            );
            return this.recordOutcome('skipped');
        }
        const imageFingerprint =
            this.fingerprintMediaReferences(imageReferences);
        if (
            await this.vectors.isCurrent(
                snapshot.productId,
                snapshot.catalogRevision,
                imageFingerprint,
                imageReferences.length,
            )
        ) {
            return this.recordOutcome('skipped');
        }
        const imageVectors: number[][] = [];
        for (const imageReference of imageReferences) {
            try {
                // Giữ các góc hợp lệ khi Media trả 404; điểm thiếu vector sẽ được thử lại ở lượt index sau.
                const image = await this.media.download(imageReference);
                if (!image) continue;
                const embedding: ImageEmbeddingResponse =
                    await this.ai.embedImage(image.body, image.contentType);
                imageVectors.push(embedding.vector);
            } catch (error) {
                // Ảnh quá lớn, sai MIME hoặc AI không đọc được chỉ bị loại riêng. Lỗi hạ tầng giữ offset để thử lại.
                if (
                    error instanceof PayloadTooLargeException ||
                    error instanceof UnsupportedMediaTypeException ||
                    (error instanceof UnprocessableEntityException &&
                        error.message === 'AI_IMAGE_INPUT_INVALID')
                ) {
                    continue;
                }
                throw error;
            }
        }
        if (imageVectors.length === 0) {
            // Không còn ảnh giải mã được thì tombstone để kết quả cũ không tiếp tục đại diện cho gallery hiện tại.
            await this.vectors.markNotIndexable(
                snapshot.productId,
                snapshot.catalogRevision,
            );
            return this.recordOutcome('skipped');
        }
        const latest = await this.products.getSnapshot(snapshot.productId);
        if (
            !latest ||
            latest.catalogRevision !== snapshot.catalogRevision ||
            latest.status !== 'ACTIVE' ||
            this.fingerprintMediaReferences(
                latest.images.slice(0, IMAGE_SEARCH_MAX_PRODUCT_IMAGES),
            ) !== imageFingerprint
        ) {
            throw new ServiceUnavailableException(
                'PRODUCT_IMAGE_CHANGED_DURING_INDEX',
            );
        }
        const indexed = await this.vectors.upsertImage(
            snapshot.productId,
            snapshot.catalogRevision,
            imageFingerprint,
            imageVectors,
        );
        return this.recordOutcome(indexed ? 'indexed' : 'skipped');
    }

    // Outcome label thuộc tập nhỏ cố định, không gắn product ID, owner, asset, URL hay model artifact path.
    private recordOutcome(outcome: ImageIndexOutcome): ImageIndexOutcome {
        this.metrics.increment('recommendation_image_index_outcomes_total', {
            source: 'catalog_image',
            status: outcome,
        });
        return outcome;
    }

    // Hash thứ tự gallery theo owner/asset để Product xác minh candidate mà Qdrant chỉ lưu dạng fingerprint.
    private fingerprintMediaReferences(
        references: CatalogImageProductSnapshot['images'],
    ): string {
        return createHash('sha256')
            .update(
                JSON.stringify(
                    references.map(
                        ({ ownerId, assetId }) => `${ownerId}:${assetId}`,
                    ),
                ),
            )
            .digest('hex');
    }

    // Một hàng đợi chung serialize Kafka và backfill để giới hạn ảnh/ONNX inference đồng thời mỗi process ở mức một.
    private async runWithSingleIndexer<T>(
        operation: () => Promise<T>,
    ): Promise<T> {
        if (this.pendingIndexTasks >= MAX_PENDING_INDEX_TASKS) {
            throw new ServiceUnavailableException('IMAGE_INDEX_QUEUE_FULL');
        }
        this.pendingIndexTasks += 1;
        this.metrics.setGauge(
            'recommendation_image_index_queue_depth',
            this.pendingIndexTasks,
        );
        let releaseCurrent!: () => void;
        const current = new Promise<void>((resolve) => {
            releaseCurrent = resolve;
        });
        const previous = this.indexingQueue;
        this.indexingQueue = previous.then(() => current);
        await previous;
        try {
            return await operation();
        } finally {
            releaseCurrent();
            this.pendingIndexTasks -= 1;
            this.metrics.setGauge(
                'recommendation_image_index_queue_depth',
                this.pendingIndexTasks,
            );
        }
    }
}
