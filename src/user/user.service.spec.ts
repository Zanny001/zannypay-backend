import { BadRequestException, NotFoundException } from '@nestjs/common';
import { UserService } from './user.service';

describe('UserService.resolveRecipient', () => {
  const requestingUserId = 'sender-user-id';
  let prisma: { user: { findMany: jest.Mock } };
  let service: UserService;

  beforeEach(() => {
    prisma = { user: { findMany: jest.fn() } };
    service = new UserService(
      prisma as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  it('resolves a recipient when a Nigerian phone is entered in local format', async () => {
    const recipient = {
      id: 'recipient-user-id',
      name: 'Recipient',
      accountNumber: '9012345678',
      phone: '+2348012345678',
      profileImage: null,
      businessName: null,
      businessAccountNumber: null,
    };
    prisma.user.findMany.mockResolvedValue([recipient]);

    const result = await service.resolveRecipient(
      '08012345678',
      requestingUserId,
    );

    expect(result).toEqual({ found: true, recipient });
    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { accountNumber: '08012345678' },
            {
              phone: {
                in: expect.arrayContaining([
                  '08012345678',
                  '2348012345678',
                  '+2348012345678',
                ]),
              },
            },
            { businessAccountNumber: '08012345678' },
          ],
        },
        take: 2,
      }),
    );
  });

  it('returns not found when no account matches', async () => {
    prisma.user.findMany.mockResolvedValue([]);
    await expect(
      service.resolveRecipient('9012345678', requestingUserId),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects self-recipient resolution', async () => {
    prisma.user.findMany.mockResolvedValue([
      {
        id: requestingUserId,
        name: 'Sender',
        accountNumber: '9012345678',
        phone: '08012345678',
        profileImage: null,
        businessName: null,
        businessAccountNumber: null,
      },
    ]);
    await expect(
      service.resolveRecipient('+2348012345678', requestingUserId),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects ambiguous legacy phone matches instead of selecting an arbitrary account', async () => {
    prisma.user.findMany.mockResolvedValue([
      { id: 'recipient-1' },
      { id: 'recipient-2' },
    ]);
    await expect(
      service.resolveRecipient('08012345678', requestingUserId),
    ).rejects.toThrow(
      'That phone number matches multiple ZannyPay accounts. Use the recipient account number instead.',
    );
  });
});
