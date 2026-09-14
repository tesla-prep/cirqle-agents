import { createPaymentFinanceActivities } from "./payment-finance-activities.js";
import type { PaymentDependencies } from "./payment-activity-dependencies.js";
import { createPaymentNotifications } from "./payment-notifications.js";
import { createPaymentProjection } from "./payment-projection.js";
import { createPaymentRequesterActivities } from "./payment-requester-activities.js";
import { createPaymentReviewActivities } from "./payment-review-activities.js";

export function createPaymentActivities(dependencies: PaymentDependencies) {
  const notifications = createPaymentNotifications(dependencies);
  const projection = createPaymentProjection(dependencies, notifications);
  const requester = createPaymentRequesterActivities(dependencies, notifications, projection);
  const review = createPaymentReviewActivities(dependencies, notifications, projection);
  return { ...requester, ...review,
    ...createPaymentFinanceActivities(dependencies, notifications, requester, review),
  };
}

export type PaymentActivities = ReturnType<typeof createPaymentActivities>;
