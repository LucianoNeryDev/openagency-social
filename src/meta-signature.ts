import { eq } from 'drizzle-orm'
import type { EngineContext } from './context.js'
import { providerApps } from './db/schema.js'
import { verifyWhatsAppSignature } from './platforms/whatsapp/webhook.js'

/**
 * Whether one of the Instagram login apps registered here signed a Meta
 * notification. Meta's guide says webhooks are signed with the app secret and
 * not which one: an app with Instagram's own login has two, the Meta app's
 * (the dashboard's) and the Instagram app's, which only the engine holds.
 */
export async function signedByInstagramApp(context: EngineContext, body: Buffer, signature: string | undefined) {
  const apps = await context.db.selectDistinct({ secretRef: providerApps.secretRef }).from(providerApps).where(eq(providerApps.platform, 'instagram'))
  return apps.some(app => verifyWhatsAppSignature(context.providerSecrets.get(app.secretRef) ?? '', body, signature))
}
