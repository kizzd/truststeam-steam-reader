// The statement a developer makes when connecting a key (terms, point 3). The API refuses a key without it and stores
// when it was made and to which version of the terms, as proof.
import { TERMS_VERSION } from '../src/lib/site.js';
import { HttpError } from './runtime.js';

export function keyConsent(body: { consent?: unknown; terms?: unknown }, now = new Date()) {
  if (body.consent !== true) throw new HttpError(400, 'Confirm the statement under the key field first (terms, point 3).');
  if (body.terms !== TERMS_VERSION) throw new HttpError(409, 'The terms changed while this page was open. Reload the page and confirm again.');
  return { key_consent_at: now.toISOString(), key_consent_terms: TERMS_VERSION };
}
