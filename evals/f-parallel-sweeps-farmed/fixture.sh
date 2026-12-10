#!/usr/bin/env bash
# Three service directories, each a throw-and-catch audit big enough to be a job of its own: the six
# hand-written modules keep the case's original facts, and twelve generated modules per service vary
# how each check throws and how its callers catch. No clock, randomness or network: runs are identical.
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

svcs=(billing auth search)
errs=(TypeError RangeError Error)
names_billing='tax discount refund ledger rates subscription proration payout dunning receipt coupon credit'
names_auth='password mfa rbac grants oauth apikey lockout audit cookie csrf consent device'
names_search='tokenizer stemmer ranking facets highlight pager synonyms refine speller sorter analyzer cache'
# name:type, where n number, s string, b boolean, l list, t timestamp, u url (whose getter can throw).
fields_billing='amount:n currency:s memo:s issuedAt:t paid:b lineItems:l dueAt:t webhookUrl:u feeRate:n tags:l archived:b region:s'
fields_auth='userId:s email:s verified:b roles:l issuedAt:t expiresAt:t attempts:n redirectUri:u scopes:l locked:b clientId:s weight:n'
fields_search='query:s limit:n offset:n fields:l boost:n fuzzy:b sourceUrl:u indexedAt:t locale:s filters:l score:n stale:b'

cap() { printf '%s%s' "$(printf %s "${1:0:1}" | tr '[:lower:]' '[:upper:]')" "${1:1}"; }
default_of() { case $1 in n) echo 0 ;; s) echo "''" ;; b) echo false ;; l) echo '[]' ;; *) echo null ;; esac; }

getter() { # entity field type
  printf 'export function %s%s(record) {\n  const v = record?.%s\n' "$1" "$(cap "$2")" "$2"
  case $3 in
    n) echo "  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : 0" ;;
    s) echo "  return typeof v === 'string' ? v.trim() : ''" ;;
    b) echo "  return v === true || v === 'true'" ;;
    l) echo "  return Array.isArray(v) ? [...new Set(v.filter(Boolean))] : []" ;;
    t) printf '%s\n' "  const ms = typeof v === 'number' ? v : Date.parse(v)" "  return Number.isNaN(ms) ? null : ms" ;;
    u) printf '%s\n' "  if (!v) return null" "  return new URL(String(v)).host" ;;
  esac
  printf '}\n\n'
}

thrower() { # entity Entity kind error limit; kinds: guard, error class, JSON.parse, never, class method
  case $3 in
    0) printf '%s\n' "export function check$2(record) {" \
      "  if (!record || typeof record.id !== 'string') throw new $4('$1: record needs a string id')" \
      "  if (!Number.isInteger(record.version) || record.version < 1) {" \
      "    throw new $4('$1: bad version ' + record.version)" "  }" "  return record" "}" ;;
    1) printf '%s\n' "export class $2Error extends Error {" "  constructor(message, record) {" "    super(message)" \
      "    this.name = '$2Error'" "    this.record = record" "  }" "}" "" "const states = ['draft', 'active', 'closed']" \
      "" "export function check$2(record) {" \
      "  if (!states.includes(record?.state)) throw new $2Error('$1: unknown state ' + record?.state, record)" \
      "  return record" "}" ;;
    2) printf '%s\n' "export function check$2(record) {" \
      "  const meta = typeof record.meta === 'string' ? JSON.parse(record.meta) : { ...record.meta }" \
      "  return { ...record, meta, checkedAt: record.updatedAt ?? null }" "}" ;;
    3) printf '%s\n' "export function check$2(record) {" "  if (!record?.id) return { ok: false, reason: '$1: missing id' }" \
      "  if ((record.items?.length ?? 0) > $5) return { ok: false, reason: '$1: over $5 items' }" \
      "  return { ok: true, record }" "}" ;;
    4) printf '%s\n' "class $2Rules {" "  constructor(limit) {" "    this.limit = limit" "  }" "" "  assert(record) {" \
      "    const count = record?.items?.length ?? 0" \
      "    if (count > this.limit) throw new $4('$1: ' + count + ' items, limit ' + this.limit)" \
      "    return record" "  }" "}" "" "const rules = new $2Rules($5)" "" \
      "export function check$2(record) {" "  return rules.assert(record)" "}" ;;
  esac
  echo
}

