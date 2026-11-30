// Tests session adapter với Redis mock để kiểm tra TTL và phân biệt miss với lỗi dependency.
import { ServiceUnavailableException } from '@nestjs/common';
import type Redis from 'ioredis';
import { CatalogImageSearchSessionRedis } from '@/modules/catalog/image-index/infrastructure/repositories/search-session/catalog-image-search-session.redis';

describe('CatalogImageSearchSessionRedis', () => {
    // Candidate không chứa giá/ảnh/vector; session chỉ phục vụ rank và Product revalidation.
    const candidate = {
        productId: '10000000-0000-4000-8000-000000000001',
        catalogRevision: '7',
        imageFingerprint: 'a'.repeat(64),
        rank: 1,
        similarityScore: 0.84,
    };

    // Adapter được tạo với Redis mock mới cho từng ca, không kết nối service ngoài.
    function createTarget(
        redis: Pick<Redis, 'get' | 'set'>,
    ): CatalogImageSearchSessionRedis {
        return new CatalogImageSearchSessionRedis(redis as Redis);
    }

    // Session write có TTL 600 giây và UUID key không chứa user/session identity.
    it('should save a bounded candidate list with ten-minute TTL', async () => {
        const redis = {
            get: jest.fn(),
            set: jest.fn().mockResolvedValue('OK'),
        };
        const target = createTarget(redis);

        const searchId = await target.create([candidate]);

        expect(searchId).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        );
        expect(redis.set).toHaveBeenCalledWith(
            `recommendation:image-search:session:${searchId}`,
            JSON.stringify([candidate]),
            'EX',
            600,
            'NX',
        );
    });

    // Session giữ cosine và các bằng chứng xếp hạng; dữ liệu cũ thiếu marker vẫn đọc được.
    it('should preserve valid ranking evidence and reject malformed metadata', async () => {
        // Arrange
        const clusterCandidate = { ...candidate, inSimilarImageCluster: true };
        const layoutCandidate = {
            ...candidate,
            keyboardLayoutReferenceId: '10000000-0000-4000-8000-000000000002',
        };
        const mockRedis = {
            get: jest
                .fn()
                .mockResolvedValueOnce(JSON.stringify([candidate]))
                .mockResolvedValueOnce(JSON.stringify([clusterCandidate]))
                .mockResolvedValueOnce(JSON.stringify([layoutCandidate]))
                .mockResolvedValueOnce(
                    JSON.stringify([{ ...candidate, similarityScore: 2 }]),
                )
                .mockResolvedValueOnce(
                    JSON.stringify([
                        { ...candidate, inSimilarImageCluster: 'true' },
                    ]),
                )
                .mockResolvedValueOnce(
                    JSON.stringify([
                        {
                            ...candidate,
                            keyboardLayoutReferenceId: 'invalid-id',
                        },
                    ]),
                ),
            set: jest.fn(),
        };
        const target = createTarget(mockRedis);
        const id = '10000000-0000-4000-8000-000000000001';

        // Act & Assert
        await expect(target.get(id)).resolves.toEqual([candidate]);
        await expect(target.get(id)).resolves.toEqual([clusterCandidate]);
        await expect(target.get(id)).resolves.toEqual([layoutCandidate]);
        await expect(target.get(id)).rejects.toThrow(
            'IMAGE_SEARCH_SESSION_DATA_INVALID',
        );
        await expect(target.get(id)).rejects.toThrow(
            'IMAGE_SEARCH_SESSION_DATA_INVALID',
        );
        await expect(target.get(id)).rejects.toThrow(
            'IMAGE_SEARCH_SESSION_DATA_INVALID',
        );
    });

    // Redis key không còn tồn tại là TTL miss, không bị nhầm thành service outage.
    it('should return null when a session expired', async () => {
        const redis = {
            get: jest.fn().mockResolvedValue(null),
            set: jest.fn(),
        };
        const target = createTarget(redis);

        await expect(
            target.get('10000000-0000-4000-8000-000000000001'),
        ).resolves.toBeNull();
    });

    // Redis outage phải thành 503 để Product fallback chữ thay vì trả 410 giả.
    it('should reject with service unavailable when Redis read fails', async () => {
        const redis = {
            get: jest.fn().mockRejectedValue(new Error('redis down')),
            set: jest.fn(),
        };
        const target = createTarget(redis);

        await expect(
            target.get('10000000-0000-4000-8000-000000000001'),
        ).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
});
