-- SMS owner reply (option B): conversation history and quick-reply links.
-- Additive only. Nothing writes here unless CD1_SMS_OWNER_REPLY=true.
-- Production apply is a separate owner-approved step (runbooks: Recovery).

-- CreateTable
CREATE TABLE "SmsConversation" (
    "id" TEXT NOT NULL,
    "phoneE164" TEXT NOT NULL,
    "lastInboundAt" TIMESTAMP(3),
    "lastOwnerReplyAt" TIMESTAMP(3),
    "lastAutoReplyAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SmsConversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SmsConversationMessage" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "providerMessageSid" TEXT,
    "clientRequestId" TEXT,
    "outboxId" TEXT,
    "body" TEXT,
    "segmentCount" INTEGER NOT NULL DEFAULT 1,
    "encoding" TEXT NOT NULL DEFAULT 'GSM-7',
    "estimatedCostMicros" INTEGER NOT NULL DEFAULT 0,
    "actor" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SmsConversationMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SmsReplyLink" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "messageId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SmsReplyLink_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SmsConversation_phoneE164_key" ON "SmsConversation"("phoneE164");

-- CreateIndex
CREATE INDEX "SmsConversation_lastInboundAt_idx" ON "SmsConversation"("lastInboundAt");

-- CreateIndex
CREATE UNIQUE INDEX "SmsConversationMessage_providerMessageSid_key" ON "SmsConversationMessage"("providerMessageSid");

-- CreateIndex
CREATE UNIQUE INDEX "SmsConversationMessage_clientRequestId_key" ON "SmsConversationMessage"("clientRequestId");

-- CreateIndex
CREATE UNIQUE INDEX "SmsConversationMessage_outboxId_key" ON "SmsConversationMessage"("outboxId");

-- CreateIndex
CREATE INDEX "SmsConversationMessage_conversationId_createdAt_idx" ON "SmsConversationMessage"("conversationId", "createdAt");

-- CreateIndex
CREATE INDEX "SmsConversationMessage_kind_createdAt_idx" ON "SmsConversationMessage"("kind", "createdAt");

-- CreateIndex
CREATE INDEX "SmsConversationMessage_createdAt_idx" ON "SmsConversationMessage"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "SmsReplyLink_tokenHash_key" ON "SmsReplyLink"("tokenHash");

-- CreateIndex
CREATE INDEX "SmsReplyLink_expiresAt_idx" ON "SmsReplyLink"("expiresAt");

-- AddForeignKey
ALTER TABLE "SmsConversationMessage" ADD CONSTRAINT "SmsConversationMessage_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "SmsConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SmsReplyLink" ADD CONSTRAINT "SmsReplyLink_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "SmsConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
