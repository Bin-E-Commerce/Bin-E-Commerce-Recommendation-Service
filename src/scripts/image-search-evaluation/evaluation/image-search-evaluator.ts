// Runner đánh giá gọi public Product API tuần tự; nhãn và payload API không đi vào log hoặc báo cáo.
import type {
    ImageSearchCaseResult,
    ImageSearchEvaluationReport,
    ImageSearchEvaluationScenario,
    ImageSearchMode,
    LoadedImageSearchCase,
    ProductDetailLookup,
    StorefrontImageSearchResponse,
    StorefrontProductDetail,
    StorefrontSearchProduct,
} from '@/scripts/image-search-evaluation/evaluation/types';
import type { ImageContentType } from '@/scripts/image-search-evaluation/evaluation/types';
import { readValidatedQueryImage } from '@/scripts/image-search-evaluation/dataset/dataset-loader';
import {
    aggregateProductCompliance,
    assessProductFilterCompliance,
    calculateRetrievalMetrics,
    summarizeScenario,
} from '@/scripts/image-search-evaluation/metrics/metrics';

const MIN_SEARCH_INTERVAL_MS = 6100;
const DETAIL_INTERVAL_MS = 650;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ImageSearchEvaluationOptions {
    baseUrl: string;
    requestIntervalMs: number;
    onProgress?: (result: ImageSearchCaseResult) => void;
}

export interface ImageSearchEvaluationRuntime {
    fetch: typeof fetch;
    sleep: (durationMs: number) => Promise<void>;
    now: () => number;
}

interface SearchRequestResult {
    response?: StorefrontImageSearchResponse;
    httpSuccess: boolean;
    latencyMs: number | null;
    errorCode?: string;
}

interface ScenarioEvaluationContext {
    results: ImageSearchCaseResult[];
    lastSearchStartedAt: number | null;
    lastDetailStartedAt: number | null;
    searchRequestCount: number;
    detailLookupCount: number;
    detailLookupFailures: number;
    stopReason: string | null;
}

// Chạy image-only và, khi có text label, image+text với cùng image bytes và cùng filter.
export async function runImageSearchEvaluation(
    cases: LoadedImageSearchCase[],
    options: ImageSearchEvaluationOptions,
    runtime: ImageSearchEvaluationRuntime = {
        fetch: globalThis.fetch,
        sleep: (durationMs) =>
            new Promise((resolve) => setTimeout(resolve, durationMs)),
        now: () => Date.now(),
    },
): Promise<ImageSearchEvaluationReport> {
    if (options.requestIntervalMs < MIN_SEARCH_INTERVAL_MS) {
        throw new Error('SEARCH_REQUEST_INTERVAL_TOO_SHORT');
    }
    const baseUrl = validateBaseUrl(options.baseUrl);
    const context: ScenarioEvaluationContext = {
        results: [],
        lastSearchStartedAt: null,
        lastDetailStartedAt: null,
        searchRequestCount: 0,
        detailLookupCount: 0,
        detailLookupFailures: 0,
        stopReason: null,
    };
    const completedCases = new Set<number>();

    for (const evaluationCase of cases) {
        if (context.stopReason) break;

        let image: { bytes: Buffer; contentType: ImageContentType };
        try {
            image = await readValidatedQueryImage(
                evaluationCase.resolvedImagePath,
            );
        } catch (error) {
            const errorCode = safeErrorCode(error, 'QUERY_IMAGE_INVALID');
            appendLocalFailure(
                context.results,
                evaluationCase,
                errorCode,
                options.onProgress,
            );
            completedCases.add(evaluationCase.ordinal);
            continue;
        }

        const scenarios: ImageSearchEvaluationScenario[] =
            evaluationCase.textQuery
                ? ['image-only', 'image+text']
                : ['image-only'];
        let caseComplete = true;
        for (const scenario of scenarios) {
            if (context.stopReason) {
                caseComplete = false;
                break;
            }
            const result = await evaluateScenario(
                evaluationCase,
                scenario,
                image.bytes,
                image.contentType,
                baseUrl,
                options.requestIntervalMs,
                runtime,
                context,
            );
            context.results.push(result);
            options.onProgress?.(result);
            if (context.stopReason) caseComplete = false;
            const stopReason = searchStopReason(result.errorCode);
            if (stopReason) {
                context.stopReason = stopReason;
                caseComplete = false;
            }
        }
        if (caseComplete) completedCases.add(evaluationCase.ordinal);
    }

    return createReport(cases.length, completedCases.size, context);
}

