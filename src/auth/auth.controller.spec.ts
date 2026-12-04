import { Test, TestingModule } from '@nestjs/testing';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { AdminAuthService } from './admin-auth.service';
import { ValidationPipe } from '@nestjs/common';
import request from 'supertest';

describe('AuthController', () => {
  let controller: AuthController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: {} },
        {
          provide: AdminAuthService,
          useValue: { signIn: jest.fn(async () => ({ status: 'mfa_required' })) },
        },
      ],
    }).compile();

    controller = module.get<AuthController>(AuthController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('validates the admin login body before checking credentials', async () => {
    const signIn = jest.fn().mockResolvedValue({ status: 'mfa_required', factors: [] });
    const module = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: {} },
        { provide: AdminAuthService, useValue: { signIn } },
      ],
    }).compile();
    const app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    try {
      const credentials = { email: 'admin@example.test', password: 'fixture-password' };
      await request(app.getHttpServer())
        .post('/auth/admin/login')
        .send({ ...credentials, code: { factorId: 'invalid-id', value: 'bad' } })
        .expect(400);
      expect(signIn).not.toHaveBeenCalled();
      await request(app.getHttpServer()).post('/auth/admin/login').send(credentials).expect(200);
      expect(signIn).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});
