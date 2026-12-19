// YOUR APP'S OWN FILE. The kernel ships it empty and a kernel refresh never
// overwrites it. docs/mail.md, "The app hears about bounces".

import type { MailDeliveryHandler } from "./MailDeliveryEvents.js"

/**
 * Runs when a message the app sent changes state: delivered, bounced,
 * complained, failed. The platform reports it within seconds of the
 * provider; mailService.status(idOrKey) reads the same state. Keep handlers
 * idempotent (one that throws makes the platform deliver the event again)
 * and quick: the platform waits 5 seconds, so enqueue slow work.
 *
 * Example: tell the buyer their receipt bounced, on the order page.
 *
 * ```ts
 * import { mailProblemNotice } from "./MailDeliveryEvents.js"
 * import { orderService } from "../Orders/OrderService.js"
 *
 * export const appMailDeliveryHandlers: MailDeliveryHandler[] = [
 *     async (update) => {
 *         const notice = mailProblemNotice(update.delivery) // "We couldn't reach that address. …"
 *         if (notice === undefined || update.idempotencyKey === null) return
 *         // The receipt was sent with idempotencyKey `receipt:<order id>`.
 *         const orderId = update.idempotencyKey.replace(/^receipt:/, "")
 *         await orderService.setReceiptProblem(orderId, notice)
 *     },
 * ]
 * ```
 */
export const appMailDeliveryHandlers: MailDeliveryHandler[] = []
