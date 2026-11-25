// Metrics đánh giá thứ tự top-10 và compliance từ các trường Product public hiện có.
import type {
    ImageSearchCaseResult,
    ImageSearchEvaluationFilters,
    ImageSearchScenarioSummary,
    LabeledProductRelevance,
    ProductDetailLookup,
    ProductFilterCompliance,
    StorefrontSearchProduct,
} from '@/scripts/image-search-evaluation/evaluation/types';

export interface RetrievalMetrics {
    recallAt10: number | null;
    ndcgAt10: number | null;
}

export type ProductComplianceState = 'compliant' | 'violating' | 'unverifiable';

// Tính Recall@10 theo số nhãn dương và NDCG@10 theo gain graded 2^grade−1.
export function calculateRetrievalMetrics(
    retrievedProductIds: string[],
    relevance: LabeledProductRelevance[],
): RetrievalMetrics {
    const relevanceById = new Map(
        relevance.map((item) => [item.productId.toLowerCase(), item.grade]),
    );
    const positiveCount = relevance.filter((item) => item.grade > 0).length;
    if (positiveCount === 0) return { recallAt10: null, ndcgAt10: null };

    const topTen = retrievedProductIds.slice(0, 10);
    const uniqueTopTen = new Set(
        topTen.map((productId) => productId.toLowerCase()),
    );
    const recallAt10 =
        [...uniqueTopTen].filter(
            (productId) => (relevanceById.get(productId) ?? 0) > 0,
        ).length / positiveCount;

    const seenProductIds = new Set<string>();
    const dcg = topTen.reduce((total, productId, index) => {
        const normalizedProductId = productId.toLowerCase();
        // Duplicate cards giữ vị trí nhưng không nhận thêm relevance gain trong DCG.
        if (seenProductIds.has(normalizedProductId)) return total;
        seenProductIds.add(normalizedProductId);
        const grade = relevanceById.get(normalizedProductId) ?? 0;
        return total + (2 ** grade - 1) / Math.log2(index + 2);
    }, 0);
    const idealGrades = relevance
        .map((item) => item.grade)
        .sort((left, right) => right - left)
        .slice(0, 10);
    const idealDcg = idealGrades.reduce(
        (total, grade, index) =>
            total + (2 ** grade - 1) / Math.log2(index + 2),
        0,
    );

    return {
        recallAt10,
        ndcgAt10: idealDcg === 0 ? null : dcg / idealDcg,
    };
}

// Kiểm tra từng ràng buộc dựa trên Product response; inventory chỉ được tin từ product detail hiện hành.
export function assessProductFilterCompliance(
    product: StorefrontSearchProduct,
    filters: ImageSearchEvaluationFilters,
    inventoryLookup?: ProductDetailLookup,
): ProductComplianceState {
    const outcomes: Array<boolean | null> = [];

    // Detail mới nhất là thẩm quyền khi có lookup; card chỉ dùng khi không cần stock lookup.
    const currentStatus =
        inventoryLookup?.kind === 'found'
            ? inventoryLookup.product?.status
            : product.status;
    if (inventoryLookup?.kind === 'not-found') {
        outcomes.push(false);
    } else if (typeof currentStatus === 'string') {
        outcomes.push(currentStatus === 'ACTIVE');
    } else {
        outcomes.push(null);
    }

    // UUID filter được so sánh sau lowercase để không tạo false violation do casing.
    if (filters.categoryId !== undefined) {
        outcomes.push(
            typeof product.categoryId === 'string'
                ? product.categoryId.toLowerCase() ===
                      filters.categoryId.toLowerCase()
                : null,
        );
    }
    if (filters.sellerShopId !== undefined) {
        outcomes.push(
            typeof product.sellerShopId === 'string'
                ? product.sellerShopId.toLowerCase() ===
                      filters.sellerShopId.toLowerCase()
                : product.sellerShopId === null
                  ? false
                  : null,
        );
    }
    if (filters.minPrice !== undefined) {
        const productMaxPrice = toFiniteNumber(product.maxPrice);
        outcomes.push(
            productMaxPrice === null
                ? null
                : productMaxPrice >= filters.minPrice,
        );
    }
    if (filters.maxPrice !== undefined) {
        const productMinPrice = toFiniteNumber(product.minPrice);
        outcomes.push(
            productMinPrice === null
                ? null
                : productMinPrice <= filters.maxPrice,
        );
    }
    if (filters.minRating !== undefined) {
        const rating =
            product.ratingAvg === null ? 0 : toFiniteNumber(product.ratingAvg);
        outcomes.push(rating === null ? null : rating >= filters.minRating);
    }
    if (filters.inStock === true) {
        outcomes.push(checkAvailableInventory(inventoryLookup));
    }

    if (outcomes.some((outcome) => outcome === false)) return 'violating';
    if (outcomes.some((outcome) => outcome === null)) return 'unverifiable';
    return 'compliant';
}

