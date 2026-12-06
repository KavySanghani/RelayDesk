# RelayDesk production operations

The deployment uses AWS Mumbai. Public HTTPS reaches an Application Load Balancer with one `linux/amd64` Ubuntu EC2 target. The target is an `m7i-flex.large` in `ap-south-1a` with a 30 GiB EBS disk, verified from the host during M24. NGINX serves the React assets and forwards API requests to Node over an internal network. PostgreSQL, Redis and FastAPI share a separate internal service network. A target or volume failure can interrupt service.

The ALB terminates TLS, redirects public HTTP to HTTPS, and uses HTTP port 8080 with `/health/live` for the target. Keep its X-Forwarded-For mode set to **Append** with client-port preservation off. The ingress proxy takes the last address appended by the ALB and sets the canonical HTTPS origin before forwarding to Node. Use the EC2 private address for the Docker port binding. Permit TCP 8080 only from the ALB security group, and restrict SSH to the owner-approved source. The backend services have no host port mappings.

## Reproduce the approved deployment

1. Verify the approved revision, SSH host key and instance identity, firewall and target checks before uploading. Install Docker Engine, Buildx and Compose from Docker's signed Ubuntu repository. Use the host architecture that AWS reports.
2. Archive the approved commit with `git archive`. Include only `.dockerignore`, `.npmrc`, `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `apps/`, `packages/`, `db/`, `infra/docker/`, `infra/nginx/`, and `services/intelligence/`. Transfer the three production operator files `infra/cloud/compose.yaml`, `infra/cloud/nginx.conf`, and `infra/cloud/proxy.conf` separately. Compare SHA-256 checksums on both hosts before extracting into a revision-specific directory.
3. Place the operator environment in `~/.config/relaydesk-production/production.env` with mode `0600`. Set the private EC2 address and approved revision. Generate independent values on the server with `openssl rand -hex 32` for `POSTGRES_PASSWORD`, `AUTH_CSRF_SECRET`, `SYNC_SIGNING_SECRET`, and `INTELLIGENCE_SHARED_SECRET`. Set `PRODUCTION_DATABASE_URL` to the internal PostgreSQL URL using the generated password. Keep those values stable across restarts and keep the protected configuration outside the release tree. Existing volumes need their original configuration.
4. From the extracted release directory, build and inspect all three application images, start PostgreSQL, and take a restricted pre-migration dump. Then start the remaining services. Keep old revision images and the database volume for an authorized rollback.

```sh
compose() { sudo docker compose --env-file "$HOME/.config/relaydesk-production/production.env" -f infra/cloud/compose.yaml "$@"; }
compose config --quiet
for service in api ingress intelligence; do compose build "$service"; done
compose up -d --wait postgres
umask 077
mkdir -p "$HOME/.config/relaydesk-production/backups"
compose exec -T postgres pg_dump -U relaydesk -d relaydesk -Fc \
  > "$HOME/.config/relaydesk-production/backups/before-migrations-$(date -u +%Y%m%dT%H%M%SZ).dump"
compose up -d --wait postgres redis intelligence api ingress
compose ps -a
```

Verify `/`, `/demo`, `/health/live` and `/api/v1/health/ready` at `https://app.relaydesk-demo.dynv6.net`. Check the ALB console for target health and confirm that `/internal` returns 404. Use `node scripts/verify-demo-browser.mjs --cloud` for the authenticated synthetic walkthrough. If local DNS fails, the same script can reach the public HTTPS URL through a pinned SSH SOCKS5 endpoint at `127.0.0.1:18180` with `RELAYDESK_CLOUD_SOCKS=1`.

## Backup and recovery

Run `infra/cloud/verify-backup.sh` from the extracted release directory, or stream it to the same working directory over the pinned SSH connection. It writes a custom-format archive with restricted permissions under the encrypted host volume, restores into a separately named database and compares canonical tables and replay history. The API continues to use its original database. Run the drill while writes are quiet so the post-restore fingerprints can be compared reliably.

For an actual rollback, keep traffic off the restore destination while checking migrations, rotating the server epoch for restored owners, and verifying receipt and rebootstrap behavior. Reusing the production volume or retiring verified backups requires owner approval. The M22 backup is on the same encrypted EC2 disk. Off-host and automated retention are pending separate approval.

## Operating estimate

Budget roughly **US$105–111 per 730-hour month** for this topology before transfer, taxes, credits, or off-host backups. The estimate uses $0.10075/hour for the Linux EC2 instance, $0.025/hour for the ALB, $0.09/GiB-month for 30 GiB gp3, three public IPv4 addresses at $0.005/hour each, and 0–1 average ALB LCU at $0.008/hour. ALB usage, taxes, account discounts and credits affect the actual bill. [Mumbai EC2 price reference](https://skudex.io/compute/aws/m7i-flex.large) · [AWS Pricing Calculator](https://calculator.aws/) · [ALB pricing](https://aws.amazon.com/elasticloadbalancing/pricing/) · [VPC pricing](https://aws.amazon.com/vpc/pricing/) · [EBS pricing](https://aws.amazon.com/ebs/pricing/)

## Retire the demo

1. After owner approval, schedule the interruption and verify a retained PostgreSQL archive. If the volume will be retired, validate an independently stored copy first under separate storage authorization.
2. On the approved host, stop the Compose services with `compose stop` in the release directory. Stop the EC2 instance in the console if retaining it for recovery. Preserve the database volume and backup archives.
3. For permanent retirement, obtain separate approval to remove the demo DNS record and retire the ALB and target group. Review EC2, EBS, snapshots and public IPv4 allocations separately so retained resources and ongoing charges are accounted for.