// Gửi một scenario đúng mode, chấm thứ hạng và kiểm tra filter trên public Product data.
async function evaluateScenario(
    evaluationCase: LoadedImageSearchCase,
    scenario: ImageSearchEvaluationScenario,
    imageBytes: Buffer,
    contentType: ImageContentType,
    baseUrl: URL,
    requestIntervalMs: number,
    runtime: ImageSearchEvaluationRuntime,
    context: ScenarioEvaluationContext,
): Promise<ImageSearchCaseResult> {
    const requestResult = await postImageSearch(
        evaluationCase,
        scenario,
        imageBytes,
        contentType,
        baseUrl,
        requestIntervalMs,
        runtime,
        context,
    );
    if (!requestResult.response) {
        return emptyCaseResult(
            evaluationCase.ordinal,
            scenario,
            requestResult.latencyMs,
            requestResult.errorCode ?? 'SEARCH_REQUEST_FAILED',
            true,
            requestResult.httpSuccess,
        );
    }

    const response = requestResult.response;
    const expectedMode: ImageSearchMode =
        scenario === 'image-only' ? 'IMAGE' : 'IMAGE_AND_TEXT';
    const isFallback =
        scenario === 'image+text' && response.mode === 'TEXT_FALLBACK';
    const modeMatches = response.mode === expectedMode || isFallback;
    const productChecks: Array<'compliant' | 'violating' | 'unverifiable'> = [];
    const inventoryLookups = new Map<string, ProductDetailLookup>();

    for (const product of response.items) {
        let lookup: ProductDetailLookup | undefined;
        if (evaluationCase.filters.inStock === true) {
            const normalizedProductId = product.id.toLowerCase();
            lookup = inventoryLookups.get(normalizedProductId);
            if (!lookup && !context.stopReason) {
                lookup = await getProductDetail(
                    product.id,
                    baseUrl,
                    runtime,
                    context,
                );
                inventoryLookups.set(normalizedProductId, lookup);
            }
        }
        productChecks.push(
            assessProductFilterCompliance(
                product,
                evaluationCase.filters,
                lookup,
            ),
        );
    }

    if (!modeMatches) {
        return {
            case: evaluationCase.ordinal,
            scenario,
            requestSent: true,
            httpSuccess: requestResult.httpSuccess,
            status: 'error',
            mode: response.mode,
            latencyMs: requestResult.latencyMs,
            recallAt10: null,
            ndcgAt10: null,
            filterCompliance: aggregateProductCompliance(productChecks),
            errorCode: 'SEARCH_MODE_MISMATCH',
        };
    }
    if (isFallback) {
        return {
            case: evaluationCase.ordinal,
            scenario,
            requestSent: true,
            httpSuccess: requestResult.httpSuccess,
            status: 'fallback',
            mode: response.mode,
            latencyMs: requestResult.latencyMs,
            recallAt10: null,
            ndcgAt10: null,
            filterCompliance: aggregateProductCompliance(productChecks),
        };
    }

    const retrievalMetrics = calculateRetrievalMetrics(
        response.items.map((item) => item.id),
        evaluationCase.relevance,
    );
    return {
        case: evaluationCase.ordinal,
        scenario,
        requestSent: true,
        httpSuccess: requestResult.httpSuccess,
        status: 'scored',
        mode: response.mode,
        latencyMs: requestResult.latencyMs,
        ...retrievalMetrics,
        filterCompliance: aggregateProductCompliance(productChecks),
    };
}

