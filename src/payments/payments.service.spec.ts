import { ConfigService } from '@nestjs/config';
import type { DataSource, Repository } from 'typeorm';
import { OutletEntity } from '../outlets/entities/outlet.entity.js';
import type { OutletAccessService } from '../outlets/outlet-access.service.js';
import { TableEntity } from '../tables/entities/table.entity.js';
import type { CreateDokuCheckoutDto } from './dto/create-doku-checkout.dto.js';
import { DokuClientService } from './doku-client.service.js';
import { PaymentSessionEntity } from './entities/payment-session.entity.js';
import { PaymentsService, bookingPrice } from './payments.service.js';

const now = new Date('2026-10-12T08:00:00.000Z');
const startsAt = '2026-10-13T05:00:00.000Z';
const outletId = 'c45a7ff3-67b7-4b23-9030-0b26095d2cf2';
const tableId = '15818cd8-b3c0-45b0-aea3-d8dc15df93b2';

function createService(
  sessions: Partial<Repository<PaymentSessionEntity>>,
  dataSource: Partial<DataSource>,
  doku: Partial<DokuClientService> = {},
  config: ConfigService = new ConfigService(),
) {
  return new PaymentsService(
    sessions as Repository<PaymentSessionEntity>,
    dataSource as DataSource,
    doku as DokuClientService,
    {
      allowed: vi.fn().mockResolvedValue(true),
    } as unknown as OutletAccessService,
    config,
  );
}

