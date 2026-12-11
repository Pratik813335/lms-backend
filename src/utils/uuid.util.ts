import {HttpErrors} from '@loopback/rest';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Malformed ids are a client error (400), not a database error (500). */
export function assertUuid(value: string | undefined, name = 'id'): string {
  if (!value || !UUID_RE.test(value)) {
    throw new HttpErrors.BadRequest(`Invalid ${name}: '${value ?? ''}' is not a valid UUID.`);
  }
  return value;
}
