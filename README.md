# BPO Desk (version 1)
Chahiye: Node.js 22.13 ya naya. Koi package install nahi.

## Chalana (Linux/Mac)
    export APP_SECRET=$(openssl rand -hex 32)   # ek baar banayein, sambhal kar rakhein
    export ADMIN_PASSWORD='apna-strong-password'
    node server.js
Browser me http://localhost:3000, username `admin`.
APP_SECRET badla ya kho gaya to saved KYC data nahi khulega.
Team tab se users banayein. Call karne wale user ka phone number zaroori hai.

## Phone se (GitHub Codespaces)
Repo me Code > Codespaces > Create codespace. Terminal me `sh start.sh`.
Ports tab me 3000 kholein. Login terminal me dikhega.

## Test
    node --test test.js

## Asli calling (Exotel)
Set karein: EXOTEL_KEY, EXOTEL_TOKEN, EXOTEL_SID, EXOTEL_CALLER_ID, PUBLIC_URL (https),
zaroorat ho to EXOTEL_SUBDOMAIN. Inke bina test (mock) mode chalta hai.
Asli Exotel account par abhi test nahi hua.

## Abhi baaki
- Flutter/React Native native app (ye mobile web app hai)
- NestJS, PostgreSQL, Redis (abhi Node + SQLite)
- QR image, document upload, call recording, EOD report export
- DPDP: consent, data erasure aur retention policy; team/password edit; backup
- Public server par HTTPS aur developer security review
