# Live server with Docker

One VPS where the API, the sockets, PostgreSQL and Valkey each run in a container. Today we use
[SERVER_PM2.md](SERVER_PM2.md). Choose this one when you want the same setup on every server, or plan to
split the parts over several. Use one of the two, not both on one server.

```
internet -> nginx (443) -+-> admin.qwiksoo.com    portal files in /var/www/qwiksoo-portal
                         +-> api.qwiksoo.com      container: api          127.0.0.1:4000
                         +-> api.../socket        containers: socket x 2  127.0.0.1:4001, 4002
                         emails, backups          container: worker        no port
                                                  containers: postgres, valkey (no open port)
```

nginx and the portal's files stay outside Docker, so HTTPS works the same way in both setups.

| File | What it is |
|---|---|
| `Dockerfile` | the image for the API, the sockets and the worker |
| `docker-compose.yml` | which containers run, and their settings |
| `.dockerignore` | keeps `.env` and credentials out of the image |
| `deploy/nginx/*.conf` | the two nginx sites |

## What you need

- A VPS with **Ubuntu 24.04**. Start with 2 CPUs, 4 GB memory and 40 GB disk.
- Two DNS `A` records, `api` and `admin`, pointing to the server's IP, both on the same main domain.

You install only Docker, nginx and certbot. Node 22, PostgreSQL 18 and Valkey 9 come with the images. Node is
also installed on the server if you build the portal there (step 6).

## 1. Prepare the server

Sign in as `root`:

```bash
apt update && apt upgrade -y
adduser deploy                       # asks for a password
usermod -aG sudo deploy
rsync --archive --chown=deploy:deploy ~/.ssh /home/deploy     # copies your SSH key

ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable

fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
```

**Docker ignores this firewall.** A port published as `4000:4000` is open to the internet even when ufw blocks
it. That is why every port in `docker-compose.yml` starts with `127.0.0.1:`. Never remove it.

## 2. Install Docker and nginx

```bash
curl -fsSL https://get.docker.com | sh
usermod -aG docker deploy
apt install -y git rsync openssl nginx certbot python3-certbot-nginx
```

Being in the `docker` group is as powerful as being root, so add only people you trust. Now check that
`ssh deploy@SERVER_IP` works, and do the rest as `deploy`.

## 3. Get the code

