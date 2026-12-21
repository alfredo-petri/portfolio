# Infraestrutura e operação

## Desenvolvimento atual

Usar Node 26 LTS, pnpm do manifesto e `pnpm install --frozen-lockfile`. Para subir o protótipo, `pnpm dev`. O [workspace](../pnpm-workspace.yaml) reserva `apps/*` e `packages/*`. A instalação usa binários opcionais de plataforma em vez de builds locais dessas dependências. Reavaliar ao trocar plataforma ou versão. O leitor local requer a [ferramenta compartilhada](../docs/mcp.md).

## Hospedagem transitória

Até a P3/P7, a web é publicada pela Vercel (plano Hobby) a partir da `main`, com prévias protegidas por login. A configuração e a reversão estão na [spec 002](../specs/002-web-astro.md#deploy-na-vercel). Depois de um Instant Rollback, a publicação automática só volta ao desfazer o rollback. A URL de verificação da produção é o alias público `https://portfolio-gules-omega-42.vercel.app`, sem SSO; confirme o deploy pelo SHA em `<meta name="version">`. As demais URLs da Vercel exigem login.

## Destino aprovado

Desenvolvimento nativo ou Docker Compose com hot reload, dependências isoladas e configuração local. Produção na VPS Linux com Docker Compose e Nginx do host como proxy HTTPS, Certbot, Cloudflare DNS e R2. Dockerfile multi-stage, Node LTS, instalação congelada, usuário sem privilégios, apenas dependências de runtime. API e web acessíveis pelo proxy; banco, fila, worker e coletores em rede interna. Configuração separada por ambiente, sem credenciais nas camadas da imagem.

O checklist histórico de DNS e storage documentou provisionamento anterior, não a disponibilidade atual. Não há stack Docker do portfólio implantada por esta entrega.

## Checklist antes de migrar o domínio

1. Confirmar qual daemon Docker sobreviverá à reinicialização, acesso do operador, capacidade e portas livres. Na última inspeção, Nginx, Docker e renovação do Certbot estavam ativos; a API Docker do usuário não pôde ser consultada. Não alterar os outros sites.
2. Preparar variáveis e [mídia](integracoes/storage.md), persistência de banco, backups e restauração ensaiada. Subir o digest aprovado e validar readiness, idiomas, estáticos, proxy, autenticação e telemetria.
3. Criar virtual host próprio para `alfredopetri.dev.br` e `www`, validar configuração Nginx, certificado e redirecionamento de `www` ao domínio principal. Conferir registros DNS sem substituir registros de e-mail.
4. Só efetuar a mudança aprovada após validar o novo destino. Testar HTTPS e renovação, registrar DNS anterior e [procedimento de rollback](releases.md). Falha: restaurar o destino anterior e revalidar. Não declarar migração concluída a partir de um checklist antigo.
