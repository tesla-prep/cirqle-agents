import { z } from "zod";

const opaqueIdentifierSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);

declare const runIdBrand: unique symbol;
declare const snapshotIdBrand: unique symbol;
declare const inputRevisionIdBrand: unique symbol;
declare const commandIdBrand: unique symbol;
declare const approvalIdBrand: unique symbol;
declare const resultIdBrand: unique symbol;
declare const receiptIdBrand: unique symbol;
declare const deliveryIdBrand: unique symbol;

export type RunId = string & { readonly [runIdBrand]: true };
export type SnapshotId = string & { readonly [snapshotIdBrand]: true };
export type InputRevisionId = string & {
  readonly [inputRevisionIdBrand]: true;
};
export type CommandId = string & { readonly [commandIdBrand]: true };
export type ApprovalId = string & { readonly [approvalIdBrand]: true };
export type ResultId = string & { readonly [resultIdBrand]: true };
export type ReceiptId = string & { readonly [receiptIdBrand]: true };
export type DeliveryId = string & { readonly [deliveryIdBrand]: true };

export const runIdSchema = opaqueIdentifierSchema.transform(
  (value) => value as RunId,
);
export const snapshotIdSchema = opaqueIdentifierSchema.transform(
  (value) => value as SnapshotId,
);
export const inputRevisionIdSchema = opaqueIdentifierSchema.transform(
  (value) => value as InputRevisionId,
);
export const commandIdSchema = opaqueIdentifierSchema.transform(
  (value) => value as CommandId,
);
export const approvalIdSchema = opaqueIdentifierSchema.transform(
  (value) => value as ApprovalId,
);
export const resultIdSchema = opaqueIdentifierSchema.transform(
  (value) => value as ResultId,
);
export const receiptIdSchema = opaqueIdentifierSchema.transform(
  (value) => value as ReceiptId,
);
export const deliveryIdSchema = opaqueIdentifierSchema.transform(
  (value) => value as DeliveryId,
);
