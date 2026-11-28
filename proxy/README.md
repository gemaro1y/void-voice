# 🌍 Прокси для VOID (Cloudflare Worker)

Реверс-прокси, который отдаёт Render-сервис по адресу, доступному там, где
`onrender.com` блокируется. Проксирует и обычные HTTP-запросы, и WebSocket
(Socket.IO), поэтому голос, камера и чат работают как обычно.

**Адрес:** https://void-voice-proxy.kolyatekan.workers.dev

## Как работает

- Все запросы уходят на `ORIGIN` из `wrangler.jsonc` (`https://void-voice.onrender.com`).
- WebSocket-апгрейд проксируется через `WebSocketPair` + исходящий `WebSocket`.
- `GET /__proxy/health` — диагностика: покажет, отвечает ли оригинал.
- Cron `*/10 * * * *` пингует Render, чтобы бесплатный инстанс не засыпал.

## Обновить / передеплоить

```bash
cd proxy
npx wrangler deploy
```

Поменять оригинал (например, после переезда на другой хост) — в
`proxy/wrangler.jsonc`:

```jsonc
"vars": { "ORIGIN": "https://новый-адрес" }
```

## Свой домен вместо workers.dev

Если есть домен в Cloudflare: **Workers & Pages → void-voice-proxy → Settings →
Domains & Routes → Add custom domain**. DNS-запись создастся автоматически.
Для домена, которого нет в Cloudflare, сначала добавь его в Cloudflare (free plan).
