// Loader này xác thực nhãn và đường dẫn ảnh cục bộ; ảnh chỉ được đọc lại theo từng case khi chạy.
import { realpath, readFile, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type {
    ImageContentType,
    ImageSearchEvaluationFilters,
    LabeledProductRelevance,
    LoadedImageSearchCase,
} from '@/scripts/image-search-evaluation/evaluation/types';

const MAX_DATASET_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_CASES = 500;
const UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILTER_KEYS = new Set([
    'categoryId',
    'sellerShopId',
    'minPrice',
    'maxPrice',
    'minRating',
    'inStock',
]);

interface ParsedCase {
    queryId: string;
    imagePath: string;
    textQuery?: string;
    filters: ImageSearchEvaluationFilters;
    relevance: LabeledProductRelevance[];
}

// Đọc JSONL có giới hạn kích thước, kiểm tra toàn bộ schema trước khi có thể gọi API.
export async function loadImageSearchDataset(
    datasetPath: string,
): Promise<LoadedImageSearchCase[]> {
    const canonicalDatasetPath = await realpath(datasetPath).catch(() => null);
    if (!canonicalDatasetPath) throw new Error('DATASET_FILE_UNAVAILABLE');

    const datasetStats = await stat(canonicalDatasetPath);
    if (!datasetStats.isFile() || datasetStats.size > MAX_DATASET_BYTES) {
        throw new Error('DATASET_SIZE_OR_TYPE_INVALID');
    }

    const content = await readFile(canonicalDatasetPath, 'utf8');
    const parsedCases: Array<ParsedCase & { resolvedImagePath: string }> = [];
    const queryIds = new Set<string>();
    const lines = content.split(/\r?\n/);

    for (const [lineIndex, rawLine] of lines.entries()) {
        if (!rawLine.trim()) continue;
        if (parsedCases.length >= MAX_CASES) {
            throw new Error('DATASET_CASE_LIMIT_EXCEEDED');
        }

        let rawCase: unknown;
        try {
            rawCase = JSON.parse(rawLine);
        } catch {
            throw new Error(`DATASET_JSON_INVALID_AT_LINE_${lineIndex + 1}`);
        }

        const parsedCase = parseCase(rawCase, lineIndex + 1);
        if (queryIds.has(parsedCase.queryId)) {
            throw new Error(
                `DATASET_QUERY_ID_DUPLICATED_AT_LINE_${lineIndex + 1}`,
            );
        }
        queryIds.add(parsedCase.queryId);

        const resolvedImagePath = await resolveImagePath(
            dirname(canonicalDatasetPath),
            parsedCase.imagePath,
            lineIndex + 1,
        );
        parsedCases.push({ ...parsedCase, resolvedImagePath });
    }

    if (parsedCases.length === 0) throw new Error('DATASET_EMPTY');

    return parsedCases.map((item, index) => ({
        ordinal: index + 1,
        queryId: item.queryId,
        resolvedImagePath: item.resolvedImagePath,
        textQuery: item.textQuery,
        filters: item.filters,
        relevance: item.relevance,
    }));
}

// Chuẩn hóa và kiểm tra schema của một dòng; nhãn dương phải có grade để tính Recall/NDCG.
function parseCase(value: unknown, lineNumber: number): ParsedCase {
    if (!isRecord(value))
        throw new Error(`DATASET_ROW_INVALID_AT_LINE_${lineNumber}`);
    const allowedKeys = new Set([
        'queryId',
        'image',
        'text',
        'filters',
        'relevance',
    ]);
    if (Object.keys(value).some((key) => !allowedKeys.has(key))) {
        throw new Error(`DATASET_ROW_FIELDS_INVALID_AT_LINE_${lineNumber}`);
    }

    if (
        typeof value.queryId !== 'string' ||
        value.queryId.trim().length === 0 ||
        value.queryId.length > 80
    ) {
        throw new Error(`DATASET_QUERY_ID_INVALID_AT_LINE_${lineNumber}`);
    }
    if (
        typeof value.image !== 'string' ||
        value.image.trim().length === 0 ||
        isAbsolute(value.image)
    ) {
        throw new Error(`DATASET_IMAGE_PATH_INVALID_AT_LINE_${lineNumber}`);
    }

    const textQuery = parseTextQuery(value.text, lineNumber);
    const filters = parseFilters(value.filters, lineNumber);
    const relevance = parseRelevance(value.relevance, lineNumber);

    return {
        queryId: value.queryId.trim(),
        imagePath: value.image,
        textQuery,
        filters,
        relevance,
    };
}

// Chỉ cho text truy vấn tùy chọn đi qua đúng giới hạn 120 ký tự của storefront.
function parseTextQuery(
    value: unknown,
    lineNumber: number,
): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string' || value.length > 120) {
        throw new Error(`DATASET_TEXT_QUERY_INVALID_AT_LINE_${lineNumber}`);
    }
    const normalized = value.trim();
    return normalized.length ? normalized : undefined;
}

