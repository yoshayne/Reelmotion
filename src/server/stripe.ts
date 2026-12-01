import Stripe from "stripe";

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: "2025-08-27.basil",
});

// Free-trial promo: checkouts started before this instant get TRIAL_DAYS free (card still required).
// Default is end of December 2026, Pacific time. Override with TRIAL_PROMO_ENDS_AT (ISO timestamp).
export const TRIAL_DAYS = 30;
export const TRIAL_PROMO_ENDS_AT = new Date(process.env.TRIAL_PROMO_ENDS_AT || "2027-01-01T08:00:00Z");

export function isTrialPromoActive(now = new Date()): boolean {
  return now < TRIAL_PROMO_ENDS_AT;
}

export async function createCheckoutSession(
  userId: number,
  email: string,
  billingPeriod: "monthly" | "yearly",
  customerId?: string,
  withTrial = false
): Promise<string> {
  const priceId =
    billingPeriod === "monthly"
      ? process.env.STRIPE_MONTHLY_PRICE_ID!
      : process.env.STRIPE_YEARLY_PRICE_ID!;
  const price = billingPeriod === "monthly" ? "$4.99/month" : "$24.99/year";

  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    payment_method_types: ["card"],
    customer: customerId,
    customer_email: customerId ? undefined : email,
    line_items: [{ price: priceId, quantity: 1 }],
    success_url: `${process.env.APP_URL}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${process.env.APP_URL}/subscribe`,
    metadata: {
      user_id: String(userId),
      billing_period: billingPeriod,
    },
    subscription_data: {
      metadata: {
        user_id: String(userId),
      },
      ...(withTrial ? { trial_period_days: TRIAL_DAYS } : {}),
    },
    ...(withTrial
      ? {
          payment_method_collection: "always" as const,
          custom_text: {
            submit: {
              message: `Free for ${TRIAL_DAYS} days, then ${price} until you cancel. Cancel anytime before your trial ends and you won't be charged.`,
            },
          },
        }
      : {}),
  });

  return session.url!;
}

export async function createPortalSession(customerId: string): Promise<string> {
  const session = await stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: `${process.env.APP_URL}/account`,
  });
  return session.url;
}
