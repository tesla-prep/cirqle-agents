import type { PaymentDependencies } from "./payment-activity-dependencies.js";
import { createPaymentNotifications } from "./payment-notifications.js";
import { createPaymentProjection } from "./payment-projection.js";
import { createPaymentRequesterActivities } from "./payment-requester-activities.js";
import { createPaymentReviewActivities } from "./payment-review-activities.js";

export function createPaymentActivities(dependencies: PaymentDependencies) {
  const notifications = createPaymentNotifications(dependencies);
  const projection = createPaymentProjection(dependencies, notifications);
  return {
    ...createPaymentRequesterActivities(dependencies, notifications, projection),
    ...createPaymentReviewActivities(dependencies, notifications, projection),
  };
}

export type PaymentActivities = ReturnType<typeof createPaymentActivities>;
