// Các kiểu này giữ dữ liệu đánh giá tách khỏi payload API và không đưa ảnh/nhãn vào báo cáo.
export type ImageContentType = 'image/jpeg' | 'image/png' | 'image/webp';

export interface ImageSearchEvaluationFilters {
    categoryId?: string;
    sellerShopId?: string;
    minPrice?: number;
    maxPrice?: number;
    minRating?: number;
    inStock?: boolean;
}

export interface LabeledProductRelevance {
    productId: string;
    grade: number;
}

export interface LoadedImageSearchCase {
    ordinal: number;
    queryId: string;
    resolvedImagePath: string;
    textQuery?: string;
    filters: ImageSearchEvaluationFilters;
    relevance: LabeledProductRelevance[];
}

export type ImageSearchEvaluationScenario = 'image-only' | 'image+text';

export type ImageSearchMode = 'IMAGE' | 'IMAGE_AND_TEXT' | 'TEXT_FALLBACK';

export interface StorefrontSearchProduct {
    id: string;
    status?: string;
    categoryId?: string;
    sellerShopId?: string | null;
    minPrice?: number | string;
    maxPrice?: number | string;
    ratingAvg?: number | string | null;
}

export interface StorefrontImageSearchResponse {
    mode: ImageSearchMode;
    items: StorefrontSearchProduct[];
}

export interface StorefrontProductDetail {
    status?: string;
    variants?: Array<{
        status?: string;
        inventory?: {
            quantityAvailable?: number | string | null;
        } | null;
    }>;
}

export interface ProductDetailLookup {
    kind: 'found' | 'not-found' | 'unavailable';
    product?: StorefrontProductDetail;
    errorCode?: string;
}

export interface ProductFilterCompliance {
    compliantProducts: number;
    violatingProducts: number;
    unverifiableProducts: number;
    rate: number | null;
}

export interface ImageSearchCaseResult {
    case: number;
    scenario: ImageSearchEvaluationScenario;
    requestSent: boolean;
    httpSuccess: boolean;
    status: 'scored' | 'fallback' | 'error';
    mode: ImageSearchMode | null;
    latencyMs: number | null;
    recallAt10: number | null;
    ndcgAt10: number | null;
    filterCompliance: ProductFilterCompliance;
    errorCode?: string;
}

export interface ImageSearchScenarioSummary {
    requests: number;
    scoredQueries: number;
    fallbackQueries: number;
    failedQueries: number;
    recallAt10: number | null;
    ndcgAt10: number | null;
    filterCompliance: ProductFilterCompliance;
    latencyMs: {
        samples: number;
        p50: number | null;
        p95: number | null;
    };
}

export interface ImageSearchEvaluationReport {
    schemaVersion: 1;
    createdAt: string;
    topK: 10;
    metricDefinitions: {
        recall: string;
        ndcg: string;
        filterCompliance: string;
        latency: string;
    };
    run: {
        requestedCases: number;
        completedCases: number;
        requests: number;
        detailLookups: number;
        failures: number;
        detailLookupFailures: number;
        fallbacks: number;
        stopReason: string | null;
    };
    scenarios: {
        imageOnly: ImageSearchScenarioSummary;
        imageAndText: ImageSearchScenarioSummary;
    };
    cases: ImageSearchCaseResult[];
}
