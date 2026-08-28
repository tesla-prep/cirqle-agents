import { z } from "zod";

export const INVOICE_FIELDS = [
  "supplierName",
  "supplierAddress",
  "supplierTaxId",
  "supplierRegistrationId",
  "paymentRecipientName",
  "paymentRecipientFirstName",
  "paymentRecipientLastName",
  "paymentRecipientEmail",
  "paymentRecipientAccountType",
  "paymentRecipientAddressLine1",
  "paymentRecipientAddressCity",
  "paymentRecipientAddressState",
  "paymentRecipientAddressPostCode",
  "paymentRecipientAddressCountry",
  "invoiceNumber",
  "invoiceDate",
  "amount",
  "currency",
  "dueDate",
  "paymentReference",
  "paymentPurpose",
  "iban",
  "bicSwift",
  "accountNumber",
  "routingCode",
  "bankName",
  "bankCountry",
] as const;

const nullableInvoiceValueSchema = z.string().trim().min(1).max(10_000).nullable();

export const invoiceFieldSchema = z.enum(INVOICE_FIELDS);

export const invoiceDataSchema = z
  .object({
    supplierName: nullableInvoiceValueSchema,
    supplierAddress: nullableInvoiceValueSchema,
    supplierTaxId: nullableInvoiceValueSchema,
    supplierRegistrationId: nullableInvoiceValueSchema,
    paymentRecipientName: nullableInvoiceValueSchema,
    paymentRecipientFirstName: nullableInvoiceValueSchema,
    paymentRecipientLastName: nullableInvoiceValueSchema,
    paymentRecipientEmail: nullableInvoiceValueSchema,
    paymentRecipientAccountType: nullableInvoiceValueSchema,
    paymentRecipientAddressLine1: nullableInvoiceValueSchema,
    paymentRecipientAddressCity: nullableInvoiceValueSchema,
    paymentRecipientAddressState: nullableInvoiceValueSchema,
    paymentRecipientAddressPostCode: nullableInvoiceValueSchema,
    paymentRecipientAddressCountry: nullableInvoiceValueSchema,
    invoiceNumber: nullableInvoiceValueSchema,
    invoiceDate: nullableInvoiceValueSchema,
    amount: nullableInvoiceValueSchema,
    currency: nullableInvoiceValueSchema,
    dueDate: nullableInvoiceValueSchema,
    paymentReference: nullableInvoiceValueSchema,
    paymentPurpose: nullableInvoiceValueSchema,
    iban: nullableInvoiceValueSchema,
    bicSwift: nullableInvoiceValueSchema,
    accountNumber: nullableInvoiceValueSchema,
    routingCode: nullableInvoiceValueSchema,
    bankName: nullableInvoiceValueSchema,
    bankCountry: nullableInvoiceValueSchema,
  })
  .strict();

export type InvoiceField = z.infer<typeof invoiceFieldSchema>;
export type InvoiceData = z.infer<typeof invoiceDataSchema>;