// Chỉ nhận filter được API ảnh hỗ trợ; sort bị loại để evaluator đo thứ tự retrieval tự nhiên.
function parseFilters(
    value: unknown,
    lineNumber: number,
): ImageSearchEvaluationFilters {
    if (value === undefined || value === null) return {};
    if (
        !isRecord(value) ||
        Object.keys(value).some((key) => !FILTER_KEYS.has(key))
    ) {
        throw new Error(`DATASET_FILTERS_INVALID_AT_LINE_${lineNumber}`);
    }

    const filters: ImageSearchEvaluationFilters = {};
    for (const key of ['categoryId', 'sellerShopId'] as const) {
        const item = value[key];
        if (item === undefined || item === null) continue;
        if (typeof item !== 'string' || !UUID_PATTERN.test(item)) {
            throw new Error(`DATASET_FILTERS_INVALID_AT_LINE_${lineNumber}`);
        }
        filters[key] = item;
    }

    for (const key of ['minPrice', 'maxPrice', 'minRating'] as const) {
        const item = value[key];
        if (item === undefined || item === null) continue;
        const maximum = key === 'minRating' ? 5 : Number.MAX_SAFE_INTEGER;
        if (
            typeof item !== 'number' ||
            !Number.isFinite(item) ||
            item < 0 ||
            item > maximum ||
            (key !== 'minRating' && decimalPlaces(item) > 2)
        ) {
            throw new Error(`DATASET_FILTERS_INVALID_AT_LINE_${lineNumber}`);
        }
        filters[key] = item;
    }

    if (filters.minPrice !== undefined && filters.maxPrice !== undefined) {
        if (filters.minPrice > filters.maxPrice) {
            throw new Error(
                `DATASET_PRICE_RANGE_INVALID_AT_LINE_${lineNumber}`,
            );
        }
    }
    if (value.inStock !== undefined && value.inStock !== null) {
        if (typeof value.inStock !== 'boolean') {
            throw new Error(`DATASET_FILTERS_INVALID_AT_LINE_${lineNumber}`);
        }
        filters.inStock = value.inStock;
    }

    return filters;
}

// Nhãn chỉ chứa sản phẩm có liên quan; grade 1–3 tạo gain phân cấp cho NDCG.
function parseRelevance(
    value: unknown,
    lineNumber: number,
): LabeledProductRelevance[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > 100) {
        throw new Error(`DATASET_RELEVANCE_INVALID_AT_LINE_${lineNumber}`);
    }

    const ids = new Set<string>();
    const relevance = value.map((item) => {
        // UUID không phân biệt hoa thường nên normalize trước khi dò trùng và lưu nhãn.
        const normalizedProductId =
            isRecord(item) && typeof item.productId === 'string'
                ? item.productId.toLowerCase()
                : '';
        if (
            !isRecord(item) ||
            typeof item.productId !== 'string' ||
            !UUID_PATTERN.test(item.productId) ||
            !Number.isInteger(item.grade) ||
            (item.grade as number) < 1 ||
            (item.grade as number) > 3 ||
            ids.has(normalizedProductId)
        ) {
            throw new Error(`DATASET_RELEVANCE_INVALID_AT_LINE_${lineNumber}`);
        }
        ids.add(normalizedProductId);
        return {
            productId: normalizedProductId,
            grade: item.grade as number,
        };
    });

    return relevance;
}

// realpath chặn cả path traversal lẫn symlink thoát khỏi thư mục dataset.
async function resolveImagePath(
    datasetDirectory: string,
    imagePath: string,
    lineNumber: number,
): Promise<string> {
    try {
        const candidate = resolve(datasetDirectory, imagePath);
        const canonicalCandidate = await realpath(candidate);
        const relativePath = relative(datasetDirectory, canonicalCandidate);
        const escapedRoot =
            relativePath === '..' ||
            relativePath.startsWith(`..${sep}`) ||
            isAbsolute(relativePath);
        if (escapedRoot || !(await stat(canonicalCandidate)).isFile()) {
            throw new Error('OUTSIDE_DATASET');
        }
        return canonicalCandidate;
    } catch {
        throw new Error(`DATASET_IMAGE_PATH_INVALID_AT_LINE_${lineNumber}`);
    }
}

// Đọc một ảnh đúng lúc chạy và từ chối file quá lớn hoặc signature không khớp định dạng hỗ trợ.
export async function readValidatedQueryImage(
    imagePath: string,
): Promise<{ bytes: Buffer; contentType: ImageContentType }> {
    const imageStats = await stat(imagePath);
    if (
        !imageStats.isFile() ||
        imageStats.size === 0 ||
        imageStats.size > MAX_IMAGE_BYTES
    ) {
        throw new Error('QUERY_IMAGE_SIZE_INVALID');
    }

    const bytes = await readFile(imagePath);
    if (bytes.byteLength > MAX_IMAGE_BYTES)
        throw new Error('QUERY_IMAGE_SIZE_INVALID');
    const contentType = detectImageContentType(bytes);
    if (!contentType) throw new Error('QUERY_IMAGE_CONTENT_INVALID');
    return { bytes, contentType };
}

// Nhận dạng magic bytes thay vì tin phần mở rộng hoặc metadata do người tạo dataset khai báo.
function detectImageContentType(bytes: Buffer): ImageContentType | null {
    const isJpeg =
        bytes.length >= 3 &&
        bytes[0] === 0xff &&
        bytes[1] === 0xd8 &&
        bytes[2] === 0xff;
    const pngSignature = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    const isPng =
        bytes.length >= pngSignature.length &&
        bytes.subarray(0, 8).equals(pngSignature);
    const isWebp =
        bytes.length >= 12 &&
        bytes.toString('ascii', 0, 4) === 'RIFF' &&
        bytes.toString('ascii', 8, 12) === 'WEBP';

    if (isJpeg) return 'image/jpeg';
    if (isPng) return 'image/png';
    if (isWebp) return 'image/webp';
    return null;
}

// Kiểm tra object JSON trước khi truy cập field để lỗi input không rơi thành TypeError khó hiểu.
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Tránh số thập phân giá có độ chính xác vượt giới hạn DTO của Product Service.
function decimalPlaces(value: number): number {
    const fraction = value.toString().split('.')[1];
    return fraction?.length ?? 0;
}
