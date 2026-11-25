// Processor dùng chung cho catalog/purchase: parse, validate, retry handler và đẩy event lỗi vào DLQ theo đúng topic domain.

import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { KafkaProducerService } from '@/kafka/producers/kafka-producer.service';
import { MetricsService } from '@/modules/health/metrics.service';
import {
    DEFAULT_KAFKA_RETRY_ATTEMPTS,
    DEFAULT_KAFKA_RETRY_BASE_DELAY_MS,
    DEFAULT_KAFKA_RETRY_MAX_DELAY_MS,
    getKafkaRetryDelayMs,
} from '@/kafka/config/kafka.constants';

export class InvalidKafkaEventError extends Error {}

type EventValidator<T> = (input: unknown) => T;

@Injectable()
export class KafkaEventProcessor {
    private readonly logger = new Logger(KafkaEventProcessor.name);

    constructor(
        private readonly producer: KafkaProducerService,
        private readonly config?: ConfigService,
        private readonly metrics?: MetricsService,
    ) {}

    // Event sai schema vào DLQ. Consumer ảnh có thể giữ offset khi handler lỗi để broker phát lại sau khi dịch vụ phục hồi.
    // Consumer thường vẫn dùng chính sách DLQ sau số lần thử hữu hạn để bảo toàn luồng hiện có.
    async process<T>(
        rawMessage: string,
        sourceTopic: string,
        dlqTopic: string,
        validate: EventValidator<T>,
        handler: (event: T) => Promise<void>,
        options: { retryHandlerFailure?: boolean } = {},
    ): Promise<'processed' | 'dead_lettered'> {
        let payload: unknown;
        try {
            payload = JSON.parse(rawMessage);
        } catch {
            await this.publishDeadLetter(
                dlqTopic,
                sourceTopic,
                rawMessage,
                'invalid JSON',
            );
            this.metrics?.increment('recommendation_kafka_messages_dlq_total', {
                source: sourceTopic,
                reason: 'invalid_json',
            });
            return 'dead_lettered';
        }

        let event: T;
        try {
            event = validate(payload);
        } catch (error) {
            await this.publishDeadLetter(
                dlqTopic,
                sourceTopic,
                payload,
                this.getErrorMessage(error),
            );
            this.metrics?.increment('recommendation_kafka_messages_dlq_total', {
                source: sourceTopic,
                reason: 'invalid_schema',
            });
            return 'dead_lettered';
        }

        for (let attempt = 1; ; attempt += 1) {
            try {
                await handler(event);
                this.metrics?.increment(
                    'recommendation_kafka_messages_processed_total',
                    {
                        source: sourceTopic,
                        status: 'success',
                    },
                );
                return 'processed';
            } catch (error) {
                const reason = options.retryHandlerFailure
                    ? error instanceof Error
                        ? error.name
                        : 'unknown'
                    : this.getErrorMessage(error);
                if (attempt === DEFAULT_KAFKA_RETRY_ATTEMPTS) {
                    // Offset chỉ được commit nếu xử lý thành công hoặc event sai schema đã được ghi vào DLQ.
                    if (options.retryHandlerFailure) throw error;
                    await this.publishDeadLetter(
                        dlqTopic,
                        sourceTopic,
                        payload,
                        reason,
                    );
                    this.metrics?.increment(
                        'recommendation_kafka_messages_dlq_total',
                        {
                            source: sourceTopic,
                        },
                    );
                    return 'dead_lettered';
                }
                await new Promise((resolve) =>
                    setTimeout(
                        resolve,
                        getKafkaRetryDelayMs(
                            attempt,
                            Number(
                                this.config?.get<string>(
                                    'KAFKA_RETRY_BASE_DELAY_MS',
                                    String(DEFAULT_KAFKA_RETRY_BASE_DELAY_MS),
                                ),
                            ),
                            Number(
                                this.config?.get<string>(
                                    'KAFKA_RETRY_MAX_DELAY_MS',
                                    String(DEFAULT_KAFKA_RETRY_MAX_DELAY_MS),
                                ),
                            ),
                        ),
                    ),
                );
                this.metrics?.increment('recommendation_kafka_retries_total', {
                    source: sourceTopic,
                });
                this.logger.warn(
                    `${sourceTopic} processing retry ${attempt}: ${reason}`,
                );
            }
        }
    }

    // DLQ giữ event gốc và metadata tối thiểu để replay/audit mà không ghi stack trace hoặc secret vào Kafka.
    private async publishDeadLetter(
        dlqTopic: string,
        sourceTopic: string,
        payload: unknown,
        reason: string,
    ): Promise<void> {
        const eventId =
            typeof payload === 'object' &&
            payload !== null &&
            'eventId' in payload
                ? String(
                      (payload as { eventId?: unknown }).eventId ?? 'unknown',
                  )
                : `raw-${createHash('sha256')
                      .update(
                          typeof payload === 'string'
                              ? payload
                              : JSON.stringify(payload),
                      )
                      .digest('hex')
                      .slice(0, 32)}`;

        await this.producer.publish(dlqTopic, eventId, {
            eventVersion: 1,
            // DLQ eventId ổn định để retry sau commit failure không tạo nhiều bản ghi audit cho cùng một source event.
            eventId: 'dlq:' + sourceTopic + ':' + eventId,
            eventName: 'recommendation.processing.failed',
            failedAt: new Date().toISOString(),
            sourceTopic,
            reason: reason.slice(0, 500),
            originalEvent: payload,
        });
        this.logger.error(
            `${sourceTopic} event moved to ${dlqTopic}: ${eventId} (${reason})`,
        );
    }

    // Chuẩn hóa lỗi về message ngắn để DLQ không làm lộ thông tin nội bộ của database hoặc runtime.
    private getErrorMessage(error: unknown): string {
        return error instanceof Error
            ? error.message
            : 'unknown processing error';
    }
}
