import { ConfigService } from '@nestjs/config';
import type { RecommendationPrimaryImageMedia } from '@common/kafka/events/recommendation.events';
import { MediaImageClient } from '@/modules/catalog/image-index/application/clients/catalog-media/media-image.client';

describe('MediaImageClient internal asset route', () => {
    const media: RecommendationPrimaryImageMedia = {
        ownerId: 'owner-123',
        assetId: 'asset-456',
        purpose: 'product_image',
    };

    // Cùng base URL và internal token như Recommendation trong Compose.
    const createClient = () =>
        new MediaImageClient({
            get: (key: string, fallback?: string) =>
                ({
                    MEDIA_SERVICE_URL: 'http://media.test/',
                    INTERNAL_SERVICE_TOKEN: 'test-token',
                })[key] ?? fallback,
        } as ConfigService);

    // Khôi phục fetch spy để test này không ảnh hưởng các client test khác.
    afterEach(() => {
        jest.restoreAllMocks();
    });

    // Route phải khớp @Controller('media/assets') + @Get('internal/assets/:assetId/download') của Media.
    it('should download through the Media Service asset route', async () => {
        const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(Buffer.from('image-bytes'), {
                status: 200,
                headers: { 'content-type': 'image/jpeg' },
            }),
        );

        await expect(createClient().download(media)).resolves.toMatchObject({
            body: Buffer.from('image-bytes'),
            contentType: 'image/jpeg',
        });
        expect(fetchSpy).toHaveBeenCalledWith(
            'http://media.test/api/v1/media/assets/internal/assets/asset-456/download?purpose=product_image',
            expect.objectContaining({
                headers: {
                    'x-internal-service-token': 'test-token',
                    'x-user-id': 'owner-123',
                },
            }),
        );
    });

    // 404 của đúng endpoint chỉ biểu thị asset đã mất hoặc không thuộc owner.
    it('should treat a missing asset as a permanent skip', async () => {
        jest.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(null, { status: 404 }),
        );

        await expect(createClient().download(media)).resolves.toBeNull();
    });
});
