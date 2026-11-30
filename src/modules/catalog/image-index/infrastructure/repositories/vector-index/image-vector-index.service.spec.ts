// Kiểm tra vector space, cache và rollout bằng HTTP mock; không ghi Qdrant thật.
import { createHash } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { ImageVectorIndexService } from '@/modules/catalog/image-index/infrastructure/repositories/vector-index/image-vector-index.service';

describe('ImageVectorIndexService versioned rollout', () => {
    // Từ chối ngưỡng sai ngay lúc khởi tạo để cấu hình lỗi không làm tìm ảnh rộng hơn dự kiến.
    it.each(['', 'not-a-number', '-0.01', '1.01'])(
        'should reject invalid minimum similarity score %s',
        (minimumScore) => {
            const config = {
                get: (key: string, fallback?: string) =>
                    key === 'IMAGE_SEARCH_MIN_SIMILARITY_SCORE'
                        ? minimumScore
                        : fallback,
            } as ConfigService;

            expect(() => new ImageVectorIndexService(config)).toThrow(
                'IMAGE_SEARCH_MIN_SIMILARITY_SCORE_INVALID',
            );
        },
    );

    // Giữ alias hiện tại trỏ collection cũ để bản mới backfill độc lập trước khi operator chuyển traffic.
    it('should write to the new physical collection without moving the existing alias', async () => {
        const alias = 'recommendation_product_image_embeddings_current';
        const modelVersion = 'pe-core-v2';
        const preprocessVersion = 'pe-core-image-transform-v1';
        const vectorSpaceFingerprint = createHash('sha256')
            .update(`${modelVersion}:${preprocessVersion}:512`)
            .digest('hex')
            .slice(0, 12);
        const physicalCollection = `${alias}_v2_${vectorSpaceFingerprint}`;
        const fetchMock = jest
            .spyOn(globalThis, 'fetch')
            .mockImplementation(async (input, init) => {
                const url = String(input);
                if (
                    url.includes('/collections/') &&
                    init?.method !== 'POST' &&
                    !url.endsWith('/collections/aliases') &&
                    !url.includes('/points')
                ) {
                    return new Response(
                        JSON.stringify({
                            result: {
                                config: {
                                    params: {
                                        vectors: {
                                            size: 512,
                                            distance: 'Cosine',
                                            multivector_config: {
                                                comparator: 'max_sim',
                                            },
                                        },
                                    },
                                },
                            },
                        }),
                    );
                }
                if (url === 'http://qdrant.test/aliases') {
                    return new Response(
                        JSON.stringify({
                            result: {
                                aliases: [
                                    {
                                        alias_name: alias,
                                        collection_name: `${alias}_v1`,
                                    },
                                ],
                            },
                        }),
                    );
                }
                if (
                    url.includes(`/collections/${physicalCollection}/points/`)
                ) {
                    return new Response(null, { status: 404 });
                }
                if (
                    init?.method === 'PUT' &&
                    url.includes(`/collections/${physicalCollection}/points?`)
                ) {
                    return new Response('{}');
                }
                return new Response('{}', { status: 500 });
            });
        const config = {
            get: (key: string, fallback?: string) =>
                ({
                    QDRANT_URL: 'http://qdrant.test',
                    IMAGE_QDRANT_COLLECTION_ALIAS: alias,
                    IMAGE_QDRANT_COLLECTION_VERSION: '2',
                    IMAGE_SEARCH_MODEL_VERSION: modelVersion,
                })[key] ?? fallback,
        } as ConfigService;
        const target = new ImageVectorIndexService(config);

        try {
            // Dùng vector đơn vị tối giản để tập trung kiểm tra đường ghi và không gian version.
            const imageVector = [1, ...Array<number>(511).fill(0)];
            const secondImageVector = [...Array<number>(511).fill(0), 1];
            await target.upsertImage('product-id', '2', 'a'.repeat(64), [
                imageVector,
                secondImageVector,
            ]);

            const requestedUrls = fetchMock.mock.calls.map(([input]) =>
                String(input),
            );
            expect(
                requestedUrls.some((url) =>
                    url.includes(`/collections/${physicalCollection}/points?`),
                ),
            ).toBe(true);
            expect(
                requestedUrls.some(
                    (url) => url === 'http://qdrant.test/aliases',
                ),
            ).toBe(true);
            expect(
                requestedUrls.some((url) =>
                    url.includes(`/collections/${alias}/points`),
                ),
            ).toBe(false);
            const upsertCall = fetchMock.mock.calls.find(
                ([input, init]) =>
                    String(input).includes(
                        `/collections/${physicalCollection}/points?`,
                    ) && init?.method === 'PUT',
            );
            expect(
                JSON.parse(String(upsertCall?.[1]?.body)).points[0].payload,
            ).toMatchObject({
                modelVersion,
                preprocessVersion,
                indexedImageCount: 2,
            });
            expect(
                JSON.parse(String(upsertCall?.[1]?.body)).points[0].vector,
            ).toEqual([imageVector, secondImageVector]);

            // Cùng collection version nhưng model khác phải tạo physical collection khác để không trộn vector space.
            const otherModelVersion = 'pe-core-v3';
            const otherTarget = new ImageVectorIndexService({
                get: (key: string, fallback?: string) =>
                    ({
                        QDRANT_URL: 'http://qdrant.test',
                        IMAGE_QDRANT_COLLECTION_ALIAS: alias,
                        IMAGE_QDRANT_COLLECTION_VERSION: '2',
                        IMAGE_SEARCH_MODEL_VERSION: otherModelVersion,
                    })[key] ?? fallback,
            } as ConfigService);
            await otherTarget.ensureReady();
            const otherFingerprint = createHash('sha256')
                .update(`${otherModelVersion}:${preprocessVersion}:512`)
                .digest('hex')
                .slice(0, 12);
            const requestedUrlsAfterOtherModel = fetchMock.mock.calls.map(
                ([input]) => String(input),
            );
            expect(requestedUrlsAfterOtherModel).toContain(
                `http://qdrant.test/collections/${alias}_v2_${otherFingerprint}`,
            );
        } finally {
            fetchMock.mockRestore();
        }
    });

    // Qdrant liệt kê alias ở result.aliases từ GET /aliases.
    // Chỉ gọi POST tạo alias sau khi xác nhận alias chưa tồn tại.
    it('should create an image alias when none exists', async () => {
        // Arrange
        const alias = 'recommendation_product_image_embeddings_current';
        const modelVersion = 'pe-core-empty-alias-v1';
        const preprocessVersion = 'pe-core-image-transform-v1';
        const fingerprint = createHash('sha256')
            .update(`${modelVersion}:${preprocessVersion}:512`)
            .digest('hex')
            .slice(0, 12);
        const physicalCollection = `${alias}_v2_${fingerprint}`;
        const fetchMock = jest
            .spyOn(globalThis, 'fetch')
            .mockImplementation(async (input, init) => {
                const url = String(input);
                if (
                    url ===
                    `http://qdrant.test/collections/${physicalCollection}`
                ) {
                    return new Response(
                        JSON.stringify({
                            result: {
                                config: {
                                    params: {
                                        vectors: {
                                            size: 512,
                                            distance: 'Cosine',
                                            multivector_config: {
                                                comparator: 'max_sim',
                                            },
                                        },
                                    },
                                },
                            },
                        }),
                    );
                }
                if (url === 'http://qdrant.test/aliases') {
                    return new Response(
                        JSON.stringify({ result: { aliases: [] } }),
                    );
                }
                if (
                    url.includes(`/collections/${physicalCollection}/index?`) &&
                    init?.method === 'PUT'
                ) {
                    return new Response('{}');
                }
                if (
                    url === 'http://qdrant.test/collections/aliases' &&
                    init?.method === 'POST'
                ) {
                    return new Response(JSON.stringify({ result: true }));
                }
                return new Response('{}', { status: 500 });
            });
        const config = {
            get: (key: string, fallback?: string) =>
                ({
                    QDRANT_URL: 'http://qdrant.test',
                    IMAGE_QDRANT_COLLECTION_ALIAS: alias,
                    IMAGE_QDRANT_COLLECTION_VERSION: '2',
                    IMAGE_SEARCH_MODEL_VERSION: modelVersion,
                })[key] ?? fallback,
        } as ConfigService;
        const target = new ImageVectorIndexService(config);

        try {
            // Act
            await target.ensureReady();

            // Assert
            const requests = fetchMock.mock.calls.map(([input, init]) => ({
                url: String(input),
                method: init?.method ?? 'GET',
                ...(init?.body ? { body: String(init.body) } : {}),
            }));
            expect(requests).toEqual([
                {
                    url: `http://qdrant.test/collections/${physicalCollection}`,
                    method: 'GET',
                },
                {
                    url: `http://qdrant.test/collections/${physicalCollection}/index?wait=true`,
                    method: 'PUT',
                    body: JSON.stringify({
                        field_name: 'catalogRevision',
                        field_schema: 'keyword',
                    }),
                },
                {
                    url: `http://qdrant.test/collections/${physicalCollection}/index?wait=true`,
                    method: 'PUT',
                    body: JSON.stringify({
                        field_name: 'imageFingerprint',
                        field_schema: 'keyword',
                    }),
                },
                {
                    url: `http://qdrant.test/collections/${physicalCollection}/index?wait=true`,
                    method: 'PUT',
                    body: JSON.stringify({
                        field_name: 'modelVersion',
                        field_schema: 'keyword',
                    }),
                },
                {
                    url: `http://qdrant.test/collections/${physicalCollection}/index?wait=true`,
                    method: 'PUT',
                    body: JSON.stringify({
                        field_name: 'preprocessVersion',
                        field_schema: 'keyword',
                    }),
                },
                {
                    url: `http://qdrant.test/collections/${physicalCollection}/index?wait=true`,
                    method: 'PUT',
                    body: JSON.stringify({
                        field_name: 'indexable',
                        field_schema: 'bool',
                    }),
                },
                { url: 'http://qdrant.test/aliases', method: 'GET' },
                {
                    url: 'http://qdrant.test/collections/aliases',
                    method: 'POST',
                    body: JSON.stringify({
                        actions: [
                            {
                                create_alias: {
                                    collection_name: physicalCollection,
                                    alias_name: alias,
                                },
                            },
                        ],
                    }),
                },
            ]);
        } finally {
            fetchMock.mockRestore();
        }
    });

    // Kiểm tra point mới và legacy: chỉ cập nhật revision nếu đủ hai vector như snapshot.
    it.each([
        { stored: true, count: 2, complete: true },
        { stored: false, count: 2, complete: true },
        { stored: true, count: 1, complete: false },
        { stored: false, count: 1, complete: false },
    ])(
        'should reuse only a complete gallery ($stored, $count)',
        async ({ stored, count, complete }) => {
            const alias = 'recommendation_product_image_embeddings_current';
            const modelVersion = 'pe-core-cache-test-v1';
            const preprocessVersion = 'pe-core-image-transform-v1';
            const fingerprint = createHash('sha256')
                .update(`${modelVersion}:${preprocessVersion}:512`)
                .digest('hex')
                .slice(0, 12);
            const collection = `${alias}_v2_${fingerprint}`;
            const productId = '10000000-0000-4000-8000-000000000001';
            const imageFingerprint = 'a'.repeat(64);
            const payload: Record<string, unknown> = {
                catalogRevision: '2',
                modelVersion,
                preprocessVersion,
                indexable: true,
                imageFingerprint,
                ...(stored ? { indexedImageCount: count } : {}),
            };
            const fetchMock = jest
                .spyOn(globalThis, 'fetch')
                .mockImplementation(async (input, init) => {
                    const url = String(input);
                    if (
                        url === `http://qdrant.test/collections/${collection}`
                    ) {
                        return new Response(
                            JSON.stringify({
                                result: {
                                    config: {
                                        params: {
                                            vectors: {
                                                size: 512,
                                                distance: 'Cosine',
                                                multivector_config: {
                                                    comparator: 'max_sim',
                                                },
                                            },
                                        },
                                    },
                                    payload_schema: {
                                        catalogRevision: {
                                            data_type: 'keyword',
                                        },
                                        imageFingerprint: {
                                            data_type: 'keyword',
                                        },
                                        modelVersion: { data_type: 'keyword' },
                                        preprocessVersion: {
                                            data_type: 'keyword',
                                        },
                                        indexable: { data_type: 'bool' },
                                    },
                                },
                            }),
                        );
                    }
                    if (url === 'http://qdrant.test/aliases') {
                        return new Response(
                            JSON.stringify({
                                result: {
                                    aliases: [
                                        {
                                            alias_name: alias,
                                            collection_name: collection,
                                        },
                                    ],
                                },
                            }),
                        );
                    }
                    if (
                        url ===
                        `http://qdrant.test/collections/${collection}/points/${productId}?with_payload=true&with_vector=false`
                    ) {
                        return new Response(
                            JSON.stringify({
                                result: { payload: { ...payload } },
                            }),
                        );
                    }
                    if (url.endsWith('?with_payload=true&with_vector=true')) {
                        return new Response(
                            JSON.stringify({
                                result: {
                                    payload: { ...payload },
                                    vector: Array.from(
                                        { length: count },
                                        () => [
                                            1,
                                            ...Array<number>(511).fill(0),
                                        ],
                                    ),
                                },
                            }),
                        );
                    }
                    if (
                        url ===
                            `http://qdrant.test/collections/${collection}/points/payload?wait=true` &&
                        init?.method === 'POST'
                    ) {
                        const body = JSON.parse(String(init.body)) as {
                            filter?: { must?: Array<Record<string, unknown>> };
                            payload?: Record<string, unknown>;
                        };
                        expect(body.filter?.must).toContainEqual({
                            key: 'catalogRevision',
                            match: { value: '2' },
                        });
                        expect(body.filter?.must).toContainEqual({
                            key: 'imageFingerprint',
                            match: { value: imageFingerprint },
                        });
                        // Qdrant strict mode chỉ nhận filter trên các field đã có index.
                        expect(body.filter?.must).not.toContainEqual(
                            expect.objectContaining({
                                key: 'indexedImageCount',
                            }),
                        );
                        expect(body.payload?.indexedImageCount).toBe(2);
                        Object.assign(payload, body.payload);
                        return new Response('{}');
                    }
                    return new Response('{}', { status: 500 });
                });
            const target = new ImageVectorIndexService({
                get: (key: string, fallback?: string) =>
                    ({
                        QDRANT_URL: 'http://qdrant.test',
                        IMAGE_QDRANT_COLLECTION_ALIAS: alias,
                        IMAGE_QDRANT_COLLECTION_VERSION: '2',
                        IMAGE_SEARCH_MODEL_VERSION: modelVersion,
                    })[key] ?? fallback,
            } as ConfigService);

            try {
                const current = await target.isCurrent(
                    productId,
                    '3',
                    imageFingerprint,
                    2,
                );

                expect(current).toBe(complete);
                expect(payload.catalogRevision).toBe(complete ? '3' : '2');
                expect(payload.imageFingerprint).toBe(imageFingerprint);
                expect(
                    fetchMock.mock.calls.some(([input]) =>
                        String(input).includes('/points/payload?wait=true'),
                    ),
                ).toBe(complete);
                expect(
                    fetchMock.mock.calls.some(([input]) =>
                        String(input).endsWith('&with_vector=true'),
                    ),
                ).toBe(!stored);
            } finally {
                fetchMock.mockRestore();
            }
        },
    );

    // Collection chưa promote hoặc thiếu alias phải lỗi rõ ràng, tuyệt đối không tạo index khi tìm kiếm.
    it.each([null, 'old-single-image-collection'])(
        'should reject unpromoted search collection %s without writing Qdrant',
        async (activeCollection) => {
            // Arrange
            const alias = 'recommendation_product_image_embeddings_current';
            const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
                new Response(
                    JSON.stringify({
                        result: {
                            aliases: activeCollection
                                ? [
                                      {
                                          alias_name: alias,
                                          collection_name: activeCollection,
                                      },
                                  ]
                                : [],
                        },
                    }),
                ),
            );
            const config = {
                get: (_key: string, fallback?: string) => fallback,
            } as ConfigService;
            const target = new ImageVectorIndexService(config);

            try {
                // Act & Assert
                await expect(
                    target.searchCandidates({
                        modelVersion: 'pe-core-s16-384-r255fa76e',
                        preprocessVersion: 'pe-core-image-transform-v1',
                        vector: [1, ...Array<number>(511).fill(0)],
                        limit: 10,
                    }),
                ).rejects.toThrow('QDRANT_IMAGE_INDEX_NOT_PROMOTED');
                expect(fetchMock).toHaveBeenCalledTimes(1);
                expect(fetchMock.mock.calls[0]?.[1]?.method).toBeUndefined();
            } finally {
                fetchMock.mockRestore();
            }
        },
    );

    // Alias đúng tên vẫn chưa đủ: schema single-vector hoặc dimension chữ phải bị từ chối trước query.
    it.each([
        { size: 512, distance: 'Cosine' },
        {
            size: 1536,
            distance: 'Cosine',
            multivector_config: { comparator: 'max_sim' },
        },
    ])(
        'should reject incompatible promoted search schema %j',
        async (vectors) => {
            // Arrange
            const alias = 'recommendation_product_image_embeddings_current';
            const modelVersion = 'pe-core-s16-384-r255fa76e';
            const preprocessVersion = 'pe-core-image-transform-v1';
            const fingerprint = createHash('sha256')
                .update(`${modelVersion}:${preprocessVersion}:512`)
                .digest('hex')
                .slice(0, 12);
            const fetchMock = jest
                .spyOn(globalThis, 'fetch')
                .mockResolvedValueOnce(
                    new Response(
                        JSON.stringify({
                            result: {
                                aliases: [
                                    {
                                        alias_name: alias,
                                        collection_name: `${alias}_v2_${fingerprint}`,
                                    },
                                ],
                            },
                        }),
                    ),
                )
                .mockResolvedValueOnce(
                    new Response(
                        JSON.stringify({
                            result: { config: { params: { vectors } } },
                        }),
                    ),
                );
            const config = {
                get: (_key: string, fallback?: string) => fallback,
            } as ConfigService;
            const target = new ImageVectorIndexService(config);

            try {
                // Act & Assert
                await expect(
                    target.searchCandidates({
                        modelVersion,
                        preprocessVersion,
                        vector: [1, ...Array<number>(511).fill(0)],
                        limit: 10,
                    }),
                ).rejects.toThrow('QDRANT_IMAGE_COLLECTION_SCHEMA_MISMATCH');
                expect(fetchMock).toHaveBeenCalledTimes(2);
                expect(
                    fetchMock.mock.calls.every(([, init]) => !init?.method),
                ).toBe(true);
            } finally {
                fetchMock.mockRestore();
            }
        },
    );

    // Query chỉ đọc collection đã promote; Qdrant lỗi ở nhánh chi tiết vẫn trả ứng viên toàn ảnh.
    it.each(['base', 'details', 'detail-error', 'strong'])(
        'should return image candidates for %s retrieval',
        async (mode) => {
            const alias = 'recommendation_product_image_embeddings_current';
            const modelVersion = 'pe-core-query-test-v1';
            const preprocessVersion = 'pe-core-image-transform-v1';
            const fingerprint = createHash('sha256')
                .update(`${modelVersion}:${preprocessVersion}:512`)
                .digest('hex')
                .slice(0, 12);
            const collection = `${alias}_v2_${fingerprint}`;
            const queryUrl = `http://qdrant.test/collections/${collection}/points/query`;
            const firstId = '10000000-0000-4000-8000-000000000001';
            const secondId = '10000000-0000-4000-8000-000000000003';
            const vector = [1, ...Array<number>(511).fill(0)];
            const otherVector = [0, ...vector.slice(0, 511)];
            const fetchMock = jest
                .spyOn(globalThis, 'fetch')
                .mockImplementation(async (input, init) => {
                    const url = String(input);
                    if (url.endsWith(`/collections/${collection}`)) {
                        return new Response(
                            JSON.stringify({
                                result: {
                                    config: {
                                        params: {
                                            vectors: {
                                                size: 512,
                                                distance: 'Cosine',
                                                multivector_config: {
                                                    comparator: 'max_sim',
                                                },
                                            },
                                        },
                                    },
                                },
                            }),
                        );
                    }
                    if (
                        url.includes(`/collections/${collection}/index?`) &&
                        init?.method === 'PUT'
                    ) {
                        return new Response('{}');
                    }
                    if (url === 'http://qdrant.test/aliases') {
                        return new Response(
                            JSON.stringify({
                                result: {
                                    aliases: [
                                        {
                                            alias_name: alias,
                                            collection_name: collection,
                                        },
                                    ],
                                },
                            }),
                        );
                    }
                    if (url === `${queryUrl}/batch` && mode === 'details') {
                        const matching = {
                            id: firstId,
                            score: 0.81,
                            payload: {
                                catalogRevision: '17',
                                modelVersion,
                                preprocessVersion,
                                indexable: true,
                                imageFingerprint: 'a'.repeat(64),
                            },
                        };
                        // Gallery thứ hai thay revision giữa hai lượt đọc nên không được gắn điểm chi tiết.
                        const stale = {
                            ...matching,
                            id: secondId,
                            payload: {
                                ...matching.payload,
                                catalogRevision: '20',
                                imageFingerprint: 'c'.repeat(64),
                            },
                        };
                        return Response.json({
                            result: [
                                { points: [matching, stale] },
                                {
                                    points: [
                                        { ...matching, score: 0.76 },
                                        stale,
                                    ],
                                },
                            ],
                        });
                    }
                    if (url === queryUrl) {
                        return new Response(
                            JSON.stringify({
                                result: {
                                    points: [
                                        {
                                            id: '10000000-0000-4000-8000-000000000001',
                                            // Ảnh thiếu chi tiết vẫn nhận ứng viên đúng tại biên ngưỡng.
                                            score:
                                                mode === 'strong' ? 0.82 : 0.91,
                                            payload: {
                                                catalogRevision: '17',
                                                modelVersion,
                                                preprocessVersion,
                                                indexable: true,
                                                imageFingerprint: 'a'.repeat(
                                                    64,
                                                ),
                                            },
                                        },
                                        {
                                            id: '10000000-0000-4000-8000-000000000002',
                                            score: 0.89,
                                            payload: {
                                                catalogRevision: '18',
                                                modelVersion,
                                                preprocessVersion,
                                                indexable: false,
                                                imageFingerprint: 'b'.repeat(
                                                    64,
                                                ),
                                            },
                                        },
                                        {
                                            id: '10000000-0000-4000-8000-000000000003',
                                            // Điểm 0,81 từng lọt qua ngưỡng cho ảnh thiếu chi tiết.
                                            score:
                                                mode === 'strong' ? 0.81 : 0.75,
                                            payload: {
                                                catalogRevision: '19',
                                                modelVersion,
                                                preprocessVersion,
                                                indexable: true,
                                                imageFingerprint: 'c'.repeat(
                                                    64,
                                                ),
                                            },
                                        },
                                        {
                                            id: '10000000-0000-4000-8000-000000000004',
                                            score: 0.749,
                                            payload: {
                                                catalogRevision: '20',
                                                modelVersion,
                                                preprocessVersion,
                                                indexable: true,
                                                imageFingerprint: 'd'.repeat(
                                                    64,
                                                ),
                                            },
                                        },
                                    ],
                                },
                            }),
                        );
                    }
                    return new Response('{}', { status: 500 });
                });
            const config = {
                get: (key: string, fallback?: string) =>
                    ({
                        QDRANT_URL: 'http://qdrant.test',
                        IMAGE_QDRANT_COLLECTION_ALIAS: alias,
                        IMAGE_QDRANT_COLLECTION_VERSION: '2',
                        IMAGE_SEARCH_MODEL_VERSION: modelVersion,
                    })[key] ?? fallback,
            } as ConfigService;
            const target = new ImageVectorIndexService(config);

            try {
                const candidates = await target.searchCandidates({
                    modelVersion,
                    preprocessVersion,
                    vector,
                    ...(mode === 'strong' ? { strongMatchRequired: true } : {}),
                    ...(mode === 'base' || mode === 'strong'
                        ? {}
                        : { detailVectors: [vector, otherVector] }),
                    limit: 20,
                });

                expect(candidates).toEqual([
                    {
                        productId: firstId,
                        catalogRevision: '17',
                        imageFingerprint: 'a'.repeat(64),
                        rank: 1,
                        similarityScore: mode === 'strong' ? 0.82 : 0.91,
                        ...(mode === 'details'
                            ? { detailScores: [0.81, 0.76] }
                            : {}),
                    },
                    ...(mode === 'strong'
                        ? []
                        : [
                              {
                                  productId: secondId,
                                  catalogRevision: '19',
                                  imageFingerprint: 'c'.repeat(64),
                                  rank: 2,
                                  similarityScore: 0.75,
                              },
                          ]),
                ]);
                const searchCall = fetchMock.mock.calls.find(
                    ([input]) => String(input) === queryUrl,
                );
                const requestBody = JSON.parse(
                    String(searchCall?.[1]?.body),
                ) as Record<string, unknown>;
                expect(requestBody.query).toEqual([
                    [1, ...Array<number>(511).fill(0)],
                ]);
                const batchCall = fetchMock.mock.calls.find(
                    ([input]) => String(input) === `${queryUrl}/batch`,
                );
                // Cả hai vùng chỉ được so với hai ID đã thỏa điều kiện của lần tìm toàn ảnh.
                if (mode === 'details' || mode === 'detail-error') {
                    expect(JSON.parse(String(batchCall?.[1]?.body))).toEqual({
                        searches: [vector, otherVector].map((detailVector) =>
                            expect.objectContaining({
                                query: [detailVector],
                                filter: {
                                    must: [{ has_id: [firstId, secondId] }],
                                },
                                limit: 2,
                                with_vector: false,
                            }),
                        ),
                    });
                } else {
                    expect(batchCall).toBeUndefined();
                }
                expect(requestBody.filter).toEqual({
                    must: [
                        { key: 'modelVersion', match: { value: modelVersion } },
                        {
                            key: 'preprocessVersion',
                            match: { value: preprocessVersion },
                        },
                        { key: 'indexable', match: { value: true } },
                    ],
                });
                const payloadIndexCalls = fetchMock.mock.calls.filter(
                    ([input, init]) =>
                        String(input).includes(
                            `/collections/${collection}/index?wait=true`,
                        ) && init?.method === 'PUT',
                );
                expect(
                    payloadIndexCalls.map(([, init]) =>
                        JSON.parse(String(init?.body)),
                    ),
                ).toEqual([]);
            } finally {
                fetchMock.mockRestore();
            }
        },
    );

    // Chỉ nới cụm sát ngưỡng nếu điểm vùng khớp và nằm cùng revision; giữ chính sách cũ cho ảnh bị cắt.
    it.each([
        {
            scenario: 'validated cluster',
            boundaryScore: 0.566,
            detailScores: [0.748, 0.734, 0.725, 0.713, 0.69, 0.6],
            expanded: true,
            strong: false,
        },
        {
            scenario: 'second item just above the default floor',
            secondScore: 0.754,
            boundaryScore: 0.566,
            detailScores: [0.748, 0.734, 0.725, 0.713, 0.69, 0.6],
            expanded: true,
            strong: false,
        },
        {
            scenario: 'lower detail evidence without a distant leader',
            boundaryScore: 0.566,
            detailScores: [0.713, 0.6947, 0.6926, 0.6698, 0.65, 0.6],
            expanded: true,
            strong: false,
        },
        {
            scenario: 'no score break',
            boundaryScore: 0.621,
            detailScores: [0.748, 0.734, 0.725, 0.713, 0.69, 0.6],
            expanded: false,
            strong: false,
        },
        {
            scenario: 'weak image-region evidence',
            boundaryScore: 0.566,
            detailScores: [0.748, 0.734, 0.69, 0.68, 0.67, 0.6],
            expanded: false,
            strong: false,
        },
        {
            scenario: 'strong-match request',
            boundaryScore: 0.566,
            detailScores: [0.748, 0.734, 0.725, 0.713, 0.69, 0.6],
            expanded: false,
            strong: true,
        },
    ])(
        'should enforce visual cluster boundaries for $scenario',
        async ({
            boundaryScore,
            detailScores,
            expanded,
            strong,
            secondScore = 0.747,
        }) => {
            // Arrange
            const alias = 'recommendation_product_image_embeddings_current';
            const modelVersion = 'pe-core-cluster-test';
            const preprocessVersion = 'pe-core-image-transform-v1';
            const fingerprint = createHash('sha256')
                .update(`${modelVersion}:${preprocessVersion}:512`)
                .digest('hex')
                .slice(0, 12);
            const collection = `${alias}_v2_${fingerprint}`;
            const queryPath = `/collections/${collection}/points/query`;
            const payload = {
                catalogRevision: '17',
                imageFingerprint: 'a'.repeat(64),
                modelVersion,
                preprocessVersion,
                indexable: true,
            };
            const points = [
                0.779,
                secondScore,
                0.73,
                0.726,
                0.699,
                0.6502,
                boundaryScore,
            ].map((score, index) => ({
                id: `10000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
                score,
                payload,
            }));
            const responses = new Map<string, unknown>([
                [
                    '/aliases',
                    {
                        aliases: [
                            { alias_name: alias, collection_name: collection },
                        ],
                    },
                ],
                [
                    `/collections/${collection}`,
                    {
                        config: {
                            params: {
                                vectors: {
                                    size: 512,
                                    distance: 'Cosine',
                                    multivector_config: {
                                        comparator: 'max_sim',
                                    },
                                },
                            },
                        },
                    },
                ],
                [queryPath, { points }],
            ]);
            const detailPoints = detailScores.map((score, index) => ({
                ...points[index]!,
                score,
            }));
            const mockFetch = jest
                .spyOn(globalThis, 'fetch')
                .mockImplementation(async (input) => {
                    const path = new URL(String(input)).pathname;
                    if (path === `${queryPath}/batch`) {
                        return Response.json({
                            result: [
                                { points: detailPoints },
                                { points: detailPoints },
                            ],
                        });
                    }
                    return Response.json({ result: responses.get(path) });
                });
            const target = new ImageVectorIndexService(
                new ConfigService({
                    QDRANT_URL: 'http://qdrant.test',
                    IMAGE_SEARCH_MODEL_VERSION: modelVersion,
                }),
            );
            const vector = [1, ...Array<number>(511).fill(0)];

            try {
                // Act
                const candidates = await target.searchCandidates({
                    modelVersion,
                    preprocessVersion,
                    vector,
                    detailVectors: [vector, vector],
                    strongMatchRequired: strong,
                    limit: 40,
                });

                // Assert
                const expected = strong
                    ? []
                    : points.slice(0, expanded ? 5 : 1);
                expect(candidates.map((item) => item.productId)).toEqual(
                    expected.map((point) => point.id),
                );
                expect(candidates.map((item) => item.similarityScore)).toEqual(
                    expected.map((point) => point.score),
                );
                expect(
                    candidates.map((item) => item.inSimilarImageCluster),
                ).toEqual(expected.map(() => (expanded ? true : undefined)));
            } finally {
                mockFetch.mockRestore();
            }
        },
    );

    // Phiên rỗng chỉ phục hồi đúng một ứng viên khi hai ảnh độc lập trong cùng gallery cùng xác nhận.
    // Với ảnh khoanh vùng mơ hồ, dùng cùng bước xác minh và sàn cao hơn; toàn ảnh giữ luật cũ.
    it.each([
        ['two different images', 0.69, false, false, 'valid', true, true],
        [
            'rotation fails to corroborate',
            0.69,
            true,
            false,
            'valid',
            true,
            true,
        ],
        [
            'the runner-up is too close',
            0.712,
            false,
            false,
            'valid',
            false,
            false,
        ],
        [
            'strong matching is required',
            0.69,
            false,
            true,
            'valid',
            false,
            false,
        ],
        [
            'the photos are duplicates',
            0.69,
            false,
            false,
            'duplicate',
            true,
            false,
        ],
        ['the second photo is weak', 0.69, false, false, 'weak', true, false],
        ['the gallery was replaced', 0.69, false, false, 'stale', true, false],
        [
            'the optional gallery read fails',
            0.69,
            false,
            false,
            'error',
            true,
            false,
        ],
        [
            'a selected region has only one strong gallery image',
            0.749,
            false,
            false,
            'weak',
            true,
            false,
            0.772,
            true,
        ],
        [
            'both gallery images confirm the selected region',
            0.749,
            false,
            false,
            'valid',
            true,
            true,
            0.772,
            true,
        ],
        [
            'a rotated crop falls back to an ambiguous original view',
            0.749,
            true,
            false,
            'weak',
            true,
            false,
            0.772,
            true,
        ],
        [
            'an unfocused image has the same leading scores',
            0.749,
            false,
            false,
            'weak',
            false,
            true,
            0.772,
        ],
        [
            'a selected region clearly leads its runner-up',
            0.735,
            false,
            false,
            'weak',
            false,
            true,
            0.772,
            true,
        ],
    ] as const)(
        'should verify gallery evidence when %s',
        async (
            _scenario,
            runnerUpScore,
            rotating,
            strong,
            galleryMode,
            readsGallery,
            recovers,
            leaderScore: number = 0.734,
            focusedRegion?: true,
        ) => {
            // Arrange
            const modelVersion = 'pe-core-recovery-test';
            const preprocessVersion = 'pe-core-image-transform-v1';
            const alias = 'recommendation_product_image_embeddings_current';
            const collection = `${alias}_v2_${createHash('sha256')
                .update(`${modelVersion}:${preprocessVersion}:512`)
                .digest('hex')
                .slice(0, 12)}`;
            const products = [
                '10000000-0000-4000-8000-000000000001',
                '10000000-0000-4000-8000-000000000002',
            ] as const;
            const pointPayload = {
                catalogRevision: '12',
                imageFingerprint: 'a'.repeat(64),
                modelVersion,
                preprocessVersion,
                indexable: true,
            };
            const points = products.map((id, index) => ({
                id,
                score: index ? runnerUpScore : leaderScore,
                payload: pointPayload,
            }));
            const vector = [1, ...Array<number>(511).fill(0)];
            const rotated = [0, 1, ...Array<number>(510).fill(0)];
            const first = [
                leaderScore,
                Math.sqrt(1 - leaderScore ** 2),
                ...Array<number>(510).fill(0),
            ];
            const supportScore = focusedRegion
                ? galleryMode === 'weak'
                    ? 0.74
                    : 0.758
                : galleryMode === 'weak'
                  ? 0.719
                  : 0.724;
            const second =
                galleryMode === 'duplicate'
                    ? [...first]
                    : [
                          supportScore,
                          0,
                          Math.sqrt(1 - supportScore ** 2),
                          ...Array<number>(509).fill(0),
                      ];
            const galleryUrl = `http://qdrant.test/collections/${collection}/points/${products[0]}?with_payload=true&with_vector=true`;
            const fetchMock = jest
                .spyOn(globalThis, 'fetch')
                .mockImplementation(async (input) => {
                    const url = String(input);
                    if (url.endsWith('/aliases')) {
                        return Response.json({
                            result: {
                                aliases: [
                                    {
                                        alias_name: alias,
                                        collection_name: collection,
                                    },
                                ],
                            },
                        });
                    }
                    if (url.endsWith(`/collections/${collection}`)) {
                        return Response.json({
                            result: {
                                config: {
                                    params: {
                                        vectors: {
                                            size: 512,
                                            distance: 'Cosine',
                                            multivector_config: {
                                                comparator: 'max_sim',
                                            },
                                        },
                                    },
                                },
                            },
                        });
                    }
                    if (url.endsWith('/points/query/batch')) {
                        return Response.json({
                            result: [{ points }, { points }, { points }],
                        });
                    }
                    if (url.endsWith('/points/query'))
                        return Response.json({ result: { points } });
                    if (url === galleryUrl) {
                        if (galleryMode === 'error')
                            return new Response(null, { status: 503 });
                        return Response.json({
                            result: {
                                vector: [first, second],
                                payload: {
                                    ...pointPayload,
                                    catalogRevision:
                                        galleryMode === 'stale' ? '13' : '12',
                                },
                            },
                        });
                    }
                    return new Response(null, { status: 500 });
                });
            const target = new ImageVectorIndexService({
                get: (key: string, fallback?: string) =>
                    ({
                        QDRANT_URL: 'http://qdrant.test',
                        IMAGE_SEARCH_MODEL_VERSION: modelVersion,
                    })[key] ?? fallback,
            } as ConfigService);

            try {
                // Act
                const result = await target.searchCandidates({
                    modelVersion,
                    preprocessVersion,
                    vector,
                    rotationVectors: rotating ? [rotated, rotated] : undefined,
                    strongMatchRequired: strong,
                    focusedRegion,
                    limit: 20,
                });

                // Assert
                expect(result).toEqual(
                    recovers
                        ? [
                              {
                                  productId: products[0],
                                  catalogRevision: pointPayload.catalogRevision,
                                  imageFingerprint:
                                      pointPayload.imageFingerprint,
                                  similarityScore: leaderScore,
                                  rank: 1,
                              },
                          ]
                        : [],
                );
                expect(
                    fetchMock.mock.calls.filter(
                        ([input]) => String(input) === galleryUrl,
                    ),
                ).toHaveLength(readsGallery ? 1 : 0);
                expect(fetchMock.mock.calls).toHaveLength(readsGallery ? 4 : 3);
            } finally {
                fetchMock.mockRestore();
            }
        },
    );

    // Hướng xoay chỉ thắng nếu vượt mốc gốc đủ xa, có đối chứng trong ảnh gốc và metadata còn trùng.
    it.each([
        {
            originalScore: 0.798,
            rotatedScore: 0.84,
            rotatedWins: true,
            sameLeader: false,
            strong: false,
        },
        {
            originalScore: 0.798,
            rotatedScore: 0.81,
            rotatedWins: false,
            sameLeader: false,
            strong: false,
        },
        {
            originalScore: 0.81,
            rotatedScore: 0.88,
            rotatedWins: true,
            sameLeader: true,
            strong: true,
        },
        {
            originalScore: 0.84,
            rotatedScore: 0.91,
            rotatedWins: false,
            sameLeader: true,
            strong: true,
        },
    ])(
        'should choose a corroborated rotation with similarity $rotatedScore',
        async ({
            originalScore,
            rotatedScore,
            rotatedWins,
            sameLeader,
            strong,
        }) => {
            // Arrange
            const alias = 'recommendation_product_image_embeddings_current';
            const modelVersion = 'pe-core-rotation-test';
            const preprocessVersion = 'pe-core-image-transform-v1';
            const collection = `${alias}_v2_${createHash('sha256').update(`${modelVersion}:${preprocessVersion}:512`).digest('hex').slice(0, 12)}`;
            const originalLeader = '10000000-0000-4000-8000-000000000001';
            const secondProduct = '10000000-0000-4000-8000-000000000002';
            const rotatedLeader = sameLeader ? originalLeader : secondProduct;
            const payload = {
                catalogRevision: '17',
                modelVersion,
                preprocessVersion,
                indexable: true,
                imageFingerprint: 'a'.repeat(64),
            };
            const vector = [1, ...Array<number>(511).fill(0)];
            const fetchMock = jest
                .spyOn(globalThis, 'fetch')
                .mockImplementation(async (input) => {
                    const url = String(input);
                    if (url.endsWith('/aliases')) {
                        return Response.json({
                            result: {
                                aliases: [
                                    {
                                        alias_name: alias,
                                        collection_name: collection,
                                    },
                                ],
                            },
                        });
                    }
                    if (url.endsWith(`/collections/${collection}`)) {
                        return Response.json({
                            result: {
                                config: {
                                    params: {
                                        vectors: {
                                            size: 512,
                                            distance: 'Cosine',
                                            multivector_config: {
                                                comparator: 'max_sim',
                                            },
                                        },
                                    },
                                },
                            },
                        });
                    }
                    if (url.endsWith('/points/query/batch')) {
                        return Response.json({
                            result: [
                                {
                                    points: [
                                        {
                                            id: originalLeader,
                                            score: originalScore,
                                            payload,
                                        },
                                        {
                                            id: secondProduct,
                                            score: 0.782,
                                            payload,
                                        },
                                    ],
                                },
                                {
                                    points: [
                                        {
                                            id: rotatedLeader,
                                            score: rotatedScore,
                                            payload,
                                        },
                                    ],
                                },
                                {
                                    points: [
                                        {
                                            id: rotatedLeader,
                                            score: 0.765,
                                            payload,
                                        },
                                    ],
                                },
                            ],
                        });
                    }
                    return new Response(null, { status: 500 });
                });
            const config = {
                get: (key: string, fallback?: string) =>
                    ({
                        QDRANT_URL: 'http://qdrant.test',
                        IMAGE_QDRANT_COLLECTION_ALIAS: alias,
                        IMAGE_QDRANT_COLLECTION_VERSION: '2',
                        IMAGE_SEARCH_MODEL_VERSION: modelVersion,
                    })[key] ?? fallback,
            } as ConfigService;
            const target = new ImageVectorIndexService(config);

            try {
                // Act
                const result = await target.searchCandidates({
                    modelVersion,
                    preprocessVersion,
                    vector,
                    rotationVectors: [vector, vector],
                    ...(strong ? { strongMatchRequired: true } : {}),
                    limit: 20,
                });

                // Assert
                expect(result[0]).toMatchObject({
                    productId: rotatedWins ? rotatedLeader : originalLeader,
                    rank: 1,
                    similarityScore: rotatedWins ? rotatedScore : originalScore,
                });
                expect(result[0]?.detailScores).toEqual(
                    rotatedWins
                        ? [sameLeader ? originalScore : 0.782, 0.765]
                        : undefined,
                );
            } finally {
                fetchMock.mockRestore();
            }
        },
    );
});
