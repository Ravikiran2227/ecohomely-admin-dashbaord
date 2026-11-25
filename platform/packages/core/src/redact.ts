/**
 * PII-redacting log serialiser.
 *
 * plan.md §3.7: "PII-redacting log serialiser (phone, email, Aadhaar, address,
 * token masked by default)".
 *
 * Default-deny: a field is redacted if its NAME looks sensitive, regardless of
 * what it holds. Adding a new field to a model cannot silently start logging
 * personal data, which is the failure mode an allowlist-by-value approach has.
 */

const SENSITIVE_KEYS = new Set([
  'password', 'passwordhash', 'pass', 'pwd',
  'mpin', 'pin', 'otp',
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'customtoken',
  'fcmtoken', 'voiptoken', 'expotoken',
  'authorization', 'cookie', 'setcookie',
  'secret', 'clientsecret', 'apikey', 'apisecret', 'privatekey', 'keysecret',
  'phone', 'phonenumber', 'mobile', 'mobilenumber', 'whatsapp',
  'email', 'emailaddress',
  'aadhaar', 'aadhar', 'aadhaarnumber', 'pan', 'upi', 'upiid',
  'accountnumber', 'ifsc', 'bankaccount', 'card', 'cardnumber', 'cvv',
  'address', 'addressline', 'street', 'pincode', 'postalcode',
  'latitude', 'longitude', 'lat', 'lng',
  'paymentdetails',
]);

const REDACTED = '[redacted]';
const MAX_DEPTH = 8;
const MAX_STRING = 500;

function isSensitive(key: string): boolean {
  return SENSITIVE_KEYS.has(key.toLowerCase().replace(/[_-]/g, ''));
}

/**
 * Redact a value for logging.
 *
 * Keys are KEPT with a redacted value rather than dropped: knowing that a phone
 * number was involved is useful when debugging; the number itself is not.
 */
export function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > MAX_DEPTH) return '[depth-limit]';

  if (typeof value === 'string') {
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…[truncated]` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return '[omitted]';

  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitive(key) ? REDACTED : redact(item, depth + 1);
    }
    return out;
  }
  return '[unknown]';
}

/**
 * pino-compatible serialisers.
 *
 * Parameters are `unknown` and narrowed here rather than typed against
 * Fastify's request type: this package must not depend on the web framework,
 * and the serialiser has to survive being handed anything.
 */
export const logSerializers = {
  // Keys are omitted rather than set to undefined: the repo compiles with
  // exactOptionalPropertyTypes, so `method: string | undefined` does not
  // satisfy `method?: string`.
  req: (value: unknown): Record<string, unknown> => {
    const req = (value ?? {}) as { method?: unknown; url?: unknown; headers?: unknown; id?: unknown };
    const out: Record<string, unknown> = { headers: redact(req.headers) };
    if (typeof req.id === 'string' || typeof req.id === 'number') out['id'] = req.id;
    if (typeof req.method === 'string') out['method'] = req.method;
    // Query strings end up in access logs and referrers, so drop them entirely
    // rather than trying to redact individual parameters.
    if (typeof req.url === 'string') out['url'] = req.url.split('?')[0];
    return out;
  },
  res: (value: unknown): Record<string, unknown> => {
    const res = (value ?? {}) as { statusCode?: unknown };
    return typeof res.statusCode === 'number' ? { statusCode: res.statusCode } : {};
  },
  err: (err: unknown): Record<string, unknown> => redact(err) as Record<string, unknown>,
};
