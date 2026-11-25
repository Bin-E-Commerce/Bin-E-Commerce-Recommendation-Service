import {
    Injectable,
    Logger,
    OnModuleDestroy,
    OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface SemanticSearchResult {
    productId: string;
    similarityScore: number;
    anchorProductId?: string;
    modelVersion: string;
    contentHash: string;
}

export interface SemanticVectorResult {
    vector: number[];
    contentHash: string;
    modelVersion: string;
}

type QdrantVectorConfiguration = {
    size?: number;
    distance?: 'Cosine' | 'Dot' | 'Euclid';
};
type QdrantCollectionInfo = {
    result?: {
        points_count?: number;
        config?: {
            params?: {
                vectors?:
                    | QdrantVectorConfiguration
                    | Record<string, QdrantVectorConfiguration>;
            };
        };
    };
};

// Port/adapter HTTP cho Qdrant, không kéo SDK vào business layer và có thể đổi sang managed adapter sau này.
@Injectable()
export class VectorIndexService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(VectorIndexService.name);
    private readonly baseUrl: string;
    private readonly apiKey: string | undefined;
    private readonly alias: string;
    private readonly collectionVersion: string;
    private readonly modelVersion: string;
    private readonly dimensions: number;
    private readonly distance: 'Cosine';
    private readonly distanceSupported: boolean;
    private readonly timeoutMs: number;
    private readonly initializationRetryMs: number;
    private readonly physicalCollection: string;
    private readonly aliasPromotionEnabled: boolean;
    private collectionReady = false;
    private activeCollection: string | null = null;
    private initializing?: Promise<boolean>;
    private initializationTimer?: NodeJS.Timeout;
    private stopping = false;

    constructor(private readonly config: ConfigService) {
        this.baseUrl = config
            .get<string>('QDRANT_URL', 'http://localhost:6333')
            .replace(/\/$/, '');
        this.apiKey = config.get<string>('QDRANT_API_KEY')?.trim() || undefined;
        this.alias = config.get<string>(
            'QDRANT_COLLECTION_ALIAS',
            'recommendation_product_embeddings_current',
        );
        this.collectionVersion = config.get<string>(
            'QDRANT_COLLECTION_VERSION',
            '1',
        );
        this.physicalCollection = `${this.alias}_v${this.collectionVersion}`;
        this.aliasPromotionEnabled =
            config.get<string>('QDRANT_ALIAS_PROMOTION_ENABLED', 'false') ===
            'true';
        this.modelVersion = config.get<string>(
            'EMBEDDING_MODEL_VERSION',
            config.get<string>('EMBEDDING_MODEL', 'text-embedding-3-small'),
        );
        const configuredDimensions = Number(
            config.get<string>('QDRANT_VECTOR_SIZE', '1536'),
        );
        this.dimensions =
            Number.isInteger(configuredDimensions) && configuredDimensions > 0
                ? configuredDimensions
                : 1536;
        const configuredDistance = config.get<string>(
            'QDRANT_DISTANCE',
            'Cosine',
        );
        // Feature semantic cần score cosine; metric khác được đánh dấu unavailable để service vẫn fail-soft.
        this.distanceSupported = configuredDistance === 'Cosine';
        this.distance = 'Cosine';
        const configuredTimeout = Number(
            config.get<string>('QDRANT_TIMEOUT_MS', '500'),
        );
        this.timeoutMs =
            Number.isInteger(configuredTimeout) && configuredTimeout > 0
                ? configuredTimeout
                : 500;
        const configuredRetry = Number(
            config.get<string>('QDRANT_INIT_RETRY_MS', '5000'),
        );
        this.initializationRetryMs =
            Number.isInteger(configuredRetry) && configuredRetry >= 1000
                ? configuredRetry
                : 5000;
    }

    // Khởi tạo alias/collection bất đồng bộ; Qdrant chưa sẵn sàng chỉ làm semantic source tạm thời rỗng.
    onModuleInit(): void {
        this.stopping = false;
        void this.ensureCollection();
        this.initializationTimer = setInterval(
            () => void this.ensureCollection(),
            this.initializationRetryMs,
        );
    }

    // Dừng retry nền khi shutdown để watcher không giữ process và không tạo request sau khi Nest đã đóng.
    onModuleDestroy(): void {
        this.stopping = true;
        if (this.initializationTimer) clearInterval(this.initializationTimer);
    }

    // Tạo collection vật lý và alias idempotent khi service khởi động; thiếu Qdrant không làm process crash.
    async ensureCollection(): Promise<boolean> {
        if (this.collectionReady) return true;
        if (this.stopping) return false;
        if (this.initializing) return this.initializing;
        this.initializing = this.initializeCollection().finally(() => {
            this.initializing = undefined;
        });
        return this.initializing;
    }

    // Khởi tạo collection/alias và chỉ đánh dấu ready sau khi Qdrant xác nhận đầy đủ.
    private async initializeCollection(): Promise<boolean> {
        const collection = this.physicalCollection;
        try {
            // Không tạo collection/query với metric mà ranker không thể diễn giải thành semantic similarity.
            if (!this.distanceSupported)
                throw new Error('QDRANT_DISTANCE_MUST_BE_COSINE');
            const exists = await this.request(`/collections/${collection}`);
            if (!exists.ok) {
                const created = await this.request(
                    `/collections/${collection}`,
                    {
                        method: 'PUT',
                        body: JSON.stringify({
                            vectors: {
                                size: this.dimensions,
                                distance: this.distance,
                            },
                        }),
                    },
                );
                if (!created.ok)
                    throw new Error(
                        `QDRANT_COLLECTION_CREATE_FAILED_${created.status}`,
                    );
            }
            const aliasesResponse = await this.request('/aliases');
            const aliasesBody = aliasesResponse.ok
                ? ((await aliasesResponse.json()) as {
                      result?: {
                          aliases?: Array<{
                              alias_name?: string;
                              collection_name?: string;
                          }>;
                      };
                  })
                : { result: { aliases: [] } };
            const currentAlias = (aliasesBody.result?.aliases ?? []).find(
                (item) => item.alias_name === this.alias,
            );
            const collectionInfo = await this.request(
                `/collections/${collection}`,
            );
            if (!collectionInfo.ok)
                throw new Error(
                    `QDRANT_COLLECTION_INFO_FAILED_${collectionInfo.status}`,
                );
            const collectionBody =
                (await collectionInfo.json()) as QdrantCollectionInfo;
            this.assertCollectionCompatibility(collection, collectionBody);
            const indexedPoints = collectionBody.result?.points_count ?? 0;
            const canPromoteVersion =
                this.aliasPromotionEnabled && indexedPoints > 0;
            const action = currentAlias
                ? currentAlias.collection_name === collection
                    ? null
                    : canPromoteVersion
                      ? {
                            change_alias: {
                                collection_name: collection,
                                alias_name: this.alias,
                            },
                        }
                      : null
                : {
                      create_alias: {
                          collection_name: collection,
                          alias_name: this.alias,
                      },
                  };
            const servingCollection = action
                ? collection
                : (currentAlias?.collection_name ?? collection);
            if (servingCollection !== collection) {
                const servingCollectionInfo = await this.request(
                    `/collections/${servingCollection}`,
                );
                if (!servingCollectionInfo.ok)
                    throw new Error(
                        `QDRANT_ACTIVE_COLLECTION_INFO_FAILED_${servingCollectionInfo.status}`,
                    );
                const servingCollectionBody =
                    (await servingCollectionInfo.json()) as QdrantCollectionInfo;
                this.assertCollectionCompatibility(
                    servingCollection,
                    servingCollectionBody,
                );
            }
            if (
                currentAlias &&
                currentAlias.collection_name !== collection &&
                !action
            ) {
                this.logger.warn(
                    `Qdrant alias switch skipped for ${collection}; enable QDRANT_ALIAS_PROMOTION_ENABLED only after backfill verification`,
                );
            }
            if (action) {
                const aliasUpdate = await this.request(`/collections/aliases`, {
                    method: 'POST',
                    body: JSON.stringify({ actions: [action] }),
                });
                if (!aliasUpdate.ok)
                    throw new Error(
                        `QDRANT_ALIAS_UPDATE_FAILED_${aliasUpdate.status}`,
                    );
            }
            // Khi alias đang trỏ collection cũ, ghi vector mới vào physical collection
            // riêng để đổi model/dimension không trộn vector hoặc làm gián đoạn collection đang phục vụ.
            this.activeCollection = action
                ? collection
                : (currentAlias?.collection_name ?? collection);
            this.collectionReady = true;
            return true;
        } catch (error) {
            this.logger.warn(
                `Qdrant initialization deferred: ${error instanceof Error ? error.message : 'unknown'}`,
            );
            return false;
        }
    }

    // Kiểm tra cả collection vật lý lẫn collection alias đang phục vụ để raw score luôn giữ cosine semantics.
    private assertCollectionCompatibility(
        collection: string,
        body: QdrantCollectionInfo,
    ): void {
        const vectorsConfig = body.result?.config?.params?.vectors;
        // Chỉ collection một vector không tên mới khớp contract tạo collection của adapter này.
        if (!vectorsConfig || !('size' in vectorsConfig))
            throw new Error(`QDRANT_VECTOR_CONFIG_MISSING_${collection}`);
        // Dimension phải khớp embedding provider trước khi query hoặc ghi vector vào collection.
        if (vectorsConfig.size !== this.dimensions)
            throw new Error(
                `QDRANT_VECTOR_SIZE_MISMATCH_${vectorsConfig.size}_${this.dimensions}`,
            );
        // Alias cũ có thể trỏ collection được tạo với metric khác cấu hình hiện tại.
        if (vectorsConfig.distance !== this.distance)
            throw new Error(
                `QDRANT_DISTANCE_MISMATCH_${vectorsConfig.distance}_${this.distance}`,
            );
    }

    // Upsert vector kèm payload filter; PostgreSQL vẫn là nguồn dữ liệu card/business state.
    async upsertProductVector(input: {
        productId: string;
        vector: number[];
        contentHash: string;
        modelVersion: string;
        catalogRevision: string;
        categoryId: string | null;
        brandId: string | null;
        sellerShopId: string | null;
        minPrice: string;
        maxPrice: string;
        status: string;
        isInStock: boolean;
        embeddingStatus?:
            'READY' | 'PENDING' | 'PROCESSING' | 'STALE' | 'FAILED';
    }): Promise<void> {
        if (!(await this.ensureCollection()))
            throw new Error('QDRANT_NOT_READY');
        if (input.vector.length !== this.dimensions)
            throw new Error('EMBEDDING_DIMENSION_MISMATCH');
        const { vector, ...payload } = input;
        const response = await this.request(
            `/collections/${this.physicalCollection}/points?wait=true`,
            {
                method: 'PUT',
                body: JSON.stringify({
                    points: [
                        {
                            id: input.productId,
                            vector,
                            // Chỉ vector đã hoàn tất mới được retrieval; field này loại vector
                            // cũ sau content update dù status/stock của product vẫn đang ACTIVE.
                            payload: {
                                ...payload,
                                embeddingStatus:
                                    input.embeddingStatus ?? 'READY',
                                productId: input.productId,
                            },
                        },
                    ],
                }),
            },
        );
        if (!response.ok)
            throw new Error(`QDRANT_UPSERT_FAILED_${response.status}`);
    }

    // Search semantic candidates chỉ trả IDs/scores; card data vẫn được hydrate từ local catalog repository.
    async searchSimilarProducts(
        vector: number[],
        limit: number,
        excludeProductIds: string[] = [],
        inStockOnly = true,
    ): Promise<SemanticSearchResult[]> {
        if (!(await this.ensureCollection())) return [];
        if (
            vector.length !== this.dimensions ||
            vector.some((value) => !Number.isFinite(value))
        )
            return [];
        const excluded = new Set(excludeProductIds);
        const requiredPayloadFilters: Array<Record<string, unknown>> = [
            { key: 'status', match: { value: 'ACTIVE' } },
            { key: 'embeddingStatus', match: { value: 'READY' } },
            { key: 'modelVersion', match: { value: this.modelVersion } },
        ];
        // Recommendation mặc định vẫn chỉ lấy hàng còn kho; search có thể nhận hàng hết kho nếu người dùng không lọc.
        if (inStockOnly) {
            requiredPayloadFilters.push({
                key: 'isInStock',
                match: { value: true },
            });
        }
        const response = await this.request(
            `/collections/${this.alias}/points/search`,
            {
                method: 'POST',
                body: JSON.stringify({
                    vector,
                    limit: Math.min(Math.max(limit, 1), 60),
                    with_payload: true,
                    filter: { must: requiredPayloadFilters },
                }),
            },
        );
        if (!response.ok) return [];
        const body = (await response.json()) as {
            result?: Array<{
                id: string;
                score: number;
                payload?: {
                    productId?: string;
                    modelVersion?: string;
                    contentHash?: string;
                };
            }>;
        };
        return (body.result ?? [])
            .map((item) => ({
                productId: item.payload?.productId ?? item.id,
                similarityScore: item.score,
                modelVersion: item.payload?.modelVersion ?? 'unknown',
                contentHash: item.payload?.contentHash,
            }))
            .filter(
                (item) =>
                    Number.isFinite(item.similarityScore) &&
                    !excluded.has(item.productId),
            )
            .filter(
                (item): item is SemanticSearchResult =>
                    item.contentHash !== undefined &&
                    item.modelVersion === this.modelVersion,
            );
    }

    // Lấy vector của anchor product để semantic source không gọi OpenAI trong request recommendation.
    async getProductVector(
        productId: string,
        expectedContentHash?: string,
    ): Promise<SemanticVectorResult | null> {
        if (!(await this.ensureCollection())) return null;
        const response = await this.request(
            `/collections/${this.alias}/points/${encodeURIComponent(productId)}?with_vector=true&with_payload=true`,
        );
        if (!response.ok) return null;
        const body = (await response.json()) as {
            result?: {
                vector?: number[];
                payload?: {
                    modelVersion?: string;
                    embeddingStatus?: string;
                    contentHash?: string;
                };
            };
        };
        if (
            body.result?.payload?.modelVersion !== this.modelVersion ||
            body.result?.payload?.embeddingStatus !== 'READY'
        )
            return null;
        const contentHash = body.result?.payload?.contentHash;
        if (
            !contentHash ||
            (expectedContentHash && contentHash !== expectedContentHash)
        )
            return null;
        // Bỏ vector sai dimension trước khi centroid xử lý để tránh NaN lan vào toàn bộ semantic query.
        if (
            !Array.isArray(body.result?.vector) ||
            body.result.vector.length !== this.dimensions ||
            body.result.vector.some((value) => !Number.isFinite(value))
        )
            return null;
        return {
            vector: body.result.vector,
            contentHash,
            modelVersion: this.modelVersion,
        };
    }

    // Cập nhật status/stock payload khi catalog động thay đổi mà không rebuild embedding.
    async updateProductPayload(
        productId: string,
        payload: Record<string, unknown>,
    ): Promise<void> {
        if (!(await this.ensureCollection()))
            throw new Error('QDRANT_NOT_READY');
        const collections = [
            this.activeCollection,
            this.physicalCollection,
        ].filter(
            (value, index, values): value is string =>
                Boolean(value) && values.indexOf(value) === index,
        );
        const results = await Promise.all(
            collections.map((collection) =>
                this.updatePayloadInCollection(collection, productId, payload),
            ),
        );
        const failed = results.find((result) => !result.ok);
        if (failed)
            throw new Error(`QDRANT_PAYLOAD_UPDATE_FAILED_${failed.status}`);
    }

    // Deactivate vector payload để semantic filter không trả product inactive/out-of-stock.
    async deactivateProduct(productId: string): Promise<void> {
        await this.updateProductPayload(productId, {
            status: 'INACTIVE',
            isInStock: false,
        });
    }

    // Xóa vector khi catalog đã deleted; status payload vẫn là fallback trước khi cleanup hoàn tất.
    async deleteProductVector(productId: string): Promise<void> {
        if (!(await this.ensureCollection()))
            throw new Error('QDRANT_NOT_READY');
        const collections = [
            this.activeCollection,
            this.physicalCollection,
        ].filter(
            (value, index, values): value is string =>
                Boolean(value) && values.indexOf(value) === index,
        );
        const results = await Promise.all(
            collections.map((collection) =>
                this.request(
                    `/collections/${collection}/points/delete?wait=true`,
                    {
                        method: 'POST',
                        body: JSON.stringify({ points: [productId] }),
                    },
                ),
            ),
        );
        const failed = results.find((result) => !result.ok);
        if (failed) throw new Error(`QDRANT_DELETE_FAILED_${failed.status}`);
    }

    // Health adapter dùng cho diagnostics, không được gọi trong recommendation request.
    async getHealth(): Promise<boolean> {
        try {
            return (await this.request('/healthz')).ok;
        } catch {
            return false;
        }
    }

    // Coverage chỉ lấy aggregate count để rollout biết bao nhiêu catalog đã sẵn sàng vector.
    async getCoverage(): Promise<{
        indexed: number;
        collection: string;
    } | null> {
        try {
            if (!(await this.ensureCollection())) return null;
            const response = await this.request(`/collections/${this.alias}`);
            if (!response.ok) return null;
            const body = (await response.json()) as {
                result?: { points_count?: number };
            };
            return {
                indexed: body.result?.points_count ?? 0,
                collection: this.alias,
            };
        } catch {
            return null;
        }
    }

    // Request có timeout ngắn; caller phải fail-soft và dùng source Phase 2 nếu Qdrant unavailable.
    private async request(
        path: string,
        init: RequestInit = {},
    ): Promise<Response> {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
            return await fetch(`${this.baseUrl}${path}`, {
                ...init,
                headers: {
                    'content-type': 'application/json',
                    ...(this.apiKey ? { 'api-key': this.apiKey } : {}),
                    ...(init.headers ?? {}),
                },
                signal: controller.signal,
            });
        } finally {
            clearTimeout(timeout);
        }
    }

    // Lọc theo đúng ID trong từng collection. Nếu embedding chưa được tạo thì không có điểm cần cập nhật.
    // Lỗi collection hoặc kết nối vẫn đi qua retry; job embedding sẽ ghi metadata khi tạo vector mới.
    private updatePayloadInCollection(
        collection: string,
        productId: string,
        payload: Record<string, unknown>,
    ): Promise<Response> {
        return this.request(
            `/collections/${collection}/points/payload?wait=true`,
            {
                method: 'POST',
                body: JSON.stringify({
                    filter: { must: [{ has_id: [productId] }] },
                    payload,
                }),
            },
        );
    }
}
