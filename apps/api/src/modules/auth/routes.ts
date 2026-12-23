import type { FastifyInstance } from 'fastify';
import { SignupBody, VerifyEmailBody } from './schemas.js';
import { signup, toPublicUser, verifyEmail, type AuthDeps } from './service.js';

export function authRoutes(app: FastifyInstance, deps: AuthDeps): void {
  app.post('/v1/auth/signup', async (request, reply) => {
    const input = SignupBody.parse(request.body);
    const user = await signup(deps, input);
    return reply.code(201).send({ user: toPublicUser(user) });
  });

  app.post('/v1/auth/verify-email', async (request) => {
    const { token } = VerifyEmailBody.parse(request.body);
    await verifyEmail(deps, token);
    return { verified: true };
  });
}
