import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as mqtt from 'mqtt';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { TelemetryService } from './telemetry.service.js';
import { CreateTelemetryDto } from './dto/create-telemetry.dto.js';
import { DeviceStatusMqttDto } from './dto/device-status-mqtt.dto.js';
import { isHttpOnlyMode } from '../../common/runtime/http-only-mode.js';

@Injectable()
export class TelemetryMqttService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelemetryMqttService.name);
  private client: mqtt.MqttClient;

  // Wildcard Topic quy chuẩn: telemetry/devices/<deviceId>/data và telemetry/devices/<deviceId>/status
  private readonly topicPattern = 'telemetry/devices/+/data';
  private readonly statusTopicPattern = 'telemetry/devices/+/status';

  private ackTopic(deviceId: string): string {
    return `telemetry/devices/${deviceId}/ack`;
  }

  constructor(
    private readonly configService: ConfigService,
    private readonly telemetryService: TelemetryService,
  ) { }

  onModuleInit() {
    if (isHttpOnlyMode()) {
      this.logger.log('[HTTP-only] MQTT subscriber is disabled.');
      return;
    }
    this.connectAndSubscribe();
  }

  onModuleDestroy() {
    if (this.client) {
      this.logger.log('[MQTT] Đang ngắt kết nối MQTT Client...');
      this.client.end();
    }
  }

  private connectAndSubscribe() {
    const brokerUrl =
      this.configService.get<string>('MQTT_BROKER_URL') || 'mqtt://localhost:1883';

    this.logger.log(`[MQTT] Đang kết nối tới MQTT Broker: ${brokerUrl}`);

    const username = this.configService.get<string>('MQTT_USER')?.trim();
    const password = this.configService.get<string>('MQTT_PASS');
    const connectOptions: mqtt.IClientOptions = {
      reconnectPeriod: 5000,
      connectTimeout: 30000,
    };
    if (username) {
      connectOptions.username = username;
    }
    if (password) {
      connectOptions.password = password;
    }

    this.client = mqtt.connect(brokerUrl, connectOptions);

    this.client.on('connect', () => {
      this.logger.log(`[MQTT] Kết nối thành công tới Broker: ${brokerUrl}`);
      this.subscribeToTelemetryTopic();
    });

    this.client.on('reconnect', () => {
      this.logger.warn(`[MQTT] Đang thử kết nối lại tới Broker...`);
    });

    this.client.on('error', (err) => {
      this.logger.error(`[MQTT] Lỗi kết nối Broker: ${err.message}`);
    });

    this.client.on('message', async (topic, message) => {
      await this.handleIncomingMessage(topic, message);
    });
  }

  private subscribeToTelemetryTopic() {
    this.client.subscribe([this.topicPattern, this.statusTopicPattern], { qos: 1 }, (err) => {
      if (err) {
        this.logger.error(
          `[MQTT] Không thể đăng ký (subscribe) topics: ${err.message}`,
        );
      } else {
        this.logger.log(
          `[MQTT] Đã đăng ký thành công topic lắng nghe: ${this.topicPattern}, ${this.statusTopicPattern}`,
        );
      }
    });
  }

  /**
   * Xử lý gói tin MQTT từ thiết bị:
   * 1. Bóc tách chuỗi JSON
   * 2. Transform & Validate gói tin với CreateTelemetryDto
   * 3. Chuyển cho TelemetryService xử lý lưu trữ & cập nhật thiết bị
   */
  private async handleIncomingMessage(topic: string, message: Buffer) {
    try {
      const payloadString = message.toString('utf-8');
      const parsedJson = JSON.parse(payloadString);

      const topicRegex = /^telemetry\/devices\/([a-zA-Z0-9\-]+)\/(data|status)$/;
      const match = topic.match(topicRegex);

      if (!match) {
        this.logger.warn(`[MQTT] Topic không đúng định dạng: ${topic}`);
        return;
      }

      const deviceId = match[1];
      const type = match[2]; // 'data' hoặc 'status'

      if (type === 'data') {
        if (typeof parsedJson === 'object' && parsedJson !== null) {
          parsedJson.deviceId = parsedJson.deviceId || deviceId;
        }

        const dto = plainToInstance(CreateTelemetryDto, parsedJson);
        const errors = await validate(dto);

        if (errors.length > 0) {
          const errorMessages = errors
            .map((err) => Object.values(err.constraints || {}).join(', '))
            .join('; ');
          this.logger.warn(
            `[MQTT Payload Invalid] Gói tin data từ topic ${topic} không hợp lệ: ${errorMessages}`,
          );
          return;
        }

        // Never ACK invalid/unknown data.  ACK only after the DB transaction
        // completed, including duplicate detection by messageId.
        const result = await this.telemetryService.processTelemetryPayloadWithAck(dto);
        if (result.acknowledged) {
          this.client.publish(
            this.ackTopic(dto.deviceId),
            JSON.stringify({
              deviceId: dto.deviceId,
              messageId: dto.messageId,
              status: result.duplicate ? 'duplicate' : 'stored',
            }),
            { qos: 0, retain: false },
            (err) => {
              if (err) {
                this.logger.error(`[MQTT ACK] Publish failed: ${err.message}`);
              }
            },
          );
        }
      } else if (type === 'status') {
        const dto = plainToInstance(DeviceStatusMqttDto, parsedJson);
        const errors = await validate(dto);

        if (errors.length > 0) {
          const errorMessages = errors
            .map((err) => Object.values(err.constraints || {}).join(', '))
            .join('; ');
          this.logger.warn(
            `[MQTT Payload Invalid] Gói tin status từ topic ${topic} không hợp lệ: ${errorMessages}`,
          );
          return;
        }

        await this.telemetryService.updateDeviceStatus(deviceId, dto.status);
      }
    } catch (error) {
      const errMessage = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `[MQTT Payload Error] Lỗi giải mã hoặc xử lý gói tin từ topic ${topic}: ${errMessage}`,
      );
    }
  }
}
