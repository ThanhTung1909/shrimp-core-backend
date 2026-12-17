import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Role } from '../../common/enums/role.enum.js';
import { TelemetryGateway } from './telemetry.gateway.js';

function createMockSocket(id: string, user: { userId: string; role: Role; isActive: boolean; tokenVersion: number }) {
  const rooms = new Set<string>([`user:${user.userId}`]);
  const socket: any = {
    id,
    connected: true,
    data: { user, userId: user.userId, role: user.role },
    rooms,
    emit: vi.fn(),
    disconnect: vi.fn(),
    join: vi.fn(async (room: string) => {
      rooms.add(room);
    }),
    leave: vi.fn(async (room: string) => {
      rooms.delete(room);
    }),
  };
  return socket;
}

describe('TelemetryGateway broadcastAuthorized & unsubscribe_pond', () => {
  const pondId = '140f3306-bf2a-489a-80fe-5feffd4c5965';
  const farmerUser = { userId: 'farmer-1', role: Role.FARMER, isActive: true, tokenVersion: 1 };
  const unauthorizedUser = { userId: 'farmer-2', role: Role.FARMER, isActive: true, tokenVersion: 1 };
  const adminUser = { userId: 'admin-1', role: Role.ADMIN, isActive: true, tokenVersion: 1 };

  let gateway: TelemetryGateway;
  let usersService: any;
  let pondsService: any;
  let recipientResolver: any;
  let socketsMap: Map<string, any>;
  let adapterRooms: Map<string, Set<string>>;

  const syncAdapterRooms = () => {
    adapterRooms.clear();
    for (const [sid, socket] of socketsMap.entries()) {
      for (const room of socket.rooms) {
        if (!adapterRooms.has(room)) adapterRooms.set(room, new Set());
        adapterRooms.get(room)!.add(sid);
      }
    }
  };

  beforeEach(() => {
    const jwtService = { verifyAsync: vi.fn() };
    const configService = { get: vi.fn().mockReturnValue('secret') };
    const redisService = { getClient: vi.fn().mockReturnValue(null) };
    pondsService = { findPondById: vi.fn().mockResolvedValue({ pondId }) };
    usersService = {
      findById: vi.fn(async (id: string) => {
        if (id === farmerUser.userId) return farmerUser;
        if (id === unauthorizedUser.userId) return unauthorizedUser;
        if (id === adminUser.userId) return adminUser;
        return null;
      }),
    };
    recipientResolver = {
      resolve: vi.fn(async () => ({
        recipients: [{ userId: farmerUser.userId, role: Role.FARMER }],
      })),
    };

    gateway = new TelemetryGateway(
      jwtService as any,
      configService as any,
      redisService as any,
      pondsService,
      usersService,
      recipientResolver,
    );

    socketsMap = new Map();
    adapterRooms = new Map();
    gateway.server = {
      sockets: socketsMap,
      adapter: { rooms: adapterRooms },
    } as any;
  });

  it('delivers telemetry:new to subscribed FARMER and stops after unsubscribe_pond', async () => {
    const farmerSocket = createMockSocket('sock-farmer', farmerUser);
    socketsMap.set(farmerSocket.id, farmerSocket);

    const subAck = await gateway.handleSubscribePond(farmerSocket, { pondId });
    expect(subAck).toMatchObject({ status: 'success' });
    syncAdapterRooms();

    await gateway.broadcastTelemetry({ pondId, data: { messageId: 'msg-1', ph: 7.8 } });
    expect(farmerSocket.emit).toHaveBeenCalledTimes(1);
    expect(farmerSocket.emit).toHaveBeenCalledWith('telemetry:new', { messageId: 'msg-1', ph: 7.8 });

    const unsubAck = await gateway.handleUnsubscribePond(farmerSocket, { pondId });
    expect(unsubAck).toMatchObject({ status: 'success' });
    expect(farmerSocket.rooms.has(`pond:${pondId}`)).toBe(false);
    expect(farmerSocket.rooms.has(`user:${farmerUser.userId}`)).toBe(true);
    syncAdapterRooms();

    farmerSocket.emit.mockClear();
    await gateway.broadcastTelemetry({ pondId, data: { messageId: 'msg-2', ph: 7.9 } });
    expect(farmerSocket.emit).not.toHaveBeenCalled();
  });

  it('still delivers alert:triggered to authorized FARMER via user room even when not subscribed to pond room', async () => {
    const farmerSocket = createMockSocket('sock-farmer', farmerUser);
    socketsMap.set(farmerSocket.id, farmerSocket);
    syncAdapterRooms();

    const alertPayload = { alertId: 'alert-1', pondId, alertLevel: 'CRITICAL' };
    await gateway.broadcastAlert({ pondId, alert: alertPayload });

    expect(farmerSocket.emit).toHaveBeenCalledTimes(1);
    expect(farmerSocket.emit).toHaveBeenCalledWith('alert:triggered', alertPayload);
  });

  it('does not deliver telemetry:new or alert:triggered to unauthorized user', async () => {
    const otherSocket = createMockSocket('sock-other', unauthorizedUser);
    otherSocket.rooms.add(`pond:${pondId}`);
    socketsMap.set(otherSocket.id, otherSocket);
    syncAdapterRooms();

    await gateway.broadcastTelemetry({ pondId, data: { messageId: 'msg-3' } });
    await gateway.broadcastAlert({ pondId, alert: { alertId: 'alert-2' } });

    expect(otherSocket.emit).not.toHaveBeenCalled();
  });

  it('stops delivering telemetry:new to ADMIN after unsubscribe_pond', async () => {
    const adminSocket = createMockSocket('sock-admin', adminUser);
    socketsMap.set(adminSocket.id, adminSocket);

    const subAck = await gateway.handleSubscribePond(adminSocket, { pondId });
    expect(subAck).toMatchObject({ status: 'success' });
    syncAdapterRooms();

    await gateway.broadcastTelemetry({ pondId, data: { messageId: 'msg-4' } });
    expect(adminSocket.emit).toHaveBeenCalledTimes(1);

    const unsubAck = await gateway.handleUnsubscribePond(adminSocket, { pondId });
    expect(unsubAck).toMatchObject({ status: 'success' });
    adminSocket.emit.mockClear();

    await gateway.broadcastTelemetry({ pondId, data: { messageId: 'msg-5' } });
    expect(adminSocket.emit).not.toHaveBeenCalled();
  });

  it('delivers alert:triggered once to connected ADMIN even when not subscribed to pond room', async () => {
    const adminSocket = createMockSocket('sock-admin', adminUser);
    socketsMap.set(adminSocket.id, adminSocket);
    syncAdapterRooms();

    const alertPayload = { alertId: 'alert-fault-1', pondId, metricName: 'THIẾT BỊ HỎNG', alertLevel: 'CRITICAL' };
    await gateway.broadcastAlert({ pondId, alert: alertPayload });

    expect(adminSocket.emit).toHaveBeenCalledTimes(1);
    expect(adminSocket.emit).toHaveBeenCalledWith('alert:triggered', alertPayload);

    // Also verify no duplicate emit when ADMIN is explicitly subscribed to the pond
    adminSocket.emit.mockClear();
    await gateway.handleSubscribePond(adminSocket, { pondId });
    syncAdapterRooms();

    await gateway.broadcastAlert({ pondId, alert: alertPayload });
    expect(adminSocket.emit).toHaveBeenCalledTimes(1);
    expect(adminSocket.emit).toHaveBeenCalledWith('alert:triggered', alertPayload);
  });

  it('does not deliver alert:triggered to revoked ADMIN socket', async () => {
    const staleAdmin = { ...adminUser, tokenVersion: 0 };
    const adminSocket = createMockSocket('sock-admin-stale', staleAdmin);
    socketsMap.set(adminSocket.id, adminSocket);
    syncAdapterRooms();

    await gateway.broadcastAlert({ pondId, alert: { alertId: 'alert-fault-2', pondId } });
    expect(adminSocket.emit).not.toHaveBeenCalled();
  });

  it('skips delivering alert:triggered to excludeUserId (reporter) while still notifying other authorized users', async () => {
    const reporterSocket = createMockSocket('sock-reporter', adminUser);
    const farmerSocket = createMockSocket('sock-farmer-other', farmerUser);
    socketsMap.set(reporterSocket.id, reporterSocket);
    socketsMap.set(farmerSocket.id, farmerSocket);
    syncAdapterRooms();

    const alertPayload = { alertId: 'alert-fault-3', pondId, metricName: 'THIẾT BỊ HỎNG', alertLevel: 'CRITICAL' };
    await gateway.broadcastAlert({ pondId, alert: alertPayload, excludeUserId: adminUser.userId });

    expect(reporterSocket.emit).not.toHaveBeenCalled();
    expect(farmerSocket.emit).toHaveBeenCalledTimes(1);
    expect(farmerSocket.emit).toHaveBeenCalledWith('alert:triggered', alertPayload);
  });
});
