// Unit tests chạy evaluator bằng fake fetch để không gửi ảnh hoặc request ra service thật.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    runImageSearchEvaluation,
    type ImageSearchEvaluationRuntime,
} from '@/scripts/image-search-evaluation/evaluation/image-search-evaluator';
import type { LoadedImageSearchCase } from '@/scripts/image-search-evaluation/evaluation/types';

const productId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const categoryId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

describe('image search evaluator', () => {
    let temporaryDirectory: string;
    let imagePath: string;

    // Mỗi test cấp ảnh PNG cục bộ hợp lệ về signature để chỉ test luồng evaluator.
    beforeEach(async () => {
        temporaryDirectory = await mkdtemp(join(tmpdir(), 'image-search-run-'));
        imagePath = join(temporaryDirectory, 'query.png');
        await writeFile(imagePath, pngSignature());
    });

    // Dọn ảnh test ngay sau khi fake request hoàn tất.
    afterEach(async () => {
        await rm(temporaryDirectory, { recursive: true, force: true });
    });

    // Image-only và image+text dùng cùng file bytes; text chỉ xuất hiện ở scenario thứ hai.
    it('should compare image-only and image-plus-text with the same image bytes', async () => {
        // Arrange
        const target = runImageSearchEvaluation;
        let currentTime = 1000;
        const mockFetch = jest.fn(
            async (input: string | URL, _init?: RequestInit) => {
                const url = new URL(String(input));
                currentTime += 20;
                const mode = url.searchParams.has('search')
                    ? 'IMAGE_AND_TEXT'
                    : 'IMAGE';
                return jsonResponse({
                    mode,
                    items: [
                        {
                            id: productId,
                            status: 'ACTIVE',
                            categoryId,
                        },
                    ],
                });
            },
        );
        const mockSleep = jest.fn(async (durationMs: number) => {
            currentTime += durationMs;
        });
        const runtime = createRuntime(mockFetch, mockSleep, () => currentTime);

        // Act
        const result = await target(
            [createCase(imagePath, { textQuery: 'áo khoác' })],
            { baseUrl: 'http://127.0.0.1:3000', requestIntervalMs: 6100 },
            runtime,
        );

        // Assert
        expect(result.scenarios.imageOnly.recallAt10).toBe(1);
        expect(result.scenarios.imageAndText.recallAt10).toBe(1);
        expect(result.run.requests).toBe(2);
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(mockSleep).toHaveBeenCalledTimes(1);
        expect(mockSleep).toHaveBeenCalledWith(6080);
        const firstCall = mockFetch.mock.calls[0];
        const secondCall = mockFetch.mock.calls[1];
        expect(new URL(String(firstCall?.[0])).searchParams.has('search')).toBe(
            false,
        );
        expect(
            new URL(String(secondCall?.[0])).searchParams.get('search'),
        ).toBe('áo khoác');
        expect(firstCall?.[1]?.redirect).toBe('error');
        // Cùng contract với publicAxios; thiếu header này thì Gateway thật trả 403 trước Product.
        expect(firstCall?.[1]?.headers).toEqual({
            'content-type': 'image/png',
            'x-requested-with': 'XMLHttpRequest',
        });
        expect(secondCall?.[1]?.headers).toEqual(firstCall?.[1]?.headers);
        expect(Buffer.from(firstCall?.[1]?.body as Uint8Array)).toEqual(
            pngSignature(),
        );
        expect(Buffer.from(secondCall?.[1]?.body as Uint8Array)).toEqual(
            pngSignature(),
        );
    });

    // Fallback có latency/filter data nhưng không được gán chất lượng image+text cho text-only mode.
    it('should exclude text fallback from image-plus-text retrieval metrics', async () => {
        // Arrange
        const target = runImageSearchEvaluation;
        let currentTime = 0;
        const mockFetch = jest.fn(
            async (input: string | URL, _init?: RequestInit) => {
                const url = new URL(String(input));
                currentTime += 5;
                return jsonResponse({
                    mode: url.searchParams.has('search')
                        ? 'TEXT_FALLBACK'
                        : 'IMAGE',
                    items: [],
                });
            },
        );
        const runtime = createRuntime(
            mockFetch,
            async (durationMs) => {
                currentTime += durationMs;
            },
            () => currentTime,
        );

        // Act
        const result = await target(
            [createCase(imagePath, { textQuery: 'giày chạy bộ' })],
            { baseUrl: 'http://localhost:3000', requestIntervalMs: 6100 },
            runtime,
        );

        // Assert
        expect(result.scenarios.imageAndText.fallbackQueries).toBe(1);
        expect(result.scenarios.imageAndText.recallAt10).toBeNull();
        expect(result.scenarios.imageAndText.latencyMs.samples).toBe(1);
    });

    // TEXT_FALLBACK không hợp lệ cho image-only vì request đó không mang text query.
    it('should reject text fallback mode for an image-only request', async () => {
        // Arrange
        const target = runImageSearchEvaluation;
        const mockFetch = jest.fn(async () =>
            jsonResponse({ mode: 'TEXT_FALLBACK', items: [] }),
        );
        const runtime = createRuntime(
            mockFetch,
            async () => undefined,
            () => 1000,
        );

        // Act
        const result = await target(
            [createCase(imagePath)],
            { baseUrl: 'http://localhost:3000', requestIntervalMs: 6100 },
            runtime,
        );

        // Assert
        expect(result.cases[0]).toMatchObject({
            status: 'error',
            errorCode: 'SEARCH_MODE_MISMATCH',
            httpSuccess: true,
        });
        expect(result.scenarios.imageOnly.recallAt10).toBeNull();
    });

    // Stock compliance chỉ pass khi endpoint detail trả inventory available của variant ACTIVE.
    it('should verify in-stock results from public Product detail inventory', async () => {
        // Arrange
        const target = runImageSearchEvaluation;
        const mockFetch = jest.fn(
            async (input: string | URL, init?: RequestInit) => {
                if (init?.method === 'GET') {
                    return jsonResponse({
                        status: 'ACTIVE',
                        variants: [
                            {
                                status: 'ACTIVE',
                                inventory: { quantityAvailable: 3 },
                            },
                        ],
                    });
                }
                return jsonResponse({
                    mode: 'IMAGE',
                    items: [{ id: productId, status: 'ACTIVE' }],
                });
            },
        );
        const runtime = createRuntime(
            mockFetch,
            async () => undefined,
            () => 1000,
        );

        // Act
        const result = await target(
            [createCase(imagePath, { filters: { inStock: true } })],
            { baseUrl: 'http://localhost:3000', requestIntervalMs: 6100 },
            runtime,
        );

        // Assert
        expect(result.scenarios.imageOnly.filterCompliance).toEqual({
            compliantProducts: 1,
            violatingProducts: 0,
            unverifiableProducts: 0,
            rate: 1,
        });
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(result.run.detailLookups).toBe(1);
        expect(String(mockFetch.mock.calls[1]?.[0])).toContain(
            `/api/v1/products/${productId}`,
        );
        expect(mockFetch.mock.calls[0]?.[1]?.redirect).toBe('error');
        expect(mockFetch.mock.calls[1]?.[1]?.redirect).toBe('error');
    });

    // Stock được đọc lại theo từng scenario để không dùng inventory cache đã cũ giữa hai request.
    it('should refresh inventory detail for image-only and image-plus-text separately', async () => {
        // Arrange
        const target = runImageSearchEvaluation;
        let detailLookupCount = 0;
        const mockFetch = jest.fn(
            async (input: string | URL, init?: RequestInit) => {
                if (init?.method === 'GET') {
                    detailLookupCount += 1;
                    return jsonResponse({
                        status: 'ACTIVE',
                        variants: [
                            {
                                status: 'ACTIVE',
                                inventory: {
                                    quantityAvailable:
                                        detailLookupCount === 1 ? 2 : 0,
                                },
                            },
                        ],
                    });
                }
                const url = new URL(String(input));
                return jsonResponse({
                    mode: url.searchParams.has('search')
                        ? 'IMAGE_AND_TEXT'
                        : 'IMAGE',
                    items: [{ id: productId, status: 'ACTIVE' }],
                });
            },
        );
        const runtime = createRuntime(
            mockFetch,
            async () => undefined,
            () => 1000,
        );

        // Act
        const result = await target(
            [
                createCase(imagePath, {
                    textQuery: 'giày trắng',
                    filters: { inStock: true },
                }),
            ],
            { baseUrl: 'http://localhost:3000', requestIntervalMs: 6100 },
            runtime,
        );

        // Assert
        expect(result.run).toMatchObject({
            requests: 2,
            detailLookups: 2,
            detailLookupFailures: 0,
        });
        expect(result.scenarios.imageOnly.filterCompliance.rate).toBe(1);
        expect(result.scenarios.imageAndText.filterCompliance).toEqual({
            compliantProducts: 0,
            violatingProducts: 1,
            unverifiableProducts: 0,
            rate: 0,
        });
        expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    // Detail service lỗi được tách thành lookup failure và không làm evaluator đoán tồn kho.
    it('should report unavailable inventory as unverifiable without guessing stock', async () => {
        // Arrange
        const target = runImageSearchEvaluation;
        const mockFetch = jest.fn(
            async (_input: string | URL, init?: RequestInit) => {
                if (init?.method === 'GET') {
                    return new Response(null, { status: 503 });
                }
                return jsonResponse({
                    mode: 'IMAGE',
                    items: [{ id: productId, status: 'ACTIVE' }],
                });
            },
        );
        const runtime = createRuntime(
            mockFetch,
            async () => undefined,
            () => 1000,
        );

        // Act
        const result = await target(
            [createCase(imagePath, { filters: { inStock: true } })],
            { baseUrl: 'http://localhost:3000', requestIntervalMs: 6100 },
            runtime,
        );

        // Assert
        expect(result.run.detailLookupFailures).toBe(1);
        expect(result.run.stopReason).toBe('DETAIL_LOOKUP_FAILED');
        expect(result.scenarios.imageOnly.filterCompliance).toEqual({
            compliantProducts: 0,
            violatingProducts: 0,
            unverifiableProducts: 1,
            rate: null,
        });
    });

    // Một HTTP 429 làm dừng các case tiếp theo để evaluator không tiếp tục gây tải.
    it('should stop additional image requests after the server rate-limits', async () => {
        // Arrange
        const target = runImageSearchEvaluation;
        const mockFetch = jest.fn(
            async () => new Response(null, { status: 429 }),
        );
        const runtime = createRuntime(
            mockFetch,
            async () => undefined,
            () => 1000,
        );
        const cases = [
            createCase(imagePath),
            { ...createCase(imagePath), ordinal: 2, queryId: 'case-2' },
        ];

        // Act
        const result = await target(
            cases,
            { baseUrl: 'http://localhost:3000', requestIntervalMs: 6100 },
            runtime,
        );

        // Assert
        expect(result.run).toMatchObject({
            requestedCases: 2,
            completedCases: 0,
            requests: 1,
            failures: 1,
            stopReason: 'RATE_LIMITED',
        });
        expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    // Lỗi 5xx được xem là outage chung; evaluator giữ kết quả dở dang và không tiếp tục tạo tải.
    it('should stop the run after a server-side search failure', async () => {
        // Arrange
        const target = runImageSearchEvaluation;
        const mockFetch = jest.fn(
            async () => new Response(null, { status: 503 }),
        );
        const runtime = createRuntime(
            mockFetch,
            async () => undefined,
            () => 1000,
        );

        // Act
        const result = await target(
            [
                createCase(imagePath),
                { ...createCase(imagePath), ordinal: 2, queryId: 'case-2' },
            ],
            { baseUrl: 'http://localhost:3000', requestIntervalMs: 6100 },
            runtime,
        );

        // Assert
        expect(result.run).toMatchObject({
            requestedCases: 2,
            completedCases: 0,
            requests: 1,
            failures: 1,
            stopReason: 'SEARCH_SERVICE_UNAVAILABLE',
        });
        expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    // Timeout lặp lại sẽ dừng batch ngay để không upload ảnh tiếp cho service đang treo.
    it('should stop additional requests after a search timeout', async () => {
        // Arrange
        const target = runImageSearchEvaluation;
        const mockFetch = jest.fn(async () => {
            throw Object.assign(new Error('deadline exceeded'), {
                name: 'TimeoutError',
            });
        });
        const runtime = createRuntime(
            mockFetch,
            async () => undefined,
            () => 1000,
        );

        // Act
        const result = await target(
            [
                createCase(imagePath),
                { ...createCase(imagePath), ordinal: 2, queryId: 'case-2' },
            ],
            { baseUrl: 'http://localhost:3000', requestIntervalMs: 6100 },
            runtime,
        );

        // Assert
        expect(result.run).toMatchObject({
            requests: 1,
            failures: 1,
            stopReason: 'SEARCH_SERVICE_TIMEOUT',
        });
        expect(result.cases[0]?.errorCode).toBe('REQUEST_TIMEOUT');
        expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    // Gateway có thể trả HTTP 408 thay vì để client timeout; batch vẫn phải dừng.
    it('should stop additional requests after an HTTP request timeout', async () => {
        // Arrange
        const target = runImageSearchEvaluation;
        const mockFetch = jest.fn(
            async () => new Response(null, { status: 408 }),
        );
        const runtime = createRuntime(
            mockFetch,
            async () => undefined,
            () => 1000,
        );

        // Act
        const result = await target(
            [
                createCase(imagePath),
                { ...createCase(imagePath), ordinal: 2, queryId: 'case-2' },
            ],
            { baseUrl: 'http://localhost:3000', requestIntervalMs: 6100 },
            runtime,
        );

        // Assert
        expect(result.run).toMatchObject({
            requests: 1,
            failures: 1,
            stopReason: 'SEARCH_SERVICE_TIMEOUT',
        });
        expect(result.cases[0]?.errorCode).toBe('HTTP_408');
        expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    // Response 2xx sai contract cũng dừng batch thay vì tải ảnh còn lại vào endpoint hỏng.
    it('should stop additional requests after an invalid search response', async () => {
        // Arrange
        const target = runImageSearchEvaluation;
        const mockFetch = jest.fn(async () =>
            jsonResponse({ mode: 'IMAGE', items: [{ id: 'not-a-uuid' }] }),
        );
        const runtime = createRuntime(
            mockFetch,
            async () => undefined,
            () => 1000,
        );

        // Act
        const result = await target(
            [
                createCase(imagePath),
                { ...createCase(imagePath), ordinal: 2, queryId: 'case-2' },
            ],
            { baseUrl: 'http://localhost:3000', requestIntervalMs: 6100 },
            runtime,
        );

        // Assert
        expect(result.run).toMatchObject({
            requests: 1,
            failures: 1,
            stopReason: 'SEARCH_CONTRACT_MISMATCH',
        });
        expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    // Public runner không cho caller hạ khoảng cách dưới route limit của Gateway/Nginx.
    it('should reject a search interval below the configured rate limit', async () => {
        // Arrange
        const target = runImageSearchEvaluation;
        const mockFetch = jest.fn();

        // Act & Assert
        await expect(
            target(
                [createCase(imagePath)],
                { baseUrl: 'http://localhost:3000', requestIntervalMs: 1000 },
                createRuntime(
                    mockFetch,
                    async () => undefined,
                    () => 0,
                ),
            ),
        ).rejects.toThrow('SEARCH_REQUEST_INTERVAL_TOO_SHORT');
        expect(mockFetch).not.toHaveBeenCalled();
    });
});

// Tạo case tối thiểu với nhãn dương; dữ liệu này chỉ được dùng trong test unit.
function createCase(
    resolvedImagePath: string,
    options: {
        textQuery?: string;
        filters?: LoadedImageSearchCase['filters'];
    } = {},
): LoadedImageSearchCase {
    return {
        ordinal: 1,
        queryId: 'case-1',
        resolvedImagePath,
        textQuery: options.textQuery,
        filters: options.filters ?? {},
        relevance: [{ productId, grade: 3 }],
    };
}

// Cố định đồng hồ/sleep để test không phải chờ rate-limit thật.
function createRuntime(
    mockFetch: ReturnType<typeof jest.fn>,
    mockSleep: (durationMs: number) => Promise<void>,
    now: () => number,
): ImageSearchEvaluationRuntime {
    return {
        fetch: mockFetch as unknown as typeof fetch,
        sleep: mockSleep,
        now,
    };
}

// Tạo response JSON trong memory để không cần server hoặc dịch vụ ngoài.
function jsonResponse(value: unknown): Response {
    return new Response(JSON.stringify(value), {
        status: 200,
        headers: { 'content-type': 'application/json' },
    });
}

// Tạo PNG signature dùng chung với loader validation trong các test unit.
function pngSignature(): Buffer {
    return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
}
