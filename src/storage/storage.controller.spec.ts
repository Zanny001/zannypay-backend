import { ForbiddenException } from '@nestjs/common';
import { StorageController } from './storage.controller';

describe('StorageController admin campaign uploads', () => {
  const createPresignedUpload = jest.fn();
  const storeImage = jest.fn();
  const record = jest.fn();
  const controller = new StorageController(
    { createPresignedUpload, storeImage } as any,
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
    storeImage.mockResolvedValue('https://cdn.example/campaign.png');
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

  it('uses the same presigning inputs as avatar uploads, without signing Content-Length', async () => {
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
  });

  it('keeps the 50 MB request-size validation', async () => {
    await expect(
      controller.adminCampaignPresignedUpload(req, {
        ...body,
        contentLength: 50 * 1024 * 1024 + 1,
      }),
    ).rejects.toThrow('Campaign media must be between 1 byte and 50 MB.');

    expect(createPresignedUpload).not.toHaveBeenCalled();
  });


  it('uploads a small image through the protected backend storage path', async () => {
    const dataUri = `data:image/png;base64,${Buffer.from('test-image').toString('base64')}`;
    const result = await controller.adminCampaignInlineUpload(req, { dataUri });

    expect(storeImage).toHaveBeenCalledWith(
      dataUri,
      'campaign-assets/admin-123',
    );
    expect(result).toEqual({
      success: true,
      url: 'https://cdn.example/campaign.png',
    });
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        adminId: 'admin-123',
        action: 'CAMPAIGN_MEDIA_UPLOADED_VIA_BACKEND',
      }),
    );
  });

  it('rejects inline campaign images larger than 2 MB', async () => {
    const dataUri = `data:image/png;base64,${Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64')}`;
    await expect(
      controller.adminCampaignInlineUpload(req, { dataUri }),
    ).rejects.toThrow('The fallback supports images up to 2 MB.');
    expect(storeImage).not.toHaveBeenCalled();
  });

  it('rejects non-image data URIs on the inline campaign path', async () => {
    await expect(
      controller.adminCampaignInlineUpload(req, {
        dataUri: 'data:video/mp4;base64,AAAA',
      }),
    ).rejects.toThrow('Choose a JPEG, PNG or WebP image');
    expect(storeImage).not.toHaveBeenCalled();
  });

  it('does not report success when object storage falls back to the original data URI', async () => {
    const dataUri = `data:image/png;base64,${Buffer.from('test-image').toString('base64')}`;
    storeImage.mockResolvedValue(dataUri);
    await expect(
      controller.adminCampaignInlineUpload(req, { dataUri }),
    ).rejects.toThrow('Object storage did not confirm');
  });

  it('requires S3-compatible storage for the inline campaign fallback', async () => {
    process.env.STORAGE_DRIVER = 'local';
    const dataUri = `data:image/png;base64,${Buffer.from('test-image').toString('base64')}`;
    await expect(
      controller.adminCampaignInlineUpload(req, { dataUri }),
    ).rejects.toThrow('requires S3-compatible object storage');
    expect(storeImage).not.toHaveBeenCalled();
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
