// Ports này giữ use case độc lập với HTTP, Qdrant và cấu hình Nest infrastructure.

import type { RecommendationPrimaryImageMedia } from '@common/kafka/events/recommendation.events';
import type {
    CatalogImageProductSnapshot,
    CatalogImageSnapshotPage,
    CatalogImageSearchCandidate,
    CatalogImageSearchQuery,
    ImageEmbeddingResponse,
} from '@/modules/catalog/image-index/application/types/image-index.type';

export const CATALOG_IMAGE_PRODUCT_SNAPSHOT_PORT = Symbol(
    'CATALOG_IMAGE_PRODUCT_SNAPSHOT_PORT',
);
export const CATALOG_IMAGE_MEDIA_PORT = Symbol('CATALOG_IMAGE_MEDIA_PORT');
export const CATALOG_IMAGE_EMBEDDING_PORT = Symbol(
    'CATALOG_IMAGE_EMBEDDING_PORT',
);
export const CATALOG_IMAGE_VECTOR_INDEX_PORT = Symbol(
    'CATALOG_IMAGE_VECTOR_INDEX_PORT',
);
export const CATALOG_IMAGE_INDEX_CONFIGURATION = Symbol(
    'CATALOG_IMAGE_INDEX_CONFIGURATION',
);

export interface CatalogImageProductSnapshotPort {
    getSnapshot(productId: string): Promise<CatalogImageProductSnapshot | null>;
    getPage(
        afterProductId: string | undefined,
        limit: number,
    ): Promise<CatalogImageSnapshotPage>;
}

export interface CatalogImageMediaPort {
    download(
        media: RecommendationPrimaryImageMedia,
    ): Promise<{ body: Buffer; contentType: string } | null>;
}

export interface CatalogImageEmbeddingPort {
    isReady(): Promise<boolean>;
    embedImage(
        body: Buffer,
        contentType: string,
    ): Promise<ImageEmbeddingResponse>;
}

export interface CatalogImageVectorIndexPort {
    ensureReady(): Promise<void>;
    isCurrent(
        productId: string,
        catalogRevision: string,
        imageFingerprint: string,
        expectedImageCount: number,
    ): Promise<boolean>;
    upsertImage(
        productId: string,
        catalogRevision: string,
        imageFingerprint: string,
        vectors: number[][],
    ): Promise<boolean>;
    markNotIndexable(
        productId: string,
        catalogRevision: string,
    ): Promise<boolean>;
    searchCandidates(
        query: CatalogImageSearchQuery,
    ): Promise<CatalogImageSearchCandidate[]>;
}

export interface CatalogImageIndexConfiguration {
    enabled: boolean;
}

// Port session lưu candidate metadata có TTL; Redis lỗi phải khác cache miss để caller fallback đúng.
export const CATALOG_IMAGE_SEARCH_SESSION_PORT = Symbol(
    'CATALOG_IMAGE_SEARCH_SESSION_PORT',
);

export interface CatalogImageSearchSessionPort {
    create(candidates: CatalogImageSearchCandidate[]): Promise<string>;
    get(searchId: string): Promise<CatalogImageSearchCandidate[] | null>;
}