// Tôn trọng rate limit và gửi đúng header public frontend để Gateway chấp nhận POST ảnh.
// Lỗi HTTP giữ nguyên để report không chấm fallback/403 như kết quả truy xuất hợp lệ.
async function postImageSearch(
    evaluationCase: LoadedImageSearchCase,
    scenario: ImageSearchEvaluationScenario,
    imageBytes: Buffer,
    contentType: ImageContentType,
    baseUrl: URL,
    requestIntervalMs: number,
    runtime: ImageSearchEvaluationRuntime,
    context: ScenarioEvaluationContext,
): Promise<SearchRequestResult> {
    await waitForRequestSlot(
        context.lastSearchStartedAt,
        requestIntervalMs,
        runtime,
    );
    const startedAt = runtime.now();
    context.lastSearchStartedAt = startedAt;
    context.searchRequestCount += 1;
    let httpSuccess = false;

    try {
        const url = buildSearchUrl(baseUrl, evaluationCase, scenario);
        // Cấm redirect để payload ảnh chỉ tới origin do operator cấu hình.
        const response = await runtime.fetch(url, {
            method: 'POST',
            headers: {
                'content-type': contentType,
                // Gateway CsrfGuard yêu cầu header này cho cả route upload public.
                'x-requested-with': 'XMLHttpRequest',
            },
            body: new Uint8Array(imageBytes),
            redirect: 'error',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        httpSuccess = response.ok;
        if (response.status === 429) {
            await discardResponseBody(response);
            return {
                latencyMs: Math.max(0, runtime.now() - startedAt),
                httpSuccess: false,
                errorCode: 'HTTP_429',
            };
        }
        if (!response.ok) {
            await discardResponseBody(response);
            return {
                latencyMs: Math.max(0, runtime.now() - startedAt),
                httpSuccess: false,
                errorCode: `HTTP_${response.status}`,
            };
        }

        const payload = await readJsonResponse(response);
        const parsed = parseSearchResponse(payload);
        return {
            response: parsed,
            httpSuccess: true,
            latencyMs: Math.max(0, runtime.now() - startedAt),
        };
    } catch (error) {
        const latencyMs = Math.max(0, runtime.now() - startedAt);
        return {
            httpSuccess,
            latencyMs,
            errorCode: safeErrorCode(error, 'NETWORK_OR_RESPONSE_ERROR'),
        };
    }
}

// Đọc detail một lần cho mỗi product ID trong run; inventory không được suy ra từ vector payload.
async function getProductDetail(
    productId: string,
    baseUrl: URL,
    runtime: ImageSearchEvaluationRuntime,
    context: ScenarioEvaluationContext,
): Promise<ProductDetailLookup> {
    if (!UUID_PATTERN.test(productId)) {
        return { kind: 'unavailable', errorCode: 'PRODUCT_ID_INVALID' };
    }
    return fetchProductDetail(productId, baseUrl, runtime, context);
}

// Đọc inventory từ endpoint detail public, giữ lỗi thành unverifiable thay vì đoán stock.
async function fetchProductDetail(
    productId: string,
    baseUrl: URL,
    runtime: ImageSearchEvaluationRuntime,
    context: ScenarioEvaluationContext,
): Promise<ProductDetailLookup> {
    await waitForRequestSlot(
        context.lastDetailStartedAt,
        DETAIL_INTERVAL_MS,
        runtime,
    );
    context.lastDetailStartedAt = runtime.now();
    context.detailLookupCount += 1;

    try {
        const response = await runtime.fetch(
            new URL(`/api/v1/products/${productId}`, baseUrl),
            {
                method: 'GET',
                redirect: 'error',
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            },
        );
        if (response.status === 404) {
            await discardResponseBody(response);
            return { kind: 'not-found' };
        }
        if (response.status === 429) {
            await discardResponseBody(response);
            context.stopReason = 'RATE_LIMITED';
            context.detailLookupFailures += 1;
            return { kind: 'unavailable', errorCode: 'HTTP_429' };
        }
        if (!response.ok) {
            await discardResponseBody(response);
            context.detailLookupFailures += 1;
            context.stopReason = 'DETAIL_LOOKUP_FAILED';
            return {
                kind: 'unavailable',
                errorCode: `HTTP_${response.status}`,
            };
        }

        const payload = await readJsonResponse(response);
        if (!isRecord(payload)) {
            context.detailLookupFailures += 1;
            context.stopReason = 'DETAIL_LOOKUP_FAILED';
            return { kind: 'unavailable', errorCode: 'INVALID_RESPONSE' };
        }
        return { kind: 'found', product: payload as StorefrontProductDetail };
    } catch {
        context.detailLookupFailures += 1;
        context.stopReason = 'DETAIL_LOOKUP_FAILED';
        return { kind: 'unavailable', errorCode: 'DETAIL_REQUEST_FAILED' };
    }
}

// Xây URL theo allowlist query của Product API và bỏ mọi query/page mặc định khác khỏi test.
function buildSearchUrl(
    baseUrl: URL,
    evaluationCase: LoadedImageSearchCase,
    scenario: ImageSearchEvaluationScenario,
): URL {
    const url = new URL('/api/v1/products/image-searches', baseUrl);
    const query = new URLSearchParams({ page: '1', pageSize: '10' });
    if (scenario === 'image+text' && evaluationCase.textQuery) {
        query.set('search', evaluationCase.textQuery);
    }
    for (const [key, value] of Object.entries(evaluationCase.filters)) {
        if (value !== undefined) query.set(key, String(value));
    }
    url.search = query.toString();
    return url;
}

// Chặn URL có credential, query hoặc path prefix để tránh gửi ảnh nhầm sang endpoint khác.
function validateBaseUrl(rawBaseUrl: string): URL {
    let baseUrl: URL;
    try {
        baseUrl = new URL(rawBaseUrl);
    } catch {
        throw new Error('BASE_URL_INVALID');
    }
    if (
        !['http:', 'https:'].includes(baseUrl.protocol) ||
        baseUrl.username ||
        baseUrl.password ||
        baseUrl.search ||
        baseUrl.hash ||
        (baseUrl.pathname !== '/' && baseUrl.pathname !== '')
    ) {
        throw new Error('BASE_URL_INVALID');
    }
    return baseUrl;
}

// Chờ tối thiểu trước khi request kế tiếp; interval ngắn bị từ chối ở public runner.
async function waitForRequestSlot(
    previousStart: number | null,
    intervalMs: number,
    runtime: ImageSearchEvaluationRuntime,
): Promise<void> {
    if (previousStart === null) return;
    const elapsed = runtime.now() - previousStart;
    if (elapsed < intervalMs) await runtime.sleep(intervalMs - elapsed);
}

// Chỉ chấp nhận response JSON nhỏ, có mode hợp lệ và tối đa mười product cards.
function parseSearchResponse(value: unknown): StorefrontImageSearchResponse {
    if (
        !isRecord(value) ||
        !['IMAGE', 'IMAGE_AND_TEXT', 'TEXT_FALLBACK'].includes(
            String(value.mode),
        ) ||
        !Array.isArray(value.items) ||
        value.items.length > 10
    ) {
        throw new Error('SEARCH_RESPONSE_INVALID');
    }
    const items: StorefrontSearchProduct[] = value.items.map((item) => {
        if (!isRecord(item) || typeof item.id !== 'string') {
            throw new Error('SEARCH_RESPONSE_INVALID');
        }
        if (!UUID_PATTERN.test(item.id))
            throw new Error('SEARCH_RESPONSE_INVALID');
        return item as unknown as StorefrontSearchProduct;
    });
    return { mode: value.mode as ImageSearchMode, items };
}

// Đọc body giới hạn 5 MiB để evaluator không buffered response tùy ý vào memory.
async function readJsonResponse(response: Response): Promise<unknown> {
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
        await discardResponseBody(response);
        throw new Error('RESPONSE_TOO_LARGE');
    }

    const reader = response.body?.getReader();
    if (!reader) throw new Error('RESPONSE_BODY_MISSING');
    const chunks: Uint8Array[] = [];
    let byteLength = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        byteLength += value.byteLength;
        if (byteLength > MAX_RESPONSE_BYTES) {
            await reader.cancel().catch(() => undefined);
            throw new Error('RESPONSE_TOO_LARGE');
        }
        chunks.push(value);
    }
    const bytes = Buffer.concat(
        chunks.map((chunk) => Buffer.from(chunk)),
        byteLength,
    );
    try {
        return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    } catch {
        throw new Error('RESPONSE_JSON_INVALID');
    }
}

