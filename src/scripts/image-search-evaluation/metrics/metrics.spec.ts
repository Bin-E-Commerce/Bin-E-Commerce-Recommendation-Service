// Unit tests khóa công thức ranking và ranh giới dữ liệu dùng để xác minh filter catalog.
import {
    aggregateProductCompliance,
    assessProductFilterCompliance,
    calculateRetrievalMetrics,
    summarizeScenario,
} from '@/scripts/image-search-evaluation/metrics/metrics';
import type { ImageSearchCaseResult } from '@/scripts/image-search-evaluation/evaluation/types';

const productA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const productB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const categoryId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const shopId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

describe('image search evaluation metrics', () => {
    // Xác nhận Recall và graded NDCG dùng cùng top-10 và thứ tự kết quả thực tế.
    it('should score relevant products and graded rank in the top ten', () => {
        // Arrange
        const target = calculateRetrievalMetrics;
        const retrievedProductIds = [productA, productB];
        const relevance = [
            { productId: productA, grade: 3 },
            { productId: productB, grade: 1 },
        ];

        // Act
        const result = target(retrievedProductIds, relevance);

        // Assert
        expect(result.recallAt10).toBe(1);
        expect(result.ndcgAt10).toBeCloseTo(1, 12);
    });

    // Một product ID lặp trong response không được làm Recall vượt số nhãn duy nhất.
    it('should not count duplicate product IDs more than once', () => {
        // Arrange
        const target = calculateRetrievalMetrics;
        const relevance = [
            { productId: productA, grade: 2 },
            { productId: productB, grade: 1 },
        ];

        // Act
        const result = target([productA, productA], relevance);

        // Assert
        expect(result.recallAt10).toBe(0.5);
        expect(result.ndcgAt10).toBeLessThan(1);
    });

    // Khi không có nhãn dương, metrics ranking là null thay vì giả vờ đạt 0 hoặc 1.
    it('should leave retrieval metrics null when there are no positive labels', () => {
        // Arrange
        const target = calculateRetrievalMetrics;

        // Act
        const result = target([productA], []);

        // Assert
        expect(result).toEqual({ recallAt10: null, ndcgAt10: null });
    });

    // Giá được kiểm tra theo overlap của khoảng giá sản phẩm giống repository storefront.
    it('should accept a product whose price interval overlaps the requested range', () => {
        // Arrange
        const target = assessProductFilterCompliance;
        const product = {
            id: productA,
            status: 'ACTIVE',
            categoryId,
            sellerShopId: shopId,
            minPrice: '90.00',
            maxPrice: '150.00',
            ratingAvg: '4.7',
        };
        const filters = {
            categoryId: categoryId.toUpperCase(),
            sellerShopId: shopId.toUpperCase(),
            minPrice: 120,
            maxPrice: 130,
            minRating: 4,
        };

        // Act
        const result = target(product, filters);

        // Assert
        expect(result).toBe('compliant');
    });

    // Giá hoặc trạng thái sai phải tạo violation; field thiếu không được coi là pass.
    it('should distinguish failed filters from fields the response cannot verify', () => {
        // Arrange
        const target = assessProductFilterCompliance;
        const filters = { minPrice: 100 };

        // Act
        const violating = target(
            { id: productA, status: 'ACTIVE', maxPrice: '99.99' },
            filters,
        );
        const unverifiable = target(
            { id: productB, status: 'ACTIVE' },
            filters,
        );

        // Assert
        expect(violating).toBe('violating');
        expect(unverifiable).toBe('unverifiable');
    });

    // InStock chỉ đạt khi detail có variant ACTIVE và quantityAvailable dương.
    it('should use active variant available inventory for in-stock compliance', () => {
        // Arrange
        const target = assessProductFilterCompliance;
        const product = { id: productA, status: 'ACTIVE' };
        const filters = { inStock: true };
        const detail = {
            kind: 'found' as const,
            product: {
                status: 'ACTIVE',
                variants: [
                    {
                        status: 'ACTIVE',
                        inventory: { quantityAvailable: '2' },
                    },
                    {
                        status: 'INACTIVE',
                        inventory: { quantityAvailable: 20 },
                    },
                ],
            },
        };

        // Act
        const result = target(product, filters, detail);

        // Assert
        expect(result).toBe('compliant');
    });

    // Không có inventory row là điều kiện vi phạm inStock, khác với thiếu field trong response.
    it('should mark missing inventory relations as not in stock', () => {
        // Arrange
        const target = assessProductFilterCompliance;
        const product = { id: productA, status: 'ACTIVE' };
        const inventoryLookup = {
            kind: 'found' as const,
            product: {
                status: 'ACTIVE',
                variants: [
                    { status: 'ACTIVE', inventory: null },
                    {
                        status: 'INACTIVE',
                        inventory: { quantityAvailable: 10 },
                    },
                ],
            },
        };

        // Act
        const result = target(product, { inStock: true }, inventoryLookup);

        // Assert
        expect(result).toBe('violating');
    });

    // Detail hiện tại là nguồn quyết định ACTIVE khi có stock filter, kể cả khi card cũ còn active.
    it('should treat current inactive detail as a public-catalog violation', () => {
        // Arrange
        const target = assessProductFilterCompliance;
        const product = { id: productA, status: 'ACTIVE' };
        const inventoryLookup = {
            kind: 'found' as const,
            product: {
                status: 'INACTIVE',
                variants: [
                    {
                        status: 'ACTIVE',
                        inventory: { quantityAvailable: 5 },
                    },
                ],
            },
        };

        // Act
        const result = target(product, { inStock: true }, inventoryLookup);

        // Assert
        expect(result).toBe('violating');
    });

    // Variant có trạng thái thiếu không được suy diễn thành hết hàng.
    it('should leave inventory compliance unknown when variant status is missing', () => {
        // Arrange
        const target = assessProductFilterCompliance;
        const inventoryLookup = {
            kind: 'found' as const,
            product: {
                status: 'ACTIVE',
                variants: [{ inventory: { quantityAvailable: 0 } }],
            },
        };

        // Act
        const result = target(
            { id: productA, status: 'ACTIVE' },
            { inStock: true },
            inventoryLookup,
        );

        // Assert
        expect(result).toBe('unverifiable');
    });

    // Khi inventory lookup lỗi, compliance bị giữ ở trạng thái unverifiable.
    it('should not infer stock when the detail service is unavailable', () => {
        // Arrange
        const target = assessProductFilterCompliance;

        // Act
        const result = target(
            { id: productA, status: 'ACTIVE' },
            { inStock: true },
            { kind: 'unavailable', errorCode: 'HTTP_503' },
        );

        // Assert
        expect(result).toBe('unverifiable');
    });

    // Aggregate không tính product unverifiable vào mẫu số và trả null khi chưa kiểm được item nào.
    it('should exclude unverifiable products from the compliance denominator', () => {
        // Arrange
        const target = aggregateProductCompliance;

        // Act
        const result = target(['compliant', 'violating', 'unverifiable']);
        const empty = target([]);

        // Assert
        expect(result).toEqual({
            compliantProducts: 1,
            violatingProducts: 1,
            unverifiableProducts: 1,
            rate: 0.5,
        });
        expect(empty.rate).toBeNull();
    });

    // Summary lấy percentile nearest-rank và chỉ chấm metric retrieval cho scenario scored.
    it('should summarize scored queries, fallback, failures, and latency percentiles', () => {
        // Arrange
        const target = summarizeScenario;
        const results: ImageSearchCaseResult[] = [
            {
                case: 1,
                scenario: 'image-only',
                requestSent: true,
                httpSuccess: true,
                status: 'scored',
                mode: 'IMAGE',
                latencyMs: 10,
                recallAt10: 1,
                ndcgAt10: 0.8,
                filterCompliance: {
                    compliantProducts: 1,
                    violatingProducts: 0,
                    unverifiableProducts: 0,
                    rate: 1,
                },
            },
            {
                case: 2,
                scenario: 'image-only',
                requestSent: true,
                httpSuccess: true,
                status: 'fallback',
                mode: 'TEXT_FALLBACK',
                latencyMs: 20,
                recallAt10: null,
                ndcgAt10: null,
                filterCompliance: {
                    compliantProducts: 0,
                    violatingProducts: 0,
                    unverifiableProducts: 1,
                    rate: null,
                },
            },
            {
                case: 3,
                scenario: 'image-only',
                requestSent: true,
                httpSuccess: false,
                status: 'error',
                mode: null,
                latencyMs: 30,
                recallAt10: null,
                ndcgAt10: null,
                filterCompliance: {
                    compliantProducts: 0,
                    violatingProducts: 0,
                    unverifiableProducts: 0,
                    rate: null,
                },
                errorCode: 'HTTP_503',
            },
        ];

        // Act
        const result = target(results);

        // Assert
        expect(result).toMatchObject({
            requests: 3,
            scoredQueries: 1,
            fallbackQueries: 1,
            failedQueries: 1,
            recallAt10: 1,
            ndcgAt10: 0.8,
            latencyMs: { samples: 2, p50: 10, p95: 20 },
        });
    });
});
