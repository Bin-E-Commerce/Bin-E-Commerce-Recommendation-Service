// Contract image index tối thiểu; không chứa URL tùy ý, giá, tồn kho hoặc dữ liệu người mua.

import type { RecommendationPrimaryImageMedia } from '@common/kafka/events/recommendation.events';

export const IMAGE_SEARCH_PREPROCESS_VERSION = 'pe-core-image-transform-v1';

export type CatalogImageProductStatus = 'ACTIVE' | 'INACTIVE' | 'DELETED';

export interface CatalogImageProductSnapshot {
    productId: string;
    status: CatalogImageProductStatus;
    catalogRevision: string;
    images: RecommendationPrimaryImageMedia[];
    primaryImageMedia: RecommendationPrimaryImageMedia | null;
}

export interface CatalogImageSnapshotPage {
    items: CatalogImageProductSnapshot[];
    nextCursor: string | null;
}

export interface ImageEmbeddingResponse {
    modelVersion: string;
    dimensions: number;
    preprocessVersion: string;
    vector: number[];
}

// Candidate giữ đủ revision và fingerprint để Product Service xác minh lại catalog authoritative.
export interface CatalogImageSearchCandidate {
    productId: string;
    catalogRevision: string;
    imageFingerprint: string;
    rank: number;
    similarityScore?: number;
    detailScores?: [number, number];
}

// Contract bắt buộc cùng vector space với ảnh catalog; không nhận text embedding ở endpoint này.
export interface CatalogImageSearchQuery {
    modelVersion: string;
    preprocessVersion: string;
    vector: number[];
    detailVectors?: [number[], number[]];
    rotationVectors?: [number[], number[]];
    strongMatchRequired?: boolean;
    limit: number;
}

export type ImageIndexOutcome = 'indexed' | 'skipped';
