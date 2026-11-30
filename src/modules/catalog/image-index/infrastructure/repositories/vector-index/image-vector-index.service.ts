// Qdrant adapter sở hữu collection ảnh riêng 512 chiều; không ghi/đọc collection text 1536 chiều.

import {
    Injectable,
    Logger,
    ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { IMAGE_SEARCH_MAX_PRODUCT_IMAGES } from '@common/kafka/events/recommendation.events';
import type { CatalogImageVectorIndexPort } from '@/modules/catalog/image-index/application/ports/image-index.ports';
import {
    IMAGE_SEARCH_PREPROCESS_VERSION,
    type CatalogImageSearchCandidate,
    type CatalogImageSearchQuery,
} from '@/modules/catalog/image-index/application/types/image-index.type';

const IMAGE_VECTOR_DIMENSIONS = 512;
const QDRANT_TIMEOUT_MS = 2_000;
const IMAGE_DETAIL_TIMEOUT_MS = 1_000;
const MAX_IMAGE_DETAIL_CANDIDATES = 24;
// Ảnh có dấu hiệu mất chi tiết cần bằng chứng cao hơn để tránh trả mẫu chỉ giống một phần.
const STRONG_IMAGE_SIMILARITY_FLOOR = 0.82;
const MIN_ROTATION_SIMILARITY = 0.82;
const MIN_ROTATION_GAIN = 0.025;
const CLUSTER_MAX_LEADER_SCORE = 0.8;
const CLUSTER_MIN_SCORE = 0.65;
const CLUSTER_MAX_FLOOR_DROP = 0.1;
const CLUSTER_MIN_BREAK = 0.05;
const CLUSTER_MIN_SIZE = 4;
const CLUSTER_MAX_SIZE = 10;
const MAX_CLUSTER_BASE_MATCHES = 2;
const CLUSTER_MIN_CONFIRMATION_SCORE = 0.69;
const CLUSTER_DETAIL_CONFIRMATION_GAP = 0.04;
const CLUSTER_MEMBER_DETAIL_SCORE = 0.65;
const GALLERY_RECOVERY_MAX_SEARCH_FLOOR = 0.75;
const GALLERY_RECOVERY_MIN_IMAGE_SCORE = 0.72;
const GALLERY_RECOVERY_MIN_LEAD = 0.03;
const GALLERY_RECOVERY_DUPLICATE_SCORE = 0.95;
const COSINE_COMPARISON_TOLERANCE = 1e-6;
const FOCUSED_REGION_REVIEW_CEILING = 0.79;
const FOCUSED_REGION_MIN_LEAD = 0.025;
const FOCUSED_REGION_MIN_GALLERY_SCORE = 0.75;

interface ImagePointPayload {
    catalogRevision?: string;
    modelVersion?: string;
    preprocessVersion?: string;
    indexable?: boolean;
    imageFingerprint?: string;
    indexedImageCount?: number;
}

interface ImageSearchPoint {
    id?: string | number;
    score?: number;
    payload?: ImagePointPayload;
}

type ScoredImageCandidate = CatalogImageSearchCandidate & {
    similarityScore: number;
};

interface ImageCollectionState {
    result?: {
        config?: {
            params?: {
                vectors?: {
                    size?: number;
                    distance?: string;
                    multivector_config?: { comparator?: string };
                };
            };
        };
        payload_schema?: Record<string, { data_type?: string }>;
    };
}

@Injectable()
export class ImageVectorIndexService implements CatalogImageVectorIndexPort {
    private readonly logger = new Logger(ImageVectorIndexService.name);
    private readonly baseUrl: string;
    private readonly apiKey?: string;
    private readonly alias: string;
    private readonly physicalCollection: string;
    private readonly modelVersion: string;
    private readonly minimumSimilarityScore: number;
    private readonly preprocessVersion = IMAGE_SEARCH_PREPROCESS_VERSION;
    private initialized = false;
    private initializing?: Promise<void>;

    // Tách cấu hình ngưỡng ảnh khỏi ranking chữ; chỉ nhận điểm cosine hữu hạn trong [0, 1].
    constructor(config: ConfigService) {
        this.baseUrl = config
            .get<string>('QDRANT_URL', 'http://localhost:6333')
            .replace(/\/$/, '');
        this.apiKey = config.get<string>('QDRANT_API_KEY')?.trim() || undefined;
        this.alias = config.get<string>(
            'IMAGE_QDRANT_COLLECTION_ALIAS',
            'recommendation_product_image_embeddings_current',
        );
        const version = config.get<string>(
            'IMAGE_QDRANT_COLLECTION_VERSION',
            '2',
        );
        if (!/^[a-zA-Z0-9_-]{1,32}$/.test(version)) {
            throw new Error('IMAGE_QDRANT_COLLECTION_VERSION_INVALID');
        }
        if (!/^[a-zA-Z0-9_-]{1,160}$/.test(this.alias)) {
            throw new Error('IMAGE_QDRANT_COLLECTION_ALIAS_INVALID');
        }
        this.modelVersion = config.get<string>(
            'IMAGE_SEARCH_MODEL_VERSION',
            'pe-core-s16-384-r255fa76e',
        );
        if (!this.modelVersion.trim()) {
            throw new Error('IMAGE_SEARCH_MODEL_VERSION_INVALID');
        }
        const minimumSimilarityScoreValue = config
            .get<string>('IMAGE_SEARCH_MIN_SIMILARITY_SCORE', '0.75')
            .trim();
        const minimumSimilarityScore = Number(minimumSimilarityScoreValue);
        // Cấu hình sai phải làm service fail sớm thay vì âm thầm mở rộng kết quả nhiễu.
        if (
            !minimumSimilarityScoreValue ||
            !Number.isFinite(minimumSimilarityScore) ||
            minimumSimilarityScore < 0 ||
            minimumSimilarityScore > 1
        ) {
            throw new Error('IMAGE_SEARCH_MIN_SIMILARITY_SCORE_INVALID');
        }
        this.minimumSimilarityScore = minimumSimilarityScore;
        // Tên collection đổi tự động theo model, preprocessing và dimension để cấu hình thủ công không trộn vector space.
        const vectorSpaceFingerprint = createHash('sha256')
            .update(
                `${this.modelVersion}:${this.preprocessVersion}:${IMAGE_VECTOR_DIMENSIONS}`,
            )
            .digest('hex')
            .slice(0, 12);
        this.physicalCollection = `${this.alias}_v${version}_${vectorSpaceFingerprint}`;
    }

    // Khởi tạo collection/alias idempotent và từ chối dimension/model rollout không khớp.
    async ensureReady(): Promise<void> {
        if (this.initialized) return;
        if (this.initializing) return this.initializing;
        this.initializing = this.initialize().finally(() => {
            this.initializing = undefined;
        });
        return this.initializing;
    }

    // Chỉ tái dùng point khi gallery, model và số vector cùng khớp snapshot.
    // Point cũ thiếu số lượng thì đọc multivector một lần ở lượt kiểm tra đó.
    // Gallery đủ vector chỉ cần cập nhật revision khi giá hoặc tồn kho thay đổi.
    async isCurrent(
        productId: string,
        catalogRevision: string,
        imageFingerprint: string,
        expectedImageCount: number,
    ): Promise<boolean> {
        const payload = await this.getGalleryPayload(
            productId,
            imageFingerprint,
        );
        if (
            !payload ||
            !this.matchesReusableImagePoint(payload, imageFingerprint) ||
            payload.indexedImageCount !== expectedImageCount ||
            !payload.catalogRevision ||
            !/^\d{1,19}$/.test(payload.catalogRevision)
        ) {
            return false;
        }
        const currentRevision = BigInt(payload.catalogRevision);
        const requestedRevision = BigInt(catalogRevision);
        if (currentRevision >= requestedRevision) return true;

        // Khóa revision và fingerprint bằng các field đã có index trong Qdrant strict mode.
        // Số vector chỉ dùng để xác nhận gallery đủ ở bước đọc metadata phía trên.
        const response = await this.request(
            `/collections/${encodeURIComponent(this.physicalCollection)}/points/payload?wait=true`,
            {
                method: 'POST',
                body: JSON.stringify({
                    filter: {
                        must: [
                            { has_id: [productId] },
                            {
                                key: 'catalogRevision',
                                match: { value: payload.catalogRevision },
                            },
                            {
                                key: 'imageFingerprint',
                                match: { value: imageFingerprint },
                            },
                            {
                                key: 'modelVersion',
                                match: { value: this.modelVersion },
                            },
                            {
                                key: 'preprocessVersion',
                                match: { value: this.preprocessVersion },
                            },
                            { key: 'indexable', match: { value: true } },
                        ],
                    },
                    payload: {
                        catalogRevision,
                        indexedImageCount: expectedImageCount,
                    },
                }),
            },
        );
        if (!response.ok) {
            throw new ServiceUnavailableException(
                `QDRANT_IMAGE_REVISION_REFRESH_FAILED_${response.status}`,
            );
        }
        const refreshedPayload = await this.getPointPayload(productId);
        return (
            this.matchesReusableImagePoint(
                refreshedPayload,
                imageFingerprint,
            ) &&
            refreshedPayload?.indexedImageCount === expectedImageCount &&
            typeof refreshedPayload?.catalogRevision === 'string' &&
            /^\d{1,19}$/.test(refreshedPayload.catalogRevision) &&
            BigInt(refreshedPayload.catalogRevision) >= requestedRevision
        );
    }

    // Chặn revision cũ và giữ point cùng gallery nếu lượt thử lại thu được ít vector hơn.
    // Lưu số vector thật để lần sau còn nhận ra các ảnh chưa được lập chỉ mục.
    async upsertImage(
        productId: string,
        catalogRevision: string,
        imageFingerprint: string,
        vectors: number[][],
    ): Promise<boolean> {
        await this.ensureReady();
        const current = await this.getGalleryPayload(
            productId,
            imageFingerprint,
        );
        if (
            current?.catalogRevision &&
            BigInt(current.catalogRevision) > BigInt(catalogRevision)
        ) {
            return false;
        }
        // Mỗi product giữ ít nhất ảnh đại diện và tối đa năm góc chụp cùng vector space.
        if (
            !Array.isArray(vectors) ||
            vectors.length < 1 ||
            vectors.length > IMAGE_SEARCH_MAX_PRODUCT_IMAGES
        ) {
            throw new ServiceUnavailableException('IMAGE_VECTOR_INVALID');
        }
        for (const vector of vectors) {
            // Chặn chiều, NaN và vector không unit-normalized trước khi ghi bất kỳ point nào vào Qdrant.
            if (
                !Array.isArray(vector) ||
                vector.length !== IMAGE_VECTOR_DIMENSIONS ||
                vector.some((value) => !Number.isFinite(value))
            ) {
                throw new ServiceUnavailableException('IMAGE_VECTOR_INVALID');
            }
            const vectorNorm = Math.sqrt(
                vector.reduce((sum, value) => sum + value * value, 0),
            );
            if (
                !Number.isFinite(vectorNorm) ||
                Math.abs(vectorNorm - 1) > 0.01
            ) {
                throw new ServiceUnavailableException(
                    'IMAGE_VECTOR_NORMALIZATION_INVALID',
                );
            }
        }
        // Khi Media chập chờn, giữ kết quả tốt hơn cho cùng ảnh và model đã xác minh.
        if (
            current &&
            this.matchesReusableImagePoint(current, imageFingerprint) &&
            (current.indexedImageCount ?? 0) > vectors.length
        ) {
            return false;
        }
        const response = await this.request(
            `/collections/${encodeURIComponent(this.physicalCollection)}/points?wait=true`,
            {
                method: 'PUT',
                body: JSON.stringify({
                    points: [
                        {
                            id: productId,
                            vector: vectors,
                            payload: {
                                catalogRevision,
                                modelVersion: this.modelVersion,
                                preprocessVersion: this.preprocessVersion,
                                indexable: true,
                                imageFingerprint,
                                indexedImageCount: vectors.length,
                            },
                        },
                    ],
                }),
            },
        );
        if (!response.ok) {
            throw new ServiceUnavailableException(
                `QDRANT_IMAGE_UPSERT_FAILED_${response.status}`,
            );
        }
        return true;
    }

    // Ghi tombstone trên point còn tồn để sự kiện inactive/xóa không xóa revision fence.
    async markNotIndexable(
        productId: string,
        catalogRevision: string,
    ): Promise<boolean> {
        await this.ensureReady();
        const current = await this.getPointPayload(productId);
        if (!current) return false;
        if (
            current.catalogRevision &&
            BigInt(current.catalogRevision) > BigInt(catalogRevision)
        ) {
            return false;
        }
        const response = await this.request(
            `/collections/${encodeURIComponent(this.physicalCollection)}/points/payload?wait=true`,
            {
                method: 'POST',
                body: JSON.stringify({
                    points: [productId],
                    payload: {
                        catalogRevision,
                        modelVersion: this.modelVersion,
                        preprocessVersion: this.preprocessVersion,
                        indexable: false,
                        imageFingerprint: null,
                    },
                }),
            },
        );
        if (!response.ok) {
            throw new ServiceUnavailableException(
                `QDRANT_IMAGE_TOMBSTONE_FAILED_${response.status}`,
            );
        }
        return true;
    }

    // Kiểm tra input trước I/O và chỉ đọc collection đã promote.
    // Giữ điểm cosine thật để Product áp lọc catalog. Chỉ mở rộng nhóm nhỏ sát ngưỡng
    // khi điểm toàn ảnh và vùng chi tiết cùng xác nhận một cụm tách biệt.
    async searchCandidates(
        query: CatalogImageSearchQuery,
    ): Promise<CatalogImageSearchCandidate[]> {
        if (
            query.modelVersion !== this.modelVersion ||
            query.preprocessVersion !== this.preprocessVersion ||
            query.vector.length !== IMAGE_VECTOR_DIMENSIONS ||
            query.vector.some((value) => !Number.isFinite(value)) ||
            !Number.isInteger(query.limit) ||
            query.limit < 1 ||
            query.limit > 500 ||
            !this.isValidViewPair(query.detailVectors) ||
            !this.isValidViewPair(query.rotationVectors) ||
            (query.detailVectors !== undefined &&
                query.rotationVectors !== undefined)
        ) {
            throw new ServiceUnavailableException(
                'IMAGE_SEARCH_VECTOR_CONTRACT_MISMATCH',
            );
        }
        const norm = Math.sqrt(
            query.vector.reduce((sum, value) => sum + value * value, 0),
        );
        if (!Number.isFinite(norm) || Math.abs(norm - 1) > 0.01) {
            throw new ServiceUnavailableException(
                'IMAGE_SEARCH_VECTOR_NORMALIZATION_MISMATCH',
            );
        }
        await this.assertSearchReady();
        const floor = query.strongMatchRequired
            ? Math.max(
                  this.minimumSimilarityScore,
                  STRONG_IMAGE_SIMILARITY_FLOOR,
              )
            : this.minimumSimilarityScore;
        // Ảnh dọc so đủ hai hướng trong một batch. Lỗi nhánh này vẫn cho phép tìm với vector gốc.
        if (query.rotationVectors) {
            try {
                return await this.searchWithRotation(
                    query.vector,
                    query.rotationVectors,
                    query.limit,
                    floor,
                    query.focusedRegion === true,
                );
            } catch (error) {
                this.logger.warn(
                    `Catalog image rotation unavailable: ${error instanceof Error ? error.constructor.name : 'unknown'}`,
                );
            }
        }

        const response = await this.request(
            `/collections/${encodeURIComponent(this.physicalCollection)}/points/query`,
            {
                method: 'POST',
                body: JSON.stringify(
                    this.imageQuery(query.vector, query.limit),
                ),
            },
        );
        if (!response.ok) {
            throw new ServiceUnavailableException(
                `QDRANT_IMAGE_SEARCH_FAILED_${response.status}`,
            );
        }
        const body = (await response.json()) as {
            result?: { points?: ImageSearchPoint[] };
        };
        if (!Array.isArray(body.result?.points)) {
            throw new ServiceUnavailableException(
                'QDRANT_IMAGE_SEARCH_RESPONSE_INVALID',
            );
        }
        const candidates = this.readImageCandidates(body.result.points, floor);
        // Chỉ mở thêm bằng chứng khi crop có ứng viên đạt sàn nhưng điểm dẫn đầu còn yếu.
        if (
            query.focusedRegion === true &&
            candidates[0] &&
            candidates[0].similarityScore < FOCUSED_REGION_REVIEW_CEILING &&
            !(await this.isFocusedRegionMatchConfirmed(
                this.readImageCandidates(body.result.points, 0),
                query.vector,
            ))
        ) {
            return [];
        }
        // Tận dụng điểm dưới ngưỡng Qdrant đã trả. Chỉ đọc thêm gallery khi danh sách đang rỗng.
        if (!candidates.length && floor <= GALLERY_RECOVERY_MAX_SEARCH_FLOOR) {
            return this.recoverFromGallery(
                this.readImageCandidates(body.result.points, 0),
                query.vector,
                floor,
            );
        }
        if (!query.detailVectors) return candidates;

        // Giữ chính sách cũ cho ảnh thiếu chi tiết hoặc đã có nhiều kết quả đạt ngưỡng.
        const leader = candidates[0];
        const cluster =
            !query.strongMatchRequired &&
            leader &&
            candidates.length <= MAX_CLUSTER_BASE_MATCHES &&
            leader.similarityScore < CLUSTER_MAX_LEADER_SCORE
                ? this.findSeparatedImageCluster(body.result.points, floor)
                : [];
        // Dùng cùng một batch chi tiết hiện có, giới hạn 24 ID hoặc cả cụm nhỏ đang xét.
        const shortlist = cluster.length
            ? cluster
            : candidates.slice(0, MAX_IMAGE_DETAIL_CANDIDATES);
        if (shortlist.length < 2) return candidates;
        try {
            await this.addDetailScores(shortlist, query.detailVectors);
        } catch (error) {
            // Thiếu bằng chứng chi tiết thì giữ danh sách đạt ngưỡng toàn ảnh.
            this.logger.warn(
                `Catalog image detail scores unavailable: ${error instanceof Error ? error.constructor.name : 'unknown'}`,
            );
            return candidates;
        }

        // Đo độ khớp vùng so với chính mốc của truy vấn để ảnh nén không bị mất cả cụm.
        // Phải có hai sản phẩm khác xác nhận, trong đó có ít nhất một sản phẩm dưới ngưỡng cũ.
        const clusterLeader = cluster[0];
        if (!clusterLeader?.detailScores) return candidates;
        const confirmationScore = Math.max(
            CLUSTER_MIN_CONFIRMATION_SCORE,
            Math.max(...clusterLeader.detailScores) -
                CLUSTER_DETAIL_CONFIRMATION_GAP,
        );
        const confirmed = cluster
            .slice(1)
            .filter((candidate) =>
                candidate.detailScores?.some(
                    (score) => score >= confirmationScore,
                ),
            );
        if (
            confirmed.length < 2 ||
            !confirmed.some((candidate) => candidate.similarityScore < floor)
        ) {
            return candidates;
        }
        // Kết quả đã đạt ngưỡng toàn ảnh vẫn được giữ. Thành viên bổ sung phải khớp vùng
        // trên cùng phiên bản gallery mà batch vừa xác minh.
        return cluster
            .filter(
                (candidate) =>
                    candidate.similarityScore >= floor ||
                    candidate.detailScores?.some(
                        (score) => score >= CLUSTER_MEMBER_DETAIL_SCORE,
                    ),
            )
            .map((candidate, index) => ({
                ...candidate,
                rank: index + 1,
                inSimilarImageCluster: true,
            }));
    }

    // Tìm ranh giới tự nhiên trong nhóm điểm gần nhất, chỉ xét các point đã kiểm tra contract.
    // Cụm phải có đủ thành viên, nằm trên ngưỡng sàn và có ứng viên kế tiếp cách rõ.
    // Nếu hết dữ liệu trước biên hoặc điểm giảm đều, không mở rộng.
    private findSeparatedImageCluster(
        points: ImageSearchPoint[],
        floor: number,
    ): ScoredImageCandidate[] {
        const closest = this.readImageCandidates(points, 0).slice(
            0,
            CLUSTER_MAX_SIZE + 1,
        );
        const minimumScore = Math.max(
            CLUSTER_MIN_SCORE,
            floor - CLUSTER_MAX_FLOOR_DROP,
        );
        for (let index = 1; index < closest.length; index++) {
            const previous = closest[index - 1]!;
            const next = closest[index]!;
            if (
                previous.similarityScore - next.similarityScore >=
                CLUSTER_MIN_BREAK
            ) {
                // Thành viên cuối cụm có thể quá yếu khi ảnh bị nén; chỉ giữ phần đạt sàn.
                const cluster = closest
                    .slice(0, index)
                    .filter(
                        (candidate) =>
                            candidate.similarityScore >= minimumScore,
                    );
                return cluster.length >= CLUSTER_MIN_SIZE ? cluster : [];
            }
        }
        return [];
    }

    // Mọi hướng dùng cùng schema và bộ lọc model; một vector trong ma trận lấy cosine tốt nhất của gallery.
    private imageQuery(vector: number[], limit: number) {
        return {
            query: [vector],
            limit,
            with_payload: true,
            with_vector: false,
            filter: {
                must: [
                    {
                        key: 'modelVersion',
                        match: { value: this.modelVersion },
                    },
                    {
                        key: 'preprocessVersion',
                        match: { value: this.preprocessVersion },
                    },
                    { key: 'indexable', match: { value: true } },
                ],
            },
        };
    }

    // Chỉ nhận point đúng model, fingerprint, revision và cosine hữu hạn. Giữ thứ tự Qdrant sau khi lọc.
    private readImageCandidates(
        points: ImageSearchPoint[],
        floor: number,
    ): ScoredImageCandidate[] {
        const candidates: ScoredImageCandidate[] = [];
        const seenIds = new Set<string>();
        for (const hit of points) {
            const productId = typeof hit.id === 'string' ? hit.id : '';
            const score = hit.score;
            const revision = hit.payload?.catalogRevision;
            const fingerprint = hit.payload?.imageFingerprint;
            if (
                !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
                    productId,
                ) ||
                seenIds.has(productId) ||
                typeof score !== 'number' ||
                !Number.isFinite(score) ||
                Math.abs(score) > 1.00001 ||
                typeof revision !== 'string' ||
                !/^\d{1,19}$/.test(revision) ||
                typeof fingerprint !== 'string' ||
                !/^[0-9a-f]{64}$/i.test(fingerprint) ||
                hit.payload?.indexable !== true ||
                hit.payload.modelVersion !== this.modelVersion ||
                hit.payload.preprocessVersion !== this.preprocessVersion
            ) {
                continue;
            }
            // Chỉ so ngưỡng trong cùng image vector space; vector chữ được hợp nhất riêng ở Product Service.
            if (score < floor) continue;
            seenIds.add(productId);
            candidates.push({
                productId,
                catalogRevision: revision,
                imageFingerprint: fingerprint,
                rank: candidates.length + 1,
                // Tích vô hướng float32 có thể vượt 1 rất nhẹ khi hai ảnh trùng nhau.
                similarityScore: Math.max(-1, Math.min(1, score)),
            });
        }
        return candidates;
    }

    // Với vùng khách đã chọn, ứng viên điểm thấp và sát đối thủ cần hai ảnh catalog cùng khớp.
    // So cả ứng viên ngay dưới sàn truy xuất vì nó vẫn là bằng chứng cho thấy ảnh mơ hồ.
    private async isFocusedRegionMatchConfirmed(
        candidates: ScoredImageCandidate[],
        queryVector: number[],
    ): Promise<boolean> {
        const [leader, runnerUp] = candidates;
        if (
            !leader ||
            !runnerUp ||
            leader.similarityScore >= FOCUSED_REGION_REVIEW_CEILING ||
            leader.similarityScore -
                runnerUp.similarityScore +
                COSINE_COMPARISON_TOLERANCE >=
                FOCUSED_REGION_MIN_LEAD
        ) {
            return true;
        }
        return this.hasIndependentGallerySupport(
            leader,
            queryVector,
            FOCUSED_REGION_MIN_GALLERY_SCORE,
        );
    }

    // Giữ đúng một ứng viên ngoài sàn khi có khoảng cách rõ và hai ảnh gallery hỗ trợ.
    private async recoverFromGallery(
        candidates: ScoredImageCandidate[],
        queryVector: number[],
        floor: number,
    ): Promise<ScoredImageCandidate[]> {
        const [leader, runnerUp] = candidates;
        // Ảnh cần khớp mạnh hoặc ngưỡng được vận hành đặt cao hơn mặc định không dùng nhánh này.
        if (
            floor > GALLERY_RECOVERY_MAX_SEARCH_FLOOR ||
            !leader ||
            !runnerUp ||
            leader.similarityScore >= floor ||
            leader.similarityScore < GALLERY_RECOVERY_MIN_IMAGE_SCORE ||
            leader.similarityScore -
                runnerUp.similarityScore +
                COSINE_COMPARISON_TOLERANCE <
                GALLERY_RECOVERY_MIN_LEAD
        ) {
            return [];
        }

        const supported = await this.hasIndependentGallerySupport(
            leader,
            queryVector,
            GALLERY_RECOVERY_MIN_IMAGE_SCORE,
        );
        return supported ? [leader] : [];
    }

    // Xác nhận hai ảnh đủ điểm và không gần trùng trong cùng point, cùng fingerprint và revision.
    // Việc đọc là tùy chọn; nếu Qdrant lỗi hoặc gallery đổi giữa hai bước, coi như thiếu bằng chứng.
    private async hasIndependentGallerySupport(
        leader: ScoredImageCandidate,
        queryVector: number[],
        minimumScore: number,
    ): Promise<boolean> {
        try {
            const point = await this.readImagePoint(
                leader.productId,
                true,
                IMAGE_DETAIL_TIMEOUT_MS,
            );
            const payload = point?.payload;
            const gallery = point?.vector;
            // Đọc vector và fingerprint từ cùng một response, chỉ chấp nhận gallery đúng schema v2.
            if (
                !payload ||
                payload.catalogRevision !== leader.catalogRevision ||
                !this.matchesReusableImagePoint(
                    payload,
                    leader.imageFingerprint,
                ) ||
                !this.isComparableGallery(gallery)
            ) {
                return false;
            }

            // Buộc cả hai ảnh vượt cùng ngưỡng để tránh giữ nhầm vì chỉ một ảnh trùng bối cảnh.
            const supportingImages = gallery.filter(
                (vector) =>
                    this.imageCosine(queryVector, vector) >= minimumScore,
            );
            return supportingImages.some((vector, index) =>
                supportingImages
                    .slice(index + 1)
                    .some(
                        (other) =>
                            this.imageCosine(vector, other) <
                            GALLERY_RECOVERY_DUPLICATE_SCORE,
                    ),
            );
        } catch (error) {
            this.logger.warn(
                `Catalog image gallery confirmation unavailable: ${error instanceof Error ? error.constructor.name : 'unknown'}`,
            );
            return false;
        }
    }

    // Số ảnh và chuẩn vector phải đúng hợp đồng index để không tính điểm từ gallery lỗi.
    private isComparableGallery(value: unknown): value is number[][] {
        return (
            Array.isArray(value) &&
            value.length >= 2 &&
            value.length <= IMAGE_SEARCH_MAX_PRODUCT_IMAGES &&
            value.every((vector) => this.isNormalizedDetailVector(vector))
        );
    }

    // Các vector đã xác thực norm trước khi gọi, nên tích vô hướng là cosine.
    private imageCosine(left: number[], right: number[]): number {
        return left.reduce(
            (score, component, index) => score + component * right[index]!,
            0,
        );
    }

    // Chỉ chọn góc xoay có điểm mạnh hơn rõ rệt và sản phẩm dẫn đầu cũng được điểm ảnh gốc xác nhận.
    // Khi hai hướng đề xuất hai sản phẩm gần ngang nhau, giữ hướng gốc để tránh tự xoay ảnh chụp dọc hợp lệ.
    private async searchWithRotation(
        vector: number[],
        rotations: [number[], number[]],
        limit: number,
        floor: number,
        focusedRegion: boolean,
    ): Promise<CatalogImageSearchCandidate[]> {
        const response = await this.request(
            `/collections/${encodeURIComponent(this.physicalCollection)}/points/query/batch`,
            {
                method: 'POST',
                body: JSON.stringify({
                    searches: [vector, ...rotations].map((view) =>
                        this.imageQuery(view, limit),
                    ),
                }),
            },
        );
        if (!response.ok)
            throw new Error('QDRANT_IMAGE_ROTATION_SEARCH_FAILED');
        const body = (await response.json()) as {
            result?: Array<{ points?: ImageSearchPoint[] }>;
        };
        if (!Array.isArray(body.result) || body.result.length !== 3) {
            throw new Error('QDRANT_IMAGE_ROTATION_RESPONSE_INVALID');
        }
        const [original, clockwise, counterclockwise] = body.result.map(
            ({ points }) => {
                if (!Array.isArray(points))
                    throw new Error('QDRANT_IMAGE_ROTATION_RESPONSE_INVALID');
                // Giữ điểm yếu để đối chiếu ứng viên đã vượt ngưỡng ở hướng chính, không dùng chúng để mở rộng kết quả.
                return this.readImageCandidates(points, -1.00001);
            },
        );
        if (!original || !clockwise || !counterclockwise) {
            throw new Error('QDRANT_IMAGE_ROTATION_RESPONSE_INVALID');
        }
        const [preferred, other] =
            (clockwise[0]?.similarityScore ?? -1) >=
            (counterclockwise[0]?.similarityScore ?? -1)
                ? [clockwise, counterclockwise]
                : [counterclockwise, clockwise];
        const best = preferred[0];
        const rival = other[0];
        const originalById = new Map(
            original.map((candidate) => [candidate.productId, candidate]),
        );
        const originalBest = original[0];
        if (
            !best ||
            // Nếu sản phẩm dẫn đầu ở cả hai hướng, chỉ ưu tiên hướng gốc khi đã vượt ngưỡng.
            // Hướng xoay vẫn có thể cứu phiên rỗng nếu thỏa các điều kiện xác nhận bên dưới.
            (originalBest &&
                best.productId === originalBest.productId &&
                originalBest.similarityScore >= floor) ||
            best.similarityScore < Math.max(floor, MIN_ROTATION_SIMILARITY) ||
            best.similarityScore - (originalBest?.similarityScore ?? 0) <
                MIN_ROTATION_GAIN ||
            (originalById.get(best.productId)?.similarityScore ?? 0) <
                this.minimumSimilarityScore ||
            (rival &&
                rival.productId !== best.productId &&
                best.similarityScore - rival.similarityScore <
                    MIN_ROTATION_GAIN)
        ) {
            const candidates = original.filter(
                (candidate) => candidate.similarityScore >= floor,
            );
            // Giữ bằng chứng từ hướng gốc nếu các hướng xoay không đủ điều kiện đổi kết quả.
            if (!candidates.length) {
                return this.recoverFromGallery(original, vector, floor);
            }
            // Khi không chọn được hướng xoay mạnh hơn, áp cùng yêu cầu xác nhận cho hướng gốc.
            if (
                focusedRegion &&
                !(await this.isFocusedRegionMatchConfirmed(original, vector))
            ) {
                return [];
            }
            return candidates;
        }

        const otherById = new Map(
            other.map((candidate) => [candidate.productId, candidate]),
        );
        return preferred
            .filter((candidate) => candidate.similarityScore >= floor)
            .map((candidate, index) => {
                const base = originalById.get(candidate.productId);
                const alternate = otherById.get(candidate.productId);
                // Product áp cùng luật so bằng chứng phụ sau khi lọc catalog. Không ghép điểm từ gallery khác revision.
                const evidence = [base, alternate].every(
                    (view) =>
                        view?.imageFingerprint === candidate.imageFingerprint &&
                        view.catalogRevision === candidate.catalogRevision,
                );
                return {
                    ...candidate,
                    rank: index + 1,
                    ...(evidence && base && alternate
                        ? {
                              detailScores: [
                                  base.similarityScore,
                                  alternate.similarityScore,
                              ] as [number, number],
                          }
                        : {}),
                };
            });
    }

    // Input phụ thiếu thì vẫn dùng vector gốc, còn input gửi sai schema không được đưa tới Qdrant.
    private isValidViewPair(value: unknown): boolean {
        return (
            value === undefined ||
            (Array.isArray(value) &&
                value.length === 2 &&
                value.every((vector) => this.isNormalizedDetailVector(vector)))
        );
    }

    // Các vector tùy chọn vẫn phải cùng kích thước và norm để cosine giữa hai lần truy vấn có thể so sánh.
    private isNormalizedDetailVector(value: unknown): value is number[] {
        if (
            !Array.isArray(value) ||
            value.length !== IMAGE_VECTOR_DIMENSIONS ||
            value.some(
                (component) =>
                    typeof component !== 'number' ||
                    !Number.isFinite(component),
            )
        ) {
            return false;
        }
        const norm = Math.sqrt(
            value.reduce((sum, component) => sum + component * component, 0),
        );
        return Number.isFinite(norm) && Math.abs(norm - 1) <= 0.01;
    }

    // Batch hai vùng trên đúng collection vật lý đã kiểm tra, chỉ đọc các ID trong shortlist.
    // Chỉ ghép điểm có revision và fingerprint trùng lần tìm toàn ảnh để tránh trộn gallery đã thay đổi.
    private async addDetailScores(
        candidates: CatalogImageSearchCandidate[],
        vectors: [number[], number[]],
    ): Promise<void> {
        const candidatesById = new Map(
            candidates.map((candidate) => [candidate.productId, candidate]),
        );
        const response = await this.request(
            `/collections/${encodeURIComponent(this.physicalCollection)}/points/query/batch`,
            {
                method: 'POST',
                body: JSON.stringify({
                    searches: vectors.map((vector) => ({
                        query: [vector],
                        filter: {
                            must: [{ has_id: [...candidatesById.keys()] }],
                        },
                        params: { exact: true },
                        limit: candidates.length,
                        with_payload: [
                            'catalogRevision',
                            'imageFingerprint',
                            'indexable',
                            'modelVersion',
                            'preprocessVersion',
                        ],
                        with_vector: false,
                    })),
                }),
            },
            IMAGE_DETAIL_TIMEOUT_MS,
        );
        if (!response.ok) throw new Error('QDRANT_IMAGE_DETAIL_SEARCH_FAILED');
        const body = (await response.json()) as {
            result?: Array<{
                points?: Array<{
                    id?: string;
                    score?: number;
                    payload?: ImagePointPayload;
                }>;
            }>;
        };
        if (!Array.isArray(body.result) || body.result.length !== 2) {
            throw new Error('QDRANT_IMAGE_DETAIL_RESPONSE_INVALID');
        }
        const [first, last] = body.result.map(({ points }) => {
            if (!Array.isArray(points))
                throw new Error('QDRANT_IMAGE_DETAIL_RESPONSE_INVALID');
            const scores = new Map<string, number>();
            for (const { id, score, payload } of points) {
                const candidate = id ? candidatesById.get(id) : undefined;
                if (
                    candidate &&
                    typeof score === 'number' &&
                    Number.isFinite(score) &&
                    Math.abs(score) <= 1.00001 &&
                    payload?.catalogRevision === candidate.catalogRevision &&
                    this.matchesReusableImagePoint(
                        payload,
                        candidate.imageFingerprint,
                    )
                ) {
                    scores.set(
                        candidate.productId,
                        Math.max(-1, Math.min(1, score)),
                    );
                }
            }
            return scores;
        });
        // Thiếu một trong hai vùng thì để ứng viên đi tiếp chỉ với điểm toàn ảnh.
        if (!first || !last) return;
        for (const candidate of candidates) {
            const firstScore = first.get(candidate.productId);
            const lastScore = last.get(candidate.productId);
            if (firstScore !== undefined && lastScore !== undefined) {
                candidate.detailScores = [firstScore, lastScore];
            }
        }
    }

    // Alias là ranh giới rollout: collection mới chưa promote không được trả kết quả rỗng như đã sẵn sàng.
    // Chỉ GET metadata, không tạo collection, payload index hay chuyển alias; lỗi đi qua fallback hiện có.
    private async assertSearchReady(): Promise<void> {
        const response = await this.request('/aliases');
        if (!response.ok) {
            throw new ServiceUnavailableException(
                `QDRANT_IMAGE_ALIAS_LIST_FAILED_${response.status}`,
            );
        }
        const body = (await response.json()) as {
            result?: {
                aliases?: Array<{
                    alias_name: string;
                    collection_name: string;
                }>;
            };
        };
        const activeCollection = body.result?.aliases?.find(
            (alias) => alias.alias_name === this.alias,
        )?.collection_name;
        if (activeCollection !== this.physicalCollection) {
            throw new ServiceUnavailableException(
                'QDRANT_IMAGE_INDEX_NOT_PROMOTED',
            );
        }
        // Khóa collection vật lý đã xác minh để alias đổi giữa request không trộn schema/model.
        const collectionResponse = await this.request(
            `/collections/${encodeURIComponent(this.physicalCollection)}`,
        );
        if (!collectionResponse.ok) {
            throw new ServiceUnavailableException(
                `QDRANT_IMAGE_COLLECTION_UNAVAILABLE_${collectionResponse.status}`,
            );
        }
        this.assertCollectionSchema(
            (await collectionResponse.json()) as ImageCollectionState,
        );
    }

    // Cả read và write phải dùng cùng Cosine/MaxSim 512 chiều trước khi nhận hoặc ghi vector.
    private assertCollectionSchema(collection: ImageCollectionState): void {
        const vectors = collection.result?.config?.params?.vectors;
        if (
            vectors?.size !== IMAGE_VECTOR_DIMENSIONS ||
            vectors.distance !== 'Cosine' ||
            vectors.multivector_config?.comparator !== 'max_sim'
        ) {
            throw new ServiceUnavailableException(
                'QDRANT_IMAGE_COLLECTION_SCHEMA_MISMATCH',
            );
        }
    }

    // Tạo collection physical; alias mới chỉ được tạo lần đầu, còn rollout giữ alias cũ cho tới khi operator xác nhận.
    private async initialize(): Promise<void> {
        const collectionPath = `/collections/${encodeURIComponent(this.physicalCollection)}`;
        let collectionResponse = await this.request(collectionPath);
        if (collectionResponse.status === 404) {
            collectionResponse = await this.request(collectionPath, {
                method: 'PUT',
                body: JSON.stringify({
                    vectors: {
                        size: IMAGE_VECTOR_DIMENSIONS,
                        distance: 'Cosine',
                        multivector_config: { comparator: 'max_sim' },
                    },
                }),
            });
            if (!collectionResponse.ok) {
                throw new ServiceUnavailableException(
                    `QDRANT_IMAGE_COLLECTION_CREATE_FAILED_${collectionResponse.status}`,
                );
            }
            collectionResponse = await this.request(collectionPath);
        }
        if (!collectionResponse.ok) {
            throw new ServiceUnavailableException(
                `QDRANT_IMAGE_COLLECTION_UNAVAILABLE_${collectionResponse.status}`,
            );
        }
        const collection =
            (await collectionResponse.json()) as ImageCollectionState;
        this.assertCollectionSchema(collection);

        await this.ensurePayloadIndexes(
            collection.result?.payload_schema ?? {},
        );

        // Qdrant liệt kê alias qua GET /aliases.
        // /collections/aliases chỉ nhận POST để cập nhật alias.
        const aliasesResponse = await this.request('/aliases');
        if (!aliasesResponse.ok) {
            throw new ServiceUnavailableException(
                `QDRANT_IMAGE_ALIAS_LIST_FAILED_${aliasesResponse.status}`,
            );
        }
        const aliasesBody = (await aliasesResponse.json()) as {
            result?: {
                aliases?: Array<{
                    alias_name?: string;
                    collection_name?: string;
                }>;
            };
        };
        const currentAlias = aliasesBody.result?.aliases?.find(
            (alias) => alias.alias_name === this.alias,
        );
        if (currentAlias?.collection_name === this.physicalCollection) {
            this.initialized = true;
            return;
        }
        // Không chuyển traffic khi collection version mới còn đang backfill; ghi physical cho tới lúc operator promote.
        if (currentAlias) {
            this.initialized = true;
            return;
        }
        const actions: Array<Record<string, unknown>> = [
            {
                create_alias: {
                    collection_name: this.physicalCollection,
                    alias_name: this.alias,
                },
            },
        ];
        const updateResponse = await this.request('/collections/aliases', {
            method: 'POST',
            body: JSON.stringify({ actions }),
        });
        if (!updateResponse.ok) {
            throw new ServiceUnavailableException(
                `QDRANT_IMAGE_ALIAS_UPDATE_FAILED_${updateResponse.status}`,
            );
        }
        this.initialized = true;
    }

    // Strict mode của Qdrant yêu cầu index cho mọi payload filter; schema nhỏ này khóa đúng field query cần dùng.
    private async ensurePayloadIndexes(
        payloadSchema: Record<string, { data_type?: string }>,
    ): Promise<void> {
        const indexes: Array<{
            fieldName: string;
            fieldSchema: 'keyword' | 'bool';
        }> = [
            { fieldName: 'catalogRevision', fieldSchema: 'keyword' },
            { fieldName: 'imageFingerprint', fieldSchema: 'keyword' },
            { fieldName: 'modelVersion', fieldSchema: 'keyword' },
            { fieldName: 'preprocessVersion', fieldSchema: 'keyword' },
            { fieldName: 'indexable', fieldSchema: 'bool' },
        ];
        for (const index of indexes) {
            const currentSchema = payloadSchema[index.fieldName]?.data_type;
            if (currentSchema === index.fieldSchema) continue;
            if (currentSchema) {
                throw new ServiceUnavailableException(
                    'QDRANT_IMAGE_PAYLOAD_INDEX_SCHEMA_MISMATCH',
                );
            }
            const response = await this.request(
                `/collections/${encodeURIComponent(this.physicalCollection)}/index?wait=true`,
                {
                    method: 'PUT',
                    body: JSON.stringify({
                        field_name: index.fieldName,
                        field_schema: index.fieldSchema,
                    }),
                },
            );
            if (!response.ok) {
                throw new ServiceUnavailableException(
                    `QDRANT_IMAGE_PAYLOAD_INDEX_FAILED_${index.fieldName}_${response.status}`,
                );
            }
        }
    }

    // Lấy số vector của gallery cũ từ Qdrant nếu metadata chưa có; chỉ dùng kết quả đọc khi fingerprint vẫn khớp.
    private async getGalleryPayload(
        productId: string,
        imageFingerprint: string,
    ): Promise<ImagePointPayload | null> {
        const payload = await this.getPointPayload(productId);
        if (!payload) return null;
        // Point không cùng gallery chỉ cần revision để chặn ghi đè; point mới đủ metadata không cần tải vector.
        if (
            !this.matchesReusableImagePoint(payload, imageFingerprint) ||
            payload.indexedImageCount !== undefined
        ) {
            return payload;
        }
        // Lần đọc sau là dữ liệu mới nhất; revision và fingerprint luôn đến từ cùng response với vector.
        return this.getPointPayload(productId, true);
    }

    // Tải metadata phục vụ revision fence; chỉ đưa vector về Node cho point v2 cũ chưa ghi số lượng.
    private async getPointPayload(
        productId: string,
        includeVector = false,
    ): Promise<ImagePointPayload | null> {
        await this.ensureReady();
        const point = await this.readImagePoint(productId, includeVector);
        const payload = point?.payload;
        if (!payload) return null;
        // Multivector v2 dùng mảng vector không đặt tên; thiếu dữ liệu thì thử lập chỉ mục lại.
        if (!includeVector || payload.indexedImageCount !== undefined)
            return payload;
        const vector = point.vector;
        return Array.isArray(vector) && vector.every(Array.isArray)
            ? { ...payload, indexedImageCount: vector.length }
            : payload;
    }

    // Bên gọi xác nhận collection phù hợp trước. Đường truy vấn dùng timeout ngắn và chỉ đọc point.
    private async readImagePoint(
        productId: string,
        includeVector: boolean,
        timeoutMs = QDRANT_TIMEOUT_MS,
    ): Promise<{ payload?: ImagePointPayload; vector?: unknown } | null> {
        const response = await this.request(
            `/collections/${encodeURIComponent(this.physicalCollection)}/points/${encodeURIComponent(productId)}?with_payload=true&with_vector=${includeVector}`,
            {},
            timeoutMs,
        );
        if (response.status === 404) return null;
        if (!response.ok) {
            throw new ServiceUnavailableException(
                `QDRANT_IMAGE_POINT_READ_FAILED_${response.status}`,
            );
        }
        const body = (await response.json()) as {
            result?: { payload?: ImagePointPayload; vector?: unknown } | null;
        };
        return body.result ?? null;
    }

    // Chỉ giữ lại vector khi fingerprint gallery và hai version encoder còn khớp contract hiện hành.
    private matchesReusableImagePoint(
        payload: ImagePointPayload | null,
        imageFingerprint: string,
    ): boolean {
        return (
            payload?.indexable === true &&
            payload.modelVersion === this.modelVersion &&
            payload.preprocessVersion === this.preprocessVersion &&
            payload.imageFingerprint === imageFingerprint
        );
    }

    // Giới hạn mạng Qdrant và không đưa API key hoặc payload vào exception/log.
    private request(
        path: string,
        init: RequestInit = {},
        timeoutMs = QDRANT_TIMEOUT_MS,
    ): Promise<Response> {
        return fetch(`${this.baseUrl}${path}`, {
            ...init,
            headers: {
                'content-type': 'application/json',
                ...(this.apiKey ? { 'api-key': this.apiKey } : {}),
                ...(init.headers ?? {}),
            },
            signal: AbortSignal.timeout(timeoutMs),
        });
    }
}
