// Kiểm tra đăng ký và phục hồi consumer từ sự kiện KafkaJS giả, không tác động offset của broker thật.

import { createMock, type DeepMocked } from '@golevelup/ts-jest';
import { ConfigService } from '@nestjs/config';
import { Kafka, type Consumer, type ConsumerCrashEvent } from 'kafkajs';
import { RECOMMENDATION_INTERACTIONS_TOPIC } from '@/kafka/config/kafka.constants';
import { KafkaConsumerService } from '@/kafka/consumers/interactions/kafka-consumer.service';
import type { InteractionMessageProcessor } from '@/kafka/consumers/processors/interaction-message.processor';
import type { KafkaEventProcessor } from '@/kafka/consumers/processors/kafka-event.processor';
import type { CatalogService } from '@/modules/catalog/application/services/catalog/catalog.service';
import type { ProfileProjectionService } from '@/modules/profiles/application/services/profile/profile-projection.service';

describe('KafkaConsumerService', () => {
    let target: KafkaConsumerService;
    let mockConsumer: DeepMocked<Consumer>;
    let crashListener: (event: ConsumerCrashEvent) => void;

    // Mô phỏng sự kiện CRASH phát sau khi KafkaJS run() đã trả về, như khi consumer bị đẩy khỏi group.
    function emitCrash(restart: boolean): void {
        crashListener({
            id: 'consumer-crash',
            type: 'consumer.crash',
            timestamp: Date.now(),
            payload: {
                error: new Error('The coordinator is not aware of this member'),
                groupId: 'recommendation-interactions-v1',
                restart,
            },
        });
    }

    // Thay broker thật bằng mock và đồng hồ Jest để kiểm tra đúng thời điểm reconnect.
    beforeEach(() => {
        jest.useFakeTimers();
        mockConsumer = createMock<Consumer>({
            events: { CRASH: 'consumer.crash' },
        });
        mockConsumer.connect.mockResolvedValue(undefined);
        mockConsumer.disconnect.mockResolvedValue(undefined);
        mockConsumer.subscribe.mockResolvedValue(undefined);
        mockConsumer.run.mockResolvedValue(undefined);
        mockConsumer.on.mockImplementation((_, listener) => {
            crashListener = listener as typeof crashListener;
            return jest.fn();
        });
        jest.spyOn(Kafka.prototype, 'consumer').mockReturnValue(mockConsumer);
        target = new KafkaConsumerService(
            new ConfigService({ KAFKA_RECONNECT_DELAY_MS: '1000' }),
            createMock<InteractionMessageProcessor>(),
            createMock<CatalogService>(),
            createMock<ProfileProjectionService>(),
            createMock<KafkaEventProcessor>(),
        );
    });

    // Dọn kết nối và hẹn giờ kể cả ca kiểm thử đã yêu cầu shutdown.
    afterEach(async () => {
        await target.onModuleDestroy();
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    // KafkaJS dùng offset đã commit khi hợp lệ và dùng fromBeginning khi phải chọn điểm bắt đầu.
    it('should recover retained interactions when a committed offset is unavailable', async () => {
        await target.onModuleInit();
        await jest.advanceTimersByTimeAsync(0);

        expect(mockConsumer.subscribe).toHaveBeenCalledWith({
            topic: RECOMMENDATION_INTERACTIONS_TOPIC,
            fromBeginning: true,
        });
        expect(mockConsumer.run).toHaveBeenCalledTimes(1);
    });

    // Hai thông báo lỗi trước cùng một hẹn giờ chỉ mở lại một vòng nhận.
    it('should restart once when KafkaJS does not recover a crashed consumer', async () => {
        await target.onModuleInit();
        await jest.advanceTimersByTimeAsync(0);

        emitCrash(false);
        emitCrash(false);
        await jest.advanceTimersByTimeAsync(999);
        expect(mockConsumer.run).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(1);

        expect(mockConsumer.connect).toHaveBeenCalledTimes(2);
        expect(mockConsumer.run).toHaveBeenCalledTimes(2);
    });

    // Dùng cơ chế phục hồi của KafkaJS khi crash báo rằng nó đã tiếp quản retry.
    it('should leave recovery to KafkaJS when it will restart', async () => {
        await target.onModuleInit();
        await jest.advanceTimersByTimeAsync(0);

        emitCrash(true);
        await jest.advanceTimersByTimeAsync(1000);

        expect(mockConsumer.connect).toHaveBeenCalledTimes(1);
        expect(mockConsumer.run).toHaveBeenCalledTimes(1);
    });

    // Lỗi lúc chưa subscribe vẫn dọn kết nối và thử lại khi hẹn giờ đến hạn.
    it('should recover when an initial connection fails', async () => {
        mockConsumer.connect.mockRejectedValueOnce(
            new Error('broker unavailable'),
        );

        await target.onModuleInit();
        await jest.advanceTimersByTimeAsync(1000);

        expect(mockConsumer.disconnect).toHaveBeenCalledTimes(1);
        expect(mockConsumer.connect).toHaveBeenCalledTimes(2);
        expect(mockConsumer.run).toHaveBeenCalledTimes(1);
    });

    // Dừng dịch vụ phải hủy hẹn giờ và bỏ qua thông báo đến muộn từ broker.
    it('should cancel reconnect and ignore later crashes when shutting down', async () => {
        await target.onModuleInit();
        await jest.advanceTimersByTimeAsync(0);
        emitCrash(false);

        await target.onModuleDestroy();
        emitCrash(false);
        await jest.advanceTimersByTimeAsync(1000);

        expect(mockConsumer.disconnect).toHaveBeenCalledTimes(1);
        expect(mockConsumer.connect).toHaveBeenCalledTimes(1);
        expect(mockConsumer.run).toHaveBeenCalledTimes(1);
    });
});
