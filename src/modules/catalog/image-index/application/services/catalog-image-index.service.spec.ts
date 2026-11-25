// Kiểm tra orchestration index và retrieval độc lập, không kết nối Media/AI/Qdrant thật.
import {
    PayloadTooLargeException,
    ServiceUnavailableException,
    UnprocessableEntityException,
    UnsupportedMediaTypeException,
} from '@nestjs/common';
import { MetricsService } from '@/modules/health/metrics.service';
import { CatalogImageIndexService } from '@/modules/catalog/image-index/application/services/catalog-image-index.service';
import type {
    CatalogImageEmbeddingPort,
    CatalogImageMediaPort,
    CatalogImageProductSnapshotPort,
    CatalogImageVectorIndexPort,
} from '@/modules/catalog/image-index/application/ports/image-index.ports';
import {
    IMAGE_SEARCH_PREPROCESS_VERSION,
    type CatalogImageProductSnapshot,
} from '@/modules/catalog/image-index/application/types/image-index.type';

describe('CatalogImageIndexService', () => {
    let target: CatalogImageIndexService;
    let mockProducts: jest.Mocked<CatalogImageProductSnapshotPort>;
    let mockMedia: jest.Mocked<CatalogImageMediaPort>;
    let mockAi: jest.Mocked<CatalogImageEmbeddingPort>;
    let mockVectors: jest.Mocked<CatalogImageVectorIndexPort>;

    // Mỗi test nhận collaborators mới để retry/result của case trước không rò sang case kế tiếp.
    beforeEach(() => {
        mockProducts = {
            getSnapshot: jest.fn(),
            getPage: jest.fn(),
        };
        mockMedia = { download: jest.fn() };
        mockAi = {
            isReady: jest.fn().mockResolvedValue(true),
            embedImage: jest.fn(),
        };
        mockVectors = {
            ensureReady: jest.fn().mockResolvedValue(undefined),
            isCurrent: jest.fn().mockResolvedValue(false),
            upsertImage: jest.fn().mockResolvedValue(true),
            markNotIndexable: jest.fn().mockResolvedValue(false),
            searchCandidates: jest.fn().mockResolvedValue([]),
        };
        target = new CatalogImageIndexService(
            { enabled: true },
            mockProducts,
            mockMedia,
            mockAi,
            mockVectors,
            new MetricsService(),
        );
    });

    // Snapshot giả là contract tối thiểu lấy từ Product, không mang URL/giá/tồn kho vào index worker.
    function makeSnapshot(
        status: CatalogImageProductSnapshot['status'] = 'ACTIVE',
    ): CatalogImageProductSnapshot {
        const primaryImageMedia = {
            ownerId: '20000000-0000-4000-8000-000000000002',
            assetId: '30000000-0000-4000-8000-000000000003',
            purpose: 'product_image' as const,
        };
        return {
            productId: '10000000-0000-4000-8000-000000000001',
            status,
            catalogRevision: '12',
            images: [primaryImageMedia],
            primaryImageMedia,
        };
    }

    // Query chỉ đi qua cổng đọc vector; initialization có side effect chỉ được gọi khi indexing.
    it('should search without initializing or writing the vector index', async () => {
        // Arrange
        const query = {
            modelVersion: 'pe-core-s16-384-r255fa76e',
            preprocessVersion: IMAGE_SEARCH_PREPROCESS_VERSION,
            vector: [1, ...Array<number>(511).fill(0)],
            limit: 10,
        };

        // Act
        const result = await target.searchCandidates(query);

        // Assert
        expect(result).toEqual([]);
        expect(mockVectors.searchCandidates).toHaveBeenCalledWith(query);
        expect(mockVectors.ensureReady).not.toHaveBeenCalled();
        expect(mockAi.embedImage).not.toHaveBeenCalled();
    });

    // Sản phẩm inactive chỉ ghi tombstone và tuyệt đối không tải ảnh hay gọi AI.
    it('should tombstone inactive product without downloading image', async () => {
        // Arrange
        const snapshot = makeSnapshot('INACTIVE');
        mockProducts.getSnapshot.mockResolvedValue(snapshot);

        // Act
        const result = await target.indexEvent(snapshot.productId, '12');

        // Assert
        expect(result).toBe('skipped');
        expect(mockVectors.markNotIndexable).toHaveBeenCalledWith(
            snapshot.productId,
            '12',
        );
        expect(mockMedia.download).not.toHaveBeenCalled();
        expect(mockAi.embedImage).not.toHaveBeenCalled();
    });

    // Khi chưa tải được ảnh nào, tombstone để dừng trả candidate cũ và cho phép lượt index sau thử lại.
    it('should skip and tombstone active product when its media asset is missing', async () => {
        // Arrange
        const snapshot = makeSnapshot();
        mockProducts.getSnapshot.mockResolvedValue(snapshot);
        mockMedia.download.mockResolvedValue(null);

        // Act
        const result = await target.indexEvent(snapshot.productId, '12');

        // Assert
        expect(result).toBe('skipped');
        expect(mockVectors.markNotIndexable).toHaveBeenCalledWith(
            snapshot.productId,
            snapshot.catalogRevision,
        );
        expect(mockAi.embedImage).not.toHaveBeenCalled();
        expect(mockVectors.upsertImage).not.toHaveBeenCalled();
    });

    // Ảnh catalog AI không giải mã được bị tombstone, còn lỗi hạ tầng phải thoát ra để operator retry.
    it('should skip and tombstone active product when AI rejects its image bytes', async () => {
        // Arrange
        const snapshot = makeSnapshot();
        mockProducts.getSnapshot.mockResolvedValue(snapshot);
        mockMedia.download.mockResolvedValue({
            body: Buffer.from('invalid-image'),
            contentType: 'image/png',
        });
        mockAi.embedImage.mockRejectedValue(
            new UnprocessableEntityException('AI_IMAGE_INPUT_INVALID'),
        );

        // Act
        const result = await target.indexEvent(snapshot.productId, '12');

        // Assert
        expect(result).toBe('skipped');
        expect(mockVectors.markNotIndexable).toHaveBeenCalledWith(
            snapshot.productId,
            snapshot.catalogRevision,
        );
        expect(mockVectors.upsertImage).not.toHaveBeenCalled();
    });

    // Asset hợp lệ chỉ upsert khi revision/ref chưa đổi giữa lúc tải Media và inference.
    it('should index active product after rechecking current product revision', async () => {
        // Arrange
        const snapshot = makeSnapshot();
        const galleryImage = {
            ownerId: '20000000-0000-4000-8000-000000000002',
            assetId: '30000000-0000-4000-8000-000000000004',
            purpose: 'product_image' as const,
        };
        snapshot.images.push(galleryImage);
        mockProducts.getSnapshot
            .mockResolvedValueOnce(snapshot)
            .mockResolvedValueOnce(snapshot);
        mockMedia.download.mockResolvedValue({
            body: Buffer.from('image'),
            contentType: 'image/png',
        });
        mockAi.embedImage.mockResolvedValue({
            modelVersion: 'pe-core-s16-384-r255fa76e',
            dimensions: 512,
            preprocessVersion: IMAGE_SEARCH_PREPROCESS_VERSION,
            vector: new Array(512).fill(0.01),
        });

        // Act
        const result = await target.indexEvent(snapshot.productId, '11');

        // Assert
        expect(result).toBe('indexed');
        expect(mockProducts.getSnapshot).toHaveBeenCalledTimes(2);
        expect(mockMedia.download).toHaveBeenNthCalledWith(
            1,
            snapshot.primaryImageMedia,
        );
        expect(mockMedia.download).toHaveBeenNthCalledWith(2, galleryImage);
        expect(mockAi.embedImage).toHaveBeenCalledTimes(2);
        expect(mockVectors.upsertImage).toHaveBeenCalledWith(
            snapshot.productId,
            '12',
            expect.any(String),
            [expect.any(Array), expect.any(Array)],
        );
    });

    // Ảnh mất, quá lớn hoặc sai MIME chỉ bị loại riêng; ảnh hợp lệ còn lại vẫn tạo candidate.
    it.each([
        null,
        new PayloadTooLargeException(),
        new UnsupportedMediaTypeException(),
    ])(
        'should index the remaining gallery when one asset is invalid (%s)',
        async (error) => {
            const snapshot = makeSnapshot();
            const galleryImage = {
                ownerId: '20000000-0000-4000-8000-000000000002',
                assetId: '30000000-0000-4000-8000-000000000004',
                purpose: 'product_image' as const,
            };
            snapshot.images.push(galleryImage);
            mockProducts.getSnapshot
                .mockResolvedValueOnce(snapshot)
                .mockResolvedValueOnce(snapshot);
            if (error) mockMedia.download.mockRejectedValueOnce(error);
            else mockMedia.download.mockResolvedValueOnce(null);
            mockMedia.download.mockResolvedValueOnce({
                body: Buffer.from('image'),
                contentType: 'image/png',
            });
            mockAi.embedImage.mockResolvedValue({
                modelVersion: 'pe-core-s16-384-r255fa76e',
                dimensions: 512,
                preprocessVersion: IMAGE_SEARCH_PREPROCESS_VERSION,
                vector: new Array(512).fill(0.01),
            });

            const result = await target.indexEvent(snapshot.productId, '12');

            expect(result).toBe('indexed');
            expect(mockAi.embedImage).toHaveBeenCalledTimes(1);
            expect(mockVectors.markNotIndexable).not.toHaveBeenCalled();
            expect(mockVectors.upsertImage).toHaveBeenCalledWith(
                snapshot.productId,
                '12',
                expect.any(String),
                [expect.any(Array)],
            );
        },
    );

    // Media ngắt tạm thời phải để Kafka phát lại; không ghi tombstone cho lỗi hạ tầng.
    it('should preserve the index on a transient media failure', async () => {
        const snapshot = makeSnapshot();
        mockProducts.getSnapshot.mockResolvedValue(snapshot);
        const failure = new ServiceUnavailableException(
            'MEDIA_IMAGE_DOWNLOAD_FAILED_503',
        );
        mockMedia.download.mockRejectedValue(failure);

        await expect(
            target.indexEvent(snapshot.productId, '12'),
        ).rejects.toThrow(failure);

        expect(mockVectors.markNotIndexable).not.toHaveBeenCalled();
        expect(mockVectors.upsertImage).not.toHaveBeenCalled();
    });

    // Giữ vector ảnh bìa khi ảnh phụ trả 404, sau đó backfill đủ gallery cùng revision khi Media phục hồi.
    it('should fill the missing gallery vector after Media recovers', async () => {
        const snapshot = makeSnapshot();
        snapshot.images.push({
            ownerId: '20000000-0000-4000-8000-000000000002',
            assetId: '30000000-0000-4000-8000-000000000004',
            purpose: 'product_image',
        });
        mockProducts.getSnapshot.mockResolvedValue(snapshot);
        mockProducts.getPage.mockResolvedValue({
            items: [snapshot],
            nextCursor: null,
        });
        const image = { body: Buffer.from('image'), contentType: 'image/png' };
        mockMedia.download
            .mockResolvedValueOnce(image)
            .mockResolvedValueOnce(null)
            .mockResolvedValue(image);
        const vector = [1, ...Array<number>(511).fill(0)];
        const restoredVector = [...Array<number>(511).fill(0), 1];
        const primaryEmbedding = {
            modelVersion: 'pe-core-s16-384-r255fa76e',
            dimensions: 512,
            preprocessVersion: IMAGE_SEARCH_PREPROCESS_VERSION,
            vector,
        };
        mockAi.embedImage
            .mockResolvedValueOnce(primaryEmbedding)
            .mockResolvedValueOnce(primaryEmbedding)
            .mockResolvedValueOnce({
                ...primaryEmbedding,
                vector: restoredVector,
            });

        // Lượt sau đọc lại đúng sản phẩm dù catalog chưa phát sinh revision mới.
        await target.indexEvent(snapshot.productId, snapshot.catalogRevision);
        const result = await target.backfill(undefined, 1);

        const [first, second] = mockVectors.upsertImage.mock.calls;
        expect(first).toEqual([
            snapshot.productId,
            snapshot.catalogRevision,
            expect.any(String),
            [vector],
        ]);
        expect(second).toEqual([
            snapshot.productId,
            snapshot.catalogRevision,
            first?.[2],
            [vector, restoredVector],
        ]);
        expect(mockVectors.isCurrent).toHaveBeenNthCalledWith(
            2,
            snapshot.productId,
            snapshot.catalogRevision,
            first?.[2],
            2,
        );
        expect(result.processed).toBe(1);
    });

    // Cùng revision và media fingerprint đã index thì redelivery không tốn Media/AI request.
    it('should skip duplicate revision and fingerprint', async () => {
        // Arrange
        const snapshot = makeSnapshot();
        mockProducts.getSnapshot.mockResolvedValue(snapshot);
        mockVectors.isCurrent.mockResolvedValue(true);

        // Act
        const result = await target.indexEvent(snapshot.productId, '12');

        // Assert
        expect(result).toBe('skipped');
        expect(mockMedia.download).not.toHaveBeenCalled();
        expect(mockAi.embedImage).not.toHaveBeenCalled();
        expect(mockVectors.upsertImage).not.toHaveBeenCalled();
    });

    // Cursor batch luôn tuần tự và trả nextCursor nguyên trạng để operator tiếp tục lần gọi sau.
    it('should process bounded backfill page and return next cursor', async () => {
        // Arrange
        const snapshot = makeSnapshot();
        mockProducts.getPage.mockResolvedValue({
            items: [snapshot],
            nextCursor: snapshot.productId,
        });
        mockProducts.getSnapshot.mockResolvedValue(snapshot);
        mockVectors.isCurrent.mockResolvedValue(true);

        // Act
        const result = await target.backfill(undefined, 25);

        // Assert
        expect(result).toEqual({
            processed: 0,
            skipped: 1,
            nextCursor: snapshot.productId,
        });
        expect(mockProducts.getPage).toHaveBeenCalledWith(undefined, 25);
        expect(mockProducts.getSnapshot).toHaveBeenCalledTimes(1);
    });
});
