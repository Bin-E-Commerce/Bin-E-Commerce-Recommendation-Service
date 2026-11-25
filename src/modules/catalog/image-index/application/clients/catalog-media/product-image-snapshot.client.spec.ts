// Kiểm tra snapshot gallery từ Product được giới hạn và xác thực trước khi gọi Media hoặc AI.
import { ConfigService } from '@nestjs/config';
import { ProductImageSnapshotClient } from '@/modules/catalog/image-index/application/clients/catalog-media/product-image-snapshot.client';

describe('ProductImageSnapshotClient', () => {
    // Mỗi client chỉ nhận URL nội bộ/token giả; test không gọi Product Service thật.
    function createTarget(): ProductImageSnapshotClient {
        return new ProductImageSnapshotClient({
            get: (key: string, fallback?: string) =>
                ({
                    PRODUCT_SERVICE_URL: 'http://product.test',
                    INTERNAL_SERVICE_TOKEN: 'internal-test-token',
                })[key] ?? fallback,
        } as ConfigService);
    }

    // Gallery refs được parse theo thứ tự Product và không đưa URL/owner không hợp lệ xuống Media client.
    it('should parse a bounded gallery while retaining the primary reference', async () => {
        const ownerId = '20000000-0000-4000-8000-000000000002';
        const firstAssetId = '30000000-0000-4000-8000-000000000003';
        const secondAssetId = '30000000-0000-4000-8000-000000000004';
        const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(
                JSON.stringify({
                    productId: '10000000-0000-4000-8000-000000000001',
                    status: 'ACTIVE',
                    catalogRevision: '12',
                    images: [
                        {
                            ownerId,
                            assetId: firstAssetId,
                            purpose: 'product_image',
                        },
                        {
                            ownerId,
                            assetId: secondAssetId,
                            purpose: 'product_image',
                        },
                    ],
                    primaryImageMedia: {
                        ownerId,
                        assetId: firstAssetId,
                        purpose: 'product_image',
                    },
                }),
            ),
        );

        try {
            const snapshot = await createTarget().getSnapshot(
                '10000000-0000-4000-8000-000000000001',
            );

            expect(snapshot?.images.map(({ assetId }) => assetId)).toEqual([
                firstAssetId,
                secondAssetId,
            ]);
            expect(snapshot?.primaryImageMedia?.assetId).toBe(firstAssetId);
        } finally {
            fetchMock.mockRestore();
        }
    });

    // Bản Product cũ chỉ có primaryImageMedia vẫn index được trong lúc rolling deploy.
    it('should fall back to the legacy primary image when gallery is absent', async () => {
        const ownerId = '20000000-0000-4000-8000-000000000002';
        const assetId = '30000000-0000-4000-8000-000000000003';
        const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(
                JSON.stringify({
                    productId: '10000000-0000-4000-8000-000000000001',
                    status: 'ACTIVE',
                    catalogRevision: '12',
                    primaryImageMedia: {
                        ownerId,
                        assetId,
                        purpose: 'product_image',
                    },
                }),
            ),
        );

        try {
            const snapshot = await createTarget().getSnapshot(
                '10000000-0000-4000-8000-000000000001',
            );

            expect(snapshot?.images).toEqual([
                { ownerId, assetId, purpose: 'product_image' },
            ]);
        } finally {
            fetchMock.mockRestore();
        }
    });

    // Snapshot vượt giới hạn bị từ chối trước khi tải ảnh để giới hạn RAM và inference không phụ thuộc server caller.
    it('should reject snapshots with more gallery images than the shared limit', async () => {
        const image = {
            ownerId: '20000000-0000-4000-8000-000000000002',
            assetId: '30000000-0000-4000-8000-000000000003',
            purpose: 'product_image',
        };
        const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(
                JSON.stringify({
                    productId: '10000000-0000-4000-8000-000000000001',
                    status: 'ACTIVE',
                    catalogRevision: '12',
                    images: Array.from({ length: 6 }, () => image),
                }),
            ),
        );

        try {
            await expect(
                createTarget().getSnapshot(
                    '10000000-0000-4000-8000-000000000001',
                ),
            ).rejects.toThrow('PRODUCT_IMAGE_SNAPSHOT_IMAGES_INVALID');
        } finally {
            fetchMock.mockRestore();
        }
    });
});
