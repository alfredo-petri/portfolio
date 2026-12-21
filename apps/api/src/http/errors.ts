import type { FastifyReply } from "fastify"

export type ErrorField = { path: string; code: string }

export const sendError = (
  reply: FastifyReply,
  statusCode: number,
  code: string,
  fields?: ErrorField[]
): FastifyReply => reply.status(statusCode).send({ error: fields ? { code, fields } : { code } })
