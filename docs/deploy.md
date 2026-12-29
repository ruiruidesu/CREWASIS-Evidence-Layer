# Deploying CREWASIS

One Linux server with Docker runs everything. 2 vCPU and 4 GB of memory is a reasonable start.

1. Point a domain's A record at the server and open ports 80 and 443.
2. On the server, install Docker with the Compose plugin, then clone this repository.
3. Create the settings, with fresh secrets:

   ```bash
   bash deploy/init-env.sh app.example.com
   ```

4. Put your Claude API key in `.env` as `ANTHROPIC_API_KEY`. Set a monthly spend limit for it in the Claude Console.
5. Start and check:

   ```bash
   docker compose up -d --build --wait
   bash deploy/smoke.sh https://app.example.com
   ```

6. Create your account on the site with the `SIGNUP_CODE` from `.env`. Invite others from the Team page. Empty the code and run `docker compose up -d` to allow invitations only.

Caddy gets and renews the HTTPS certificate by itself.

## Keeping it running

| Task | Command |
|---|---|
| Update | `git pull && docker compose up -d --build --wait` |
| Logs | `docker compose logs -f --tail 100 api worker engine` |
| Health | `https://app.example.com/api/health` (point an uptime monitor at it) |
| Backup | `bash deploy/backup.sh`, daily from cron, and copy `backups/` off the server |

An interrupted analysis resumes when the worker is back. One that cannot resume is marked as failed after about ten minutes and can be started again.

## Costs and limits

- Each analysis makes at most two model calls, and none if its evidence has not changed. `DAILY_RUN_LIMIT` caps analyses per workspace per day (default 20).
- The default model is `claude-sonnet-5`; set `ANTHROPIC_MODEL` to change it.
- `.env` holds every secret. Changing `JWT_SECRET` makes everyone renew their sign-in; `MONGO_PASSWORD` cannot be changed there after the first start.
