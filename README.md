# PesaCore KE

Zero-dependency multi-tenant payment reconciliation, KRA eTIMS 16% VAT fiscalization, double-entry general ledger, and transactional webhook outbox engine built with built-in node:sqlite (WAL mode) and Node.js core modules.

## Core Architecture
- Zero External Dependencies: Built exclusively on node:http, node:sqlite, node:crypto, and node:test.
- Multi-Tenant Isolation & RBAC: Tenant-scoped Bearer API keys with admin and accountant roles plus sliding-window rate limiting.
- M-Pesa Daraja & Paystack Ingestion: STK Push simulation, C2B confirmation matching, and HMAC-SHA512 verified Paystack webhooks with strict idempotency.
- Automated KRA eTIMS Fiscalization: Computes 16% VAT breakdowns and issues signed CU invoice serials upon invoice settlement.
- Double-Entry General Ledger: Enforces balanced debit/credit journal postings across Cash/Clearing, Revenue, 16% VAT Payable, and Gateway Fees.
- Transactional Outbox & DLQ: Reliable merchant webhook delivery with exponential backoff retries and manual Dead-Letter Queue (DLQ) flush controls.

## Quick Start
Run tests: npm test
Start server: npm start
Open http://localhost:3000 and authenticate with the Sandbox Admin API Key printed on startup.
