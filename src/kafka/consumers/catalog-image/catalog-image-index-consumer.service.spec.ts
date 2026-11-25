// Kiểm tra chính sách commit của consumer ảnh với broker/handler giả, không kết nối Kafka thật.
import { ConfigService } from '@nestjs/config';
import { Kafka, type Consumer, type ConsumerRunConfig } from 'kafkajs';
import { CatalogImageIndexConsumerService } from '@/kafka/consumers/catalog-image/catalog-image-index-consumer.service';
import { KafkaEventProcessor } from '@/kafka/consumers/processors/kafka-event.processor';
import type { KafkaProducerService } from '@/kafka/producers/kafka-producer.service';
import type { CatalogImageIndexService } from '@/modules/catalog/image-index/application/services/catalog-image-index.service';
import { MetricsService } from '@/modules/health/metrics.service';

describe('catalog image indexing retries', () => {
    // Lỗi hạ tầng sau ba lần thử được trả cho KafkaJS để event có thể phát lại; consumer thường vẫn dùng DLQ.
    it('should keep a retryable handler failure out of the DLQ', async () => {
        const publish = jest.fn().mockResolvedValue(undefined);
        const processor = new KafkaEventProcessor(
            { publish } as unknown as KafkaProducerService,
            new ConfigService({ KAFKA_RETRY_BASE_DELAY_MS: '0' }),
        );
        const failure = new Error('temporary index failure');
        const handler = jest.fn().mockRejectedValue(failure);
        const validate = (event: unknown) => event;

        await expect(
            processor.process('{}', 'catalog', 'dlq', validate, handler, {
                retryHandlerFailure: true,
            }),
        ).rejects.toThrow(failure);
        expect(handler).toHaveBeenCalledTimes(3);
        expect(publish).not.toHaveBeenCalled();

        await expect(
            processor.process('{}', 'catalog', 'dlq', validate, handler),
        ).resolves.toBe('dead_lettered');
        expect(publish).toHaveBeenCalledTimes(1);
    });

    // Lỗi xử lý giữ offset. Khi phục hồi, event hợp lệ tiến offset; malformed JSON chỉ tiến offset sau khi ghi DLQ.
    it('should commit only after success or a durable dead letter', async () => {
        const commitOffsets = jest.fn().mockResolvedValue(undefined);
        const run = jest
            .fn<Promise<void>, [ConsumerRunConfig]>()
            .mockResolvedValue(undefined);
        const broker = jest.spyOn(Kafka.prototype, 'consumer').mockReturnValue({
            events: { CRASH: 'consumer.crash' },
            on: jest.fn(),
            connect: jest.fn().mockResolvedValue(undefined),
            disconnect: jest.fn().mockResolvedValue(undefined),
            subscribe: jest.fn().mockResolvedValue(undefined),
            commitOffsets,
            run,
        } as unknown as Consumer);
        const processEvent = jest.fn();
        const metrics = new MetricsService();
        const increment = jest.spyOn(metrics, 'increment');
        const target = new CatalogImageIndexConsumerService(
            new ConfigService({ IMAGE_SEARCH_ENABLED: 'true' }),
            {
                assertReady: jest.fn().mockResolvedValue(undefined),
            } as unknown as CatalogImageIndexService,
            { process: processEvent } as unknown as KafkaEventProcessor,
            metrics,
        );
        try {
            target.onModuleInit();
            await new Promise<void>((resolve) => setImmediate(resolve));
            const eachMessage = run.mock.calls[0]?.[0].eachMessage;
            if (!eachMessage) throw new Error('Consumer did not start');
            const heartbeat = jest.fn().mockResolvedValue(undefined);
            const delivery = {
                topic: 'product.catalog.upserted',
                partition: 0,
                message: {
                    key: null,
                    value: Buffer.from('{}'),
                    offset: '7',
                    timestamp: '0',
                    attributes: 0,
                    headers: {},
                },
                heartbeat,
                pause: jest.fn(),
            };
            processEvent.mockRejectedValueOnce(
                new Error('temporary index failure'),
            );
            await expect(eachMessage(delivery)).rejects.toThrow(
                'temporary index failure',
            );
            expect(commitOffsets).not.toHaveBeenCalled();
            expect(increment).not.toHaveBeenCalled();

            processEvent.mockResolvedValueOnce('processed');
            await eachMessage(delivery);
            expect(commitOffsets).toHaveBeenCalledWith([
                { topic: delivery.topic, partition: 0, offset: '8' },
            ]);
            expect(heartbeat).toHaveBeenCalledTimes(1);
            expect(increment).toHaveBeenLastCalledWith(
                'recommendation_kafka_messages_processed_total',
                expect.objectContaining({ status: 'success' }),
            );

            processEvent.mockResolvedValueOnce('dead_lettered');
            await eachMessage(delivery);
            expect(commitOffsets).toHaveBeenCalledTimes(2);
            expect(increment).toHaveBeenLastCalledWith(
                'recommendation_kafka_messages_processed_total',
                expect.objectContaining({ status: 'dead_lettered' }),
            );
        } finally {
            await target.onModuleDestroy();
            broker.mockRestore();
        }
    });
});
