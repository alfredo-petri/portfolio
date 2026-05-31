# Setup completo: Vercel + Cloudflare DNS + R2

**Domínio**: alfredopetri.dev.br
**Estratégia**: Cloudflare como DNS autoritativo (já vai usar R2, faz sentido centralizar).

---

## Fase 1 — Vercel: deploy e domínio

### 1.1 Conectar repositório

- [x] Acessar vercel.com → New Project
- [x] Importar alfredo-petri/portfolio do GitHub
- [x] Framework: Next.js (detecta automaticamente)
- [x] Build command: `npm run build`
- [x] Output: `.next`
- [x] Deploy — URL de produção gerada

### 1.2 Adicionar domínio custom

- [x] No projeto → Settings → Domains
- [x] Adicionar `alfredopetri.dev.br`
- [x] Adicionar `www.alfredopetri.dev.br`
- [x] Registros DNS necessários anotados:
  - Apex (`alfredopetri.dev.br`): registro `A` → `76.76.21.21`
  - www: `A` → `76.76.21.21`

---

## Fase 2 — Cloudflare: adicionar domínio e DNS

### 2.1 Adicionar domínio no Cloudflare

- [x] cloudflare.com → Add a Site
- [x] `alfredopetri.dev.br` → plano Free
- [x] Scan DNS existente concluído
- [x] Nameservers Cloudflare obtidos:
  - `donna.ns.cloudflare.com`
  - `kaiser.ns.cloudflare.com`

### 2.2 Trocar nameservers no Registro.br

- [x] registro.br → domínio `alfredopetri.dev.br` → DNS/Nameservers
- [x] Nameservers substituídos pelos do Cloudflare
- [ ] Propagação confirmada (até 24h — geralmente 1-2h)

> ⚠️ Propagação de `.br` leva até 24h. Cloudflare detectou transição em andamento (~2h estimadas).

### 2.3 Configurar registros DNS no Cloudflare

- [x] Registros existentes do Registro.br preservados (MX, SPF, DMARC)
- [x] Registro `A @ → 76.76.21.21` adicionado (Proxy: DNS only — cinza)
- [x] Registro `A www → 76.76.21.21` adicionado (Proxy: DNS only — cinza)

> ⚠️ Proxy Cloudflare (laranja) **deve** estar desativado nos registros Vercel — caso contrário o SSL quebra. Use modo DNS only (ícone cinza).

---

## Fase 3 — Cloudflare R2: bucket e credenciais

### 3.1 Criar bucket

- [x] Cloudflare Dashboard → R2 Object Storage
- [x] Bucket criado: `portfolio-media`
- [x] Região: Leste da América do Norte (ENAM)
- [x] S3 API Endpoint: `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`

### 3.2 Acesso público

- [x] URL de desenvolvimento público habilitada
- [x] URL pública anotada

### 3.3 CORS

- [x] Política de CORS configurada:

```json
[
  {
    "AllowedOrigins": [
      "https://alfredopetri.dev.br",
      "https://www.alfredopetri.dev.br",
      "http://localhost:3000"
    ],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": ["*"],
    "MaxAgeSeconds": 3600
  }
]
```

### 3.4 Criar API Token

- [x] R2 → Manage R2 API Tokens → Create Account API Token
- [x] Token `portfolio-media-rw` criado com Object Read & Write
- [x] Credenciais anotadas (Access Key ID + Secret Access Key)

### 3.5 Account ID

- [x] Account ID obtido via S3 API URL (ver Cloudflare dashboard)

---

## Fase 4 — Variáveis de ambiente na Vercel

### 4.1 Configurar no dashboard

Vercel → projeto → Settings → Environment Variables (Production + Preview + Development):

| Variável | Production | Preview | Development |
|----------|-----------|---------|-------------|
| `CLOUDFLARE_ACCOUNT_ID` | [x] | [ ] | [ ] |
| `R2_ACCESS_KEY_ID` | [x] | [ ] | [ ] |
| `R2_SECRET_ACCESS_KEY` | [x] | [ ] | [ ] |
| `R2_BUCKET_NAME` | [x] | [ ] | [ ] |
| `R2_ENDPOINT` | [x] | [ ] | [ ] |
| `R2_PUBLIC_URL` | [x] | [ ] | [ ] |

### 4.1b Alternativa: Vercel CLI

```bash
# Rodar no diretório do projeto (um por vez)
printf "SEU_ACCOUNT_ID" | vercel env add CLOUDFLARE_ACCOUNT_ID production preview development
printf "SEU_ACCESS_KEY_ID" | vercel env add R2_ACCESS_KEY_ID production preview development
printf "SEU_SECRET_ACCESS_KEY" | vercel env add R2_SECRET_ACCESS_KEY production preview development
printf "portfolio-media" | vercel env add R2_BUCKET_NAME production preview development
printf "https://SEU_ACCOUNT_ID.r2.cloudflarestorage.com" | vercel env add R2_ENDPOINT production preview development
printf "https://pub-xxxx.r2.dev" | vercel env add R2_PUBLIC_URL production preview development

# Verificar resultado
vercel env ls production
```

### 4.2 Criar `.env.local` para desenvolvimento

- [x] Arquivo `.env.local` criado via `vercel env pull` (preencher valores manualmente — pull não expõe vars encrypted)

```bash
# .env.local
CLOUDFLARE_ACCOUNT_ID=
R2_ACCESS_KEY_ID=
R2_SECRET_ACCESS_KEY=
R2_BUCKET_NAME=portfolio-media
R2_ENDPOINT=https://<ACCOUNT_ID>.r2.cloudflarestorage.com
R2_PUBLIC_URL=https://pub-xxxx.r2.dev
```

---

## Fase 5 — Verificação final

- [x] Vercel deploy verde (build sem erros)
- [ ] `https://alfredopetri.dev.br` → exibe "Alfredo - Portfolio"
- [ ] `https://www.alfredopetri.dev.br` → redireciona para apex
- [ ] SSL válido (cadeado verde) em ambos
- [ ] Cloudflare nameservers ativos (Status: Active no dashboard)
- [x] R2 bucket criado e acessível
- [ ] Env vars configuradas na Vercel
- [ ] `.env.local` criado localmente (não commitado)

---

## Ordem de execução

1. [x] Vercel: importar projeto e fazer deploy
2. [x] Vercel: adicionar domínio e anotar registros A
3. [x] Cloudflare: adicionar domínio e anotar nameservers
4. [x] Registro.br: trocar nameservers → aguardando propagação
5. [x] Cloudflare: adicionar registros DNS (A apex + A www)
6. [x] Cloudflare R2: criar bucket + token + anotar credenciais
7. [ ] Vercel: configurar env vars no dashboard
8. [ ] Criar `.env.local` local
9. [ ] Verificar checklist completo após propagação DNS
