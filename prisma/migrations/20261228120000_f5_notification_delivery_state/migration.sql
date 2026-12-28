-- F5 minimum: notification delivery state.
-- Additive only: one enum value, nullable SmsOutbox columns, one new table.
-- The enum value cannot be dropped without recreating the type; code that does
-- not know it only claims 'accepted' rows, so 'ambiguous' rows stay untouched.
-- Production apply is a separate owner-approved event (runbooks: Recovery).
-- CreateEnum
CREATE TYPE "NotificationDeliveryStatus" AS ENUM ('claimed', 'submitting', 'accepted', 'ambiguous', 'failed_retryable', 'failed_permanent', 'suppressed');

-- AlterEnum
ALTER TYPE "SmsOutboxStatus" ADD VALUE 'ambiguous';

-- AlterTable
ALTER TABLE "SmsOutbox" ADD COLUMN     "ambiguousAt" TIMESTAMP(3),
ADD COLUMN     "purgedAt" TIMESTAMP(3),
ADD COLUMN     "resolution" TEXT,
ADD COLUMN     "resolvedAt" TIMESTAMP(3),
ADD COLUMN     "resolvedBy" TEXT,
ADD COLUMN     "submitAttemptId" TEXT,
ADD COLUMN     "submitBodyHash" TEXT,
ADD COLUMN     "submitStartedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "NotificationDelivery" (
    "id" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "providerIdempotencyKey" TEXT NOT NULL,
    "channel" TEXT NOT NULL DEFAULT 'email',
    "audience" TEXT NOT NULL DEFAULT 'customer',
    "bookingId" TEXT,
    "templateKey" TEXT NOT NULL,
    "recipientHash" TEXT NOT NULL,
    "payloadHash" TEXT NOT NULL,
    "requestPayload" JSONB,
    "status" "NotificationDeliveryStatus" NOT NULL DEFAULT 'claimed',
    "providerMessageId" TEXT,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "uncertainAttempts" INTEGER NOT NULL DEFAULT 0,
    "firstSubmitAt" TIMESTAMP(3),
    "submitStartedAt" TIMESTAMP(3),
    "leaseToken" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3),
    "lastErrorCode" TEXT,
    "acceptedAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "ambiguousAt" TIMESTAMP(3),
    "resolvedAt" TIMESTAMP(3),
    "resolvedBy" TEXT,
    "resolution" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "NotificationDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "NotificationDelivery_idempotencyKey_key" ON "NotificationDelivery"("idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "NotificationDelivery_providerIdempotencyKey_key" ON "NotificationDelivery"("providerIdempotencyKey");

-- CreateIndex
CREATE INDEX "NotificationDelivery_status_nextAttemptAt_idx" ON "NotificationDelivery"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "NotificationDelivery_bookingId_idx" ON "NotificationDelivery"("bookingId");

-- CreateIndex
CREATE UNIQUE INDEX "SmsOutbox_submitAttemptId_key" ON "SmsOutbox"("submitAttemptId");

