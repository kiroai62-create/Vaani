// Prints fresh random values for the Worker secrets. Values go straight into
// `wrangler secret put`; never commit them or paste them into chats.
import { randomBytes } from 'node:crypto';

console.log('SECRETS_ENCRYPTION_KEY  =', randomBytes(32).toString('base64'));
console.log('SESSION_SIGNING_KEY     =', randomBytes(48).toString('base64url'));
console.log('TELEGRAM_WEBHOOK_SECRET =', randomBytes(32).toString('base64url'));
console.log('\nBack up SECRETS_ENCRYPTION_KEY in your password manager. Without it, credentials saved in the dashboard cannot be decrypted.');
