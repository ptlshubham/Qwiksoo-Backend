# Live server with pm2

One VPS, from a new Ubuntu machine to a working site. This is the setup we use now. The container
version is [SERVER_DOCKER.md](SERVER_DOCKER.md); use one of the two, not both on one server.

```
internet -> nginx (443) -+-> admin.qwiksoo.com    portal files in /var/www/qwiksoo-portal
                         +-> api.qwiksoo.com      API, port 4000          pm2, 1 process
                         +-> api.../socket        sockets, port 4001      pm2, 2 processes
                         emails, backups          worker, no port          pm2, 1 process
                                                  PostgreSQL 5432, Valkey 6379 (this server only)
```

The examples use `api.qwiksoo.com` and `admin.qwiksoo.com`. Replace them if yours are different.

## What you need

- A VPS with **Ubuntu 24.04**. Start with 2 CPUs, 4 GB memory and 40 GB disk.
- Two DNS `A` records, `api` and `admin`, pointing to the server's IP. Keep both on the same main
  domain: the sign-in cookie does not work across two different domains.

| Installed on the server | Version | For |
|---|---|---|
| Node.js | 22 (the same as CI) | runs the backend, builds the portal |
| pm2 | 7 | keeps the processes running |
| PostgreSQL | 16, from Ubuntu | database |
| Valkey | 7.2, from Ubuntu | cache, sockets (7 is the minimum) |
| nginx, certbot | from Ubuntu | HTTPS, sends each request to the right place |

## 1. Prepare the server

Sign in as `root`:

```bash
apt update && apt upgrade -y
adduser deploy                       # asks for a password
usermod -aG sudo deploy
rsync --archive --chown=deploy:deploy ~/.ssh /home/deploy     # copies your SSH key

ufw allow OpenSSH
ufw allow 'Nginx Full' || { ufw allow 80/tcp; ufw allow 443/tcp; }
ufw --force enable
```

Only 22, 80 and 443 are open. Ports 4000, 4001, 5432 and 6379 must never be.

Check that `ssh deploy@SERVER_IP` works in a **second terminal**, then sign in as `deploy` for
everything below. On a server with 4 GB or less, add swap so the portal build doesn't run out of memory:

```bash
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

## 2. Install the programs

```bash
sudo apt install -y curl ca-certificates git rsync openssl nginx certbot python3-certbot-nginx postgresql valkey-server

curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
sudo npm install -g pm2@7

node -v && pm2 -v && psql --version && valkey-server --version
```

## 3. Database

Make a password and keep it for step 6. Letters and numbers only, because it goes into a URL:

```bash
openssl rand -hex 24
sudo -u postgres psql -c "CREATE USER qwiksoo WITH PASSWORD 'PASTE_IT_HERE'" -c "CREATE DATABASE qwiksoo OWNER qwiksoo"
```

## 4. Valkey

Make a second password the same way, then:

```bash
sudo tee -a /etc/valkey/valkey.conf > /dev/null <<'EOF'

requirepass PASTE_IT_HERE
maxmemory-policy noeviction
appendonly yes
EOF
sudo systemctl restart valkey-server
valkey-cli -a 'PASTE_IT_HERE' --no-auth-warning ping      # PONG
```

`noeviction` is needed for the job queues. Valkey and PostgreSQL only listen on this server by default. Leave it so.

## 5. Get the code

GitHub needs a key for each repository:

```bash
ssh-keygen -t ed25519 -N '' -f ~/.ssh/qwiksoo_backend
ssh-keygen -t ed25519 -N '' -f ~/.ssh/qwiksoo_portal
cat > ~/.ssh/config <<'EOF'
Host github-backend
  HostName github.com
  User git
  IdentityFile ~/.ssh/qwiksoo_backend
  IdentitiesOnly yes
Host github-portal
  HostName github.com
  User git
  IdentityFile ~/.ssh/qwiksoo_portal
  IdentitiesOnly yes
EOF
chmod 600 ~/.ssh/config
cat ~/.ssh/qwiksoo_backend.pub ~/.ssh/qwiksoo_portal.pub
```

Add each line it prints to its own repository: **Settings > Deploy keys**, without write access. Then:

```bash
mkdir -p ~/apps ~/qwiksoo-uploads && cd ~/apps
git clone github-backend:ptlshubham/Qwiksoo-Backend.git
git clone github-portal:ptlshubham/Qwiksoo-Frontend-App.git
```

## 6. Settings

```bash
cd ~/apps/Qwiksoo-Backend
cp deploy/production.env.example .env
chmod 600 .env
nano .env
```

| Variable | What to put |
|---|---|
| `DATABASE_URL` | replace `CHANGE_ME` with the password from step 3 |
| `REDIS_PASSWORD` | the password from step 4 |
| `PLATFORM_JWT_SECRET`, `TWO_FACTOR_KEY` | two different values from `openssl rand -hex 48`. Keep a copy somewhere safe |
| `BACKUP_KEY` | another value from `openssl rand -hex 48`. **Keep a copy away from this server**: without it no backup can be opened |
| `ADMIN_PORTAL_URL`, `CORS_ORIGINS` | `https://admin.qwiksoo.com` |
| `API_PUBLIC_URL` | `https://api.qwiksoo.com` |
| `TRUST_PROXY` | `1` for nginx; `2` if Cloudflare's proxy (orange cloud) is also on |
| `UPLOAD_DIR` | `/home/deploy/qwiksoo-uploads`, outside the code folder |
| `CAPTCHA_ENFORCE`, `TURNSTILE_SECRET_KEY` | leave as they are. The portal doesn't send a captcha token yet, so turning either on stops **everyone** signing in |

## 7. Start the backend

```bash
npm ci --include=dev          # dev packages too: the build and the database commands need them
npm run prisma:push           # creates the tables
npm run build                 # into dist/
```

