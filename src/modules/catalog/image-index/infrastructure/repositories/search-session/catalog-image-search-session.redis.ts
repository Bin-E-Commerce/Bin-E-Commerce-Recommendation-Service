// Redis adapter lưu tối đa 500 candidate metadata trong 10 phút, không lưu ảnh hoặc vector truy vấn.
import {
    Inject,
    Injectable,
    ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { RECOMMENDATION_REDIS } from '@/infrastructure/redis/redis.module';
import type { CatalogImageSearchSessionPort } from '@/modules/catalog/image-index/application/ports/image-index.ports';
import type { CatalogImageSearchCandidate } from '@/modules/catalog/image-index/application/types/image-index.type';

const SESSION_TTL_SECONDS = 600;
const MAX_SESSION_CANDIDATES = 500;
const SESSION_KEY_PREFIX = 'recommendation:image-search:session:';
const UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Injectable()
export class CatalogImageSearchSessionRedis
    implements CatalogImageSearchSessionPort
{
    // Inject client để phân biệt session miss với lỗi Redis thay vì dùng cache facade nuốt lỗi.
    constructor(@Inject(RECOMMENDATION_REDIS) private readonly redis: Redis) {}

    // Chỉ ghi candidate metadata đã validate; lỗi ghi Redis được trả caller để Product fallback có chủ đích.
    async create(candidates: CatalogImageSearchCandidate[]): Promise<string> {
        if (candidates.length > MAX_SESSION_CANDIDATES) {
            throw new ServiceUnavailableException(
                'IMAGE_SEARCH_SESSION_CANDIDATE_LIMIT_EXCEEDED',
            );
        }
        const searchId = randomUUID();
        try {
            const result = await this.redis.set(
                this.key(searchId),
                JSON.stringify(candidates),
                'EX',
                SESSION_TTL_SECONDS,
                'NX',
            );
            if (result !== 'OK') {
                throw new Error('IMAGE_SEARCH_SESSION_NOT_CREATED');
            }
        } catch {
            throw new ServiceUnavailableException(
                'IMAGE_SEARCH_SESSION_STORE_UNAVAILABLE',
            );
        }
        return searchId;
    }

    // Redis miss là session hết hạn; payload hỏng hoặc Redis lỗi là dependency failure để tránh trả nhầm 410.
    async get(searchId: string): Promise<CatalogImageSearchCandidate[] | null> {
        let raw: string | null;
        try {
            raw = await this.redis.get(this.key(searchId));
        } catch {
            throw new ServiceUnavailableException(
                'IMAGE_SEARCH_SESSION_STORE_UNAVAILABLE',
            );
        }
        if (raw === null) return null;
        try {
            const parsed: unknown = JSON.parse(raw);
            if (!this.isCandidateList(parsed))
                throw new Error('invalid session');
            return parsed;
        } catch {
            throw new ServiceUnavailableException(
                'IMAGE_SEARCH_SESSION_DATA_INVALID',
            );
        }
    }

    // Namespace riêng và UUID route guard ngăn key do client tự chọn hoặc lẫn cache khác.
    private key(searchId: string): string {
        return `${SESSION_KEY_PREFIX}${searchId}`;
    }

    // Fail closed nếu cache bị hỏng; session cũ thiếu điểm vẫn đọc được đến khi hết TTL.
    private isCandidateList(
        value: unknown,
    ): value is CatalogImageSearchCandidate[] {
        if (!Array.isArray(value) || value.length > MAX_SESSION_CANDIDATES) {
            return false;
        }
        const seen = new Set<string>();
        return value.every((candidate) => {
            if (!candidate || typeof candidate !== 'object') return false;
            const item = candidate as Record<string, unknown>;
            // Mốc bố cục phải là ID sản phẩm hợp lệ để Product đối chiếu với mốc còn trong catalog.
            if (
                typeof item.productId !== 'string' ||
                !UUID_PATTERN.test(item.productId) ||
                seen.has(item.productId) ||
                typeof item.catalogRevision !== 'string' ||
                !/^\d{1,19}$/.test(item.catalogRevision) ||
                typeof item.imageFingerprint !== 'string' ||
                !/^[0-9a-f]{64}$/i.test(item.imageFingerprint) ||
                (item.similarityScore !== undefined &&
                    (typeof item.similarityScore !== 'number' ||
                        !Number.isFinite(item.similarityScore) ||
                        item.similarityScore < 0 ||
                        item.similarityScore > 1)) ||
                (item.detailScores !== undefined &&
                    (!Array.isArray(item.detailScores) ||
                        item.detailScores.length !== 2 ||
                        item.detailScores.some(
                            (score) =>
                                typeof score !== 'number' ||
                                !Number.isFinite(score) ||
                                score < -1 ||
                                score > 1,
                        ))) ||
                (item.inSimilarImageCluster !== undefined &&
                    item.inSimilarImageCluster !== true) ||
                (item.keyboardLayoutReferenceId !== undefined &&
                    (typeof item.keyboardLayoutReferenceId !== 'string' ||
                        !UUID_PATTERN.test(item.keyboardLayoutReferenceId))) ||
                !Number.isInteger(item.rank) ||
                Number(item.rank) < 1 ||
                Number(item.rank) > MAX_SESSION_CANDIDATES
            ) {
                return false;
            }
            seen.add(item.productId);
            return true;
        });
    }
}
