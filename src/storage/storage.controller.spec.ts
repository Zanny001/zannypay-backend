import { ForbiddenException } from '@nestjs/common';
import { StorageController } from './storage.controller';

describe('StorageController admin campaign uploads', () => {
  const createPresignedUpload = jest.fn();
  const record = jest.fn();
  const controller = new StorageController(
    { createPresignedUpload } as any,
    { record } as any,
  );
  const req = {
    user: { role: 'SUPER_ADMIN', adminId: 'admin-123' },
    ip: '127.0.0.1',
  };
  const body = { contentType: 'image/png', contentLength: 1024 };
  const originalStorageDriver = process.env.STORAGE_DRIVER;

  beforeEach(() => {
    process.env.STORAGE_DRIVER = 's3';
    jest.clearAllMocks();
    createPresignedUpload.mockResolvedValue({
      key: 'campaign-assets/admin-123/image.png',
      uploadUrl: 'https://r2.example/upload',
      publicUrl: 'https://cdn.example/image.png',
      method: 'PUT',
    });
  });

  afterAll(() => {
    if (originalStorageDriver === undefined) {
      delete process.env.STORAGE_DRIVER;
    } else {
      process.env.STORAGE_DRIVER = originalStorageDriver;
    }
  });

  it(
    'uses the same presigning inputs as avatar uploads, without signing Content-Length',
    async () => {
      const result = await controller.adminCampaignPresignedUpload(req, body);

      expect(createPresignedUpload).toHaveBeenCalledWith(
        'campaign-assets/admin-123',
        'image/png',
      );
      expect(result.method).toBe('PUT');
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({
          adminId: 'admin-123',
          action: 'CAMPAIGN_MEDIA_UPLOAD_AUTHORIZED',
        }),
      );
    },
  );

  it('keeps the 50 MB request-size validation', async () => {
    await expect(
      controller.adminCampaignPresignedUpload(req, {
        ...body,
        contentLength: 50 * 1024 * 1024 + 1,
      }),
    ).rejects.toThrow('Campaign media must be between 1 byte and 50 MB.');

    expect(createPresignedUpload).not.toHaveBeenCalled();
  });

  it('continues to restrict campaign uploads to super admins', async () => {
    await expect(
      controller.adminCampaignPresignedUpload(
        { ...req, user: { ...req.user, role: 'ADMIN' } },
        body,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);

    expect(createPresignedUpload).not.toHaveBeenCalled();
  });
});