// Đóng body HTTP lỗi để giải phóng socket; lỗi cleanup không thay mã trạng thái gốc.
async function discardResponseBody(response: Response): Promise<void> {
    try {
        await response.body?.cancel();
    } catch {
        // Transport có thể đã tự đóng body trước khi evaluator cleanup.
    }
}

// Tạo kết quả không chấm điểm khi file ảnh hoặc HTTP response không dùng được.
function emptyCaseResult(
    caseOrdinal: number,
    scenario: ImageSearchEvaluationScenario,
    latencyMs: number | null,
    errorCode: string,
    requestSent: boolean,
    httpSuccess: boolean,
): ImageSearchCaseResult {
    return {
        case: caseOrdinal,
        scenario,
        requestSent,
        httpSuccess,
        status: 'error',
        mode: null,
        latencyMs,
        recallAt10: null,
        ndcgAt10: null,
        filterCompliance: aggregateProductCompliance([]),
        errorCode,
    };
}

// Ghi lỗi file cục bộ cho các scenario cần ảnh mà không thực hiện request upload nào.
function appendLocalFailure(
    results: ImageSearchCaseResult[],
    evaluationCase: LoadedImageSearchCase,
    errorCode: string,
    onProgress?: (result: ImageSearchCaseResult) => void,
): void {
    const scenarios: ImageSearchEvaluationScenario[] = evaluationCase.textQuery
        ? ['image-only', 'image+text']
        : ['image-only'];
    for (const scenario of scenarios) {
        const result = emptyCaseResult(
            evaluationCase.ordinal,
            scenario,
            null,
            errorCode,
            false,
            false,
        );
        results.push(result);
        onProgress?.(result);
    }
}

