import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from './../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

describe('AppController (e2e)', () => {
  let app: INestApplication<App>;
  const prismaMock = {
    $queryRaw: jest.fn().mockResolvedValue([{ '?column?': 1 }]),
  };

  beforeAll(async () => {
    // Explicit test-only signing keys let authentication strategies initialize
    // without importing production secrets into the CI environment.
    process.env.JWT_SECRET = 'e2e-only-jwt-secret-not-for-production';
    process.env.ADMIN_JWT_SECRET = 'e2e-only-admin-jwt-secret-not-for-production';

    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    })
      // Keep smoke tests hermetic: no live database or Supabase project is
      // needed to verify HTTP routing and the health response contract.
      .overrideProvider(PrismaService)
      .useValue(prismaMock)
      .compile();

    app = moduleFixture.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  it('/ (GET)', () => {
    return request(app.getHttpServer())
      .get('/')
      .expect(200)
      .expect('Hello World!');
  });

  it('/health (GET)', () => {
    return request(app.getHttpServer())
      .get('/health')
      .expect(200)
      .expect(({ body }) => {
        expect(body.status).toBe('ok');
        expect(body.database).toBe('connected');
        expect(typeof body.timestamp).toBe('string');
      });
  });
});
