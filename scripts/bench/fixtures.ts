/**
 * Fixture inputs shared by the benchmark scripts. These mirror the
 * example commands in README.md so the benchmark exercises realistic,
 * representative traffic rather than best-case or worst-case inputs.
 */

export const RECEIPT_EMAIL_FIXTURES: Array<{ subject: string; body: string }> = [
  {
    subject: "Your Shopee order has been confirmed",
    body: "Thank you for your order. Order Total: S$45.90. Item: Wireless Mouse. Payment Method: ShopeePay. Order ID: SP20260912001.",
  },
  {
    subject: "Amazon.sg: Your order has shipped",
    body: "Your order of 'USB-C Cable 2m' for S$12.40 has shipped and will arrive in 2-3 days. Charged to card ending 4321.",
  },
  {
    subject: "Payment Confirmation - Foodpanda",
    body: "Your order from Toast Box has been confirmed. Total charged: S$8.50 via PayNow. Order number FP-88213.",
  },
  {
    subject: "Netflix: Your payment receipt",
    body: "Thank you for being a Netflix member. We've charged S$16.98 to your card ending 9981 for your monthly subscription.",
  },
  {
    subject: "SP Group: Your latest utilities bill",
    body: "Your electricity and water bill for August 2026 is S$132.10, due 30 Sep 2026. Account 1122334455.",
  },
  {
    subject: "Deliveroo Order Receipt",
    body: "Your order from Wingstop (2x Chicken Combo) totalling S$24.80 was successfully charged to your saved card.",
  },
];
