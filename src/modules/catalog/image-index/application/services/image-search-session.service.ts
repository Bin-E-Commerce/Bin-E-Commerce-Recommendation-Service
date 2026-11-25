// Application facade quản lý session candidate để Product phân trang mà không gửi lại ảnh.
import { Inject, Injectable } from '@nestjs/common';
import type { CatalogImageSearchCandidate } from '@/modules/catalog/image-index/application/types/image-index.type';
import {
    CATALOG_IMAGE_SEARCH_SESSION_PORT,
    type CatalogImageSearchSessionPort,
} from '@/modules/catalog/image-index/application/ports/image-index.ports';

@Injectable()
export class CatalogImageSearchSessionService {
    // Use case chỉ phụ thuộc port; TTL và serialization thuộc Redis adapter.
    constructor(
        @Inject(CATALOG_IMAGE_SEARCH_SESSION_PORT)
        private readonly sessions: CatalogImageSearchSessionPort,
    ) {}

    // Tạo token ngẫu nhiên cho một danh sách candidate đã giới hạn bởi API nội bộ.
    create(candidates: CatalogImageSearchCandidate[]): Promise<string> {
        return this.sessions.create(candidates);
    }

    // Trả null riêng cho session hết hạn; adapter phải ném lỗi khi Redis unavailable.
    get(searchId: string): Promise<CatalogImageSearchCandidate[] | null> {
        return this.sessions.get(searchId);
    }
}
