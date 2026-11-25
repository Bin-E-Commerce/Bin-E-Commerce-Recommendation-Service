// Consumer group ảnh độc lập để tải Media/AI/Qdrant không trì hoãn catalog projection hoặc interaction events.

import {
    Injectable,
    Logger,
    OnModuleDestroy,
    OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Consumer, Kafka, type EachMessagePayload } from 'kafkajs';
import type { RecommendationCatalogEvent } from '@common/kafka/events/recommendation.events';
import {
    RECOMMENDATION_CATALOG_TOPICS,
    RECOMMENDATION_IMAGE_INDEX_GROUP,
    RECOMMENDATION_CATALOG_DLQ_TOPIC,
    getNextKafkaOffset,
} from '@/kafka/config/kafka.constants';
import { KafkaEventProcessor } from '@/kafka/consumers/processors/kafka-event.processor';
import { validateCatalogEvent } from '@/kafka/consumers/validators/event.validators';
import { CatalogImageIndexService } from '@/modules/catalog/image-index/application/services/catalog-image-index.service';
import { MetricsService } from '@/modules/health/metrics.service';

@Injectable()
export class CatalogImageIndexConsumerService
    implements OnModuleInit, OnModuleDestroy
{
    private readonly logger = new Logger(CatalogImageIndexConsumerService.name);
    private readonly consumer: Consumer;
    private started = false;
    private stopping = false;
    private restartTimer?: NodeJS.Timeout;

    // Tạo consumer group độc lập để retry image work không giữ offset catalog projection.
    constructor(
        private readonly config: ConfigService,
        private readonly imageIndex: CatalogImageIndexService,
        private readonly processor: KafkaEventProcessor,
        private readonly metrics: MetricsService,
    ) {
        const brokers = config
            .get<string>('KAFKA_BROKERS', 'localhost:29092')
            .split(',')
            .map((broker) => broker.trim())
            .filter(Boolean);
        this.consumer = new Kafka({
            clientId: 'recommendation-product-image-index',
            brokers,
        }).consumer({
            groupId: RECOMMENDATION_IMAGE_INDEX_GROUP,
            allowAutoTopicCreation: false,
        });
        // Lỗi handler xảy ra sau khi run() đã trả về. Chỉ lên lịch lại khi KafkaJS không tự restart.
        this.consumer.on(this.consumer.events.CRASH, ({ payload }) => {
            if (!payload.restart && this.started && !this.stopping) {
                void this.handleConsumerFailure(payload.error);
            }
        });
    }

    // Chỉ đăng ký consumer khi cờ bật; thiếu model/Qdrant sẽ retry khởi tạo mà chưa nhận hoặc commit offset.
    onModuleInit(): void {
        this.stopping = false;
        if (
            this.config.get<string>('IMAGE_SEARCH_ENABLED', 'false') !== 'true'
        ) {
            this.metrics.setGauge(
                'recommendation_kafka_consumer_available',
                0,
                {
                    consumer: RECOMMENDATION_IMAGE_INDEX_GROUP,
                },
            );
            return;
        }
        void this.start();
    }

    // Dừng timer và consumer để shutdown không tiếp tục nhận catalog event.
    async onModuleDestroy(): Promise<void> {
        this.stopping = true;
        if (this.restartTimer) clearTimeout(this.restartTimer);
        if (this.started) await this.consumer.disconnect();
    }

    // Ready check diễn ra trước subscribe; group đọc retained events từ đầu khi chưa có offset.
    private async start(): Promise<void> {
        try {
            await this.imageIndex.assertReady();
            if (this.stopping) return;
            await this.consumer.connect();
            if (this.stopping) {
                await this.consumer.disconnect();
                return;
            }
            this.started = true;
            for (const topic of RECOMMENDATION_CATALOG_TOPICS) {
                await this.consumer.subscribe({ topic, fromBeginning: true });
            }
            this.metrics.setGauge(
                'recommendation_kafka_consumer_available',
                1,
                {
                    consumer: RECOMMENDATION_IMAGE_INDEX_GROUP,
                },
            );
            await this.consumer.run({
                autoCommit: false,
                eachMessage: (message) => this.processImageMessage(message),
            });
        } catch (error) {
            await this.handleConsumerFailure(error);
        }
    }

    // Giữ heartbeat khi Media/AI đang xử lý gallery. Hết retry hạ tầng thì ném lỗi để giữ offset chưa commit.
    // Event sai dữ liệu đã vào DLQ vẫn tiến offset, với nhãn riêng để cảnh báo biết index chưa cập nhật.
    private async processImageMessage({
        topic,
        partition,
        message,
        heartbeat,
    }: EachMessagePayload): Promise<void> {
        let activeHeartbeat: Promise<void> | undefined;
        let heartbeatFailed = false;
        const timer = setInterval(() => {
            // Không gửi chồng heartbeat và không commit nếu Kafka đã thu hồi quyền xử lý.
            if (activeHeartbeat || heartbeatFailed) return;
            activeHeartbeat = heartbeat()
                .catch(() => {
                    heartbeatFailed = true;
                })
                .finally(() => {
                    activeHeartbeat = undefined;
                });
        }, 3_000);
        let outcome: 'processed' | 'dead_lettered';
        try {
            outcome = await this.processor.process<RecommendationCatalogEvent>(
                message.value?.toString() ?? '',
                topic,
                RECOMMENDATION_CATALOG_DLQ_TOPIC,
                validateCatalogEvent,
                async (event) => {
                    await this.imageIndex.indexEvent(
                        event.data.productId,
                        event.data.catalogRevision,
                    );
                },
                { retryHandlerFailure: true },
            );
        } finally {
            clearInterval(timer);
            await activeHeartbeat;
        }
        if (heartbeatFailed) throw new Error('IMAGE_INDEX_HEARTBEAT_FAILED');
        await heartbeat();
        await this.consumer.commitOffsets([
            { topic, partition, offset: getNextKafkaOffset(message.offset) },
        ]);
        this.metrics.increment(
            'recommendation_kafka_messages_processed_total',
            {
                source: RECOMMENDATION_IMAGE_INDEX_GROUP,
                status: outcome === 'processed' ? 'success' : 'dead_lettered',
            },
        );
    }

    // Nếu bootstrap model hoặc broker lỗi, consumer chưa commit message; retry sau khoảng nghỉ có giới hạn.
    private async handleConsumerFailure(error: unknown): Promise<void> {
        this.metrics.setGauge('recommendation_kafka_consumer_available', 0, {
            consumer: RECOMMENDATION_IMAGE_INDEX_GROUP,
        });
        this.metrics.increment('recommendation_kafka_consumer_errors_total', {
            consumer: RECOMMENDATION_IMAGE_INDEX_GROUP,
        });
        this.logger.warn(
            `Image index consumer unavailable: ${error instanceof Error ? error.constructor.name : 'unknown'}`,
        );
        const wasStarted = this.started;
        this.started = false;
        if (wasStarted) await this.consumer.disconnect().catch(() => undefined);
        if (!this.stopping && !this.restartTimer) {
            const configuredDelay = Number(
                this.config.get<string>(
                    'IMAGE_INDEX_CONSUMER_RESTART_MS',
                    '30000',
                ),
            );
            const delay = Number.isFinite(configuredDelay)
                ? Math.min(Math.max(Math.trunc(configuredDelay), 5000), 120_000)
                : 30_000;
            this.restartTimer = setTimeout(() => {
                this.restartTimer = undefined;
                void this.start();
            }, delay);
        }
    }
}
