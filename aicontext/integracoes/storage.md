# Mídia e Cloudflare R2

O checklist anterior registrou bucket e CORS. Isso não comprova disponibilidade neste checkout. O cliente S3 está instalado; a integração do domínio ainda é planejada.

## Contrato

`MediaStorage.getPublicUrl(key: string): string` resolve chaves públicas. `upload(file: File): Promise<{key: string; url: string}>` é o contrato originalmente proposto. Validar tipo, tamanho, organização e autorização no servidor antes do adapter. Usar referências de objeto estáveis nos registros de conteúdo e não expor credenciais ao navegador.

`BlogImage`: chave como `blog/example/diagram.webp`, alt localizado obrigatório, legenda opcional, `figure` e `figcaption` semânticos, dimensões explícitas e otimização apropriada ao renderer. Não aceitar URLs arbitrárias no lugar de chaves. Validação de compatibilidade exigida antes de permitir uma nova origem.

## Configuração a validar

| Variável | Uso |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Identificar a conta de storage |
| `R2_ENDPOINT` | Endpoint S3 da conta, região `auto` |
| `R2_BUCKET_NAME` | Bucket do ambiente |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Somente no runtime autorizado |
| `R2_PUBLIC_URL` | Origem pública de mídia; não usar como endpoint de assinatura |

Revalidar origem principal, `www` e origem local correta. Liberar GET e HEAD para leitura. Novos métodos precisam de caso de uso explícito. Testar com arquivo fictício, verificar tipo, cache, CORS e resposta de objeto ausente. Em falha, informar o erro de mídia sem revelar infraestrutura privada.
