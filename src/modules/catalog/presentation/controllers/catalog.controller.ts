// Controller này chỉ mở endpoint bootstrap nội bộ; candidate serving không được phép gọi Product Service request-time.

import {
    Body,
    Controller,
    Headers,
    HttpCode,
    HttpStatus,
    Get,
    Param,
    ParseUUIDPipe,
    NotFoundException,
    Post,
    UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { InternalServiceTokenGuard } from '@/common/security/internal-service-token.guard';
import { CatalogService } from '@/modules/catalog/application/services/catalog/catalog.service';
import { VectorIndexService } from '@/modules/catalog/application/services/vector/vector-index.service';
import { SearchProductCandidatesDto } from '@/modules/catalog/presentation/dto/search-product-candidates.dto';
import { CatalogImageBackfillDto } from '@/modules/catalog/presentation/dto/image-search/catalog-image-backfill.dto';
import { CatalogImageIndexService } from '@/modules/catalog/image-index/application/services/catalog-image-index.service';
import { CatalogImageSearchSessionService } from '@/modules/catalog/image-index/application/services/image-search-session.service';
import { SearchImageCandidatesDto } from '@/modules/catalog/presentation/dto/image-search/search-image-candidates.dto';
import { CreateCatalogImageSearchSessionDto } from '@/modules/catalog/presentation/dto/image-search/catalog-image-search-session.dto';
import type { CatalogImageSearchCandidate } from '@/modules/catalog/image-index/application/types/image-index.type';

@ApiTags('Recommendation - Internal Catalog')
@Controller('recommendation/catalog')
export class CatalogController {
    constructor(
        private readonly catalogService: CatalogService,
        private readonly vectorIndexService: VectorIndexService,
        private readonly imageIndexService: CatalogImageIndexService,
        private readonly imageSearchSessions: CatalogImageSearchSessionService,
    ) {}

    // Chạy initial sync có token nội bộ để nạp catalog hiện hữu trước khi Kafka catalog events hoạt động.
    @Post('bootstrap')
    @ApiOperation({
        summary: 'Đồng bộ catalog ban đầu từ Product Service',
        description: [
            'Mục đích: nạp snapshot sản phẩm hiện có vào catalog nội bộ khi khởi tạo môi trường hoặc cần chạy lại đồng bộ; đây không phải API lấy sản phẩm trong mỗi request gợi ý.',
            'Đầu vào: không có body; cần x-internal-service-token hợp lệ. Service tự đọc Product Service theo từng trang và lưu checkpoint để có thể tiếp tục đồng bộ.',
            'Kết quả: trả số sản phẩm đã import và số trang đã đọc. Candidate serving dùng catalog nội bộ sau đó, không gọi Product Service theo từng lượt gợi ý.',
            'Lưu ý: token sai bị từ chối; lỗi khi gọi Product Service hoặc lưu snapshot làm request thất bại để operator có thể kiểm tra và chạy lại.',
        ].join('\n\n'),
    })
    @ApiResponse({
        status: 201,
        description: 'Đồng bộ hoàn tất; trả imported và pages.',
    })
    @ApiResponse({
        status: 401,
        description: 'Thiếu hoặc sai internal service token.',
    })
    @ApiResponse({
        status: 500,
        description:
            'Không đồng bộ được snapshot từ Product Service hoặc lưu catalog.',
    })
    bootstrap(@Headers('x-internal-service-token') token?: string) {
        return this.catalogService.bootstrapFromProductService(token);
    }

    // Trả top semantic candidates cho Product Service; chỉ lấy public ACTIVE vector cùng modelVersion hiện hành.
    @Post('search-candidates')
    @HttpCode(HttpStatus.OK)
    @UseGuards(InternalServiceTokenGuard)
    @ApiOperation({
        summary: 'Tìm candidate sản phẩm theo query embedding',
        description:
            'Endpoint nội bộ nhận vector đã tạo ở AI Service, giới hạn top 60 và không lưu vector truy vấn.',
    })
    @ApiResponse({
        status: 200,
        description: 'Danh sách productId và cosine similarity.',
    })
    @ApiResponse({
        status: 401,
        description: 'Thiếu hoặc sai internal service token.',
    })
    searchCandidates(@Body() query: SearchProductCandidatesDto) {
        return this.vectorIndexService.searchSimilarProducts(
            query.vector,
            query.limit,
            [],
            query.inStockOnly,
        );
    }

    // Trả image candidates từ collection 512 chiều đã lọc model; Product xác minh revision và trạng thái hiện tại.
    @Post('image-search/candidates')
    @HttpCode(HttpStatus.OK)
    @UseGuards(InternalServiceTokenGuard)
    @ApiOperation({
        summary: 'Tìm candidate catalog theo embedding ảnh',
        description:
            'Endpoint service-to-service nhận PE-Core image vector 512 chiều và trả tối đa 500 ID kèm revision/fingerprint.',
    })
    @ApiResponse({
        status: 200,
        description: 'Image candidates có rank ổn định.',
    })
    @ApiResponse({
        status: 401,
        description: 'Thiếu hoặc sai internal service token.',
    })
    @ApiResponse({
        status: 503,
        description: 'Model ảnh hoặc Qdrant chưa sẵn sàng.',
    })
    searchImageCandidates(@Body() query: SearchImageCandidatesDto) {
        return this.imageIndexService.searchCandidates(query);
    }

    // Ghi metadata candidate vào Redis 10 phút để page/filter sau không cần upload hoặc embed ảnh lại.
    @Post('image-search/sessions')
    @HttpCode(HttpStatus.CREATED)
    @UseGuards(InternalServiceTokenGuard)
    @ApiOperation({
        summary: 'Tạo session kết quả image search',
        description:
            'Lưu tối đa 500 candidate metadata trong Redis với TTL 600 giây.',
    })
    @ApiResponse({ status: 201, description: 'Trả searchId ngẫu nhiên.' })
    @ApiResponse({
        status: 401,
        description: 'Thiếu hoặc sai internal service token.',
    })
    @ApiResponse({ status: 503, description: 'Session store không khả dụng.' })
    async createImageSearchSession(
        @Body() body: CreateCatalogImageSearchSessionDto,
    ): Promise<{ searchId: string }> {
        return {
            searchId: await this.imageSearchSessions.create(body.candidates),
        };
    }

    // 404 chỉ có nghĩa session hết TTL; lỗi Redis được adapter ánh xạ riêng thành 503.
    @Get('image-search/sessions/:searchId')
    @UseGuards(InternalServiceTokenGuard)
    @ApiOperation({
        summary: 'Đọc candidate session của image search',
        description:
            'Session hết hạn trả 404; candidate metadata không chứa ảnh hoặc giá/tồn kho.',
    })
    @ApiResponse({ status: 200, description: 'Danh sách candidate đã lưu.' })
    @ApiResponse({
        status: 404,
        description: 'Session không tồn tại hoặc đã hết hạn.',
    })
    @ApiResponse({
        status: 401,
        description: 'Thiếu hoặc sai internal service token.',
    })
    @ApiResponse({
        status: 503,
        description: 'Session store không khả dụng hoặc dữ liệu cache sai.',
    })
    async getImageSearchSession(
        @Param('searchId', ParseUUIDPipe) searchId: string,
    ): Promise<{ candidates: CatalogImageSearchCandidate[] }> {
        const candidates = await this.imageSearchSessions.get(searchId);
        if (candidates === null) {
            throw new NotFoundException('IMAGE_SEARCH_SESSION_EXPIRED');
        }
        return { candidates };
    }

    // Backfill chỉ chạy khi internal token hợp lệ, model sẵn sàng và giới hạn một request tối đa 25 sản phẩm.
    @Post('image-index/backfill')
    @HttpCode(HttpStatus.OK)
    @UseGuards(InternalServiceTokenGuard)
    @ApiOperation({
        summary: 'Index một batch ảnh catalog vào Qdrant',
        description:
            'Endpoint nội bộ xử lý tối đa 25 sản phẩm theo cursor; gọi lại với nextCursor cho đến khi null.',
    })
    @ApiResponse({
        status: 200,
        description: 'Batch hoàn tất; trả processed, skipped và nextCursor.',
    })
    @ApiResponse({
        status: 401,
        description: 'Thiếu hoặc sai internal service token.',
    })
    @ApiResponse({
        status: 503,
        description: 'Model, Qdrant hoặc Product snapshot chưa sẵn sàng.',
    })
    backfillImageIndex(@Body() body: CatalogImageBackfillDto) {
        return this.imageIndexService.backfill(
            body?.afterProductId,
            body?.limit ?? 25,
        );
    }
}
