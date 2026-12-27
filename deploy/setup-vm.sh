#!/usr/bin/env bash
# =================================================================
# One-time setup of a fresh Ubuntu 24.04 VM (GO_LIVE.md 2.8; also S9 on
# E2E Networks). Run as root:
#   sudo bash deploy/setup-vm.sh
# - user `deploy` (Azure creates it; elsewhere it's created here with root's
#   SSH keys and passwordless sudo), in the docker group;
# - SSH: keys only, no root login; fail2ban bans repeated failed logins;
# - firewall: SSH, HTTP, HTTPS only;
# - Docker from Ubuntu's own packages, with log limits;
# - a 2 GB swap file (Azure B2als_v2 has no temporary disk);
# - automatic security updates (reboots stay manual).
# Safe to run again.
# =================================================================
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run with sudo"; exit 1; }
export DEBIAN_FRONTEND=noninteractive
USER_NAME=deploy

apt-get update -q
apt-get upgrade -yq
apt-get install -yq docker.io docker-compose-v2 git ufw unattended-upgrades fail2ban python3-systemd curl

# --- User ------------------------------------------------------------------
if ! id "$USER_NAME" >/dev/null 2>&1; then
  [ -s /root/.ssh/authorized_keys ] || { echo "No /root/.ssh/authorized_keys to give $USER_NAME; stopping."; exit 1; }
  adduser --disabled-password --gecos "" "$USER_NAME"
  install -d -m 700 -o "$USER_NAME" -g "$USER_NAME" "/home/$USER_NAME/.ssh"
  install -m 600 -o "$USER_NAME" -g "$USER_NAME" /root/.ssh/authorized_keys "/home/$USER_NAME/.ssh/authorized_keys"
  echo "$USER_NAME ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/90-$USER_NAME
  chmod 440 /etc/sudoers.d/90-$USER_NAME
  echo "Created user $USER_NAME with root's SSH keys."
fi
[ -s "/home/$USER_NAME/.ssh/authorized_keys" ] || { echo "$USER_NAME has no SSH key; stopping before SSH is locked down."; exit 1; }

# --- SSH: keys only, no root login ---------------------------------------------
# sshd keeps the FIRST value it reads; files in sshd_config.d are read in name
# order, so 01- wins over cloud-init's 50-cloud-init.conf.
cat > /etc/ssh/sshd_config.d/01-jeearchive.conf <<'CONF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
PubkeyAuthentication yes
MaxAuthTries 4
CONF
sshd -t
systemctl reload ssh

# fail2ban: 5 failed SSH logins in 10 minutes → banned for 1 hour.
cat > /etc/fail2ban/jail.d/sshd.local <<'CONF'
[sshd]
enabled = true
backend = systemd
maxretry = 5
findtime = 10m
bantime = 1h
CONF
systemctl enable --now fail2ban
systemctl restart fail2ban

# --- Docker: rotate logs, keep containers running while dockerd restarts --------
mkdir -p /etc/docker
cat > /etc/docker/daemon.json <<'JSON'
{ "log-driver": "json-file", "log-opts": { "max-size": "10m", "max-file": "3" }, "live-restore": true }
JSON
systemctl enable --now docker
systemctl restart docker
usermod -aG docker "$USER_NAME"

# --- Firewall (Azure's network security group allows the same ports) -----------
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 443/udp
ufw --force enable

# --- Swap: headroom for `docker compose build` and memory spikes ---------------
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

# --- Backups folder (deploy/backup-db.sh) ---------------------------------------
install -d -m 750 -o "$USER_NAME" -g "$USER_NAME" /var/backups/jeearchive

# Security updates install themselves (reboots stay manual).
dpkg-reconfigure -f noninteractive unattended-upgrades

echo
echo "VM ready. Check: fail2ban-client status sshd; ufw status; swapon --show."
echo "Keep this SSH session open and test a NEW one first. Then log out and back in"
echo "(docker group) and follow deploy/README.md."