describe('bookingPrice', () => {
  const outlet: OutletEntity = {
    id: outletId,
    name: 'Test Outlet',
    city: 'Jakarta',
    address: 'Test address',
    photo: null,
    timezone: 'Asia/Jakarta',
    hourlyRateIdr: '100000',
    rateTiers: [],
    pricingMode: 'happy_hour',
    happyHour: {
      days: [1, 2, 3, 4, 5],
      startHour: 16,
      endHour: 19,
      rate: 60000,
    },
    openingHour: 12,
    closingHour: 22,
    visibility: 'public',
    isActive: true,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  const price = (instant: string, hours: number, configuration = outlet) =>
    bookingPrice(configuration, new Date(instant), hours);

  it('applies local weekday hours and crosses the 16:00 and 19:00 boundaries per hour', () => {
    expect(price('2026-10-19T08:00:00Z', 2)).toEqual({
      hourlyRateIdr: '100000',
      amount: 160000n,
    }); // Monday 15:00–17:00
    expect(price('2026-10-19T09:00:00Z', 4)).toEqual({
      hourlyRateIdr: '60000',
      amount: 280000n,
    }); // Monday 16:00–20:00
    expect(price('2026-10-19T08:00:00Z', 1)).toEqual({
      hourlyRateIdr: '100000',
      amount: 100000n,
    });
  });

  it('prices each half-hour-aligned booking block by its start', () => {
    // Monday 15:30–16:30 crosses into happy hour at the regular rate.
    expect(price('2026-10-19T08:30:00Z', 1)).toEqual({
      hourlyRateIdr: '100000',
      amount: 100000n,
    });
    // Monday 18:30–19:30 crosses out of happy hour at the discounted rate.
    expect(price('2026-10-19T11:30:00Z', 1)).toEqual({
      hourlyRateIdr: '60000',
      amount: 60000n,
    });
  });

  it('checks selected weekdays, weekends, and the actual day after midnight', () => {
    expect(price('2026-10-24T09:00:00Z', 2)).toEqual({
      hourlyRateIdr: '100000',
      amount: 200000n,
    }); // Saturday 16:00
    expect(
      price('2026-10-20T09:00:00Z', 2, {
        ...outlet,
        happyHour: { days: [1, 6], startHour: 16, endHour: 19, rate: 60000 },
      }),
    ).toEqual({ hourlyRateIdr: '100000', amount: 200000n }); // Tuesday excluded
    expect(
      price('2026-10-24T09:00:00Z', 2, {
        ...outlet,
        happyHour: { days: [1, 6], startHour: 16, endHour: 19, rate: 60000 },
      }),
    ).toEqual({ hourlyRateIdr: '60000', amount: 120000n }); // Saturday selected
    expect(
      price('2026-10-18T17:00:00Z', 2, {
        ...outlet,
        happyHour: { days: [1], startHour: 0, endHour: 2, rate: 60000 },
      }),
    ).toEqual({ hourlyRateIdr: '60000', amount: 120000n }); // Monday 00:00 local
    expect(
      price('2026-10-18T16:00:00Z', 2, {
        ...outlet,
        happyHour: { days: [1], startHour: 0, endHour: 2, rate: 60000 },
      }),
    ).toEqual({ hourlyRateIdr: '100000', amount: 160000n }); // Sunday 23:00 then Monday midnight
  });

  it('leaves duration tiers unchanged', () => {
    expect(
      price('2026-10-19T09:00:00Z', 3, {
        ...outlet,
        pricingMode: 'duration',
        happyHour: null,
        rateTiers: [{ durationHours: 2, rate: 80000 }],
      }),
    ).toEqual({ hourlyRateIdr: '80000', amount: 240000n });
  });
});

describe('PaymentsService', () => {
  afterEach(() => vi.useRealTimers());

  it('creates price-authoritative booking holds for exactly the DOKU expiry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const sessionRecord: Record<string, unknown> = {};
    const bookingRows: {
      reference: unknown;
      hourlyRateIdr: unknown;
      totalAmountIdr: unknown;
      holdExpiresAt: Date;
    }[] = [];
    const paymentRows: Record<string, unknown>[] = [];
    const sessionRepository = {
      create: vi.fn((row) => ({ ...row })),
      save: vi.fn(async (row) =>
        Object.assign(sessionRecord, row, { id: 'session-1' }),
      ),
      update: vi.fn(async (_id, row) => Object.assign(sessionRecord, row)),
    };
    const tableQuery = {
      where: vi.fn().mockReturnThis(),
      andWhere: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      setLock: vi.fn().mockReturnThis(),
      getMany: vi.fn().mockResolvedValue([{ id: tableId, outletId }]),
    };
    const tablesRepository = { createQueryBuilder: vi.fn(() => tableQuery) };
    const outletRepository = {
      findOne: vi.fn().mockResolvedValue({
        id: outletId,
        timezone: 'Asia/Jakarta',
        openingHour: 12,
        closingHour: 22,
        hourlyRateIdr: '100000',
        rateTiers: [{ durationHours: 2, rate: 80000 }],
      }),
    };
    const manager = {
      getRepository: vi.fn((entity) => {
        if (entity === PaymentSessionEntity) return sessionRepository;
        if (entity === TableEntity) return tablesRepository;
        if (entity === OutletEntity) return outletRepository;
        throw new Error('Unexpected repository');
      }),
      query: vi.fn(async (sql: string, parameters: unknown[] = []) => {
        if (sql.includes('INSERT INTO bookings')) {
          for (let index = 0; index < parameters.length / 13; index += 1) {
            const holdExpiresAt = parameters[index * 13 + 12];
            if (!(holdExpiresAt instanceof Date)) {
              throw new Error('Expected booking hold expiry to be a Date');
            }
            bookingRows.push({
              reference: parameters[index * 13],
              hourlyRateIdr: parameters[index * 13 + 9],
              totalAmountIdr: parameters[index * 13 + 10],
              holdExpiresAt,
            });
          }
          return Array.from({ length: parameters.length / 13 }, (_, index) => ({
            id: `booking-${index + 1}`,
            reference: parameters[index * 13],
          }));
        }
        if (sql.includes('INSERT INTO payments')) {
          for (let index = 0; index < parameters.length / 10; index += 1) {
            paymentRows.push({
              bookingId: parameters[index * 10],
              paymentSessionId: parameters[index * 10 + 1],
              amountIdr: parameters[index * 10 + 4],
            });
          }
        }
        return [];
      }),
    };
    const dataSource = {
      transaction: vi.fn((callback) => callback(manager)),
    };
    const providerExpiry = new Date(now.getTime() + 15 * 60_000);
    const doku = {
      createCheckout: vi.fn().mockResolvedValue({
        checkoutUrl: 'https://sandbox.doku.com/checkout-link/token',
        dokuSessionId: 'doku-token',
        expiresAt: providerExpiry,
      }),
    };
    const config = new ConfigService({
      WEB_PUBLIC_URL: 'https://booking.example.com',
      BACKEND_PUBLIC_URL: 'https://api.example.com',
    });
    const sessions = {};
    const service = createService(sessions, dataSource, doku, config);
    const dto: CreateDokuCheckoutDto = {
      outletId,
      customerName: ' Ada Guest ',
      customerPhone: '081234567890',
      customerEmail: 'ADA@example.com',
      sessions: [
        { tableId, startsAt, durationHours: 1 },
        { tableId, startsAt: '2026-10-14T05:30:00.000Z', durationHours: 3 },
      ],
    };

    const checkout = await service.createCheckout('dev', dto);

    expect(checkout.checkoutUrl).toBe(
      'https://sandbox.doku.com/checkout-link/token',
    );
    expect(doku.createCheckout).toHaveBeenCalledWith(
      'dev',
      expect.objectContaining({ amount: 340_000 }),
    );
    expect(bookingRows).toHaveLength(2);
    expect(
      bookingRows.map((row) => [row.hourlyRateIdr, row.totalAmountIdr]),
    ).toEqual([
      ['100000', '100000'],
      ['80000', '240000'],
    ]);
    expect(paymentRows.map((row) => row.amountIdr)).toEqual([
      '100000',
      '240000',
    ]);
    expect(
      bookingRows.every(
        (row) => row.holdExpiresAt.getTime() === providerExpiry.getTime(),
      ),
    ).toBe(true);
    expect(paymentRows).toHaveLength(2);
    expect(
      paymentRows.every((row) => row.paymentSessionId === 'session-1'),
    ).toBe(true);
    expect(
      manager.query.mock.calls.filter(([sql]) => sql.includes('JOIN (VALUES')),
    ).toHaveLength(1);
    expect(
      manager.query.mock.calls.filter(([sql]) =>
        sql.includes('INSERT INTO bookings'),
      ),
    ).toHaveLength(1);
    expect(
      manager.query.mock.calls.filter(([sql]) =>
        sql.includes('INSERT INTO payment_session_bookings'),
      ),
    ).toHaveLength(1);
    expect(
      manager.query.mock.calls.filter(([sql]) =>
        sql.includes('INSERT INTO payments'),
      ),
    ).toHaveLength(1);
    expect(tablesRepository.createQueryBuilder).toHaveBeenCalledTimes(1);
    expect(outletRepository.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ lock: { mode: 'pessimistic_read' } }),
    );
    expect(tableQuery.setLock).toHaveBeenCalledWith('pessimistic_write');
    expect(tableQuery.orderBy).toHaveBeenCalledWith('table.id', 'ASC');
  });

  it('validates local start alignment and operating hours before holding tables', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const reachedTableLookup = new Error('Reached table lookup');
    const getMany = vi.fn().mockRejectedValue(reachedTableLookup);
    const tableQuery = {
      where: vi.fn().mockReturnThis(),
      andWhere: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      setLock: vi.fn().mockReturnThis(),
      getMany,
    };
    const outlet = {
      id: outletId,
      timezone: 'Asia/Jakarta',
      openingHour: 13,
      closingHour: 4,
    };
    const manager = {
      getRepository: vi.fn((entity) => {
        if (entity === OutletEntity)
          return {
            findOne: vi.fn().mockResolvedValue(outlet),
          };
        if (entity === TableEntity)
          return { createQueryBuilder: vi.fn(() => tableQuery) };
        return {};
      }),
    };
    const service = createService({}, {
      transaction: vi.fn((callback) => callback(manager)),
    } as Partial<DataSource>);
    const checkout = (start: string, durationHours: number) =>
      service.createCheckout('dev', {
        outletId,
        customerName: 'Guest',
        customerPhone: '081234567890',
        customerEmail: 'guest@example.com',
        sessions: [{ tableId, startsAt: start, durationHours }],
      });

    // 02:00–04:00 and 22:00–02:00 local, both on the same operating day.
    await expect(checkout('2026-10-13T19:00:00.000Z', 2)).rejects.toBe(
      reachedTableLookup,
    );
    await expect(checkout('2026-10-13T15:00:00.000Z', 4)).rejects.toBe(
      reachedTableLookup,
    );
    // 13:00 opening, 22:30–02:30, and 02:30–03:30 local.
    await expect(checkout('2026-10-13T06:00:00.000Z', 1)).rejects.toBe(
      reachedTableLookup,
    );
    await expect(checkout('2026-10-13T15:30:00.000Z', 4)).rejects.toBe(
      reachedTableLookup,
    );
    await expect(checkout('2026-10-13T19:30:00.000Z', 1)).rejects.toBe(
      reachedTableLookup,
    );
    expect(getMany).toHaveBeenCalledTimes(5);

    // 04:00–05:00, 12:00–13:00, and overrunning the next-day close.
    await expect(checkout('2026-10-13T21:00:00.000Z', 1)).rejects.toMatchObject(
      {
        status: 400,
      },
    );
    await expect(checkout('2026-10-13T05:00:00.000Z', 1)).rejects.toMatchObject(
      {
        status: 400,
      },
    );
    await expect(checkout('2026-10-13T20:00:00.000Z', 2)).rejects.toMatchObject(
      {
        status: 400,
      },
    );
    // A half-hour overrun, invalid alignment, and invalid dates never lock tables.
    for (const start of [
      '2026-10-13T20:30:00.000Z',
      '2026-10-13T06:15:00.000Z',
      '2026-10-13T06:30:01.000Z',
      '2026-10-13T06:30:00.001Z',
      'not-a-date',
    ]) {
      await expect(checkout(start, 1)).rejects.toMatchObject({ status: 400 });
    }
    for (const duration of [0, 1.5, 11]) {
      await expect(
        checkout('2026-10-13T06:30:00.000Z', duration),
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(getMany).toHaveBeenCalledTimes(5);

    outlet.closingHour = 0;
    await expect(checkout('2026-10-13T16:00:00.000Z', 1)).rejects.toBe(
      reachedTableLookup,
    );
    await expect(checkout('2026-10-13T17:00:00.000Z', 1)).rejects.toMatchObject(
      {
        status: 400,
      },
    );
    outlet.closingHour = 24;
    await expect(checkout('2026-10-13T16:00:00.000Z', 1)).rejects.toBe(
      reachedTableLookup,
    );
    await expect(checkout('2026-10-13T16:30:00.000Z', 1)).rejects.toMatchObject(
      { status: 400 },
    );
    expect(getMany).toHaveBeenCalledTimes(7);
  });

  it('rejects a private checkout before creating a booking hold', async () => {
    const query = vi.fn();
    const manager = {
      getRepository: vi.fn((entity) =>
        entity === OutletEntity
          ? { findOne: vi.fn().mockResolvedValue({ id: outletId }) }
          : {},
      ),
      query,
    };
    const dataSource = {
      transaction: vi.fn((callback) => callback(manager)),
    };
    const service = new PaymentsService(
      {} as Repository<PaymentSessionEntity>,
      dataSource as unknown as DataSource,
      {} as DokuClientService,
      {
        allowed: vi.fn().mockResolvedValue(false),
      } as unknown as OutletAccessService,
      new ConfigService(),
    );
    await expect(
      service.createCheckout('dev', {
        outletId,
        customerName: 'Guest',
        customerPhone: '081234567890',
        customerEmail: 'guest@example.com',
        sessions: [{ tableId, startsAt, durationHours: 1 }],
      }),
    ).rejects.toThrow('Outlet tidak ditemukan.');
    expect(query).not.toHaveBeenCalled();
  });

  it('confirms linked bookings only for a signed success transition', async () => {
    const session = {
      id: 'session-1',
      invoiceNumber: 'MHORDER123',
      environment: 'dev',
      status: 'pending',
      amountIdr: '150000',
      expiresAt: new Date('2026-10-12T08:15:00.000Z'),
    } as PaymentSessionEntity;
    const sessionRepository = {
      findOne: vi.fn().mockResolvedValue(session),
      update: vi.fn(),
    };
    const query = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: 'booking-1',
          status: 'pending',
          holdExpiresAt: new Date(Date.now() + 60_000),
        },
      ])
      .mockResolvedValueOnce([{ conflict: false }])
      .mockResolvedValue([]);
    const manager = {
      getRepository: vi.fn(() => sessionRepository),
      query,
    };
    const dataSource = {
      transaction: vi.fn((callback) => callback(manager)),
    };
    const service = createService(sessionRepository, dataSource);

    await expect(
      service.handleNotification(
        'dev',
        {
          order: { invoice_number: 'MHORDER123', amount: 150000 },
          transaction: { status: 'SUCCESS', date: '2026-10-12T08:01:00Z' },
        },
        'doku-event-1',
      ),
    ).resolves.toEqual({ message: 'SUCCESS' });

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("SET status = 'confirmed'"),
      ['session-1'],
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("SET status = 'succeeded'"),
      ['session-1', new Date('2026-10-12T08:01:00Z')],
    );
    expect(sessionRepository.update).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({
        status: 'succeeded',
        notificationRequestId: 'doku-event-1',
        reservationNeedsReview: false,
      }),
    );
  });

  it('recovers a verified on-time success after an uncertain checkout response', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const session = {
      id: 'session-1',
      invoiceNumber: 'MHORDER123',
      environment: 'dev',
      status: 'failed',
      amountIdr: '75000',
      expiresAt: new Date(now.getTime() + 15 * 60_000),
    } as PaymentSessionEntity;
    const sessionRepository = {
      findOne: vi.fn().mockResolvedValue(session),
      update: vi.fn(),
    };
    const query = vi
      .fn()
      .mockResolvedValueOnce([{ id: 'booking-1', status: 'expired' }])
      .mockResolvedValueOnce([{ conflict: false }])
      .mockResolvedValue([]);
    const manager = { getRepository: vi.fn(() => sessionRepository), query };
    const dataSource = { transaction: vi.fn((callback) => callback(manager)) };
    const service = createService(sessionRepository, dataSource);

    await service.handleNotification(
      'dev',
      {
        order: { invoice_number: 'MHORDER123', amount: 75000 },
        transaction: {
          status: 'SUCCESS',
          date: new Date(now.getTime() + 5 * 60_000).toISOString(),
        },
      },
      'doku-recovered-event',
    );

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("SET status = 'confirmed'"),
      ['session-1'],
    );
    expect(sessionRepository.update).toHaveBeenCalledWith(
      'session-1',
      expect.objectContaining({
        status: 'succeeded',
        reservationNeedsReview: false,
      }),
    );
  });

  it('acknowledges a DOKU failed-method attempt without failing a retryable Checkout', async () => {
    const sessions = { findOne: vi.fn() };
    const dataSource = { transaction: vi.fn() };
    const service = createService(sessions, dataSource);

    await expect(
      service.handleNotification(
        'dev',
        {
          order: { invoice_number: 'MHORDER123', amount: 150000 },
          transaction: { status: 'FAILED' },
        },
        'doku-event-failed',
      ),
    ).resolves.toEqual({ message: 'SUCCESS' });

    expect(sessions.findOne).not.toHaveBeenCalled();
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('releases booking holds exactly at the 15-minute expiry boundary', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const session = {
      id: 'session-1',
      invoiceNumber: 'MHORDER123',
      status: 'pending',
      environment: 'dev',
      customerName: 'Ada Guest',
      amountIdr: '75000',
      expiresAt: now,
      settledAt: null,
      reservationNeedsReview: false,
    } as PaymentSessionEntity;
    const sessionRepository = {
      findOne: vi.fn().mockResolvedValue(session),
      findOneByOrFail: vi.fn(async () => session),
      update: vi.fn(async (_id, update) => Object.assign(session, update)),
    };
    const query = vi.fn().mockResolvedValue([]);
    const manager = {
      getRepository: vi.fn(() => sessionRepository),
      query,
    };
    const dataSource = {
      transaction: vi.fn((callback) => callback(manager)),
      query: vi.fn().mockResolvedValue([]),
    };
    const service = createService(sessionRepository, dataSource);

    const result = await service.getPublicStatus('MHORDER123');

    expect(result.status).toBe('expired');
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("SET status = 'expired'"),
      ['session-1'],
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("SET status = 'failed'"),
      ['session-1'],
    );
  });
});