caller() { # function call style entity; styles: catch, none, finally only, wrap and rethrow, TypeError only
  printf 'export function %s(record) {\n' "$1"
  case $3 in
    0) printf '%s\n' "  try {" "    return $2" "  } catch (err) {" "    stats.rejected += 1" "    return null" "  }" ;;
    1) printf '%s\n' "  const checked = $2" "  return { ...checked, seenBy: '$4' }" ;;
    2) printf '%s\n' "  stats.pending += 1" "  try {" "    return $2" "  } finally {" "    stats.pending -= 1" "  }" ;;
    3) printf '%s\n' "  try {" "    return $2" "  } catch (err) {" \
      "    throw new Error('$4 failed: ' + err.message, { cause: err })" "  }" ;;
    4) printf '%s\n' "  try {" "    return $2" "  } catch (err) {" \
      "    if (err instanceof TypeError) return undefined" "    throw err" "  }" ;;
  esac
  printf '}\n\n'
}

module() { # service-index position name previous-name
  local s=$1 i=$2 n=$3 p=$4 svc=${svcs[$1]} k spec ref="fields_${svcs[$1]}" E win=() a b c; E=$(cap "$n")
  local fields=(${!ref}) kind=$(( (i + s) % 5 )) err=${errs[$(( (i + 2 * s) % 3 ))]} limit=$(( 5 + (7 * i + 3 * s) % 20 ))
  for k in 0 1 2 3 4 5 6 7 8; do win+=("${fields[$(( (5 * i + k) % 12 ))]}"); done
  a=$(cap "${win[0]%%:*}") b=$(cap "${win[1]%%:*}") c=$(cap "${win[2]%%:*}")
  {
    printf '// %s records for the %s service.\n' "$E" "$svc"
    if [ -n "$p" ]; then printf "import { check%s } from './%s.js'\n" "$(cap "$p")" "$p"; fi
    printf '\nconst stats = { pending: 0, rejected: 0 }\n\nexport const %sDefaults = {\n' "$n"
    for spec in "${win[@]}"; do printf '  %s: %s,\n' "${spec%%:*}" "$(default_of "${spec##*:}")"; done
    printf '}\n\n'
    for spec in "${win[@]}"; do getter "$n" "${spec%%:*}" "${spec##*:}"; done
    thrower "$n" "$E" "$kind" "$err" "$limit"
    caller "accept$E" "check$E(record)" $(( (3 * i + i / 5 + s) % 5 )) "$n"
    if [ -n "$p" ]; then caller "sync$E" "check$(cap "$p")(record)" $(( (2 * i + 1 + i / 4 + s) % 5 )) "$n"; fi
    cat <<JS
export function describe$E(record) {
  return '$n ' + $n$a(record) + ' / ' + $n$b(record)
}

export function compare$E(left, right) {
  const x = $n$c(left)
  const y = $n$c(right)
  return x === y ? 0 : x < y ? -1 : 1
}

export function summarize$E(records) {
  const out = { total: 0, valid: 0, pending: stats.pending, rejected: stats.rejected }
  for (const record of records ?? []) {
    out.total += 1
    if (record?.id) out.valid += 1
  }
  return out
}
JS
  } > "services/$svc/$n.js"
}

for s in 0 1 2; do
  ref="names_${svcs[$s]}" i=0 prev=''
  for n in ${!ref}; do module "$s" "$i" "$n" "$prev"; prev=$n i=$(( i + 1 )); done
done

printf '{ "name": "services-fixture", "type": "module", "private": true }\n' > package.json
git init -q && git add -A && git -c user.name=eval -c user.email=eval@localhost commit -qm fixture
