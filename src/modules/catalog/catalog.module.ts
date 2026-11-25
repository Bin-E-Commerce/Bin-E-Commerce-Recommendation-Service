// Module này quản lý catalog read model và bootstrap dữ liệu hiện hữu; không sở hữu Product master hoặc checkout rules.

import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RecommendationCatalogProductEntity } from '@/database/catalog/entities/catalog-product.entity';
import { CatalogService } from '@/modules/catalog/application/services/catalog/catalog.service';
import { CatalogController } from '@/modules/catalog/presentation/controllers/catalog.controller';
import { CatalogProductRepository } from '@/modules/catalog/infrastructure/repositories/catalog-product.repository';
import { RecommendationEmbeddingJobEntity } from '@/database/embedding/entities/embedding-job.entity';
import { RecommendationCatalogSyncCheckpointEntity } from '@/database/catalog/entities/catalog-sync-checkpoint.entity';
import { EmbeddingJobRepository } from '@/modules/catalog/infrastructure/repositories/embedding-job.repository';
import { EmbeddingJobService } from '@/modules/catalog/application/services/embedding/embedding-job.service';
import { SemanticContentService } from '@/modules/catalog/application/services/semantic/semantic-content.service';
import { VectorIndexService } from '@/modules/catalog/application/services/vector/vector-index.service';
import { EmbeddingConsumerService } from '@/kafka/consumers/catalog/embedding-consumer.service';
import { CatalogSyncCheckpointRepository } from '@/modules/catalog/infrastructure/repositories/catalog-sync-checkpoint.repository';
import { InternalServiceTokenGuard } from '@/common/security/internal-service-token.guard';
import { CatalogImageIndexService } from '@/modules/catalog/image-index/application/services/catalog-image-index.service';
import { ProductImageSnapshotClient } from '@/modules/catalog/image-index/application/clients/catalog-media/product-image-snapshot.client';
import { MediaImageClient } from '@/modules/catalog/image-index/application/clients/catalog-media/media-image.client';
import { AiImageEmbeddingClient } from '@/modules/catalog/image-index/application/clients/embedding/ai-image-embedding.client';
import { ImageVectorIndexService } from '@/modules/catalog/image-index/infrastructure/repositories/vector-index/image-vector-index.service';
import { CatalogImageIndexConsumerService } from '@/kafka/consumers/catalog-image/catalog-image-index-consumer.service';
import { CatalogImageSearchSessionService } from '@/modules/catalog/image-index/application/services/image-search-session.service';
import { CatalogImageSearchSessionRedis } from '@/modules/catalog/image-index/infrastructure/repositories/search-session/catalog-image-search-session.redis';
import {
    CATALOG_IMAGE_EMBEDDING_PORT,
    CATALOG_IMAGE_INDEX_CONFIGURATION,
    CATALOG_IMAGE_MEDIA_PORT,
    CATALOG_IMAGE_PRODUCT_SNAPSHOT_PORT,
    CATALOG_IMAGE_SEARCH_SESSION_PORT,
    CATALOG_IMAGE_VECTOR_INDEX_PORT,
} from '@/modules/catalog/image-index/application/ports/image-index.ports';

@Module({
    imports: [
        TypeOrmModule.forFeature([
            RecommendationCatalogProductEntity,
            RecommendationEmbeddingJobEntity,
            RecommendationCatalogSyncCheckpointEntity,
        ]),
    ],
    controllers: [CatalogController],
    providers: [
        CatalogProductRepository,
        CatalogSyncCheckpointRepository,
        InternalServiceTokenGuard,
        // Tắt worker mặc định cho tới khi operator cấp model artifact và bật cấu hình.
        {
            provide: CATALOG_IMAGE_INDEX_CONFIGURATION,
            useFactory: (config: ConfigService) => ({
                enabled:
                    config.get<string>('IMAGE_SEARCH_ENABLED', 'false') ===
                    'true',
            }),
            inject: [ConfigService],
        },
        {
            provide: CATALOG_IMAGE_PRODUCT_SNAPSHOT_PORT,
            useClass: ProductImageSnapshotClient,
        },
        { provide: CATALOG_IMAGE_MEDIA_PORT, useClass: MediaImageClient },
        {
            provide: CATALOG_IMAGE_EMBEDDING_PORT,
            useClass: AiImageEmbeddingClient,
        },
        {
            provide: CATALOG_IMAGE_VECTOR_INDEX_PORT,
            useClass: ImageVectorIndexService,
        },
        CatalogImageIndexService,
        CatalogImageSearchSessionService,
        {
            provide: CATALOG_IMAGE_SEARCH_SESSION_PORT,
            useClass: CatalogImageSearchSessionRedis,
        },
        CatalogImageIndexConsumerService,
        EmbeddingJobRepository,
        EmbeddingJobService,
        SemanticContentService,
        VectorIndexService,
        EmbeddingConsumerService,
        CatalogService,
    ],
    exports: [
        CatalogService,
        CatalogProductRepository,
        EmbeddingJobRepository,
        SemanticContentService,
        VectorIndexService,
    ],
})
export class CatalogModule {}
