import { AdminCampaignsController } from './campaigns.controller';

describe('AdminCampaignsController route precedence', () => {
  it('declares the static settings PATCH route before the dynamic campaign id route', () => {
    const handlerOrder = Object.getOwnPropertyNames(
      AdminCampaignsController.prototype,
    );

    expect(handlerOrder.indexOf('updateSettings')).toBeGreaterThan(-1);
    expect(handlerOrder.indexOf('update')).toBeGreaterThan(-1);
    expect(handlerOrder.indexOf('updateSettings')).toBeLessThan(
      handlerOrder.indexOf('update'),
    );
  });
});