// Chuẩn hóa lỗi thành mã không chứa URL, body, đường dẫn file hoặc dữ liệu truy vấn.
function safeErrorCode(error: unknown, fallback: string): string {
    if (error instanceof Error && error.name === 'TimeoutError') {
        return 'REQUEST_TIMEOUT';
    }
    if (error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)) {
        return error.message;
    }
    return fallback;
}

// Dừng batch khi lỗi hạ tầng hoặc contract chung khiến các query sau cũng không thể đo hợp lệ.
function searchStopReason(errorCode: string | undefined): string | null {
    if (errorCode === 'HTTP_429') return 'RATE_LIMITED';
    if (
        errorCode === 'HTTP_401' ||
        errorCode === 'HTTP_403' ||
        errorCode === 'HTTP_404'
    ) {
        return 'SEARCH_ENDPOINT_UNAVAILABLE';
    }
    if (errorCode && /^HTTP_5\d\d$/.test(errorCode)) {
        return 'SEARCH_SERVICE_UNAVAILABLE';
    }
    if (errorCode === 'REQUEST_TIMEOUT' || errorCode === 'HTTP_408') {
        return 'SEARCH_SERVICE_TIMEOUT';
    }
    if (errorCode === 'NETWORK_OR_RESPONSE_ERROR') {
        return 'SEARCH_TRANSPORT_FAILED';
    }
    // Response HTTP 2xx sai contract không tạo số đo hợp lệ, nên dừng trước khi upload case khác.
    if (
        [
            'SEARCH_MODE_MISMATCH',
            'SEARCH_RESPONSE_INVALID',
            'RESPONSE_TOO_LARGE',
            'RESPONSE_BODY_MISSING',
            'RESPONSE_JSON_INVALID',
        ].includes(errorCode ?? '')
    ) {
        return 'SEARCH_CONTRACT_MISMATCH';
    }
    return null;
}

// Lập báo cáo chỉ có aggregate và số thứ tự case; ảnh, path, text và product IDs bị loại bỏ.
function createReport(
    requestedCases: number,
    completedCases: number,
    context: ScenarioEvaluationContext,
): ImageSearchEvaluationReport {
    const imageOnly = context.results.filter(
        (result) => result.scenario === 'image-only',
    );
    const imageAndText = context.results.filter(
        (result) => result.scenario === 'image+text',
    );
    const failedResults = context.results.filter(
        (result) => result.status === 'error',
    );
    const fallbacks = context.results.filter(
        (result) => result.status === 'fallback',
    );

    return {
        schemaVersion: 1,
        createdAt: new Date().toISOString(),
        topK: 10,
        metricDefinitions: {
            recall: 'Macro-average Recall@10 over queries with human-labeled relevant products.',
            ndcg: 'Macro-average NDCG@10 with gain 2^grade - 1 and log2(rank + 1) discount.',
            filterCompliance:
                'Verified compliant returned products / all verified returned products; unknown checks are reported separately.',
            latency:
                'Nearest-rank p50/p95 of successful HTTP search responses; product detail checks are excluded.',
        },
        run: {
            requestedCases,
            completedCases,
            requests: context.searchRequestCount,
            detailLookups: context.detailLookupCount,
            failures: failedResults.length,
            detailLookupFailures: context.detailLookupFailures,
            fallbacks: fallbacks.length,
            stopReason: context.stopReason,
        },
        scenarios: {
            imageOnly: summarizeScenario(imageOnly),
            imageAndText: summarizeScenario(imageAndText),
        },
        cases: context.results,
    };
}

// Xác nhận object JSON trước khi đọc mode hoặc product fields từ response không tin cậy.
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
