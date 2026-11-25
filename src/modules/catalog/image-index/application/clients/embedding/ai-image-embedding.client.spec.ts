import { ConfigService } from '@nestjs/config';
import { AiImageEmbeddingClient } from '@/modules/catalog/image-index/application/clients/embedding/ai-image-embedding.client';

describe('AiImageEmbeddingClient preprocessing contract', () => {
    // Cùng các giá trị mặc định mà worker dùng để cấu hình Qdrant collection ảnh.
    const createClient = () =>
        new AiImageEmbeddingClient({
            get: (key: string, fallback?: string) =>
                ({
                    AI_SERVICE_URL: 'http://ai.test',
                    INTERNAL_SERVICE_TOKEN: 'test-token',
                    IMAGE_SEARCH_MODEL_VERSION: 'pe-core-test-v1',
                })[key] ?? fallback,
        } as ConfigService);

    // Response giả giữ vector đơn vị để test tập trung vào contract giữa AI và Recommendation.
    const createEmbeddingResponse = (preprocessVersion?: string) => ({
        modelVersion: 'pe-core-test-v1',
        dimensions: 512,
        ...(preprocessVersion ? { preprocessVersion } : {}),
        vector: [1, ...Array<number>(511).fill(0)],
    });

    // Khôi phục fetch mock sau mỗi case để response giả không rò sang test khác.
    afterEach(() => {
        jest.restoreAllMocks();
    });

    // Từ chối thiếu/sai preprocessing để không ghi vector vào collection của space khác.
    it.each([undefined, 'pe-core-image-transform-v2'])(
        'should reject preprocessVersion %s',
        async (preprocessVersion) => {
            jest.spyOn(globalThis, 'fetch').mockResolvedValue(
                new Response(
                    JSON.stringify(createEmbeddingResponse(preprocessVersion)),
                    {
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                    },
                ),
            );

            await expect(
                createClient().embedImage(Buffer.from('image'), 'image/png'),
            ).rejects.toThrow('AI_IMAGE_EMBEDDING_CONTRACT_MISMATCH');
        },
    );

    // Chỉ trả embedding khi model, chiều và preprocessing đều trùng contract cấu hình.
    it('should return the validated preprocessing version', async () => {
        jest.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(
                JSON.stringify(
                    createEmbeddingResponse('pe-core-image-transform-v1'),
                ),
                {
                    status: 200,
                    headers: { 'content-type': 'application/json' },
                },
            ),
        );

        await expect(
            createClient().embedImage(Buffer.from('image'), 'image/png'),
        ).resolves.toMatchObject({
            modelVersion: 'pe-core-test-v1',
            dimensions: 512,
            preprocessVersion: 'pe-core-image-transform-v1',
        });
    });

    // 422 của preprocessing là input lỗi để caller phân biệt với model/service tạm ngừng.
    it('should classify rejected image bytes as invalid input', async () => {
        jest.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(JSON.stringify({ detail: 'invalid image' }), {
                status: 422,
                headers: { 'content-type': 'application/json' },
            }),
        );

        await expect(
            createClient().embedImage(Buffer.from('invalid'), 'image/png'),
        ).rejects.toThrow('AI_IMAGE_INPUT_INVALID');
    });
});