If `src/db/seed-data/email-templates/production.json` is not there, create it first. Without it there are
no invite or password reset emails:

```bash
cd src/db/seed-data/email-templates && cp -n development.json production.json; cd -
```

Create the first admin. The space before the command keeps the password out of your shell history:

```bash
 SEED_PLATFORM_ADMIN_EMAIL='you@qwiksoo.com' SEED_PLATFORM_ADMIN_PASSWORD='A-strong-password-1' npm run db:seed
```

Start it, and make it come back after a reboot:

```bash
pm2 start ecosystem.config.js
pm2 save
pm2 startup                   # prints one command starting with sudo: run that command
pm2 install pm2-logrotate     # keeps the log files small

curl localhost:4000/health && curl localhost:4001/health
```

`ecosystem.config.js` runs **one** API process, **two** socket processes and **one** worker. One API
process is enough to start. When it is busy, raise `instances` there, up to the number of CPUs.

## 8. Build the portal

Check the address in `src/environments/environment.production.ts` first; it is fixed into the build.

```bash
cd ~/apps/Qwiksoo-Frontend-App
npm ci
npm run build
sudo mkdir -p /var/www/qwiksoo-portal
sudo rsync -a --delete dist/qwiksoo-frontend-app/browser/ /var/www/qwiksoo-portal/
```

## 9. nginx and HTTPS

```bash
cd ~/apps/Qwiksoo-Backend
sudo cp deploy/nginx/api.conf /etc/nginx/sites-available/qwiksoo-api
sudo cp deploy/nginx/admin.conf /etc/nginx/sites-available/qwiksoo-admin
sudo ln -s /etc/nginx/sites-available/qwiksoo-api /etc/nginx/sites-available/qwiksoo-admin /etc/nginx/sites-enabled/
sudo rm /etc/nginx/sites-enabled/default

# Ubuntu allows 768 connections for each worker, and every socket uses two
sudo sed -i 's/worker_connections .*/worker_connections 10240;/; /^worker_processes/a worker_rlimit_nofile 30000;' /etc/nginx/nginx.conf

sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d api.qwiksoo.com -d admin.qwiksoo.com
```

Certbot adds HTTPS to those two files and renews the certificate by itself. Don't copy the files
from `deploy/nginx/` over them again, or HTTPS is gone; edit them in `/etc/nginx/sites-available/`.

Sign-in only works over **https**, because the session cookie is sent only there.

## 10. Check that it works

- [ ] `https://api.qwiksoo.com/health` answers
- [ ] You can sign in at `https://admin.qwiksoo.com`
- [ ] **System > Monitoring > Workers** shows 4 processes, all online
- [ ] **System > Monitoring > Queues** lists 3 queues, none with "No worker"
- [ ] **System > Monitoring > Live connections** says "This tab: Connected" and lists 2 servers
- [ ] **System > Integrations**: add the email (SMTP) and the other providers, then press **Verify** on each.
      No email is sent before this
- [ ] `sudo reboot`, wait a minute, and everything is back

## Put a new version live

```bash
cd ~/apps/Qwiksoo-Backend
git pull
npm ci --include=dev
npm run prisma:push           # stop if it warns about data loss: see CLAUDE.md section 7
npm run build
pm2 reload ecosystem.config.js
```

`pm2 reload` starts the new process before it stops the old one, so no request is lost. Open sockets
reconnect by themselves. Run `npm run db:seed` too when permissions or seed data changed; it never
changes rows that exist, except the permission list.

For the portal, `git pull` and repeat step 8.

**To go back**, `git checkout <older commit>` and run the same commands from `npm ci`, but leave out `prisma:push`.

## Backups

**The database:** the worker makes an encrypted backup every night at 02:15 India time and keeps 14 days. It goes to
R2 as soon as the storage integration is in use (**System > Integrations**). Until then it stays in `~/backups`, and
is lost together with the server. Make the first one now and check it:

```bash
npm run db:backup -- now
npm run db:backup -- list
```

How to open and restore one: [QUEUE_SERVICE.md](../queue/QUEUE_SERVICE.md#database-backup).

**Uploaded files**, while `FILE_STORAGE=local`, are not in that backup:

```bash
mkdir -p ~/backups
(crontab -l 2>/dev/null; echo '30 2 * * * tar -czf ~/backups/uploads-$(date +\%F).tgz -C ~ qwiksoo-uploads && find ~/backups -name "uploads-*" -mtime +14 -delete') | crontab -
```

Copy those to another place as well.

## Commands you will use

| To | Run |
|---|---|
| see the processes | `pm2 status` |
| read the logs | `pm2 logs qwiksoo-api --lines 200` |
| restart after changing `.env` | `pm2 reload ecosystem.config.js` |
| add an API process | `pm2 scale qwiksoo-api 2` |
| add a socket process | `pm2 scale qwiksoo-socket 3` |

## Problems

| You see | Do this |
|---|---|
| 502 from nginx | `pm2 status`, then `pm2 logs`. The process is stopped or still starting |
| `Invalid environment configuration` in the logs | it names the variable to fix in `.env` |
| You sign in and are signed out again | the site is not on https, or `CORS_ORIGINS` is not exactly the portal's address |
| "Verification is temporarily unavailable" or "Captcha verification failed" | turn the two captcha settings off (step 6) |
| Invite or reset emails don't arrive | **Monitoring > Queues**: is there a worker? Then **Jobs**, status Failed, for the reason |
| "This tab: Reconnecting" | `curl localhost:4001/health`, then check the `/socket/` part of the nginx file |
| Everyone hits the rate limit together | `TRUST_PROXY` is too low, so all visitors look like one |
| `npm ci` installs no TypeScript | you left out `--include=dev` |
