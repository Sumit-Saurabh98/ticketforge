import type { FastifyInstance } from 'fastify';
import { SignupBody } from './schemas.js';
import { signup, toPublicUser, type AuthDeps } from './service.js';

export function authRoutes(app: FastifyInstance, deps: AuthDeps): void {
  app.post('/v1/auth/signup', async (request, reply) => {
    const input = SignupBody.parse(request.body);
    const user = await signup(deps, input);

    return reply.code(201).send({ user: toPublicUser(user) });
  });
}
