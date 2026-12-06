// Consumer chuyển sự kiện Kafka cho các processor và giữ offset chưa commit để có thể phát lại khi mất kết nối.

import {
    Injectable,
    Logger,
    OnModuleDestroy,
    OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Consumer, Kafka } from 'kafkajs';
import { InteractionMessageProcessor } from '@/kafka/consumers/processors/interaction-message.processor';
import { CatalogService } from '@/modules/catalog/application/services/catalog/catalog.service';
import { ProfileProjectionService } from '@/modules/profiles/application/services/profile/profile-projection.service';
import { KafkaEventProcessor } from '@/kafka/consumers/processors/kafka-event.processor';
import {
    validateCatalogEvent,
    validatePurchaseEvent,
} from '@/kafka/consumers/validators/event.validators';
import {
    RECOMMENDATION_CATALOG_DLQ_TOPIC,
    RECOMMENDATION_CATALOG_TOPICS,
    RECOMMENDATION_INTERACTIONS_TOPIC,
    RECOMMENDATION_PURCHASE_DLQ_TOPIC,
    RECOMMENDATION_PURCHASE_TOPICS,
    getNextKafkaOffset,
} from '@/kafka/config/kafka.constants';

@Injectable()
export class KafkaConsumerService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(KafkaConsumerService.name);
    private readonly consumer: Consumer;
    private stopping = false;
    private restartTimer?: NodeJS.Timeout;

    // Cấu hình group riêng cho interaction stream để có thể scale consumer mà không ảnh hưởng service khác.
    constructor(
        private readonly config: ConfigService,
        private readonly processor: InteractionMessageProcessor,
        private readonly catalog: CatalogService,
        private readonly profile: ProfileProjectionService,
        private readonly eventProcessor: KafkaEventProcessor,
    ) {
        const brokers = this.config
            .get<string>('KAFKA_BROKERS', 'localhost:29092')
            .split(',')
            .map((broker) => broker.trim())
            .filter(Boolean);

        this.consumer = new Kafka({
            clientId: this.config.get<string>(
                'KAFKA_CLIENT_ID',
                'recommendation-service',
            ),
            brokers,
            retry: { retries: 3 },
        }).consumer({
            groupId: this.config.get<string>(
                'KAFKA_CONSUMER_GROUP',
                'recommendation-interactions-v1',
            ),
        });

        // KafkaJS ngắt kết nối trước khi phát CRASH. Lỗi vòng nhận xảy ra sau khi run() đã trả về.
        // Chỉ tự lên lịch khi KafkaJS không restart để tránh hai vòng nhận chung một consumer.
        this.consumer.on(this.consumer.events.CRASH, ({ payload }) => {
            if (!payload.restart) this.scheduleRestart(payload.error);
        });
    }

    // Bắt đầu consumer không chặn bootstrap HTTP vì consumer.run là process loop dài hạn.
    async onModuleInit(): Promise<void> {
        this.stopping = false;
        void this.start();
    }

    // Disconnect an toàn nếu consumer đã kết nối thành công.
    async onModuleDestroy(): Promise<void> {
        this.stopping = true;
        if (this.restartTimer) clearTimeout(this.restartTimer);
        this.restartTimer = undefined;
        await this.consumer.disconnect().catch(() => undefined);
    }

    // Kết nối và subscribe toàn bộ topic trước khi giao message cho processor có retry/DLQ.
    // Kiểm tra lại shutdown sau I/O để lần kết nối đang chờ không khởi chạy vòng nhận mới.
    private async start(): Promise<void> {
        try {
            await this.consumer.connect();
            for (const topic of [
                RECOMMENDATION_INTERACTIONS_TOPIC,
                ...RECOMMENDATION_CATALOG_TOPICS,
                ...RECOMMENDATION_PURCHASE_TOPICS,
            ]) {
                // Khi offset tương tác đã hết retention, đọc phần log còn lưu. Event ID bảo vệ khỏi ghi trùng.
                // Offset hợp lệ vẫn được ưu tiên, còn các topic khác giữ chính sách đọc hiện hành.
                await this.consumer.subscribe({
                    topic,
                    fromBeginning: topic === RECOMMENDATION_INTERACTIONS_TOPIC,
                });
            }
            if (this.stopping) {
                await this.consumer.disconnect();
                return;
            }
            this.logger.log(
                `Kafka consumer subscribed to ${RECOMMENDATION_INTERACTIONS_TOPIC}`,
            );

            await this.consumer.run({
                // Chỉ commit sau khi processor hoàn tất và DLQ đã được broker xác nhận.
                autoCommit: false,
                eachMessage: async ({ topic, partition, message }) => {
                    const rawMessage = message.value?.toString() ?? '';
                    if (topic === RECOMMENDATION_INTERACTIONS_TOPIC) {
                        await this.processor.process(rawMessage);
                        await this.consumer.commitOffsets([
                            {
                                topic,
                                partition,
                                offset: getNextKafkaOffset(message.offset),
                            },
                        ]);
                        return;
                    }
                    if (
                        (
                            RECOMMENDATION_CATALOG_TOPICS as readonly string[]
                        ).includes(topic)
                    ) {
                        await this.eventProcessor.process(
                            rawMessage,
                            topic,
                            RECOMMENDATION_CATALOG_DLQ_TOPIC,
                            validateCatalogEvent,
                            (event) => this.catalog.processEvent(event),
                        );
                        await this.consumer.commitOffsets([
                            {
                                topic,
                                partition,
                                offset: getNextKafkaOffset(message.offset),
                            },
                        ]);
                        return;
                    }
                    await this.eventProcessor.process(
                        rawMessage,
                        topic,
                        RECOMMENDATION_PURCHASE_DLQ_TOPIC,
                        validatePurchaseEvent,
                        (event) => this.profile.projectPurchase(event),
                    );
                    await this.consumer.commitOffsets([
                        {
                            topic,
                            partition,
                            offset: getNextKafkaOffset(message.offset),
                        },
                    ]);
                },
            });
        } catch (error) {
            // Lỗi bootstrap có thể xảy ra khi đang kết nối hoặc đăng ký topic, nên dọn kết nối dở trước.
            await this.consumer.disconnect().catch(() => undefined);
            this.scheduleRestart(error);
        }
    }

    // Dùng chung một hẹn giờ cho lỗi khởi động và lỗi vòng nhận để giữ nguyên group và offset đã commit.
    // Cấu hình không hợp lệ dùng lại mặc định để lỗi kéo dài không tạo vòng kết nối liên tục.
    private scheduleRestart(error: unknown): void {
        if (this.stopping || this.restartTimer) return;

        this.logger.warn(
            `Kafka consumer is unavailable: ${this.getErrorMessage(error)}`,
        );
        const configured = Number(
            this.config.get<string>('KAFKA_RECONNECT_DELAY_MS', '5000'),
        );
        const delay =
            Number.isFinite(configured) && configured > 0 ? configured : 5_000;

        this.restartTimer = setTimeout(() => {
            this.restartTimer = undefined;
            void this.start();
        }, delay);
    }

    // Chuẩn hóa lỗi kết nối để log ngắn gọn và không ghi raw message ra log.
    private getErrorMessage(error: unknown): string {
        return error instanceof Error ? error.message : 'unknown error';
    }
}
