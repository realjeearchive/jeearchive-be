#!/usr/bin/env bash
# =================================================================
# One-time setup of a fresh Ubuntu 24.04 VM (plan step 9.1). Run as root:
#   sudo bash deploy/setup-vm.sh
# Installs Docker from Ubuntu's own packages, a firewall (SSH, HTTP, HTTPS
# only), a 2 GB swap file, automatic security updates and log limits.
# Safe to run again.
# =================================================================
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run with sudo"; exit 1; }
export DEBIAN_FRONTEND=noninteractive

apt-get update -q
apt-get upgrade -yq
apt-get install -yq docker.io docker-compose-v2 git ufw unattended-upgrades

# Docker: rotate logs, keep containers running while the Docker daemon restarts.
mkdir -p /etc/docker
cat > /etc/docker/daemon.json <<'JSON'
{ "log-driver": "json-file", "log-opts": { "max-size": "10m", "max-file": "3" }, "live-restore": true }
JSON
systemctl enable --now docker
systemctl restart docker
id ubuntu >/dev/null 2>&1 && usermod -aG docker ubuntu

# Firewall. (Lightsail also has its own firewall: open 80 and 443 there too.)
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 443/udp
ufw --force enable

# Swap: headroom for `docker compose build` and memory spikes.
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  grep -q /swapfile /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
sysctl -w vm.swappiness=10 >/dev/null
grep -q vm.swappiness /etc/sysctl.conf || echo 'vm.swappiness=10' >> /etc/sysctl.conf
# Valkey recommends this (background saves under memory pressure).
sysctl -w vm.overcommit_memory=1 >/dev/null
grep -q vm.overcommit_memory /etc/sysctl.conf || echo 'vm.overcommit_memory=1' >> /etc/sysctl.conf

# Security updates install themselves (reboots stay manual).
dpkg-reconfigure -f noninteractive unattended-upgrades

echo "VM ready. Log out and back in (docker group), then follow deploy/README.md."
