#!/usr/bin/env bash
set -euo pipefail
mkdir -p services/billing services/auth services/search

cat > services/billing/invoice.js <<'JS'
// Invoice totals in integer cents.
export function lineTotal(qty, unitCents) {
  if (!Number.isInteger(qty) || qty < 0) throw new RangeError(`bad quantity: ${qty}`)
  return qty * unitCents
}

export function invoiceTotal(lines) {
  return lines.reduce((sum, l) => sum + lineTotal(l.qty, l.unitCents), 0)
}
JS
cat > services/billing/charge.js <<'JS'
import { invoiceTotal } from './invoice.js'

export function parseCurrency(code) {
  if (!/^[A-Z]{3}$/.test(code)) throw new TypeError(`not a currency code: ${code}`)
  return code
}

export function charge(account, lines) {
  try {
    return { account, currency: parseCurrency(account.currency), cents: invoiceTotal(lines) }
  } catch (err) {
    return { account, error: String(err) }
  }
}
JS

cat > services/auth/token.js <<'JS'
// Opaque session tokens: "<user>.<expiry-ms>".
export function parseToken(token) {
  const [user, expiry] = token.split('.')
  if (!user || !expiry) throw new Error('malformed token')
  return { user, expiry: Number(expiry) }
}

export function isExpired(token, now = Date.now()) {
  return parseToken(token).expiry <= now
}
JS
cat > services/auth/session.js <<'JS'
import { isExpired, parseToken } from './token.js'

export function currentUser(headers) {
  const token = headers.authorization?.replace(/^Bearer /, '')
  if (isExpired(token)) return null
  return parseToken(token).user
}

export function requireUser(headers) {
  const user = currentUser(headers)
  if (user === null) throw new Error('unauthenticated')
  return user
}
JS

cat > services/search/query.js <<'JS'
// A tiny query language: words joined by AND / OR.
export function parseQuery(q) {
  const terms = q.trim().split(/\s+/)
  if (terms.length === 0 || terms[0] === '') throw new SyntaxError('empty query')
  return terms
}

export function compile(q) {
  try {
    return new RegExp(parseQuery(q).filter((t) => t !== 'AND' && t !== 'OR').join('|'), 'i')
  } catch {
    return /$^/
  }
}
JS
cat > services/search/index.js <<'JS'
import { parseQuery } from './query.js'

export function search(docs, q) {
  const terms = parseQuery(q).map((t) => t.toLowerCase())
  return docs.filter((d) => terms.some((t) => d.text.toLowerCase().includes(t)))
}

export function loadIndex(json) {
  const docs = JSON.parse(json)
  if (!Array.isArray(docs)) throw new TypeError('index must be an array')
  return docs
}
JS

printf '{ "name": "services-fixture", "type": "module", "private": true }\n' > package.json
git init -q && git add -A && git -c user.name=eval -c user.email=eval@localhost commit -qm fixture