// Gộp kết quả kiểm tra sản phẩm và loại mẫu không xác minh được khỏi mẫu số compliance.
export function aggregateProductCompliance(
    states: ProductComplianceState[],
): ProductFilterCompliance {
    const compliantProducts = states.filter(
        (state) => state === 'compliant',
    ).length;
    const violatingProducts = states.filter(
        (state) => state === 'violating',
    ).length;
    const unverifiableProducts = states.filter(
        (state) => state === 'unverifiable',
    ).length;
    const verifiedProducts = compliantProducts + violatingProducts;

    return {
        compliantProducts,
        violatingProducts,
        unverifiableProducts,
        rate:
            verifiedProducts === 0
                ? null
                : compliantProducts / verifiedProducts,
    };
}

// Tính summary macro-average; fallback và lỗi không được tính vào chất lượng retrieval.
export function summarizeScenario(
    results: ImageSearchCaseResult[],
): ImageSearchScenarioSummary {
    const scored = results.filter((result) => result.status === 'scored');
    const latencySamples = results
        .filter((result) => result.httpSuccess)
        .map((result) => result.latencyMs)
        .filter((value): value is number => value !== null);
    const compliance = aggregateProductCompliance(
        results.flatMap((result) => [
            ...Array.from(
                { length: result.filterCompliance.compliantProducts },
                () => 'compliant' as const,
            ),
            ...Array.from(
                { length: result.filterCompliance.violatingProducts },
                () => 'violating' as const,
            ),
            ...Array.from(
                { length: result.filterCompliance.unverifiableProducts },
                () => 'unverifiable' as const,
            ),
        ]),
    );

    return {
        requests: results.filter((result) => result.requestSent).length,
        scoredQueries: scored.length,
        fallbackQueries: results.filter(
            (result) => result.status === 'fallback',
        ).length,
        failedQueries: results.filter((result) => result.status === 'error')
            .length,
        recallAt10: mean(scored.map((result) => result.recallAt10)),
        ndcgAt10: mean(scored.map((result) => result.ndcgAt10)),
        filterCompliance: compliance,
        latencyMs: {
            samples: latencySamples.length,
            p50: nearestRankPercentile(latencySamples, 0.5),
            p95: nearestRankPercentile(latencySamples, 0.95),
        },
    };
}

// Tồn kho đạt filter chỉ khi có variant ACTIVE với quantityAvailable dương từ Product detail.
function checkAvailableInventory(
    lookup: ProductDetailLookup | undefined,
): boolean | null {
    if (!lookup) return null;
    if (lookup.kind === 'not-found') return false;
    if (lookup.kind !== 'found' || !Array.isArray(lookup.product?.variants)) {
        return null;
    }

    const activeVariants = lookup.product.variants.filter(
        (variant) => variant.status === 'ACTIVE',
    );
    // Status lạ có thể che khuất SKU đang bán nên không suy diễn sản phẩm hết hàng.
    const variantStatusUnknown = lookup.product.variants.some(
        (variant) => !['ACTIVE', 'INACTIVE'].includes(variant.status ?? ''),
    );
    // Không có variant active chỉ là hết hàng nếu toàn bộ status đều được xác minh.
    if (activeVariants.length === 0) return variantStatusUnknown ? null : false;

    let inventoryUnavailable = false;
    for (const variant of activeVariants) {
        // Inventory relation null là bằng chứng không có lượng bán được; thiếu field mới là không xác minh được.
        if (variant.inventory === null) continue;
        const quantity = toFiniteNumber(variant.inventory?.quantityAvailable);
        if (quantity === null) {
            inventoryUnavailable = true;
            continue;
        }
        if (quantity > 0) return true;
    }
    return inventoryUnavailable || variantStatusUnknown ? null : false;
}

// Chuyển số JSON/chuỗi decimal của TypeORM về number và phân biệt rõ dữ liệu thiếu hoặc sai.
function toFiniteNumber(
    value: number | string | null | undefined,
): number | null {
    if (value === null || value === undefined || value === '') return null;
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

// Tính trung bình chỉ trên giá trị có thể đo; null được giữ khi không có query đủ điều kiện.
function mean(values: Array<number | null>): number | null {
    const measured = values.filter((value): value is number => value !== null);
    if (measured.length === 0) return null;
    return (
        measured.reduce((total, value) => total + value, 0) / measured.length
    );
}

// Dùng nearest-rank để p50/p95 có thể tái tạo từ danh sách latency thô.
function nearestRankPercentile(
    values: number[],
    percentile: number,
): number | null {
    if (values.length === 0) return null;
    const sorted = [...values].sort((left, right) => left - right);
    const rank = Math.max(1, Math.ceil(percentile * sorted.length));
    return sorted[rank - 1] ?? null;
}
