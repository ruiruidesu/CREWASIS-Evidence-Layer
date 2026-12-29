# Deploying CREWASIS

One Linux server with Docker runs everything. Use Ubuntu or Debian with 2 vCPU and 4 GB of memory, and open ports 80 and 443.

1. Point a domain's A record at the server. Without a domain, use the server's address with `sslip.io`, for example `203-0-113-7.sslip.io`.
2. From this folder on your computer (Git Bash on Windows), run:

   ```bash
   bash deploy/ship.sh ubuntu@203.0.113.7 app.example.com -i key.pem
   ```

   It asks for your Claude API key, installs Docker if needed, creates fresh secrets on the server, starts everything and checks the site from the outside. Set a monthly spend limit for the key in the Claude Console.
3. Create your account on the site with the sign-up code it prints. Invite others from the Team page. To allow invitations only, empty `SIGNUP_CODE` in `~/crewasis/.env` on the server and run `docker compose up -d`.

To do it by hand on the server instead: clone the repository, run `bash deploy/init-env.sh app.example.com`, put the key in `.env`, then `docker compose up -d --build --wait` and `bash deploy/smoke.sh https://app.example.com`.

Caddy gets and renews the HTTPS certificate by itself.

## Keeping it running

| Task | Command |
|---|---|
| Update | the same `deploy/ship.sh` command; press Enter at the key question |
| Logs | `docker compose logs -f --tail 100 api worker engine` |
| Health | `https://app.example.com/api/health` (point an uptime monitor at it) |
| Backup | `bash deploy/backup.sh`, daily from cron, and copy `backups/` off the server |

An interrupted analysis resumes when the worker is back. One that cannot resume is marked as failed after about ten minutes and can be started again.

## Costs and limits

- An analysis makes two model calls, or none if its evidence has not changed. A call that fails is repeated up to twice.
- `DAILY_RUN_LIMIT` caps analyses per day for each workspace and each person (default 20), `SITE_DAILY_RUN_LIMIT` for the whole site (default 100).
- The default model is `claude-sonnet-5`; set `ANTHROPIC_MODEL` to change it.
- `.env` holds every secret. Changing `JWT_SECRET` makes everyone renew their sign-in; `MONGO_PASSWORD` cannot be changed there after the first start.
