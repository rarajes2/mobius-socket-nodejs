#!/usr/bin/env bash
set -euo pipefail

CERT_DIR="$(cd "$(dirname "$0")/.." && pwd)/certs"
mkdir -p "$CERT_DIR"

if [ -f "$CERT_DIR/server.key" ] && [ -f "$CERT_DIR/server.cert" ]; then
  echo "Certificates already exist in $CERT_DIR — skipping generation."
  echo "Delete them and re-run this script to regenerate."
  exit 0
fi

echo "Generating self-signed certificate for local WSS development..."

openssl req -x509 \
  -newkey rsa:2048 \
  -keyout "$CERT_DIR/server.key" \
  -out "$CERT_DIR/server.cert" \
  -days 365 \
  -nodes \
  -subj "/CN=localhost" \
  -addext "subjectAltName=DNS:localhost,IP:127.0.0.1"

echo "Certificates generated in $CERT_DIR"
echo "  Key:  $CERT_DIR/server.key"
echo "  Cert: $CERT_DIR/server.cert"