Create a deploy key for each repository, as in step 5 of [SERVER_PM2.md](SERVER_PM2.md#5-get-the-code), then:

```bash
mkdir -p ~/apps && cd ~/apps
git clone github-backend:ptlshubham/Qwiksoo-Backend.git
git clone github-portal:ptlshubham/Qwiksoo-Frontend-App.git
```

## 4. Settings

```bash
cd ~/apps/Qwiksoo-Backend
cp deploy/production.env.example .env
echo "DB_PASSWORD=$(openssl rand -hex 24)" >> .env
chmod 600 .env
nano .env
```

| Variable | What to put |
|---|---|
| `DB_PASSWORD` | already made by the command above. Letters and numbers only |
| `REDIS_PASSWORD` | a value from `openssl rand -hex 24` |
| `PLATFORM_JWT_SECRET`, `TWO_FACTOR_KEY` | two different values from `openssl rand -hex 48`. Keep a copy somewhere safe |
| `BACKUP_KEY` | another value from `openssl rand -hex 48`. **Keep a copy away from this server**: without it no backup can be opened |
| `ADMIN_PORTAL_URL`, `CORS_ORIGINS` | `https://admin.qwiksoo.com` |
| `API_PUBLIC_URL` | `https://api.qwiksoo.com` |
| `TRUST_PROXY` | `1` for nginx; `2` if Cloudflare's proxy (orange cloud) is also on |
| `CAPTCHA_ENFORCE`, `TURNSTILE_SECRET_KEY` | leave as they are. The portal doesn't send a captcha token yet, so turning either on stops **everyone** signing in |

`DATABASE_URL`, `REDIS_HOST`, `UPLOAD_DIR` and `BACKUP_DIR` in `.env` are not used here: `docker-compose.yml` sets them.

Set `DB_PASSWORD` before the first start. PostgreSQL saves it then, and changing `.env` later doesn't change it.

## 5. Start the backend

If `src/db/seed-data/email-templates/production.json` is not there, create it before the build. Without it there
are no invite or password reset emails:

```bash
cp -n src/db/seed-data/email-templates/development.json src/db/seed-data/email-templates/production.json
```

```bash
docker compose build
docker compose up -d postgres valkey
docker compose run --rm api npx prisma db push --skip-generate      # creates the tables
```

Create the first admin. The space before the command keeps the password out of your shell history:

```bash
 docker compose run --rm -e SEED_PLATFORM_ADMIN_EMAIL='you@qwiksoo.com' -e SEED_PLATFORM_ADMIN_PASSWORD='A-strong-password-1' api node dist/db/seed.js
```

```bash
docker compose up -d
docker compose ps                     # all "healthy"; the worker only says "Up"
curl localhost:4000/health && curl localhost:4001/health && curl localhost:4002/health
```

The containers start again by themselves after a crash or a reboot.

## 6. Build the portal

Check the address in `src/environments/environment.production.ts` first; it is fixed into the build. This
uses Node from an image, so you don't need to install it:

```bash
cd ~/apps/Qwiksoo-Frontend-App
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD":/app -w /app node:22-bookworm-slim sh -c "npm ci && npm run build"
sudo mkdir -p /var/www/qwiksoo-portal
sudo rsync -a --delete dist/qwiksoo-frontend-app/browser/ /var/www/qwiksoo-portal/
```

## 7. nginx and HTTPS

```bash
cd ~/apps/Qwiksoo-Backend
sudo cp deploy/nginx/api.conf /etc/nginx/sites-available/qwiksoo-api
sudo cp deploy/nginx/admin.conf /etc/nginx/sites-available/qwiksoo-admin

# Turn on the second socket container
sudo sed -i 's/# server 127.0.0.1:4002;/server 127.0.0.1:4002;/' /etc/nginx/sites-available/qwiksoo-api

sudo ln -s /etc/nginx/sites-available/qwiksoo-api /etc/nginx/sites-available/qwiksoo-admin /etc/nginx/sites-enabled/
sudo rm /etc/nginx/sites-enabled/default

# Ubuntu allows 768 connections for each worker, and every socket uses two
sudo sed -i 's/worker_connections .*/worker_connections 10240;/; /^worker_processes/a worker_rlimit_nofile 30000;' /etc/nginx/nginx.conf

sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d api.qwiksoo.com -d admin.qwiksoo.com
```

Certbot adds HTTPS to those two files. Don't copy the files from `deploy/nginx/` over them again.
Sign-in only works over **https**.

## 8. Check that it works

- [ ] `https://api.qwiksoo.com/health` answers
- [ ] You can sign in at `https://admin.qwiksoo.com`
- [ ] **System > Monitoring > Live connections** says "This tab: Connected" and lists 2 servers
- [ ] **System > Integrations**: add the email (SMTP) and the other providers, then press **Verify** on each.
      No email is sent before this
- [ ] `sudo reboot`, wait a minute, and everything is back

**Monitoring > Workers** says the API is not running under pm2. That is normal here: Docker does that job.

## Put a new version live

```bash
cd ~/apps/Qwiksoo-Backend
git pull
docker tag qwiksoo-backend qwiksoo-backend:previous                 # to go back to
docker compose build
docker compose run --rm api npx prisma db push --skip-generate      # stop if it warns about data loss: see CLAUDE.md section 7
docker compose up -d
docker image prune -f
```

The API is away for a few seconds while its container is replaced. pm2 has no such gap.

**To go back:** `docker tag qwiksoo-backend:previous qwiksoo-backend && docker compose up -d`.

## Backups

**The database:** the worker makes an encrypted backup every night at 02:15 India time and keeps 14 days. It goes to
R2 as soon as the storage integration is in use (**System > Integrations**). Until then it stays in the `backups`
volume, and is lost together with the server.

```bash
docker compose exec worker node dist/db/backup.js now
docker compose exec worker node dist/db/backup.js list
docker compose exec worker node dist/db/backup.js get NAME /data/backups      # decrypts it

# into an empty database first, to look at it
docker compose exec postgres createdb -U qwiksoo qwiksoo_restored
docker compose exec -T worker cat /data/backups/NAME_WITHOUT_ENC | docker compose exec -T postgres pg_restore -U qwiksoo -d qwiksoo_restored --no-owner
docker compose exec worker rm /data/backups/NAME_WITHOUT_ENC
```

**Uploaded files**, while `FILE_STORAGE=local`, are not in that backup:

```bash
mkdir -p ~/backups
(crontab -l 2>/dev/null; echo '30 2 * * * cd ~/apps/Qwiksoo-Backend && docker compose exec -T api tar -czf - -C /data uploads > ~/backups/uploads-$(date +\%F).tgz && find ~/backups -name "uploads-*" -mtime +14 -delete') | crontab -
```

Copy those to another place as well.

**`docker compose down -v` deletes the database, the uploaded files and the backups on the server.** Without `-v` they are kept.

## Commands you will use

| To | Run |
|---|---|
| see the containers | `docker compose ps` |
| read the logs | `docker compose logs -f --tail 200 api` |
| apply a change in `.env` | `docker compose up -d` |
| open the database | `docker compose exec postgres psql -U qwiksoo` |

## When one server is not enough

Move one part at a time, in this order:

1. **PostgreSQL and Valkey** to their own servers or a managed service, on a private network. Set `DATABASE_URL` and
   `REDIS_HOST` in `docker-compose.yml` to them and remove the two containers.
2. **Files** to R2: set `FILE_STORAGE=r2`, after the storage integration is verified in the portal.
3. **Sockets** to more servers: run only the `socket` service there, and list every server in the `upstream` part of
   `api.conf`. No sticky sessions are needed. Set `SOCKET_REDIS_HOST` if sockets need a Valkey of their own.
4. **The API** to more containers: a port for each, and an `upstream` with all of them in `api.conf`, as for the sockets.

## Problems

| You see | Do this |
|---|---|
| `set DB_PASSWORD in .env` | the variable is missing in `.env` (step 4) |
| a container keeps restarting | `docker compose logs api`. It names a wrong `.env` value |
| `password authentication failed` | `DB_PASSWORD` was changed after the first start. Put the old one back |
| 502 from nginx | `docker compose ps`: is it healthy, and on the port nginx uses? |
| You sign in and are signed out again | the site is not on https, or `CORS_ORIGINS` is not exactly the portal's address |
| "Captcha verification failed" | turn the two captcha settings off (step 4) |
| The disk is full | `docker system df`, then `docker image prune -a`. Never prune volumes |
