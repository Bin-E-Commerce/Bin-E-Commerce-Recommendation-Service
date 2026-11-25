// Unit tests bảo vệ giới hạn JSONL, đường dẫn ảnh và xác thực signature trước upload.
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    loadImageSearchDataset,
    readValidatedQueryImage,
} from '@/scripts/image-search-evaluation/dataset/dataset-loader';

const productId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('image search dataset loader', () => {
    let temporaryDirectory: string;

    // Mỗi test dùng thư mục riêng để dataset và ảnh không chia sẻ state.
    beforeEach(async () => {
        temporaryDirectory = await mkdtemp(
            join(tmpdir(), 'image-search-eval-'),
        );
    });

    // Xóa fixture cục bộ sau test; không chạm vào file bên ngoài thư mục tạm.
    afterEach(async () => {
        await rm(temporaryDirectory, { recursive: true, force: true });
    });

    // Dataset hợp lệ giữ path đã canonicalize và chỉ chứa label cần cho retrieval.
    it('should load a labeled case and resolve its image beneath the dataset root', async () => {
        // Arrange
        const target = loadImageSearchDataset;
        const imageDirectory = join(temporaryDirectory, 'images');
        await mkdir(imageDirectory);
        const imagePath = join(imageDirectory, 'query.png');
        await writeFile(imagePath, pngSignature());
        await writeDataset(
            temporaryDirectory,
            JSON.stringify({
                queryId: 'case-1',
                image: 'images/query.png',
                text: 'áo khoác xanh',
                filters: { inStock: true, minPrice: 100 },
                relevance: [{ productId, grade: 3 }],
            }),
        );

        // Act
        const result = await target(join(temporaryDirectory, 'queries.jsonl'));

        // Assert
        expect(result).toEqual([
            {
                ordinal: 1,
                queryId: 'case-1',
                resolvedImagePath: imagePath,
                textQuery: 'áo khoác xanh',
                filters: { inStock: true, minPrice: 100 },
                relevance: [{ productId, grade: 3 }],
            },
        ]);
    });

    // Loader từ chối path traversal trước khi request có thể gửi file ngoài dataset.
    it('should reject image paths that escape the dataset directory', async () => {
        // Arrange
        const target = loadImageSearchDataset;
        await writeDataset(
            temporaryDirectory,
            JSON.stringify({
                queryId: 'case-1',
                image: '../outside.png',
                relevance: [{ productId, grade: 1 }],
            }),
        );

        // Act & Assert
        await expect(
            target(join(temporaryDirectory, 'queries.jsonl')),
        ).rejects.toThrow('DATASET_IMAGE_PATH_INVALID_AT_LINE_1');
    });

    // Filter typos are rejected to prevent evaluating a different contract than the API receives.
    it('should reject unsupported filters and inverted price ranges', async () => {
        // Arrange
        const target = loadImageSearchDataset;
        await writeImageAndDataset(temporaryDirectory, {
            queryId: 'case-1',
            image: 'query.png',
            filters: { inStok: true },
            relevance: [{ productId, grade: 1 }],
        });

        // Act & Assert
        await expect(
            target(join(temporaryDirectory, 'queries.jsonl')),
        ).rejects.toThrow('DATASET_FILTERS_INVALID_AT_LINE_1');

        // Arrange
        await writeImageAndDataset(temporaryDirectory, {
            queryId: 'case-2',
            image: 'query.png',
            filters: { minPrice: 300, maxPrice: 200 },
            relevance: [{ productId, grade: 1 }],
        });

        // Act & Assert
        await expect(
            target(join(temporaryDirectory, 'queries.jsonl')),
        ).rejects.toThrow('DATASET_PRICE_RANGE_INVALID_AT_LINE_1');
    });

    // Case ID lặp làm mất khả năng đối chiếu labels nên dataset phải dừng trước evaluation.
    it('should reject duplicate query IDs', async () => {
        // Arrange
        const target = loadImageSearchDataset;
        const row = JSON.stringify({
            queryId: 'same-case',
            image: 'query.png',
            relevance: [{ productId, grade: 1 }],
        });
        await writeFile(join(temporaryDirectory, 'query.png'), pngSignature());
        await writeDataset(temporaryDirectory, `${row}\n${row}`);

        // Act & Assert
        await expect(
            target(join(temporaryDirectory, 'queries.jsonl')),
        ).rejects.toThrow('DATASET_QUERY_ID_DUPLICATED_AT_LINE_2');
    });

    // UUID viết hoa/thường khác nhau vẫn là cùng Product và không được nhân đôi nhãn.
    it('should reject duplicate relevance IDs regardless of UUID casing', async () => {
        // Arrange
        const target = loadImageSearchDataset;
        await writeImageAndDataset(temporaryDirectory, {
            queryId: 'case-1',
            image: 'query.png',
            relevance: [
                { productId, grade: 3 },
                { productId: productId.toUpperCase(), grade: 1 },
            ],
        });

        // Act & Assert
        await expect(
            target(join(temporaryDirectory, 'queries.jsonl')),
        ).rejects.toThrow('DATASET_RELEVANCE_INVALID_AT_LINE_1');
    });

    // Magic bytes bepaalt MIME; tên file hoặc JSONL không thể giả danh một định dạng ảnh khác.
    it('should infer supported image content types from file signatures', async () => {
        // Arrange
        const target = readValidatedQueryImage;
        const imagePath = join(temporaryDirectory, 'misnamed.bin');
        await writeFile(imagePath, pngSignature());

        // Act
        const result = await target(imagePath);

        // Assert
        expect(result.contentType).toBe('image/png');
        expect(result.bytes).toEqual(pngSignature());
    });

    // Bytes không có signature JPEG/PNG/WebP hợp lệ không được chuyển tới Product API.
    it('should reject unsupported image bytes', async () => {
        // Arrange
        const target = readValidatedQueryImage;
        const imagePath = join(temporaryDirectory, 'text.txt');
        await writeFile(imagePath, Buffer.from('not an image'));

        // Act & Assert
        await expect(target(imagePath)).rejects.toThrow(
            'QUERY_IMAGE_CONTENT_INVALID',
        );
    });
});

// Tạo fixture PNG signature tối thiểu vì loader xác thực container header, không decode ảnh.
function pngSignature(): Buffer {
    return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
}

// Ghi dataset JSONL vào fixture sau khi ảnh query được tạo cục bộ.
async function writeDataset(directory: string, content: string): Promise<void> {
    await writeFile(join(directory, 'queries.jsonl'), `${content}\n`, 'utf8');
}

// Tạo cùng một ảnh fixture để các test chỉ kiểm tra validation JSONL đang xét.
async function writeImageAndDataset(
    directory: string,
    row: Record<string, unknown>,
): Promise<void> {
    await writeFile(join(directory, 'query.png'), pngSignature());
    await writeDataset(directory, JSON.stringify(row));
}
