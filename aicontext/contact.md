# Contact

## Propósito

Formulário de contato com validação client-side (Zod + React Hook Form) e envio via API route Next.js.

## Stack

- React Hook Form + Zod (validação e schema)
- Client Component isolado (`'use client'`)
- API route: `src/app/[locale]/api/contact/route.ts`

## Schema planejado

```ts
const contactSchema = z.object({
  name: z.string().min(2).max(100),
  email: z.string().email(),
  message: z.string().min(10).max(2000),
})
```

## Estados obrigatórios

- Loading — desabilitar botão + spinner durante envio
- Error — mensagem por campo (validação) e erro global (falha de rede/servidor)
- Success — confirmação visual após envio com sucesso

## Segurança

- Validação com Zod no servidor (API route) — independente da validação client-side
- Rate limiting: `[a definir — avaliar Vercel KV ou headers de rate limit]`
- Sem credenciais no frontend

## Features

*(Nenhuma documentada ainda — atualizar via `document-aicontext`)*
